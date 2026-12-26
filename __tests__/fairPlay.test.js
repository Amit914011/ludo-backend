import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import express from 'express';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import Dispute from '../models/Dispute.js';
import FairPlayFlag from '../models/FairPlayFlag.js';
import LedgerEntry from '../models/LedgerEntry.js';
import Match from '../models/Match.js';
import QueueCooldown from '../models/QueueCooldown.js';
import RewardHold from '../models/RewardHold.js';
import User from '../models/User.js';
import Wallet from '../models/Wallet.js';
import fairPlayRoutes from '../routes/fairPlayRoutes.js';
import { analyzeRollDistribution } from '../scripts/rngAudit.js';
import {
  checkClientVersion,
  createRewardHoldIfFlagged,
  getQueueCooldown,
  hashDeviceId,
  recordFairPlaySignals,
  recordLeaveOrAfk,
  releaseRewardHold,
} from '../services/fairPlayService.js';
import { ensureWalletForUser, reconcileWallets } from '../services/walletService.js';

const MONGO_URI =
  process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/ludo_arena_phase21_test';
const JWT_SECRET = 'phase21_test_secret_1234567890123456';

let server;
let baseUrl;
let u1;
let u2;
let tok1;

test.before(async () => {
  process.env.JWT_SECRET = JWT_SECRET;
  await mongoose.connect(MONGO_URI);
  await Promise.all([
    User.deleteMany({}),
    Wallet.deleteMany({}),
    LedgerEntry.deleteMany({}),
    Match.deleteMany({}),
    FairPlayFlag.deleteMany({}),
    RewardHold.deleteMany({}),
    QueueCooldown.deleteMany({}),
    Dispute.deleteMany({}),
  ]);

  u1 = await User.create({
    username: 'p21_u1',
    displayName: 'P21 U1',
    email: 'p21_u1@example.com',
    passwordHash: 'pw_hash',
    playerId: 'LA210001',
  });
  u2 = await User.create({
    username: 'p21_u2',
    displayName: 'P21 U2',
    email: 'p21_u2@example.com',
    passwordHash: 'pw_hash',
    playerId: 'LA210002',
  });
  await ensureWalletForUser(u1._id.toString());
  await ensureWalletForUser(u2._id.toString());

  tok1 = jwt.sign(
    { sub: u1._id.toString(), userId: u1._id.toString(), role: 'player', type: 'access' },
    JWT_SECRET,
  );

  const app = express();
  app.use(express.json());
  app.use('/api/v1', fairPlayRoutes);
  server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  if (server) await new Promise((r) => server.close(r));
  await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
});

test('Phase 21: Same-device HIGH flag, same-IP LOW flag, reward hold & release idempotency, cooldown, version gate, appeal & RNG audit', async () => {
  const id1 = u1._id.toString();
  const id2 = u2._id.toString();
  const sharedHash = hashDeviceId('device-abc-123');

  // 1. Same device + same IP -> HIGH + LOW flags, never auto-bans
  const flags = await recordFairPlaySignals({
    matchId: 'fp_m1',
    players: [
      { userId: id1, deviceHash: sharedHash, ip: '10.0.0.1' },
      { userId: id2, deviceHash: sharedHash, ip: '10.0.0.1' },
    ],
  });
  assert.ok(flags.some((f) => f.ruleId === 'SAME_DEVICE_MATCH' && f.severity === 'HIGH'));
  assert.ok(flags.some((f) => f.ruleId === 'SAME_IP_MATCH' && f.severity === 'LOW'));

  const userAfterFlag = await User.findById(id1).lean();
  assert.equal(userAfterFlag.accountStatus, 'active'); // Never auto-bans

  // 2. RewardHold created instead of instant credit, then released once via compensating ledger credit
  const held = await createRewardHoldIfFlagged({
    matchId: 'fp_m1',
    userId: id1,
    currency: 'coins',
    amount: 180,
  });
  assert.equal(held.held, true);
  assert.equal(held.hold.status, 'PENDING_REVIEW');

  const rel1 = await releaseRewardHold({
    holdId: held.hold.holdId,
    actorEmail: 'admin@ludo.test',
    reason: 'Verified legitimate brothers on shared tablet',
  });
  assert.equal(rel1.ok, true);
  assert.equal(rel1.hold.status, 'RELEASED');

  const rel2 = await releaseRewardHold({
    holdId: held.hold.holdId,
    actorEmail: 'admin@ludo.test',
    reason: 'Duplicate release retry',
  });
  assert.equal(rel2.idempotent, true);

  const recon = await reconcileWallets();
  assert.equal(recon.reconciled, true);

  // 3. Cooldown after 3 leaves in 30 min
  assert.equal(await getQueueCooldown(id1), null);
  await recordLeaveOrAfk(id1);
  await recordLeaveOrAfk(id1);
  await recordLeaveOrAfk(id1);
  assert.ok(await getQueueCooldown(id1));

  // 4. Version gate (off by default, enforces when set)
  assert.equal(checkClientVersion('1.0.0', null).ok, true);
  assert.equal(checkClientVersion('1.0.0', '1.2.0').ok, false);
  assert.equal(checkClientVersion('1.2.0', '1.2.0').ok, true);

  // 5. Appeal submission & wallet holds REST
  const appRes = await fetch(`${baseUrl}/api/v1/appeals`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok1}` },
    body: JSON.stringify({ matchId: 'fp_m1', reason: 'My brother played on same tablet' }),
  });
  assert.equal(appRes.status, 201);

  const holdsRes = await fetch(`${baseUrl}/api/v1/wallet/holds`, {
    headers: { Authorization: `Bearer ${tok1}` },
  }).then((r) => r.json());
  assert.equal(holdsRes.data.holds.length, 1);

  // 6. RNG Audit: uniform passes, biased flags anomaly
  const uniform = Array.from({ length: 120 }, (_, i) => (i % 6) + 1);
  assert.equal(analyzeRollDistribution(uniform).anomaly, false);
  const biased = Array.from({ length: 120 }, () => 6);
  assert.equal(analyzeRollDistribution(biased).anomaly, true);
});
