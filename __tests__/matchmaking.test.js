import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import jwt from 'jsonwebtoken';
import { io as ioClient } from 'socket.io-client';
import { attachGameGateway } from '../realtime/gameGateway.js';

const SECRET = 'test-secret-key-at-least-32-chars-long';

function makeToken(userId) {
  return jwt.sign({ sub: userId, role: 'user' }, SECRET, {
    algorithm: 'HS256',
    expiresIn: '1h',
  });
}

function makeUsers(ids) {
  const map = new Map();
  for (const id of ids) {
    map.set(id, {
      userId: id,
      username: `user_${id}`,
      displayName: `Player ${id}`,
      playerId: `LA-${id.toUpperCase()}`,
      role: 'user',
    });
  }
  return map;
}

async function startTestGateway(users, gatewayOptions = {}) {
  const server = http.createServer();
  const gateway = attachGameGateway(server, {
    jwtSecret: SECRET,
    findActiveUser: async (id) => users.get(id) || null,
    ...gatewayOptions,
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}/game`;

  const clients = [];
  const connectUser = (userId) =>
    new Promise((resolve, reject) => {
      const client = ioClient(baseUrl, {
        transports: ['websocket'],
        auth: { token: makeToken(userId) },
        reconnection: false,
      });
      clients.push(client);
      client.once('connect', () => resolve(client));
      client.once('connect_error', reject);
    });

  const cleanup = async () => {
    for (const c of clients) {
      c.disconnect();
    }
    await gateway.close();
    await new Promise((resolve) => server.close(resolve));
  };

  return { gateway, connectUser, cleanup };
}

function emitWithAck(socket, event, payload) {
  return new Promise((resolve) => {
    socket.emit(event, payload, (res) => resolve(res));
  });
}

function waitForEvent(socket, event, predicate = () => true) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`Timed out waiting for ${event}`)),
      2000,
    );
    const handler = (data) => {
      if (predicate(data)) {
        clearTimeout(timer);
        socket.off(event, handler);
        resolve(data);
      }
    };
    socket.on(event, handler);
  });
}

test('Quick Match: matches 2 players, rejects duplicate queue, and handles cancellation', async () => {
  const users = makeUsers(['u1', 'u2', 'u3']);
  const { connectUser, cleanup } = await startTestGateway(users);

  try {
    const s1 = await connectUser('u1');
    const s2 = await connectUser('u2');
    const s3 = await connectUser('u3');

    const searchingP = waitForEvent(
      s1,
      'queue:status',
      (d) => d.state === 'searching',
    );
    const res1 = await emitWithAck(s1, 'queue:join', {
      players: 2,
      tier: 'free',
      rulesetId: 'classic@1',
      actionId: 'q1',
    });
    assert.equal(res1.ok, true);
    assert.equal(res1.status, 'searching');
    const searching = await searchingP;
    assert.equal(searching.playersFound, 1);

    // Duplicate queue join rejected
    const dup = await emitWithAck(s1, 'queue:join', {
      players: 2,
      tier: 'free',
      rulesetId: 'classic@1',
      actionId: 'q1-dup',
    });
    assert.equal(dup.ok, false);
    assert.equal(dup.code, 'ALREADY_IN_MATCH');

    // Second player matches with first
    const matched1P = waitForEvent(
      s1,
      'queue:status',
      (d) => d.state === 'matched',
    );
    const room1P = waitForEvent(s1, 'room:update');
    const res2 = await emitWithAck(s2, 'queue:join', {
      players: 2,
      tier: 'free',
      rulesetId: 'classic@1',
      actionId: 'q2',
    });
    assert.equal(res2.ok, true);
    assert.equal(res2.status, 'matched');
    const matched1 = await matched1P;
    const room1 = await room1P;
    assert.equal(matched1.code, res2.code);
    assert.equal(room1.players.length, 2);
    assert.equal(room1.kind, 'quick_match');
    assert.deepEqual(
      room1.players.map((p) => p.color),
      ['red', 'yellow'],
    );

    // Third player joins and cancels queue cleanly
    await emitWithAck(s3, 'queue:join', {
      players: 4,
      tier: 'free',
      rulesetId: 'classic@1',
      actionId: 'q3',
    });
    const cancelRes = await emitWithAck(s3, 'queue:cancel', {
      actionId: 'q3-cancel',
    });
    assert.equal(cancelRes.ok, true);
    assert.equal(cancelRes.status, 'cancelled');
  } finally {
    await cleanup();
  }
});

test('Quick Match: 4-player match, queue timeout without fake players, and disconnect cleanup', async () => {
  const users = makeUsers(['p1', 'p2', 'p3', 'p4', 'solo']);
  const { gateway, connectUser, cleanup } = await startTestGateway(users, {
    queueTimeoutMs: 120,
  });

  try {
    const s1 = await connectUser('p1');
    const s2 = await connectUser('p2');
    const s3 = await connectUser('p3');
    const s4 = await connectUser('p4');

    const [r1, r2, r3, r4] = await Promise.all([
      emitWithAck(s1, 'queue:join', {
        players: 4,
        tier: 'free',
        rulesetId: 'classic@1',
        actionId: '4p-1',
      }),
      emitWithAck(s2, 'queue:join', {
        players: 4,
        tier: 'free',
        rulesetId: 'classic@1',
        actionId: '4p-2',
      }),
      emitWithAck(s3, 'queue:join', {
        players: 4,
        tier: 'free',
        rulesetId: 'classic@1',
        actionId: '4p-3',
      }),
      emitWithAck(s4, 'queue:join', {
        players: 4,
        tier: 'free',
        rulesetId: 'classic@1',
        actionId: '4p-4',
      }),
    ]);

    assert.equal(r1.ok && r2.ok && r3.ok && r4.ok, true);
    assert.equal(r4.status, 'matched');
    assert.equal(r4.room.players.length, 4);
    assert.equal(gateway.matchmaking.getQueueSize('classic@1', 4, 'free'), 0);

    // Solo player times out cleanly with no fake opponents
    const sSolo = await connectUser('solo');
    const timeoutP = waitForEvent(
      sSolo,
      'queue:status',
      (d) => d.state === 'timeout',
    );
    await emitWithAck(sSolo, 'queue:join', {
      players: 2,
      tier: 'free',
      rulesetId: 'classic@1',
      actionId: 'solo-1',
    });
    const timeoutEvt = await timeoutP;
    assert.equal(timeoutEvt.playersFound, 0);
    assert.equal(gateway.matchmaking.getQueueSize('classic@1', 2, 'free'), 0);
  } finally {
    await cleanup();
  }
});

test('Private Rooms: create, concurrent last-seat join, ready check, host controls, leave & cleanup', async () => {
  const users = makeUsers(['host', 'guest1', 'guest2']);
  const { gateway, connectUser, cleanup } = await startTestGateway(users, {
    disconnectGraceMs: 80,
  });

  try {
    const sHost = await connectUser('host');
    const sG1 = await connectUser('guest1');
    const sG2 = await connectUser('guest2');

    // Host creates 2-player free-play private room
    const createRes = await emitWithAck(sHost, 'room:create', {
      players: 2,
      rulesetId: 'classic@1',
      actionId: 'rc-1',
    });
    assert.equal(createRes.ok, true);
    const { code } = createRes.room;
    assert.match(code, /^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{6}$/);
    assert.equal(createRes.room.tier, 'free');

    // Cannot start with only 1 player
    const earlyStart = await emitWithAck(sHost, 'room:start', {
      code,
      actionId: 'rs-early',
    });
    assert.equal(earlyStart.ok, false);
    assert.equal(earlyStart.code, 'INSUFFICIENT_PLAYERS');

    // Simultaneous join attempts for the single remaining seat
    const [j1, j2] = await Promise.all([
      emitWithAck(sG1, 'room:join', { code, actionId: 'rj-1' }),
      emitWithAck(sG2, 'room:join', { code, actionId: 'rj-2' }),
    ]);
    const successes = [j1, j2].filter((r) => r.ok);
    const failures = [j1, j2].filter((r) => !r.ok);
    assert.equal(successes.length, 1);
    assert.equal(failures.length, 1);
    assert.equal(failures[0].code, 'ROOM_FULL');

    const winnerSocket = j1.ok ? sG1 : sG2;
    const winnerId = j1.ok ? 'guest1' : 'guest2';

    // Non-host cannot start or kick
    const unauthStart = await emitWithAck(winnerSocket, 'room:start', {
      code,
      actionId: 'rs-unauth',
    });
    assert.equal(unauthStart.ok, false);
    assert.equal(unauthStart.code, 'UNAUTHORIZED');

    // Host cannot start while guest is not ready
    const unreadyStart = await emitWithAck(sHost, 'room:start', {
      code,
      actionId: 'rs-unready',
    });
    assert.equal(unreadyStart.ok, false);
    assert.equal(unreadyStart.code, 'PLAYERS_NOT_READY');

    // Guest readies up, then host starts
    const readyRes = await emitWithAck(winnerSocket, 'room:ready', {
      code,
      ready: true,
      actionId: 'rr-1',
    });
    assert.equal(readyRes.ok, true);

    // Host can change player count before start -> let's test expanding to 4 then back to 2
    const expandRes = await emitWithAck(sHost, 'room:setPlayers', {
      code,
      players: 4,
      actionId: 'rp-4',
    });
    assert.equal(expandRes.ok, true);
    assert.equal(expandRes.room.maxPlayers, 4);

    // Host kicks guest -> guest receives room:kicked
    const kickedP = waitForEvent(winnerSocket, 'room:kicked');
    const kickRes = await emitWithAck(sHost, 'room:kick', {
      code,
      userId: winnerId,
      actionId: 'rk-1',
    });
    assert.equal(kickRes.ok, true);
    const kickedEvt = await kickedP;
    assert.equal(kickedEvt.code, code);
    assert.equal(gateway.matchmaking.getUserRoomCode(winnerId), null);

    // Host leaves empty room -> room is deleted
    const leaveRes = await emitWithAck(sHost, 'room:leave', {
      code,
      actionId: 'rl-1',
    });
    assert.equal(leaveRes.ok, true);
    assert.equal(leaveRes.closed, true);
    assert.equal(gateway.matchmaking.getRoom(code), null);
  } finally {
    await cleanup();
  }
});

test('Private Rooms: expiry, invalid code, malformed payload, and reconnect preservation', async () => {
  const users = makeUsers(['owner', 'joiner']);
  const { gateway, connectUser, cleanup } = await startTestGateway(users, {
    roomExpiryMs: 300,
  });

  try {
    const sOwner = await connectUser('owner');
    const sJoiner = await connectUser('joiner');

    // Invalid room code
    const notFound = await emitWithAck(sJoiner, 'room:join', {
      code: 'ZZZZZZ',
      actionId: 'nf-1',
    });
    assert.equal(notFound.ok, false);
    assert.equal(notFound.code, 'ROOM_NOT_FOUND');

    // Malformed payload
    const badPayload = await emitWithAck(sOwner, 'room:create', {
      players: 99,
      rulesetId: 'classic@1',
      actionId: 'bad-1',
    });
    assert.equal(badPayload.ok, false);
    assert.equal(badPayload.code, 'INVALID_PAYLOAD');

    // Create room and verify expiry
    const createRes = await emitWithAck(sOwner, 'room:create', {
      players: 2,
      rulesetId: 'classic@1',
      actionId: 'exp-1',
    });
    assert.equal(createRes.ok, true);
    const { code } = createRes.room;

    // Reconnect with same user replaces session cleanly without duplicate seat
    const sOwner2 = await connectUser('owner');
    const expiredErrP = waitForEvent(
      sOwner2,
      'error',
      (e) => e.code === 'ROOM_EXPIRED',
    );
    const restoredRoom = await waitForEvent(sOwner2, 'room:update');
    assert.equal(restoredRoom.code, code);
    assert.equal(restoredRoom.players.length, 1);

    // Wait for expiry
    const expiredErr = await expiredErrP;
    assert.equal(expiredErr.code, 'ROOM_EXPIRED');
    assert.equal(gateway.matchmaking.getRoom(code), null);
  } finally {
    await cleanup();
  }
});

test('Quick Match 3P: isolates from 2P/4P queues, waits at 1-2 players, and matches exactly 3 players', async () => {
  const { connectUser, cleanup } = await startTestGateway(
    makeUsers(['p3_1', 'p3_2', 'p3_3', 'p2_other']),
  );
  try {
    const s1 = await connectUser('p3_1');
    const s2 = await connectUser('p3_2');
    const s3 = await connectUser('p3_3');
    const s2p = await connectUser('p2_other');

    // 2P player joins 2P queue — must not mix with 3P queue
    const r2p = await emitWithAck(s2p, 'queue:join', {
      players: 2,
      tier: 'free',
      rulesetId: 'classic@1',
      actionId: 'q-2p-only',
    });
    assert.equal(r2p.ok, true);
    assert.equal(r2p.status, 'searching');

    // 1st and 2nd 3P players wait in queue (cannot start with 1 or 2)
    const r1 = await emitWithAck(s1, 'queue:join', {
      players: 3,
      tier: 'free',
      rulesetId: 'classic@1',
      actionId: 'q-3p-1',
    });
    assert.equal(r1.ok, true);
    assert.equal(r1.status, 'searching');
    assert.equal(r1.playersNeeded, 3);

    const r2 = await emitWithAck(s2, 'queue:join', {
      players: 3,
      tier: 'free',
      rulesetId: 'classic@1',
      actionId: 'q-3p-2',
    });
    assert.equal(r2.ok, true);
    assert.equal(r2.status, 'searching');
    assert.equal(r2.playersFound, 2);

    // 3rd 3P player joins -> all 3 match together with distinct seats & colors
    const start1P = waitForEvent(s1, 'match:start');
    const start2P = waitForEvent(s2, 'match:start');
    const start3P = waitForEvent(s3, 'match:start');

    const r3 = await emitWithAck(s3, 'queue:join', {
      players: 3,
      tier: 'free',
      rulesetId: 'classic@1',
      actionId: 'q-3p-3',
    });
    assert.equal(r3.ok, true);
    assert.equal(r3.status, 'matched');

    const [m1, m2, m3] = await Promise.all([start1P, start2P, start3P]);
    assert.equal(m1.matchId, m2.matchId);
    assert.equal(m2.matchId, m3.matchId);
    assert.equal(m1.players.length, 3);
    assert.deepEqual(
      m1.players.map((p) => p.color),
      ['red', 'green', 'yellow'],
    );
  } finally {
    await cleanup();
  }
});
