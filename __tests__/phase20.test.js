import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import express from 'express';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import AnalyticsEvent from '../models/AnalyticsEvent.js';
import ClientError from '../models/ClientError.js';
import DeletionRequest from '../models/DeletionRequest.js';
import DeviceToken from '../models/DeviceToken.js';
import Friendship from '../models/Friendship.js';
import LedgerEntry from '../models/LedgerEntry.js';
import Report from '../models/Report.js';
import User from '../models/User.js';
import UserSettings from '../models/UserSettings.js';
import Wallet from '../models/Wallet.js';
import phase20Routes from '../routes/phase20Routes.js';
import {
  FcmPushProvider,
  LogPushProvider,
  sendPushToUser,
} from '../services/pushService.js';
import {
  cancelAccountDeletion,
  executeDueAccountDeletions,
  requestAccountDeletion,
} from '../services/settingsDeletionService.js';
import { creditCoins, ensureWalletForUser } from '../services/walletService.js';
import { redactValue } from '../utils/logger.js';

const MONGO_URI =
  process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/ludo_arena_phase20_test';
const JWT_SECRET = 'phase20_test_secret_1234567890123456';

let server;
let baseUrl;
let userA;
let tokenA;

test.before(async () => {
  process.env.JWT_SECRET = JWT_SECRET;
  await mongoose.connect(MONGO_URI);
  await Promise.all([
    User.deleteMany({}),
    Wallet.deleteMany({}),
    LedgerEntry.deleteMany({}),
    DeviceToken.deleteMany({}),
    UserSettings.deleteMany({}),
    DeletionRequest.deleteMany({}),
    AnalyticsEvent.deleteMany({}),
    ClientError.deleteMany({}),
    Friendship.deleteMany({}),
    Report.deleteMany({}),
  ]);

  userA = await User.create({
    username: 'p20_user',
    displayName: 'Phase 20 User',
    email: 'p20_user@example.com',
    passwordHash: 'pw_hash',
    playerId: 'LA200001',
  });
  await ensureWalletForUser(userA._id.toString());
  await creditCoins({
    userId: userA._id.toString(),
    amount: 500,
    reason: 'welcome_bonus',
    idempotencyKey: 'p20-welcome-1',
  });

  tokenA = jwt.sign(
    {
      sub: userA._id.toString(),
      userId: userA._id.toString(),
      role: 'player',
      type: 'access',
    },
    JWT_SECRET,
  );

  const app = express();
  app.use(express.json());
  app.use('/api/v1', phase20Routes);
  server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  if (server) await new Promise((r) => server.close(r));
  await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
});

test('Phase 20: Redacting logger, flags defaults, push preferences & pruning, analytics whitelist, and account deletion anonymization keeping ledger intact', async () => {
  const uid = userA._id.toString();

  // 1. Redacting logger removes sensitive keys
  const redacted = redactValue({
    authorization: 'Bearer abc',
    email: 'user@example.com',
    password: 'secret',
    nested: { token: 'jwt-123', safe: 'ok' },
  });
  assert.equal(redacted.authorization, '[REDACTED]');
  assert.equal(redacted.email, '[REDACTED]');
  assert.equal(redacted.password, '[REDACTED]');
  assert.equal(redacted.nested.token, '[REDACTED]');
  assert.equal(redacted.nested.safe, 'ok');

  // 2. Flags default false
  const flagsRes = await fetch(`${baseUrl}/api/v1/config/flags`).then((r) => r.json());
  assert.equal(flagsRes.data.maintenanceMode, false);
  assert.equal(flagsRes.data.liveCoinTiersEnabled, false);
  assert.equal(flagsRes.data.liveCoinTournamentsEnabled, false);
  assert.equal(flagsRes.data.pushEnabled, false);

  // 3. FcmPushProvider fails quietly when unconfigured
  const fcm = new FcmPushProvider();
  const quiet = await fcm.send({ token: 'tok', category: 'match_found', title: 'Hi', body: 'Go' });
  assert.equal(quiet.ok, false);
  assert.equal(quiet.skipped, true);

  // 4. Register device + respect notification preference + prune invalid tokens
  await fetch(`${baseUrl}/api/v1/devices/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenA}` },
    body: JSON.stringify({ token: 'dev_tok_1', platform: 'android' }),
  });

  await fetch(`${baseUrl}/api/v1/settings`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenA}` },
    body: JSON.stringify({ language: 'hi', notifications: { friend_invite: false } }),
  });

  const logProv = new LogPushProvider();
  const optedOut = await sendPushToUser({
    userId: uid,
    category: 'friend_invite',
    title: 'Invite',
    body: 'Play',
    provider: logProv,
  });
  assert.equal(optedOut.skipped, true);
  assert.equal(logProv.sentLog.length, 0);

  // Invalid token pruning
  const pruningProvider = {
    send: async () => ({ ok: false, code: 'INVALID_TOKEN' }),
  };
  const pruneRes = await sendPushToUser({
    userId: uid,
    category: 'match_found',
    title: 'Ready',
    body: 'Start',
    provider: pruningProvider,
  });
  assert.equal(pruneRes.pruned, 1);
  assert.equal(await DeviceToken.countDocuments({ userId: uid }), 0);

  // 5. Analytics whitelist rejection vs valid batch
  const badAna = await fetch(`${baseUrl}/api/v1/analytics/events`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenA}` },
    body: JSON.stringify({ events: [{ eventName: 'hack_event' }] }),
  });
  assert.equal(badAna.status, 400);

  const okAna = await fetch(`${baseUrl}/api/v1/analytics/events`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenA}` },
    body: JSON.stringify({ events: [{ eventName: 'app_open' }, { eventName: 'queue_join' }] }),
  });
  assert.equal(okAna.status, 202);

  // 6. Account deletion cooling-off + cancel + due anonymization keeping ledger intact
  await requestAccountDeletion(uid, 7);
  const cancelled = await cancelAccountDeletion(uid);
  assert.equal(cancelled.status, 'cancelled');

  // Re-request with 0 days so it's due immediately
  await requestAccountDeletion(uid, 0);
  const exec = await executeDueAccountDeletions(new Date(Date.now() + 1000));
  assert.equal(exec.processed, 1);

  const anonUser = await User.findById(uid).lean();
  assert.equal(anonUser.displayName, 'Deleted Player');
  assert.equal(anonUser.accountStatus, 'deleted');

  // Financial ledger remains intact
  const ledgerCount = await LedgerEntry.countDocuments({ userId: uid });
  assert.ok(ledgerCount >= 1);
});
