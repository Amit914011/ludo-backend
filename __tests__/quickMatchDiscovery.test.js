import assert from 'node:assert/strict';
import http from 'node:http';
import { afterEach, beforeEach, describe, test } from 'node:test';
import jwt from 'jsonwebtoken';
import { io as ioClient } from 'socket.io-client';
import { attachGameGateway } from '../realtime/gameGateway.js';

const SECRET = 'test-quickmatch-secret-123456';

const USERS = {
  u1: { userId: 'u1', username: 'alice', displayName: 'Alice', playerId: 'LA-1', avatar: 'default', role: 'player' },
  u2: { userId: 'u2', username: 'bob', displayName: 'Bob', playerId: 'LA-2', avatar: 'royal', role: 'player' },
  u3: { userId: 'u3', username: 'carol', displayName: 'Carol', playerId: 'LA-3', avatar: 'gold', role: 'player' },
  u4: { userId: 'u4', username: 'dave', displayName: 'Dave', playerId: 'LA-4', avatar: 'champion', role: 'player' },
  u5: { userId: 'u5', username: 'eve', displayName: 'Eve', playerId: 'LA-5', avatar: 'default', role: 'player' },
};

const sign = (sub) => jwt.sign({ sub }, SECRET, { algorithm: 'HS256' });

const emitAck = (socket, event, payload) =>
  new Promise((resolve) => {
    socket.emit(event, payload, (res) => resolve(res));
  });

const connectUser = (port, userId) =>
  new Promise((resolve, reject) => {
    const s = ioClient(`http://127.0.0.1:${port}/game`, {
      auth: { token: sign(userId) },
      transports: ['websocket'],
      forceNew: true,
    });
    s.on('connect', () => resolve(s));
    s.on('connect_error', reject);
  });

