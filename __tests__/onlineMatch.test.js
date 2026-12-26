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

test('Server-authoritative 2P match: start, roll, move, rejection guards, idempotency, resync, and forfeit', async () => {
  const users = makeUsers(['u1', 'u2', 'outsider']);
  const diceSeq = [6, 4, 3];
  let diceIdx = 0;
  const persistedEvents = [];

  const { gateway, connectUser, cleanup } = await startTestGateway(users, {
    rollDice: () => diceSeq[diceIdx++] ?? 1,
    persistEvent: (entry) => {
      persistedEvents.push(entry);
    },
  });

  try {
    const s1 = await connectUser('u1');
    const s2 = await connectUser('u2');
    const sOut = await connectUser('outsider');

    const start1P = waitForEvent(s1, 'match:start');
    const start2P = waitForEvent(s2, 'match:start');

    await emitWithAck(s1, 'queue:join', {
      players: 2,
      tier: 'free',
      rulesetId: 'classic@1',
      actionId: 'qm-1',
    });
    await emitWithAck(s2, 'queue:join', {
      players: 2,
      tier: 'free',
      rulesetId: 'classic@1',
      actionId: 'qm-2',
    });

    const start1 = await start1P;
    const start2 = await start2P;
    assert.equal(start1.matchId, start2.matchId);
    assert.equal(start1.color, 'red');
    assert.equal(start2.color, 'yellow');
    const { matchId } = start1;
    let currentTurnId = start1.turnId;

    // Non-member rejected
    const outsiderRoll = await emitWithAck(sOut, 'match:roll', {
      matchId,
      turnId: currentTurnId,
      actionId: 'out-roll',
    });
    assert.equal(outsiderRoll.ok, false);
    assert.equal(outsiderRoll.code, 'NOT_IN_MATCH');

    // Out-of-turn player rejected
    const wrongTurnRoll = await emitWithAck(s2, 'match:roll', {
      matchId,
      turnId: currentTurnId,
      actionId: 'wrong-turn',
    });
    assert.equal(wrongTurnRoll.ok, false);
    assert.equal(wrongTurnRoll.code, 'NOT_YOUR_TURN');

    // Forged client dice field rejected by schema validation
    const forgedRoll = await emitWithAck(s1, 'match:roll', {
      matchId,
      turnId: currentTurnId,
      actionId: 'forged',
      dice: 6,
    });
    assert.equal(forgedRoll.ok, false);
    assert.equal(forgedRoll.code, 'INVALID_PAYLOAD');

    // Valid roll by u1 -> server returns 6
    const rolledP = waitForEvent(s2, 'match:diceRolled');
    const rollRes = await emitWithAck(s1, 'match:roll', {
      matchId,
      turnId: currentTurnId,
      actionId: 'roll-1',
    });
    assert.equal(rollRes.ok, true);
    assert.equal(rollRes.value, 6);
    assert.deepEqual(rollRes.legalMoves, [0, 1, 2, 3]);
    const rolledEvt = await rolledP;
    assert.equal(rolledEvt.value, 6);

    // Duplicate actionId rejected without re-rolling
    const dupRoll = await emitWithAck(s1, 'match:roll', {
      matchId,
      turnId: rollRes.turnId,
      actionId: 'roll-1',
    });
    assert.equal(dupRoll.ok, false);
    assert.equal(dupRoll.code, 'DUPLICATE_ACTION');

    // Stale turnId rejected
    const staleMove = await emitWithAck(s1, 'match:move', {
      matchId,
      turnId: currentTurnId,
      tokenIndex: 0,
      actionId: 'move-stale',
    });
    assert.equal(staleMove.ok, false);
    assert.equal(staleMove.code, 'STALE_TURN');

    currentTurnId = rollRes.turnId;

    // Valid move token 0 out of yard -> progress 1, extra turn kept for red
    const movedP = waitForEvent(s2, 'match:tokenMoved');
    const moveRes = await emitWithAck(s1, 'match:move', {
      matchId,
      turnId: currentTurnId,
      tokenIndex: 0,
      actionId: 'move-1',
    });
    assert.equal(moveRes.ok, true);
    assert.equal(moveRes.state.tokens.red[0], 1);
    assert.equal(moveRes.state.activeColors[moveRes.state.turnIdx], 'red');
    await movedP;
    currentTurnId = moveRes.turnId;

    // Next roll = 4 -> only token 0 can move; illegal token 1 rejected
    const roll2 = await emitWithAck(s1, 'match:roll', {
      matchId,
      turnId: currentTurnId,
      actionId: 'roll-2',
    });
    assert.equal(roll2.ok, true);
    assert.equal(roll2.value, 4);
    assert.deepEqual(roll2.legalMoves, [0]);
    currentTurnId = roll2.turnId;

    const illegalMove = await emitWithAck(s1, 'match:move', {
      matchId,
      turnId: currentTurnId,
      tokenIndex: 1,
      actionId: 'move-illegal',
    });
    assert.equal(illegalMove.ok, false);
    assert.equal(illegalMove.code, 'ILLEGAL_MOVE');

    // Move token 0 to 5 -> turn passes to yellow (u2)
    const move2 = await emitWithAck(s1, 'match:move', {
      matchId,
      turnId: currentTurnId,
      tokenIndex: 0,
      actionId: 'move-2',
    });
    assert.equal(move2.ok, true);
    assert.equal(move2.state.tokens.red[0], 5);
    assert.equal(move2.state.activeColors[move2.state.turnIdx], 'yellow');

    // Resync returns full authoritative state
    const resyncRes = await emitWithAck(s2, 'match:resync', {
      matchId,
      lastSeq: 0,
    });
    assert.equal(resyncRes.ok, true);
    assert.equal(resyncRes.state.tokens.red[0], 5);

    // Concurrent rolls by u2 -> only one succeeds or second rejected
    const [cr1, cr2] = await Promise.all([
      emitWithAck(s2, 'match:roll', {
        matchId,
        turnId: move2.turnId,
        actionId: 'c-roll-1',
      }),
      emitWithAck(s2, 'match:roll', {
        matchId,
        turnId: move2.turnId,
        actionId: 'c-roll-2',
      }),
    ]);
    assert.equal([cr1, cr2].filter((r) => r.ok).length, 1);
    assert.equal([cr1, cr2].filter((r) => !r.ok).length, 1);

    // Verify append-only events recorded
    const events = gateway.onlineMatch.getMatchEvents(matchId);
    assert.equal(events.length >= 5, true);
    assert.equal(persistedEvents.length, events.length);

    // u1 forfeits -> u2 wins match:finished
    const finishedP = waitForEvent(s2, 'match:finished');
    const leaveRes = await emitWithAck(s1, 'match:leave', {
      matchId,
      actionId: 'leave-1',
    });
    assert.equal(leaveRes.ok, true);
    const finishedEvt = await finishedP;
    assert.equal(finishedEvt.ranking[0].userId, 'u2');
    assert.deepEqual(finishedEvt.rewards, []);

    // After explicit leave, user is no longer active and reconnect does NOT emit match:active
    assert.equal(gateway.onlineMatch.getActiveMatchForUser('u1'), null);
    assert.equal(gateway.onlineMatch.hasUserLeftMatch('u1', matchId), true);
    let sawActiveAfterLeave = false;
    s1.disconnect();
    const s1Re = await connectUser('u1');
    s1Re.on('match:active', () => {
      sawActiveAfterLeave = true;
    });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(sawActiveAfterLeave, false);
  } finally {
    await cleanup();
  }
});

