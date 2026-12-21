import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import mongoose from 'mongoose';
import authRoutes from '../routes/authRoutes.js';
import walletRoutes from '../routes/walletRoutes.js';
import User from '../models/User.js';
import Wallet from '../models/Wallet.js';
import LedgerEntry from '../models/LedgerEntry.js';
import {
  commitReservation,
  creditCoins,
  debitCoins,
  ensureWalletForUser,
  flushPendingOps,
  reconcileWallets,
  recoverOrphanedReservations,
  releaseReservation,
  reserveCoins,
} from '../services/walletService.js';

const TEST_DB_URI = 'mongodb://127.0.0.1:27017/ludo_arena_wallet_test';
const TEST_SECRET = 'wallet-test-secret-key-at-least-32-chars';

let appServer;
let baseUrl;

test.before(async () => {
  process.env.JWT_SECRET = TEST_SECRET;
  process.env.WELCOME_BONUS_COINS = '1000';
  await mongoose.connect(TEST_DB_URI);
  await mongoose.connection.dropDatabase();

  const app = express();
  app.use(express.json());
  app.use('/api/auth', authRoutes);
  app.use('/api/v1/wallet', walletRoutes);

  appServer = http.createServer(app);
  await new Promise((resolve) => appServer.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${appServer.address().port}`;
});

test.after(async () => {
  if (appServer) {
    await new Promise((resolve) => appServer.close(resolve));
  }
  if (mongoose.connection.readyState === 1) {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
});

async function registerTestUser(suffix) {
  const res = await fetch(`${baseUrl}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      username: `wuser_${suffix}`,
      email: `wuser_${suffix}@example.com`,
      password: 'Password123!',
      displayName: `Wallet User ${suffix}`,
    }),
  });
  const body = await res.json();
  assert.equal(res.status, 201);
  return {
    userId: body.data.user.id,
    token: body.data.accessToken,
  };
}

test('New user welcome bonus, existing-user opening balance, and duplicate init preservation', async () => {
  const { userId } = await registerTestUser('welcome1');
  const w1 = await ensureWalletForUser(userId, { isNewRegistration: false });
  assert.equal(w1.coins, 1000);

  const entries = await LedgerEntry.find({ userId }).lean();
  assert.equal(entries.length, 1);
  assert.equal(entries[0].reason, 'welcome_bonus');
  assert.equal(entries[0].amount, 1000);

  // Pre-existing user with custom balance 750 and no Wallet doc yet
  const legacyUser = await User.create({
    username: 'legacy_750',
    email: 'legacy_750@example.com',
    passwordHash: 'hashed_pw_placeholder',
    wallet: { coins: 750, gems: 5 },
  });
  const legacyWallet = await ensureWalletForUser(legacyUser._id, {
    isNewRegistration: false,
  });
  assert.equal(legacyWallet.coins, 750);
  assert.equal(legacyWallet.gems, 5);

  // Duplicate init never grants duplicate welcome bonus
  const legacyWallet2 = await ensureWalletForUser(legacyUser._id, {
    isNewRegistration: true,
  });
  assert.equal(legacyWallet2.coins, 750);
});

test('Concurrent debits never overdraw and duplicate idempotencyKey retries apply once', async () => {
  const { userId } = await registerTestUser('conc1');

  // 10 parallel debits of 200 against 1000 balance -> exactly 5 succeed
  const results = await Promise.all(
    Array.from({ length: 10 }, (_, idx) =>
      debitCoins({
        userId,
        amount: 200,
        reason: 'spend',
        idempotencyKey: `conc-debit-${userId}-${idx}`,
      }),
    ),
  );

  const successes = results.filter((r) => r.ok);
  const failures = results.filter((r) => !r.ok);
  assert.equal(successes.length, 5);
  assert.equal(failures.length, 5);
  assert.equal(
    failures.every((f) => f.code === 'INSUFFICIENT_COINS'),
    true,
  );

  const wAfter = await ensureWalletForUser(userId);
  assert.equal(wAfter.coins, 0);

  // Parallel duplicate credit with identical idempotencyKey -> applied once
  const [c1, c2, c3] = await Promise.all([
    creditCoins({
      userId,
      amount: 300,
      reason: 'earn',
      idempotencyKey: `dup-credit-${userId}`,
    }),
    creditCoins({
      userId,
      amount: 300,
      reason: 'earn',
      idempotencyKey: `dup-credit-${userId}`,
    }),
    creditCoins({
      userId,
      amount: 300,
      reason: 'earn',
      idempotencyKey: `dup-credit-${userId}`,
    }),
  ]);
  assert.equal(c1.ok && c2.ok && c3.ok, true);
  const wFinal = await ensureWalletForUser(userId);
  assert.equal(wFinal.coins, 300);

  // Reject negative/zero amounts
  const negDebit = await debitCoins({
    userId,
    amount: -50,
    idempotencyKey: 'neg-1',
  });
  assert.equal(negDebit.ok, false);
  assert.equal(negDebit.code, 'INVALID_AMOUNT');
});