describe('Quick Match Player Discovery & Manual Selection (Socket.IO)', () => {
  let server;
  let gateway;
  let port;
  const openSockets = [];

  beforeEach(async () => {
    server = http.createServer();
    gateway = attachGameGateway(server, {
      jwtSecret: SECRET,
      allowAllModes: true,
      quickInviteTimeoutMs: 250,
      findActiveUser: async (uid) => USERS[uid] || null,
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    port = server.address().port;
  });

  afterEach(async () => {
    while (openSockets.length > 0) {
      const s = openSockets.pop();
      s.disconnect();
    }
    await gateway.close();
    await new Promise((r) => server.close(r));
  });

  const connect = async (uid) => {
    const s = await connectUser(port, uid);
    openSockets.push(s);
    return s;
  };

  test('presence:list excludes self and offline users, and deduplicates multiple sockets per user', async () => {
    const s1 = await connect('u1');
    const s2a = await connect('u2');
    const s2b = await connect('u2');
    await new Promise((r) => setTimeout(r, 40));

    const listRes = await emitAck(s1, 'presence:list', {});
    assert.equal(listRes.ok, true);
    assert.deepEqual(
      listRes.players.map((p) => p.userId),
      ['u2'],
    );
    assert.equal(listRes.players[0].availability, 'available');
    assert.equal(s2a.connected, false);
    assert.equal(s2b.connected, true);
  });

  test('enforces exact opponent counts, rejects self, duplicates, offline, and busy players', async () => {
    const s1 = await connect('u1');
    const s2 = await connect('u2');

    const under = await emitAck(s1, 'quickmatch:invite', {
      opponentIds: ['u2'],
      players: 4,
      tier: 'free',
      rulesetId: 'classic@1',
      actionId: 'a1',
    });
    assert.equal(under.ok, false);

    const over = await emitAck(s1, 'quickmatch:invite', {
      opponentIds: ['u2', 'u3'],
      players: 2,
      tier: 'free',
      rulesetId: 'classic@1',
      actionId: 'a2',
    });
    assert.equal(over.ok, false);

    const self = await emitAck(s1, 'quickmatch:invite', {
      opponentIds: ['u1'],
      players: 2,
      tier: 'free',
      rulesetId: 'classic@1',
      actionId: 'a3',
    });
    assert.equal(self.ok, false);
    assert.equal(self.code, 'SELF_INVITE');

    const dup = await emitAck(s1, 'quickmatch:invite', {
      opponentIds: ['u2', 'u2'],
      players: 3,
      tier: 'free',
      rulesetId: 'classic@1',
      actionId: 'a4',
    });
    assert.equal(dup.ok, false);

    const off = await emitAck(s1, 'quickmatch:invite', {
      opponentIds: ['u5'],
      players: 2,
      tier: 'free',
      rulesetId: 'classic@1',
      actionId: 'a5',
    });
    assert.equal(off.ok, false);
    assert.equal(off.code, 'PLAYER_OFFLINE');
    assert.equal(s2.connected, true);
  });

  test('3P match starts only after ALL selected opponents accept; concurrent invite & duplicate actionId rejected', async () => {
    const s1 = await connect('u1');
    const s2 = await connect('u2');
    const s3 = await connect('u3');

    const invRes = await emitAck(s1, 'quickmatch:invite', {
      opponentIds: ['u2', 'u3'],
      players: 3,
      tier: 'free',
      rulesetId: 'classic@1',
      actionId: 'inv-3p',
    });
    assert.equal(invRes.ok, true);
    const inviteId = invRes.invite.inviteId;

    const busyRes = await emitAck(s3, 'quickmatch:invite', {
      opponentIds: ['u2'],
      players: 2,
      tier: 'free',
      rulesetId: 'classic@1',
      actionId: 'inv-conflict',
    });
    assert.equal(busyRes.ok, false);

    const dupAct = await emitAck(s1, 'quickmatch:invite', {
      opponentIds: ['u2'],
      players: 2,
      tier: 'free',
      rulesetId: 'classic@1',
      actionId: 'inv-3p',
    });
    assert.equal(dupAct.ok, false);
    assert.equal(dupAct.code, 'DUPLICATE_ACTION');

    const matchStartP = new Promise((resolve) => {
      s1.once('match:start', resolve);
    });
    let startedEarly = false;
    s1.once('match:start', () => {
      startedEarly = true;
    });

    const acc2 = await emitAck(s2, 'quickmatch:respond', {
      inviteId,
      accept: true,
      actionId: 'acc-2',
    });
    assert.equal(acc2.ok, true);
    assert.equal(acc2.invite.state, 'pending');
    assert.equal(startedEarly, false);

    const acc3 = await emitAck(s3, 'quickmatch:respond', {
      inviteId,
      accept: true,
      actionId: 'acc-3',
    });
    assert.equal(acc3.ok, true);
    assert.ok(acc3.matchId);

    const started = await matchStartP;
    assert.deepEqual(
      started.players.map((p) => p.userId),
      ['u1', 'u2', 'u3'],
    );
  });

  test('rejected, expired, and disconnected invitations do not start a match', async () => {
    const s1 = await connect('u1');
    const s2 = await connect('u2');

    const inv1 = await emitAck(s1, 'quickmatch:invite', {
      opponentIds: ['u2'],
      players: 2,
      tier: 'free',
      rulesetId: 'classic@1',
      actionId: 'rej-1',
    });
    assert.equal(inv1.ok, true);
    const rej = await emitAck(s2, 'quickmatch:respond', {
      inviteId: inv1.invite.inviteId,
      accept: false,
      actionId: 'rej-resp',
    });
    assert.equal(rej.ok, true);
    assert.equal(rej.invite.state, 'rejected');

    const expiredEvt = new Promise((resolve) => {
      s1.once('quickmatch:inviteUpdated', (p) => {
        if (p.state === 'expired') resolve(p);
      });
    });
    const inv2 = await emitAck(s1, 'quickmatch:invite', {
      opponentIds: ['u2'],
      players: 2,
      tier: 'free',
      rulesetId: 'classic@1',
      actionId: 'exp-1',
    });
    assert.equal(inv2.ok, true);
    const expPayload = await expiredEvt;
    assert.equal(expPayload.state, 'expired');

    const discEvt = new Promise((resolve) => {
      s1.once('quickmatch:inviteUpdated', (p) => {
        if (p.state === 'disconnected') resolve(p);
      });
    });
    const inv3 = await emitAck(s1, 'quickmatch:invite', {
      opponentIds: ['u2'],
      players: 2,
      tier: 'free',
      rulesetId: 'classic@1',
      actionId: 'disc-1',
    });
    assert.equal(inv3.ok, true);
    s2.disconnect();
    const discPayload = await discEvt;
    assert.equal(discPayload.state, 'disconnected');
  });

  test('idempotent invite/accept, quickmatch:pending restore, and clean match:leave -> new match', async () => {
    const s1 = await connect('u1');
    const s2 = await connect('u2');
    const s3 = await connect('u3');

    // Duplicate logical quickmatch:invite (different actionId) returns same pending inviteId
    const invA = await emitAck(s1, 'quickmatch:invite', {
      opponentIds: ['u2', 'u3'],
      players: 3,
      tier: 'free',
      rulesetId: 'classic@1',
      actionId: 'idem-inv-1',
    });
    const invB = await emitAck(s1, 'quickmatch:invite', {
      opponentIds: ['u2', 'u3'],
      players: 3,
      tier: 'free',
      rulesetId: 'classic@1',
      actionId: 'idem-inv-2',
    });
    assert.equal(invA.ok, true);
    assert.equal(invB.ok, true);
    assert.equal(invB.invite.inviteId, invA.invite.inviteId);

    // u2 accepts twice -> idempotent, does not start match or fail
    const acc1 = await emitAck(s2, 'quickmatch:respond', {
      inviteId: invA.invite.inviteId,
      accept: true,
      actionId: 'idem-acc-1',
    });
    const acc2 = await emitAck(s2, 'quickmatch:respond', {
      inviteId: invA.invite.inviteId,
      accept: true,
      actionId: 'idem-acc-2',
    });
    assert.equal(acc1.ok, true);
    assert.equal(acc2.ok, true);
    assert.equal(acc2.invite.state, 'pending');

    // quickmatch:pending restores pending invite
    const pend = await emitAck(s2, 'quickmatch:pending', {});
    assert.equal(pend.ok, true);
    assert.equal(pend.invite.inviteId, invA.invite.inviteId);

    // u3 accepts -> match starts
    const acc3 = await emitAck(s3, 'quickmatch:respond', {
      inviteId: invA.invite.inviteId,
      accept: true,
      actionId: 'idem-acc-3',
    });
    assert.equal(acc3.ok, true);
    assert.ok(acc3.matchId);

    // u2 exits match -> u2 has no active match, u1 & u3 remain active, u2 can invite u4 to a new match
    const leaveRes = await emitAck(s2, 'match:leave', {
      matchId: acc3.matchId,
      actionId: 'leave-u2',
    });
    assert.equal(leaveRes.ok, true);
    assert.equal(gateway.onlineMatch.getActiveMatchForUser('u2'), null);
    assert.ok(gateway.onlineMatch.getActiveMatchForUser('u1'));

    const s4 = await connect('u4');
    const newInv = await emitAck(s2, 'quickmatch:invite', {
      opponentIds: ['u4'],
      players: 2,
      tier: 'free',
      rulesetId: 'classic@1',
      actionId: 'new-after-exit',
    });
    assert.equal(newInv.ok, true);
    assert.notEqual(newInv.invite.inviteId, invA.invite.inviteId);
    assert.equal(s4.connected, true);
  });
});
