import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import mongoose from 'mongoose';
import authRoutes from '../routes/authRoutes.js';
import rewardsRoutes from '../routes/rewardsRoutes.js';
import missionsRoutes from '../routes/missionsRoutes.js';
import achievementsRoutes from '../routes/achievementsRoutes.js';
import {
  claimAchievementReward,
  claimCoinRefill,
  claimDailyReward,
  claimMissionReward,
  recordVerifiedMatchForRewards,
  spinDailyWheel,
} from '../services/rewardsService.js';
import {
  creditGems,
  debitCoins,
  debitGems,
  ensureWalletForUser,
} from '../services/walletService.js';

const TEST_DB_URI = 'mongodb://127.0.0.1:27017/ludo_arena_phase12_test';
const SECRET = 'phase12-test-secret-key-at-least-32-chars';

let appServer;
let baseUrl;

test.before(async () => {
  process.env.JWT_SECRET = SECRET;
  await mongoose.connect(TEST_DB_URI);
  await mongoose.connection.dropDatabase();

  const app = express();
  app.use(express.json());
  app.use('/api/auth', authRoutes);
  app.use('/api/v1/rewards', rewardsRoutes);
  app.use('/api/v1/missions', missionsRoutes);
  app.use('/api/v1/achievements', achievementsRoutes);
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

test('Daily reward streak, double-claim rejection, and streak reset', async () => {
  const uid = new mongoose.Types.ObjectId().toString();
  await ensureWalletForUser(uid, { isNewRegistration: true });

  const day1 = new Date('2026-12-10T10:00:00.000Z');
  const c1 = await claimDailyReward(uid, day1);
  assert.equal(c1.ok, true);
  assert.equal(c1.streakDay, 1);

  // Double claim same day rejected
  const c1Dup = await claimDailyReward(uid, day1);
  assert.equal(c1Dup.ok, false);
  assert.equal(c1Dup.code, 'ALREADY_CLAIMED');

  // Next consecutive UTC day advances streak to day 2 (+150 coins, +1 gem)
  const day2 = new Date('2026-12-11T01:00:00.000Z');
  const c2 = await claimDailyReward(uid, day2);
  assert.equal(c2.ok, true);
  assert.equal(c2.streakDay, 2);
  assert.equal(c2.wallet.gems, 1);

  // Skipping day 3 resets streak back to day 1
  const day4 = new Date('2026-12-13T05:00:00.000Z');
  const c4 = await claimDailyReward(uid, day4);
  assert.equal(c4.ok, true);
  assert.equal(c4.streakDay, 1);
});

test('Daily spin limit, gem wallet isolation, refill safety net, and disabled ad gate', async () => {
  const regRes = await fetch(`${baseUrl}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      username: 'spin_user_1',
      email: 'spin1@example.com',
      password: 'Password123!',
    }),
  });
  const regBody = await regRes.json();
  const uid = regBody.data.user.id;
  const token = regBody.data.accessToken;

  // Spin once succeeds, second spin rejected
  const s1 = await spinDailyWheel(uid, new Date('2026-12-15T12:00:00.000Z'));
  assert.equal(s1.ok, true);
  assert.equal(s1.spinsRemaining, 0);

  const s2 = await spinDailyWheel(uid, new Date('2026-12-15T12:05:00.000Z'));
  assert.equal(s2.ok, false);
  assert.equal(s2.code, 'SPIN_LIMIT_REACHED');

  // Gems are separate from coins
  await creditGems({ userId: uid, amount: 20, idempotencyKey: `g-c-${uid}` });
  const gemDebit = await debitGems({
    userId: uid,
    amount: 5,
    idempotencyKey: `g-d-${uid}`,
  });
  assert.equal(gemDebit.ok, true);

  // Refill ineligible while coins >= 100
  const rFail = await claimCoinRefill(uid);
  assert.equal(rFail.ok, false);
  assert.equal(rFail.code, 'REFILL_NOT_ELIGIBLE');

  // Drain coins below 100 -> refill succeeds once
  const wBefore = await ensureWalletForUser(uid);
  await debitCoins({
    userId: uid,
    amount: wBefore.coins - 50,
    idempotencyKey: `drain-${uid}`,
  });
  const rOk = await claimCoinRefill(uid);
  assert.equal(rOk.ok, true);
  const rDup = await claimCoinRefill(uid);
  assert.equal(rDup.ok, false);

  // Rewarded ad endpoint disabled behind feature flag
  const adRes = await fetch(`${baseUrl}/api/v1/rewards/ad/claim`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ verificationToken: 'mock-tok' }),
  });
  assert.equal(adRes.status, 403);
});

test('Missions and achievements advance only from verified matches and claim once', async () => {
  const uid = new mongoose.Types.ObjectId().toString();
  await ensureWalletForUser(uid, { isNewRegistration: true });

  // Incomplete mission cannot be claimed
  const early = await claimMissionReward(uid, 'daily_win_1');
  assert.equal(early.ok, false);
  assert.equal(early.code, 'MISSION_INCOMPLETE');

  await recordVerifiedMatchForRewards({ userId: uid, isWin: true });

  const mClaim = await claimMissionReward(uid, 'daily_win_1');
  assert.equal(mClaim.ok, true);
  const mDup = await claimMissionReward(uid, 'daily_win_1');
  assert.equal(mDup.ok, false);

  const aClaim = await claimAchievementReward(uid, 'ach_first_win');
  assert.equal(aClaim.ok, true);
  const aDup = await claimAchievementReward(uid, 'ach_first_win');
  assert.equal(aDup.ok, false);
});
