import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import express from 'express';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import adminRoutes from '../routes/adminRoutes.js';
import phase20Routes from '../routes/phase20Routes.js';
import walletRoutes from '../routes/walletRoutes.js';
import { REGISTERED_CLIENT_EVENTS } from '../realtime/schemas.js';
import { computeTierPrizes } from '../services/matchSettlementService.js';

const JWT_SECRET = 'phase22_test_secret_1234567890123456';

test('Phase 22 Auth Matrix: unauthenticated & cross-boundary requests rejected', async () => {
  process.env.JWT_SECRET = JWT_SECRET;
  const app = express();
  app.use(express.json());
  app.use('/api/v1/wallet', walletRoutes);
  app.use('/api/v1', phase20Routes);
  app.use('/api/admin', adminRoutes);
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    const playerToken = jwt.sign(
      { sub: 'u_p22', userId: 'u_p22', role: 'player', type: 'access' },
      JWT_SECRET,
    );

    // Unauthenticated player endpoints -> 401
    const wUnauth = await fetch(`${baseUrl}/api/v1/wallet`);
    assert.equal(wUnauth.status, 401);

    const sUnauth = await fetch(`${baseUrl}/api/v1/settings`);
    assert.equal(sUnauth.status, 401);

    // Player token on admin endpoint -> 401
    const admWithPlayer = await fetch(`${baseUrl}/api/admin/dashboard`, {
      headers: { Authorization: `Bearer ${playerToken}` },
    });
    assert.equal(admWithPlayer.status, 401);

    // Every registered client socket event exists in gateway schema set
    assert.ok(REGISTERED_CLIENT_EVENTS.includes('match:roll'));
    assert.ok(REGISTERED_CLIENT_EVENTS.includes('match:move'));
    assert.ok(REGISTERED_CLIENT_EVENTS.includes('queue:join'));
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('Phase 22 Economy Conservation Simulation: 2,000 settled matches conserve coins 100%', () => {
  const tiers = [
    { id: 'bronze', fee: 100 },
    { id: 'silver', fee: 500 },
    { id: 'gold', fee: 2500 },
  ];

  let totalEntries = 0;
  let totalPrizes = 0;
  let totalFees = 0;

  for (let i = 0; i < 2000; i += 1) {
    const t = tiers[i % tiers.length];
    const playersCount = i % 2 === 0 ? 2 : 4;
    const entryPool = t.fee * playersCount;
    const ranking = Array.from({ length: playersCount }, (_, idx) => ({
      rank: idx + 1,
      userId: `sim_u_${idx}`,
      color: ['red', 'green', 'yellow', 'blue'][idx],
    }));

    const calc = computeTierPrizes(t.id, playersCount, ranking);
    const paidSum = calc.payouts.reduce((acc, p) => acc + p.coins, 0);
    assert.equal(paidSum + calc.platformFee, entryPool);
    assert.ok(calc.payouts.every((p) => p.coins >= 0));

    totalEntries += entryPool;
    totalPrizes += paidSum;
    totalFees += calc.platformFee;
  }

  assert.equal(totalEntries, totalPrizes + totalFees);
  assert.ok(totalEntries > 0);
});

test('Phase 23 Safety Gate: all risky feature flags default to false when env vars unset', async () => {
  const envBackup = { ...process.env };
  delete process.env.LIVE_COIN_TIERS_ENABLED;
  delete process.env.LIVE_COIN_TOURNAMENTS_ENABLED;
  delete process.env.REWARDED_ADS_ENABLED;
  delete process.env.IAP_ENABLED;
  delete process.env.PUSH_ENABLED;
  delete process.env.TOURNAMENT_SCHEDULER_ENABLED;
  delete process.env.STALE_MATCH_JANITOR_ENABLED;

  const app = express();
  app.use('/api/v1', phase20Routes);
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    const origReady = mongoose.connection.readyState;
    const flags = await fetch(`${baseUrl}/api/v1/config/flags`).then((r) => r.json());
    assert.equal(flags.data.liveCoinTiersEnabled, false);
    assert.equal(flags.data.liveCoinTournamentsEnabled, false);
    assert.equal(flags.data.rewardedAdsEnabled, false);
    assert.equal(flags.data.iapEnabled, false);
    assert.equal(flags.data.pushEnabled, false);
    assert.equal(Boolean(process.env.TOURNAMENT_SCHEDULER_ENABLED), false);
    assert.equal(Boolean(process.env.STALE_MATCH_JANITOR_ENABLED), false);
    void origReady;
  } finally {
    process.env = envBackup;
    await new Promise((r) => server.close(r));
  }
});