test('Server-authoritative match completion on final token finish', async () => {
  const users = makeUsers(['p1', 'p2']);
  const { gateway, connectUser, cleanup } = await startTestGateway(users, {
    rollDice: () => 2,
  });

  try {
    const s1 = await connectUser('p1');
    const s2 = await connectUser('p2');

    const start1P = waitForEvent(s1, 'match:start');
    await emitWithAck(s1, 'queue:join', {
      players: 2,
      tier: 'free',
      rulesetId: 'classic@1',
      actionId: 'win-q1',
    });
    await emitWithAck(s2, 'queue:join', {
      players: 2,
      tier: 'free',
      rulesetId: 'classic@1',
      actionId: 'win-q2',
    });
    const start1 = await start1P;

    // Position red with 3 tokens at 57 and 1 token at 55 (2 steps from finish)
    const match = gateway.onlineMatch.getMatch(start1.matchId);
    match.state.tokens.red = [57, 57, 57, 55];

    const rollRes = await emitWithAck(s1, 'match:roll', {
      matchId: start1.matchId,
      turnId: start1.turnId,
      actionId: 'win-roll',
    });
    assert.equal(rollRes.ok, true);
    assert.equal(rollRes.value, 2);

    const finishedP = waitForEvent(s2, 'match:finished');
    const moveRes = await emitWithAck(s1, 'match:move', {
      matchId: start1.matchId,
      turnId: rollRes.turnId,
      tokenIndex: 3,
      actionId: 'win-move',
    });
    assert.equal(moveRes.ok, true);
    assert.equal(moveRes.state.phase, 'over');
    assert.deepEqual(moveRes.state.winners, ['red']);

    const finishedEvt = await finishedP;
    assert.equal(finishedEvt.ranking[0].color, 'red');
    assert.equal(finishedEvt.ranking[1].color, 'yellow');
  } finally {
    await cleanup();
  }
});