test('Reserve, commit, release, and orphaned reservation recovery', async () => {
  const { userId } = await registerTestUser('res1');

  // Reserve 250 -> coins 750, reserved 250
  const r1 = await reserveCoins({
    userId,
    reservationId: 'q-res-1',
    amount: 250,
    idempotencyKey: `res:${userId}:q-res-1`,
  });
  assert.equal(r1.ok, true);
  assert.equal(r1.wallet.coins, 750);
  assert.equal(r1.wallet.reservedCoins, 250);

  // Commit reservation -> coins 750, reserved 0
  const cm1 = await commitReservation({
    userId,
    reservationId: 'q-res-1',
    idempotencyKey: `commit:${userId}:q-res-1`,
  });
  assert.equal(cm1.ok, true);
  assert.equal(cm1.wallet.coins, 750);
  assert.equal(cm1.wallet.reservedCoins, 0);

  // Repeated commit is idempotent; release after commit is rejected
  const cmDup = await commitReservation({
    userId,
    reservationId: 'q-res-1',
    idempotencyKey: `commit:${userId}:q-res-1-again`,
  });
  assert.equal(cmDup.ok, true);
  assert.equal(cmDup.idempotent, true);

  const relAfterCommit = await releaseReservation({
    userId,
    reservationId: 'q-res-1',
    idempotencyKey: `rel-after-commit`,
  });
  assert.equal(relAfterCommit.ok, false);
  assert.equal(relAfterCommit.code, 'RESERVATION_ALREADY_COMMITTED');

  // Reserve 100 then release -> coins 750, reserved 0
  await reserveCoins({
    userId,
    reservationId: 'q-res-2',
    amount: 100,
    idempotencyKey: `res:${userId}:q-res-2`,
  });
  const rel2 = await releaseReservation({
    userId,
    reservationId: 'q-res-2',
    idempotencyKey: `rel:${userId}:q-res-2`,
  });
  assert.equal(rel2.ok, true);
  assert.equal(rel2.wallet.coins, 750);
  assert.equal(rel2.wallet.reservedCoins, 0);

  // Orphaned reservation recovery
  await reserveCoins({
    userId,
    reservationId: 'q-orphan',
    amount: 150,
    idempotencyKey: `res:${userId}:q-orphan`,
  });
  await Wallet.updateOne(
    { userId, 'reservations.reservationId': 'q-orphan' },
    {
      $set: {
        'reservations.$.createdAt': new Date(Date.now() - 60_000),
      },
    },
  );
  const recovered = await recoverOrphanedReservations({ maxAgeMs: 10_000 });
  assert.equal(
    recovered.some((x) => x.reservationId === 'q-orphan'),
    true,
  );
  const wAfterOrphan = await ensureWalletForUser(userId);
  assert.equal(wAfterOrphan.coins, 750);
  assert.equal(wAfterOrphan.reservedCoins, 0);
});

test('Crash recovery between wallet update, ledger insert, and outbox pull + 100% reconciliation', async () => {
  const { userId } = await registerTestUser('crash1');

  // 1. Crash after Wallet write, before LedgerEntry insert
  await assert.rejects(
    creditCoins({
      userId,
      amount: 500,
      reason: 'earn',
      idempotencyKey: `crash-op-1-${userId}`,
      injectCrashAfterWalletWrite: true,
    }),
    /INJECTED_CRASH_BEFORE_LEDGER_FLUSH/,
  );

  // Wallet already reflects 1500 with 1 pendingOp; reconciliation flags the temporary pending outbox
  const wMid = await Wallet.findOne({ userId }).lean();
  assert.equal(wMid.coins, 1500);
  assert.equal(wMid.pendingOps.length, 1);

  // 2. Crash after LedgerEntry insert, before pendingOps pull
  await assert.rejects(
    flushPendingOps(userId, { injectCrashAfterLedgerBeforePull: true }),
    /INJECTED_CRASH_BEFORE_OUTBOX_PULL/,
  );

  // 3. Final flush recovers without duplicating LedgerEntry
  const wRecovered = await flushPendingOps(userId);
  assert.equal(wRecovered.coins, 1500);
  assert.equal(wRecovered.pendingOps.length, 0);

  const report = await reconcileWallets();
  assert.equal(report.reconciled, true);
  assert.equal(report.discrepancyCount, 0);
});

test('REST API endpoints: auth, pagination, and direct balance mutation rejection', async () => {
  const { userId, token } = await registerTestUser('api1');
  await creditCoins({
    userId,
    amount: 100,
    reason: 'earn',
    idempotencyKey: `api-c1-${userId}`,
  });
  await debitCoins({
    userId,
    amount: 40,
    reason: 'spend',
    idempotencyKey: `api-d1-${userId}`,
  });

  // Unauthenticated rejected
  const unauthRes = await fetch(`${baseUrl}/api/v1/wallet`);
  assert.equal(unauthRes.status, 401);

  // Direct balance mutation rejected
  const mutateRes = await fetch(`${baseUrl}/api/v1/wallet`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ coins: 999999 }),
  });
  assert.equal(mutateRes.status, 403);

  // GET /api/v1/wallet
  const walletRes = await fetch(`${baseUrl}/api/v1/wallet`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(walletRes.status, 200);
  const walletBody = await walletRes.json();
  assert.equal(walletBody.data.coins, 1060);

  // Paginated GET /api/v1/wallet/ledger
  const page1Res = await fetch(`${baseUrl}/api/v1/wallet/ledger?limit=2`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(page1Res.status, 200);
  const page1 = await page1Res.json();
  assert.equal(page1.data.items.length, 2);
  assert.equal(page1.data.hasMore, true);
  assert.ok(page1.data.nextCursor);

  const page2Res = await fetch(
    `${baseUrl}/api/v1/wallet/ledger?limit=2&cursor=${page1.data.nextCursor}`,
    { headers: { Authorization: `Bearer ${token}` } },
  );
  const page2 = await page2Res.json();
  assert.equal(page2.data.items.length, 1);
  assert.equal(page2.data.hasMore, false);
  assert.equal(page2.data.items[0].reason, 'welcome_bonus');
});
