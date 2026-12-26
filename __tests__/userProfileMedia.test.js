import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import bcrypt from 'bcryptjs';

const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ludo-dice-media-'));
process.env.MEDIA_STORAGE_DIR = tmpDir;
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-key-for-profile';

const {
  validateAndDecodeAvatarImage,
  saveAvatarImage,
  deleteAvatarImageByUrl,
} = await import('../services/mediaStorageService.js');

const {
  uploadAvatarPhoto,
  removeAvatarPhoto,
  updateMe,
  changePassword,
} = await import('../controllers/authController.js');
const { default: User } = await import('../models/User.js');

const VALID_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

function makeRes() {
  const out = { statusCode: 200, body: null };
  return {
    out,
    status(code) {
      out.statusCode = code;
      return this;
    },
    json(payload) {
      out.body = payload;
      return this;
    },
  };
}

test('mediaStorageService validates MIME, magic bytes, size limit, saves and deletes files', async () => {
  const badMime = validateAndDecodeAvatarImage({
    mimeType: 'image/gif',
    dataBase64: VALID_PNG_BASE64,
  });
  assert.equal(badMime.ok, false);
  assert.equal(badMime.status, 400);

  const spoofed = validateAndDecodeAvatarImage({
    mimeType: 'image/jpeg',
    dataBase64: Buffer.from('not-a-jpeg-image').toString('base64'),
  });
  assert.equal(spoofed.ok, false);
  assert.equal(spoofed.status, 400);

  const tooBig = validateAndDecodeAvatarImage({
    mimeType: 'image/png',
    dataBase64: Buffer.alloc(2 * 1024 * 1024 + 512, 0x41).toString('base64'),
  });
  assert.equal(tooBig.ok, false);
  assert.equal(tooBig.status, 413);

  const valid = validateAndDecodeAvatarImage({
    mimeType: 'image/png',
    dataBase64: VALID_PNG_BASE64,
  });
  assert.equal(valid.ok, true);
  assert.equal(valid.ext, 'png');

  const saved = await saveAvatarImage({
    userId: 'userA',
    ext: valid.ext,
    buffer: valid.buffer,
  });
  assert.ok(saved.url.startsWith('/uploads/avatars/'));
  const diskPath = path.join(tmpDir, saved.filename);
  const stat = await fs.stat(diskPath);
  assert.ok(stat.size > 0);

  await deleteAvatarImageByUrl(saved.url);
  await assert.rejects(() => fs.stat(diskPath));
});

test('authController uploadAvatarPhoto, removeAvatarPhoto, updateMe username uniqueness, and changePassword', async () => {
  const origFindById = User.findById;
  const origFindOne = User.findOne;

  const fakeUser = {
    _id: '507f1f77bcf86cd799439011',
    username: 'user_a',
    displayName: 'User A',
    email: 'a@example.com',
    accountStatus: 'active',
    avatar: 'default',
    profileImageUrl: null,
    passwordHash: await bcrypt.hash('OldPass123!', 4),
    async save() {
      return this;
    },
  };

  User.findById = () => ({
    select: async () => fakeUser,
    then: (resolve) => Promise.resolve(fakeUser).then(resolve),
  });
  User.findOne = (query) => ({
    select: async () => (query.username === 'taken_user' ? { _id: 'other' } : null),
  });

  try {
    // Upload valid photo
    const resUp = makeRes();
    await uploadAvatarPhoto(
      {
        user: { userId: fakeUser._id },
        body: { mimeType: 'image/png', dataBase64: VALID_PNG_BASE64 },
      },
      resUp,
    );
    assert.equal(resUp.out.statusCode, 200);
    const savedUrl = resUp.out.body.data.user.profileImageUrl;
    assert.ok(savedUrl.startsWith('/uploads/avatars/'));

    // Failed upload does not destroy previous saved photo
    const resBad = makeRes();
    await uploadAvatarPhoto(
      {
        user: { userId: fakeUser._id },
        body: { mimeType: 'image/gif', dataBase64: VALID_PNG_BASE64 },
      },
      resBad,
    );
    assert.equal(resBad.out.statusCode, 400);
    assert.equal(fakeUser.profileImageUrl, savedUrl);

    // Update avatar + remove custom photo
    const resAv = makeRes();
    await updateMe(
      { user: { userId: fakeUser._id }, body: { avatar: 'royal', displayName: 'King A' } },
      resAv,
    );
    assert.equal(resAv.out.statusCode, 200);
    assert.equal(fakeUser.avatar, 'royal');

    const resDel = makeRes();
    await removeAvatarPhoto({ user: { userId: fakeUser._id } }, resDel);
    assert.equal(resDel.out.statusCode, 200);
    assert.equal(fakeUser.profileImageUrl, null);
    assert.equal(resDel.out.body.data.user.avatar, 'royal');

    // Duplicate username rejected with 409
    const resDup = makeRes();
    await updateMe(
      { user: { userId: fakeUser._id }, body: { username: 'taken_user' } },
      resDup,
    );
    assert.equal(resDup.out.statusCode, 409);

    // Change password rejects wrong password, accepts right password
    const resWrongPwd = makeRes();
    await changePassword(
      {
        user: { userId: fakeUser._id },
        body: { currentPassword: 'Wrong!', newPassword: 'NewPass123!' },
      },
      resWrongPwd,
    );
    assert.equal(resWrongPwd.out.statusCode, 401);

    const resOkPwd = makeRes();
    await changePassword(
      {
        user: { userId: fakeUser._id },
        body: { currentPassword: 'OldPass123!', newPassword: 'NewPass123!' },
      },
      resOkPwd,
    );
    assert.equal(resOkPwd.out.statusCode, 200);
    assert.equal(await bcrypt.compare('NewPass123!', fakeUser.passwordHash), true);
  } finally {
    User.findById = origFindById;
    User.findOne = origFindOne;
  }
});

