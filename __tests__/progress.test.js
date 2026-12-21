import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import mongoose from 'mongoose';
import authRoutes from '../routes/authRoutes.js';
import progressRoutes from '../routes/progressRoutes.js';
import {
  calculateLevelFromXp,
  claimLevelReward,
  getUserProgressSummary,
  grantMatchXp,
} from '../services/progressService.js';
import { ensureWalletForUser } from '../services/walletService.js';

const TEST_DB_URI = 'mongodb://127.0.0.1:27017/ludo_arena_phase11_test';
const SECRET = 'phase11-test-secret-key-at-least-32-chars';

let appServer;
let baseUrl;

test.before(async () => {
  process.env.JWT_SECRET = SECRET;
  await mongoose.connect(TEST_DB_URI);
  await mongoose.connection.dropDatabase();

  const app = express();
  app.use(express.json());
  app.use('/api/auth', authRoutes);
  app.use('/api/v1/progress', progressRoutes);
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

test('calculateLevelFromXp handles boundaries and multi-level jumps', () => {
  assert.equal(calculateLevelFromXp(0).level, 1);
  assert.equal(calculateLevelFromXp(99).level, 1);
  assert.equal(calculateLevelFromXp(100).level, 2);
  assert.equal(calculateLevelFromXp(250).level, 3);
  assert.equal(calculateLevelFromXp(550).level, 4);
});

test('XP grants once per matchId, ignores abandoned/duplicate, reduces private rooms, and level rewards claim once', async () => {
  const regRes = await fetch(`${baseUrl}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      username: 'xp_player_1',
      email: 'xp1@example.com',
      password: 'Password123!',
    }),
  });
  const regBody = await regRes.json();
  const userId = regBody.data.user.id;
  const token = regBody.data.accessToken;

  // Abandoned match grants 0 XP
  const ab = await grantMatchXp({
    match: { matchId: 'xp-ab-1', kind: 'quick_match' },
    ranking: [{ userId, rank: 1 }],
    reason: 'abandoned',
  });
  assert.equal(ab.length, 0);

  // Completed quick match win -> 70 XP
  const g1 = await grantMatchXp({
    match: { matchId: 'xp-m1', kind: 'quick_match' },
    ranking: [{ userId, rank: 1 }],
    reason: 'completed',
  });
  assert.equal(g1[0].xpGained, 70);
  assert.equal(g1[0].newXp, 70);
  assert.equal(g1[0].newLevel, 1);

  // Duplicate settlement ignored
  const gDup = await grantMatchXp({
    match: { matchId: 'xp-m1', kind: 'quick_match' },
    ranking: [{ userId, rank: 1 }],
    reason: 'completed',
  });
  assert.equal(gDup[0].idempotent, true);

  // Private room win -> 35 XP -> total 105 XP -> Level 2!
  const gPriv = await grantMatchXp({
    match: { matchId: 'xp-priv-1', kind: 'private' },
    ranking: [{ userId, rank: 1 }],
    reason: 'completed',
  });
  assert.equal(gPriv[0].xpGained, 35);
  assert.equal(gPriv[0].newXp, 105);
  assert.equal(gPriv[0].newLevel, 2);
  assert.equal(gPriv[0].leveledUp, true);

  // Cannot claim level 3 reward before reaching level 3
  const earlyClaim = await claimLevelReward({ userId, level: 3 });
  assert.equal(earlyClaim.ok, false);
  assert.equal(earlyClaim.code, 'LEVEL_NOT_REACHED');

  // Claim level 2 reward via REST endpoint -> +150 coins
  const claimRes = await fetch(`${baseUrl}/api/v1/progress/level-rewards/claim`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ level: 2 }),
  });
  assert.equal(claimRes.status, 200);

  // Second claim rejected
  const dupClaimRes = await fetch(
    `${baseUrl}/api/v1/progress/level-rewards/claim`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ level: 2 }),
    },
  );
  assert.equal(dupClaimRes.status, 400);

  const wallet = await ensureWalletForUser(userId);
  assert.equal(wallet.coins, 1150);

  // GET /api/v1/progress persists level & xp
  const progRes = await fetch(`${baseUrl}/api/v1/progress`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(progRes.status, 200);
  const progBody = await progRes.json();
  assert.equal(progBody.data.level, 2);
  assert.equal(progBody.data.xp, 105);
  const summary = await getUserProgressSummary(userId);
  assert.equal(summary.claimedLevelRewards.includes(2), true);
});
