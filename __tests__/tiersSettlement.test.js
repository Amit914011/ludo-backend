import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import mongoose from 'mongoose';
import jwt from 'jsonwebtoken';
import { io as ioClient } from 'socket.io-client';
import configRoutes from '../routes/configRoutes.js';
import { attachGameGateway } from '../realtime/gameGateway.js';
import {
  computeTierPrizes,
  settleMatchEconomy,
} from '../services/matchSettlementService.js';
import {
  debitCoins,
  ensureWalletForUser,
  reconcileWallets,
} from '../services/walletService.js';

const TEST_DB_URI = 'mongodb://127.0.0.1:27017/ludo_arena_phase10_test';
const SECRET = 'phase10-test-secret-key-at-least-32-chars';

function makeToken(userId) {
  return jwt.sign({ sub: userId, role: 'user' }, SECRET, {
    algorithm: 'HS256',
    expiresIn: '1h',
  });
}

test.before(async () => {
  process.env.JWT_SECRET = SECRET;
  await mongoose.connect(TEST_DB_URI);
  await mongoose.connection.dropDatabase();
});

test.after(async () => {
  if (mongoose.connection.readyState === 1) {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
});

test('Public GET /api/v1/config/tiers returns 2P and 4P tiers with liveCoinTiersEnabled=false by default', async () => {
  const app = express();
  app.use('/api/v1/config', configRoutes);
  const srv = http.createServer(app);
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const res = await fetch(
      `http://127.0.0.1:${srv.address().port}/api/v1/config/tiers`,
    );
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.data.liveCoinTiersEnabled, false);
    assert.equal(body.data.tiers.length, 4);
    const bronze = body.data.tiers.find((t) => t.id === 'bronze');
    assert.deepEqual(bronze.payouts2p, [180]);
    assert.deepEqual(bronze.payouts4p, [250, 110]);
  } finally {
    await new Promise((r) => srv.close(r));
  }
});

test('2P and 4P prize math, settlement idempotency, and pre-roll refund reconcile 100%', async () => {
  const u1 = new mongoose.Types.ObjectId().toString();
  const u2 = new mongoose.Types.ObjectId().toString();
  await ensureWalletForUser(u1, { isNewRegistration: true });
  await ensureWalletForUser(u2, { isNewRegistration: true });

  const calc2p = computeTierPrizes('bronze', 2, [
    { userId: u1, rank: 1, color: 'red' },
    { userId: u2, rank: 2, color: 'yellow' },
  ]);
  assert.equal(calc2p.prizePool, 200);
  assert.equal(calc2p.platformFee, 20);
  assert.equal(calc2p.payouts[0].coins, 180);
  assert.equal(calc2p.payouts[1].coins, 0);

  const calc4p = computeTierPrizes('bronze', 4, [
    { userId: u1, rank: 1, color: 'red' },
    { userId: u2, rank: 2, color: 'green' },
    { userId: 'u3', rank: 3, color: 'yellow' },
    { userId: 'u4', rank: 4, color: 'blue' },
  ]);
  assert.equal(calc4p.prizePool, 400);
  assert.equal(calc4p.platformFee, 40);
  assert.equal(calc4p.payouts[0].coins, 250);
  assert.equal(calc4p.payouts[1].coins, 110);

  // Idempotent prize settlement (run twice -> credited once)
  const fakeMatch = {
    matchId: 'm-settle-1',
    kind: 'quick_match',
    tier: 'bronze',
    players: [
      { userId: u1, color: 'red' },
      { userId: u2, color: 'yellow' },
    ],
  };
  await settleMatchEconomy({
    match: fakeMatch,
    ranking: [
      { userId: u1, rank: 1, color: 'red' },
      { userId: u2, rank: 2, color: 'yellow' },
    ],
    reason: 'completed',
    hasRolledOnce: true,
  });
  await settleMatchEconomy({
    match: fakeMatch,
    ranking: [
      { userId: u1, rank: 1, color: 'red' },
      { userId: u2, rank: 2, color: 'yellow' },
    ],
    reason: 'completed',
    hasRolledOnce: true,
  });

  const w1 = await ensureWalletForUser(u1);
  assert.equal(w1.coins, 1180);

  // Pre-roll abandon refunds entry fee once
  const refundMatch = {
    matchId: 'm-refund-1',
    kind: 'quick_match',
    tier: 'bronze',
    players: [
      { userId: u1, color: 'red' },
      { userId: u2, color: 'yellow' },
    ],
  };
  await settleMatchEconomy({
    match: refundMatch,
    ranking: [],
    reason: 'abandoned',
    hasRolledOnce: false,
  });
  const w2After = await ensureWalletForUser(u2);
  assert.equal(w2After.coins, 1100);

  const report = await reconcileWallets();
  assert.equal(report.reconciled, true);
});

