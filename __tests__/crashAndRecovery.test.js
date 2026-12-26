import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import test from 'node:test';
import express from 'express';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import { io as ioClient } from 'socket.io-client';
import Match from '../models/Match.js';
import User from '../models/User.js';
import { attachGameGateway } from '../realtime/gameGateway.js';
import matchesRoutes from '../routes/matchesRoutes.js';
import { runStaleMatchJanitor } from '../services/staleMatchJanitor.js';

const MONGO_URI =
  process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/ludo_arena_partA_test';
const JWT_SECRET = 'partA_test_secret_1234567890123456';

function makeToken(uid) {
  return jwt.sign({ sub: uid, userId: uid, role: 'player', type: 'access' }, JWT_SECRET, {
    expiresIn: '1h',
  });
}

function connectSocket(baseUrl, token) {
  return new Promise((resolve, reject) => {
    const sock = ioClient(`${baseUrl}/game`, {
      auth: { token },
      transports: ['websocket'],
      forceNew: true,
    });
    sock.once('connect', () => resolve(sock));
    sock.once('connect_error', reject);
  });
}

function emitAck(sock, event, payload) {
  return new Promise((resolve) => {
    sock.emit(event, payload, (ack) => resolve(ack));
  });
}

async function runFullBotMatch({ baseUrl, gateway, rulesetId, playersCount }) {
  const bots = [];
  for (let i = 0; i < playersCount; i += 1) {
    const uid = `partA_${rulesetId}_${playersCount}_${i}`;
    const sock = await connectSocket(baseUrl, makeToken(uid));
    bots.push({ uid, sock, events: [] });
  }

  let matchId = null;
  let turnId = null;
  let activeColor = null;
  let lastSeq = 0;
  let finished = false;
  const colorByUser = new Map();

  try {
    for (const b of bots) {
      b.sock.on('match:start', (evt) => {
        matchId = evt.matchId;
        turnId = evt.turnId;
        activeColor = evt.state.activeColors[evt.state.turnIdx];
        lastSeq = Math.max(lastSeq, evt.seq);
        for (const p of evt.players) colorByUser.set(p.userId, p.color);
      });
      b.sock.on('match:diceRolled', (evt) => {
        assert.ok(evt.seq > lastSeq || evt.seq === lastSeq);
        lastSeq = Math.max(lastSeq, evt.seq);
      });
      b.sock.on('match:tokenMoved', (evt) => {
        lastSeq = Math.max(lastSeq, evt.seq);
      });
      b.sock.on('match:turnChanged', (evt) => {
        turnId = evt.turnId;
        activeColor = evt.color;
        lastSeq = Math.max(lastSeq, evt.seq);
      });
      b.sock.on('match:finished', () => {
        finished = true;
      });
    }

    for (const b of bots) {
      await emitAck(b.sock, 'queue:join', {
        players: playersCount,
        tier: 'free',
        rulesetId,
        actionId: crypto.randomUUID(),
      });
    }

    // Play with legal moves (picking highest-progress token) until over
    let latestTokens = null;
    for (const b of bots) {
      b.sock.on('match:state', (evt) => {
        if (evt.state?.tokens) latestTokens = evt.state.tokens;
      });
    }
    const maxSteps = playersCount === 4 ? 3000 : 1000;
    for (let step = 0; step < maxSteps && !finished; step += 1) {
      const activeBot = bots.find((b) => colorByUser.get(b.uid) === activeColor);
      if (!activeBot || !matchId || !turnId) {
        await new Promise((r) => setTimeout(r, 10));
        continue;
      }
      const rAck = await emitAck(activeBot.sock, 'match:roll', {
        matchId,
        turnId,
        actionId: crypto.randomUUID(),
      });
      if (rAck?.ok && rAck.state) {
        latestTokens = rAck.state.tokens;
        turnId = rAck.turnId;
        activeColor = rAck.state.activeColors[rAck.state.turnIdx];
      }
      if (rAck?.ok && rAck.legalMoves?.length > 0) {
        let chosen = rAck.legalMoves[0];
        if (latestTokens && activeColor && latestTokens[activeColor]) {
          chosen = rAck.legalMoves.reduce(
            (best, idx) =>
              (latestTokens[activeColor][idx] ?? 0) >
              (latestTokens[activeColor][best] ?? 0)
                ? idx
                : best,
            rAck.legalMoves[0],
          );
        }
        const mAck = await emitAck(activeBot.sock, 'match:move', {
          matchId,
          turnId: rAck.turnId,
          tokenIndex: chosen,
          actionId: crypto.randomUUID(),
        });
        if (mAck?.ok && mAck.state) {
          latestTokens = mAck.state.tokens;
          if (mAck.state.phase === 'over') {
            finished = true;
            break;
          }
          turnId = mAck.turnId;
          activeColor = mAck.state.activeColors[mAck.state.turnIdx];
        }
      }
    }

    assert.equal(finished, true);
    // Verify user locks released
    for (const b of bots) {
      assert.equal(gateway.onlineMatch.getUserMatchId(b.uid), null);
    }
  } finally {
    for (const b of bots) {
      b.sock.disconnect();
    }
  }
}