test('Server-authoritative 3P match: turn cycling across all 3 players and match completion', async () => {
  // Deterministic dice sequence: 3 (red no-move -> green), 4 (green no-move -> yellow), 5 (yellow no-move -> red)
  const diceQueue = [3, 4, 5];
  const { connectUser, gateway, cleanup } = await startTestGateway(
    makeUsers(['m3_1', 'm3_2', 'm3_3']),
    {
      rollDice: () => diceQueue.shift() ?? 1,
    },
  );

  try {
    const s1 = await connectUser('m3_1');
    const s2 = await connectUser('m3_2');
    const s3 = await connectUser('m3_3');

    const start1P = waitForEvent(s1, 'match:start');
    const start2P = waitForEvent(s2, 'match:start');
    const start3P = waitForEvent(s3, 'match:start');

    await emitWithAck(s1, 'queue:join', {
      players: 3,
      tier: 'free',
      rulesetId: 'classic@1',
      actionId: '3p-q1',
    });
    await emitWithAck(s2, 'queue:join', {
      players: 3,
      tier: 'free',
      rulesetId: 'classic@1',
      actionId: '3p-q2',
    });
    await emitWithAck(s3, 'queue:join', {
      players: 3,
      tier: 'free',
      rulesetId: 'classic@1',
      actionId: '3p-q3',
    });

    const [m1, m2, m3] = await Promise.all([start1P, start2P, start3P]);
    assert.equal(m1.players.length, 3);
    assert.deepEqual(m1.state.activeColors, ['red', 'green', 'yellow']);
    assert.equal(m1.state.turnIdx, 0);

    // 1. Red rolls 3 (no legal move) -> turn advances to green (idx 1)
    const r1 = await emitWithAck(s1, 'match:roll', {
      matchId: m1.matchId,
      turnId: m1.turnId,
      actionId: '3p-r1',
    });
    assert.equal(r1.ok, true);
    assert.equal(r1.value, 3);
    assert.equal(r1.state.turnIdx, 1);

    // 2. Green rolls 4 (no legal move) -> turn advances to yellow (idx 2)
    const r2 = await emitWithAck(s2, 'match:roll', {
      matchId: m2.matchId,
      turnId: r1.turnId,
      actionId: '3p-r2',
    });
    assert.equal(r2.ok, true);
    assert.equal(r2.value, 4);
    assert.equal(r2.state.turnIdx, 2);

    // 3. Yellow rolls 5 (no legal move) -> turn cycles back to red (idx 0)
    const r3 = await emitWithAck(s3, 'match:roll', {
      matchId: m3.matchId,
      turnId: r2.turnId,
      actionId: '3p-r3',
    });
    assert.equal(r3.ok, true);
    assert.equal(r3.value, 5);
    assert.equal(r3.state.turnIdx, 0);

    // Verify 3P sequential finishing: 1st finisher (red) keeps match running, 2nd finisher (green) ends match
    const match = gateway.onlineMatch.getMatch(m1.matchId);
    match.state.tokens.red = [57, 57, 57, 55];
    match.state.tokens.green = [57, 57, 57, 55];
    diceQueue.push(2, 2);

    const rollWinRed = await emitWithAck(s1, 'match:roll', {
      matchId: m1.matchId,
      turnId: r3.turnId,
      actionId: '3p-win-roll-red',
    });
    assert.equal(rollWinRed.ok, true);

    const moveWinRed = await emitWithAck(s1, 'match:move', {
      matchId: m1.matchId,
      turnId: rollWinRed.turnId,
      tokenIndex: 3,
      actionId: '3p-win-move-red',
    });
    assert.equal(moveWinRed.ok, true);
    assert.deepEqual(moveWinRed.state.winners, ['red']);
    assert.equal(moveWinRed.state.phase, 'roll');
    assert.equal(moveWinRed.state.turnIdx, 1); // green's turn

    const rollWinGreen = await emitWithAck(s2, 'match:roll', {
      matchId: m1.matchId,
      turnId: moveWinRed.turnId,
      actionId: '3p-win-roll-green',
    });
    assert.equal(rollWinGreen.ok, true);

    const finishedP = waitForEvent(s3, 'match:finished');
    const moveWinGreen = await emitWithAck(s2, 'match:move', {
      matchId: m1.matchId,
      turnId: rollWinGreen.turnId,
      tokenIndex: 3,
      actionId: '3p-win-move-green',
    });
    assert.equal(moveWinGreen.ok, true);
    assert.equal(moveWinGreen.state.phase, 'over');
    assert.deepEqual(moveWinGreen.state.winners, ['red', 'green']);

    const finishedEvt = await finishedP;
    assert.equal(finishedEvt.ranking.length, 3);
    assert.deepEqual(
      finishedEvt.ranking.map((r) => r.color),
      ['red', 'green', 'yellow'],
    );
  } finally {
    await cleanup();
  }
});