test('quickmatch:invite -> quickmatch:respond -> match:start broadcasts every player profileImageUrl, avatar, level, and coins to all clients', async () => {
  const http = await import('node:http');
  const jwt = (await import('jsonwebtoken')).default;
  const { io: ioClient } = await import('socket.io-client');
  const { attachGameGateway } = await import('../realtime/gameGateway.js');

  const usersById = new Map([
    [
      'u_a',
      {
        userId: 'u_a',
        username: 'alice',
        displayName: 'Alice',
        playerId: 'LA-AAA1',
        avatar: 'royal',
        profileImageUrl: '/uploads/avatars/u_a.png',
        level: 4,
        coins: 2500,
        role: 'player',
      },
    ],
    [
      'u_b',
      {
        userId: 'u_b',
        username: 'bob',
        displayName: 'Bob',
        playerId: 'LA-BBB2',
        avatar: 'gold',
        profileImageUrl: '/uploads/avatars/u_b.png',
        level: 7,
        coins: 4800,
        role: 'player',
      },
    ],
  ]);

  const server = http.createServer();
  const gateway = attachGameGateway(server, {
    jwtSecret: process.env.JWT_SECRET,
    findActiveUser: async (uid) => usersById.get(uid) || null,
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const url = `http://127.0.0.1:${port}/game`;

  const tokA = jwt.sign({ sub: 'u_a', role: 'player' }, process.env.JWT_SECRET);
  const tokB = jwt.sign({ sub: 'u_b', role: 'player' }, process.env.JWT_SECRET);

  const sockA = ioClient(url, { auth: { token: tokA }, transports: ['websocket'] });
  const sockB = ioClient(url, { auth: { token: tokB }, transports: ['websocket'] });

  try {
    await Promise.all([
      new Promise((res) => sockA.on('connect', res)),
      new Promise((res) => sockB.on('connect', res)),
    ]);

    const matchStartA = new Promise((res) => sockA.once('match:start', res));
    const matchStartB = new Promise((res) => sockB.once('match:start', res));
    const inviteRecvB = new Promise((res) =>
      sockB.once('quickmatch:inviteReceived', res),
    );

    const invAck = await new Promise((res) =>
      sockA.emit(
        'quickmatch:invite',
        {
          actionId: 'act_inv_1',
          opponentIds: ['u_b'],
          players: 2,
          tier: 'free',
          rulesetId: 'classic@1',
        },
        res,
      ),
    );
    assert.equal(invAck.ok, true);

    const received = await inviteRecvB;
    assert.equal(received.hostProfileImageUrl, '/uploads/avatars/u_a.png');

    const respAck = await new Promise((res) =>
      sockB.emit(
        'quickmatch:respond',
        {
          actionId: 'act_resp_1',
          inviteId: received.inviteId,
          accept: true,
        },
        res,
      ),
    );
    assert.equal(respAck.ok, true);

    const [startA, startB] = await Promise.all([matchStartA, matchStartB]);

    for (const startEvt of [startA, startB]) {
      const pA = startEvt.players.find((p) => p.userId === 'u_a');
      const pB = startEvt.players.find((p) => p.userId === 'u_b');
      assert.equal(pA.profileImageUrl, '/uploads/avatars/u_a.png');
      assert.equal(pA.level, 4);
      assert.equal(pA.coins, 2500);
      assert.equal(pB.profileImageUrl, '/uploads/avatars/u_b.png');
      assert.equal(pB.level, 7);
      assert.equal(pB.coins, 4800);
    }
  } finally {
    sockA.disconnect();
    sockB.disconnect();
    await gateway.close();
    await new Promise((res) => server.close(res));
  }
});
