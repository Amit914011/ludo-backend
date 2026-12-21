import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import mongoose from 'mongoose';
import authRoutes from '../routes/authRoutes.js';
import matchesRoutes from '../routes/matchesRoutes.js';
import leaderboardsRoutes from '../routes/leaderboardsRoutes.js';
import profileRoutes from '../routes/profileRoutes.js';
import Match from '../models/Match.js';
import User from '../models/User.js';
import { grantMatchXp } from '../services/progressService.js';
import { settleWeeklyLeaderboard } from '../services/profileLeaderboardService.js';
import { ensureWalletForUser } from '../services/walletService.js';

const TEST_DB_URI = 'mongodb://127.0.0.1:27017/ludo_arena_phase14_test';
const SECRET = 'phase14-test-secret-key-at-least-32-chars';

let appServer;
let baseUrl;

test.before(async () => {
  process.env.JWT_SECRET = SECRET;
  await mongoose.connect(TEST_DB_URI);
  await mongoose.connection.dropDatabase();

  const app = express();
  app.use(express.json());
  app.use('/api/auth', authRoutes);
  app.use('/api/v1/matches', matchesRoutes);
  app.use('/api/v1/leaderboards', leaderboardsRoutes);
  app.use('/api/v1', profileRoutes);
  appServer = http.createServer(app);
  await new Promise((r) => appServer.listen(0, '127.0.0.1', r));
  baseUrl = `http://127.0.0.1:${appServer.address().port}`;
});

test.after(async () => {
  if (appServer) {
    await new Promise((r) => appServer.close(r));
  }
  if (mongoose.connection.readyState === 1) {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
});

async function reg(name) {
  const res = await fetch(`${baseUrl}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      username: name,
      email: `${name}@example.com`,
      password: 'Password123!',
      displayName: name.toUpperCase(),
    }),
  });
  const body = await res.json();
  return { userId: body.data.user.id, playerId: body.data.user.playerId, token: body.data.accessToken };
}

test('Match history pagination, public profile privacy, leaderboard ordering, and weekly settlement idempotency', async () => {
  const u1 = await reg('lb_p1');
  const u2 = await reg('lb_p2');

  // Set u2 to private profile
  await User.updateOne({ _id: u2.userId }, { $set: { avatar: 'private_profile', countryCode: 'IN' } });

  // Create 2 settled matches + 1 abandoned match
  for (let i = 1; i <= 2; i += 1) {
    await Match.create({
      matchId: `hist-m-${i}`,
      roomCode: `RM000${i}`,
      kind: 'quick_match',
      tier: 'free',
      status: 'finished',
      turnDeadline: Date.now(),
      state: {},
      players: [
        { userId: u1.userId, displayName: 'LB_P1', seat: 0, color: 'red' },
        { userId: u2.userId, displayName: 'LB_P2', seat: 1, color: 'yellow' },
      ],
      ranking: [
        { rank: 1, userId: u1.userId, color: 'red', displayName: 'LB_P1' },
        { rank: 2, userId: u2.userId, color: 'yellow', displayName: 'LB_P2' },
      ],
      rewards: [],
    });
    await grantMatchXp({
      match: { matchId: `hist-m-${i}`, kind: 'quick_match' },
      ranking: [
        { userId: u1.userId, rank: 1 },
        { userId: u2.userId, rank: 2 },
      ],
      reason: 'completed',
    });
  }

  // Paginated history
  const h1 = await fetch(`${baseUrl}/api/v1/matches/history?limit=1`, {
    headers: { Authorization: `Bearer ${u1.token}` },
  });
  const h1Body = await h1.json();
  assert.equal(h1Body.data.items.length, 1);
  assert.equal(h1Body.data.hasMore, true);

  // Public profile privacy hides stats for u2
  const pub2 = await fetch(`${baseUrl}/api/v1/players/${u2.playerId}`, {
    headers: { Authorization: `Bearer ${u1.token}` },
  });
  const pub2Body = await pub2.json();
  assert.equal(pub2Body.data.stats, null);
  assert.equal(pub2Body.data.countryCode, null);

  // Leaderboard ordering: u1 rank 1 ahead of u2
  const lbRes = await fetch(`${baseUrl}/api/v1/leaderboards/weekly?scope=global`, {
    headers: { Authorization: `Bearer ${u1.token}` },
  });
  const lbBody = await lbRes.json();
  assert.equal(lbBody.data.entries[0].userId, u1.userId);
  assert.equal(lbBody.data.myRank.rank, 1);

  // Client score submission rejected
  const scoreRes = await fetch(`${baseUrl}/api/v1/leaderboards/weekly/score`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${u1.token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ score: 999999 }),
  });
  assert.equal(scoreRes.status, 403);

  // Weekly settlement idempotency (run twice -> paid once: +500 coins)
  await settleWeeklyLeaderboard({ periodKey: '2026-W51' });
  await settleWeeklyLeaderboard({ periodKey: '2026-W51' });
  const w1 = await ensureWalletForUser(u1.userId);
  assert.equal(w1.coins, 1500);
});