test('Paid queue: reserve at join, release on cancel, commit at match start, and INSUFFICIENT_COINS guard', async () => {
  const p1 = new mongoose.Types.ObjectId().toString();
  const p2 = new mongoose.Types.ObjectId().toString();
  const poor = new mongoose.Types.ObjectId().toString();
  await ensureWalletForUser(p1, { isNewRegistration: true });
  await ensureWalletForUser(p2, { isNewRegistration: true });
  await ensureWalletForUser(poor, { isNewRegistration: true });
  await debitCoins({
    userId: poor,
    amount: 950,
    idempotencyKey: `drain-${poor}`,
  });

  const users = new Map([
    [p1, { userId: p1, username: 'p1', displayName: 'P1', role: 'player' }],
    [p2, { userId: p2, username: 'p2', displayName: 'P2', role: 'player' }],
    [poor, { userId: poor, username: 'poor', displayName: 'Poor', role: 'player' }],
  ]);

  const srv = http.createServer();
  const gw = attachGameGateway(srv, {
    jwtSecret: SECRET,
    liveCoinTiersEnabled: true,
    findActiveUser: async (id) => users.get(id) || null,
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${srv.address().port}/game`;

  const connect = (uid) =>
    new Promise((res, rej) => {
      const s = ioClient(url, {
        transports: ['websocket'],
        auth: { token: makeToken(uid) },
        reconnection: false,
      });
      s.once('connect', () => res(s));
      s.once('connect_error', rej);
    });
  const emitAck = (s, ev, pl) => new Promise((r) => s.emit(ev, pl, r));

  try {
    const s1 = await connect(p1);
    const s2 = await connect(p2);
    const sPoor = await connect(poor);

    // Poor user rejected with INSUFFICIENT_COINS
    const poorRes = await emitAck(sPoor, 'queue:join', {
      players: 2,
      tier: 'bronze',
      rulesetId: 'classic@1',
      actionId: 'poor-q1',
    });
    assert.equal(poorRes.ok, false);
    assert.equal(poorRes.code, 'INSUFFICIENT_COINS');

    // p1 reserves 100 then cancels -> released back to 1000
    const q1 = await emitAck(s1, 'queue:join', {
      players: 2,
      tier: 'bronze',
      rulesetId: 'classic@1',
      actionId: 'p1-q1',
    });
    assert.equal(q1.ok, true);
    let w1 = await ensureWalletForUser(p1);
    assert.equal(w1.coins, 900);
    assert.equal(w1.reservedCoins, 100);

    await emitAck(s1, 'queue:cancel', { actionId: 'p1-c1' });
    await new Promise((r) => setTimeout(r, 100));
    w1 = await ensureWalletForUser(p1);
    assert.equal(w1.coins, 1000);
    assert.equal(w1.reservedCoins, 0);

    // p1 + p2 match -> both committed (900 coins, 0 reserved)
    await emitAck(s1, 'queue:join', {
      players: 2,
      tier: 'bronze',
      rulesetId: 'classic@1',
      actionId: 'p1-q2',
    });
    const q2 = await emitAck(s2, 'queue:join', {
      players: 2,
      tier: 'bronze',
      rulesetId: 'classic@1',
      actionId: 'p2-q2',
    });
    assert.equal(q2.ok, true);
    assert.equal(q2.status, 'matched');
    await new Promise((r) => setTimeout(r, 150));

    w1 = await ensureWalletForUser(p1);
    const w2 = await ensureWalletForUser(p2);
    assert.equal(w1.coins, 900);
    assert.equal(w1.reservedCoins, 0);
    assert.equal(w2.coins, 900);
    assert.equal(w2.reservedCoins, 0);

    s1.disconnect();
    s2.disconnect();
    sPoor.disconnect();
  } finally {
    await gw.close();
    await new Promise((r) => srv.close(r));
  }
});