let server;
let baseUrl;
let gateway;

test.before(async () => {
  process.env.JWT_SECRET = JWT_SECRET;
  await mongoose.connect(MONGO_URI);
  await Promise.all([User.deleteMany({}), Match.deleteMany({})]);

  const app = express();
  app.use(express.json());
  app.locals.getActiveMatchForUser = (uid) =>
    gateway ? gateway.onlineMatch.getActiveMatchForUser(uid) : null;
  app.use('/api/v1/matches', matchesRoutes);
  server = http.createServer(app);
  gateway = attachGameGateway(server, {
    jwtSecret: JWT_SECRET,
    allowAllModes: true,
    findActiveUser: async (uid) => ({
      userId: uid,
      username: uid,
      displayName: uid,
      playerId: uid,
      role: 'player',
    }),
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  if (gateway) await gateway.close();
  if (server) {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
  }
  await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
});

test('Part A: Full-match socket bots complete 2P Quick, 2P Classic & 4P Classic without errors and release locks', async () => {
  await runFullBotMatch({ baseUrl, gateway, rulesetId: 'quick@1', playersCount: 2 });
  await runFullBotMatch({ baseUrl, gateway, rulesetId: 'classic@1', playersCount: 2 });
  await runFullBotMatch({ baseUrl, gateway, rulesetId: 'classic@1', playersCount: 4 });
});

test('Part A Chaos: ALREADY_IN_MATCH returns resume/leave info, corrupt match:leave frees lock, and janitor resolves stale match', async () => {
  const s1 = await connectSocket(baseUrl, makeToken('chaos_u1'));
  const s2 = await connectSocket(baseUrl, makeToken('chaos_u2'));

  let matchStart = null;
  s1.once('match:start', (evt) => {
    matchStart = evt;
  });

  await emitAck(s1, 'queue:join', { players: 2, tier: 'free', rulesetId: 'classic@1', actionId: 'c_q1' });
  await emitAck(s2, 'queue:join', { players: 2, tier: 'free', rulesetId: 'classic@1', actionId: 'c_q2' });
  assert.ok(matchStart);

  // Re-joining queue returns structured ALREADY_IN_MATCH with canRejoin/canLeave
  const dupJoin = await emitAck(s1, 'queue:join', { players: 2, tier: 'free', rulesetId: 'classic@1', actionId: 'c_q3' });
  assert.equal(dupJoin.ok, false);
  assert.equal(dupJoin.code, 'ALREADY_IN_MATCH');
  assert.equal(dupJoin.matchId, matchStart.matchId);
  assert.equal(dupJoin.canRejoin, true);
  assert.equal(dupJoin.canLeave, true);

  // GET /api/v1/matches/active returns active match
  const activeRes = await fetch(`${baseUrl}/api/v1/matches/active`, {
    headers: { Authorization: `Bearer ${makeToken('chaos_u1')}` },
  }).then((r) => r.json());
  assert.equal(activeRes.data.active.matchId, matchStart.matchId);

  // Reconnect emits match:active
  s1.disconnect();
  const s1Re = await connectSocket(baseUrl, makeToken('chaos_u1'));
  const activeEvt = await new Promise((resolve) => {
    s1Re.once('match:active', resolve);
  });
  assert.equal(activeEvt.matchId, matchStart.matchId);

  // Corrupt match state -> match:leave still frees user!
  const rawMatch = gateway.onlineMatch.getMatch(matchStart.matchId);
  rawMatch.state = null;
  const leaveAck = await emitAck(s1Re, 'match:leave', {
    matchId: matchStart.matchId,
    actionId: 'c_leave_corrupt',
  });
  assert.equal(leaveAck.ok, true);
  assert.equal(gateway.onlineMatch.getUserMatchId('chaos_u1'), null);

  s1Re.disconnect();
  s2.disconnect();

  // Stale match janitor test
  const j1 = await connectSocket(baseUrl, makeToken('jan_u1'));
  const j2 = await connectSocket(baseUrl, makeToken('jan_u2'));
  await emitAck(j1, 'queue:join', { players: 2, tier: 'free', rulesetId: 'classic@1', actionId: 'j_q1' });
  await emitAck(j2, 'queue:join', { players: 2, tier: 'free', rulesetId: 'classic@1', actionId: 'j_q2' });
  j1.disconnect();
  j2.disconnect();
  await new Promise((r) => setTimeout(r, 30));

  const janRes = await runStaleMatchJanitor({
    onlineMatch: gateway.onlineMatch,
    matchmaking: gateway.matchmaking,
    staleMinutes: 0,
    now: Date.now() + 1000,
  });
  assert.ok(janRes.resolvedMatches >= 1);
});
