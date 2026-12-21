import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import express from 'express';
import jwt from 'jsonwebtoken';
import { io as ioClient } from 'socket.io-client';
import {
  applyMatchMove,
  applyMatchRoll,
  createMatchState,
  rankByQuickProgress,
} from '../game/ludoRules.js';
import { getRuleset } from '../game/rulesets.js';
import { attachGameGateway } from '../realtime/gameGateway.js';
import { createOnlineMatchService } from '../realtime/onlineMatchService.js';
import configRoutes from '../routes/configRoutes.js';

const JWT_SECRET = 'phase16_test_secret_1234567890123456';

function makeToken(user) {
  return jwt.sign(
    {
      sub: user.userId,
      userId: user.userId,
      username: user.username,
      role: 'player',
      type: 'access',
    },
    JWT_SECRET,
    { expiresIn: '1h' },
  );
}

test('Phase 16 golden vectors: quick@1 uses 2 tokens, ends when first player brings both home, and ranks time-limit ties deterministically', () => {
  const rs = getRuleset('quick@1');
  assert.equal(rs.tokensPerPlayer, 2);
  assert.equal(rs.timeLimitSeconds, 480);

  let state = createMatchState(2, 'red', 'quick@1');
  assert.equal(state.tokens.red.length, 2);
  assert.equal(state.tokens.yellow.length, 2);

  // Hand-built scenario: red has token 0 at 57, token 1 at 55; yellow has token 0 at 40, token 1 at 10
  state = {
    ...state,
    tokens: {
      red: [57, 55],
      green: [0, 0],
      yellow: [40, 10],
      blue: [0, 0],
    },
    turnIdx: 0,
    phase: 'roll',
  };

  // Rolling 2 lets red token 1 finish at 57 -> first player finishes both tokens -> match immediately over!
  state = applyMatchRoll(state, 2);
  assert.deepEqual(state.validMoves, [1]);
  state = applyMatchMove(state, 1);
  assert.equal(state.phase, 'over');
  assert.deepEqual(state.winners, ['red']);

  // Time-limit ranking & tie-break verification:
  // green total = 57 + 10 = 67 (1 home)
  // blue total = 37 + 30 = 67 (0 home) -> green beats blue on more tokens home
  // yellow total = 20 + 20 = 40 (2 captures)
  // red total = 20 + 20 = 40 (0 captures) -> yellow beats red on captures
  const tieState = {
    activeColors: ['red', 'green', 'yellow', 'blue'],
    tokens: {
      red: [20, 20],
      green: [57, 10],
      yellow: [20, 20],
      blue: [37, 30],
    },
    winners: [],
    capturesByColor: { red: 0, green: 0, yellow: 2, blue: 0 },
  };
  assert.deepEqual(
    rankByQuickProgress(tieState, tieState.activeColors),
    ['green', 'blue', 'yellow', 'red'],
  );
});

test('Phase 16 golden vectors: master@1 blocks home lane entry until capture, passes turn if no legal move, and unlocks permanently after capture', () => {
  const rs = getRuleset('master@1');
  assert.equal(rs.tokensPerPlayer, 4);
  assert.equal(rs.requireCaptureToEnterHomeLane, true);

  let state = createMatchState(2, 'red', 'master@1');
  assert.equal(state.homeLaneUnlocked.red, false);
  assert.equal(state.homeLaneUnlocked.yellow, false);

  // Red token 0 at progress 51 (last outer-track cell), all other tokens in yard (0).
  // Rolling 3 would reach 54 (home lane >= 52), which is ILLEGAL without a capture -> turn passes to yellow!
  state = {
    ...state,
    tokens: {
      red: [51, 0, 0, 0],
      green: [0, 0, 0, 0],
      yellow: [0, 0, 0, 0],
      blue: [0, 0, 0, 0],
    },
    turnIdx: 0,
    phase: 'roll',
  };
  const afterBlockedRoll = applyMatchRoll(state, 3);
  assert.equal(afterBlockedRoll.phase, 'roll');
  assert.equal(afterBlockedRoll.turnIdx, 1); // passed to yellow

  // Now put red token 1 at progress 5, yellow token 0 at progress 35 (red offset 39 + 9 - 1 = 47 -> trackIndex 47 is safe! Use red p=5 + 3 = 8 => trackIndex (39+8-1)%52 = 46 unsafe! Yellow at trackIndex 46 => yellow p = (46 - 13 + 1) = 34).
  state = {
    ...state,
    tokens: {
      red: [51, 5, 0, 0],
      green: [0, 0, 0, 0],
      yellow: [34, 0, 0, 0],
      blue: [0, 0, 0, 0],
    },
    turnIdx: 0,
    phase: 'roll',
  };

  // Red rolls 3: token 0 (51->54) is blocked, token 1 (5->8) IS legal -> only [1] is valid!
  state = applyMatchRoll(state, 3);
  assert.deepEqual(state.validMoves, [1]);

  // Red moves token 1 -> lands on trackIndex 46 -> captures yellow token 0 -> unlocks Home Lane + grants extra turn!
  state = applyMatchMove(state, 1);
  assert.equal(state.homeLaneUnlocked.red, true);
  assert.equal(state.tokens.yellow[0], 0);
  assert.equal(state.turnIdx, 0);
  assert.equal(state.phase, 'roll');

  // Now red rolls 3 again: token 0 (51->54) AND token 1 (8->11) are both legal!
  state = applyMatchRoll(state, 3);
  assert.deepEqual(state.validMoves, [0, 1]);
  state = applyMatchMove(state, 0);
  assert.equal(state.tokens.red[0], 54);
});

test('Phase 16 config & gateway: modes endpoint defaults quick/master disabled, rejects invalid/disabled rulesetId', async () => {
  const app = express();
  app.use('/api/v1/config', configRoutes);
  const server = http.createServer(app);
  const users = new Map([
    ['u1', { userId: 'u1', username: 'p1', displayName: 'P1', playerId: 'LP1', role: 'player' }],
  ]);
  const gateway = attachGameGateway(server, {
    jwtSecret: JWT_SECRET,
    findActiveUser: async (id) => users.get(id) || null,
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const res = await fetch(`${baseUrl}/api/v1/config/modes`);
    assert.equal(res.status, 200);
    const body = await res.json();
    const classic = body.data.modes.find((m) => m.id === 'classic@1');
    const quick = body.data.modes.find((m) => m.id === 'quick@1');
    const master = body.data.modes.find((m) => m.id === 'master@1');
    assert.equal(classic.enabled, true);
    assert.equal(quick.enabled, false);
    assert.equal(master.enabled, false);

    const sock = ioClient(`${baseUrl}/game`, {
      auth: { token: makeToken(users.get('u1')) },
      transports: ['websocket'],
      forceNew: true,
    });
    await new Promise((resolve, reject) => {
      sock.once('connect', resolve);
      sock.once('connect_error', reject);
    });

    const invalidAck = await new Promise((resolve) =>
      sock.emit('room:create', { players: 2, rulesetId: 'bogus@9', actionId: 'm1' }, resolve),
    );
    assert.equal(invalidAck.ok, false);
    assert.equal(invalidAck.code, 'INVALID_MODE');

    const disabledAck = await new Promise((resolve) =>
      sock.emit('room:create', { players: 2, rulesetId: 'quick@1', actionId: 'm2' }, resolve),
    );
    assert.equal(disabledAck.ok, false);
    assert.equal(disabledAck.code, 'MODE_DISABLED');

    sock.disconnect();
  } finally {
    await gateway.close();
    await new Promise((r) => server.close(r));
  }
});

test('Phase 16 restart recovery: Quick mode matchDeadline persists and settles on time_limit after restore', async () => {
  let savedDoc = null;
  const store = {
    saveMatch: async (doc) => {
      savedDoc = JSON.parse(JSON.stringify(doc));
    },
    loadActiveMatches: async () => (savedDoc ? [savedDoc] : []),
  };

  const svc1 = createOnlineMatchService({
    matchStore: store,
    turnWindowMs: 5000,
    quickMatchTimeLimitMs: 120,
  });

  svc1.createMatch({
    matchId: 'quick-restart-1',
    code: 'QR0001',
    kind: 'private',
    tier: 'free',
    rulesetId: 'quick@1',
    players: [
      { userId: 'u1', username: 'p1', displayName: 'P1', seat: 0, color: 'red', connected: true },
      { userId: 'u2', username: 'p2', displayName: 'P2', seat: 1, color: 'yellow', connected: true },
    ],
  });

  assert.ok(savedDoc.matchDeadline);
  svc1.dispose();

  const svc2 = createOnlineMatchService({
    matchStore: store,
    turnWindowMs: 5000,
  });
  const restored = await svc2.restoreActiveMatches();
  assert.equal(restored, 1);

  await new Promise((r) => setTimeout(r, 180));
  const settled = svc2.getSettledRecord('quick-restart-1');
  assert.ok(settled);
  assert.equal(settled.reason, 'time_limit');
  svc2.dispose();
});
