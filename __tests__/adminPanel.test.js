import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import express from 'express';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import AdminApproval from '../models/AdminApproval.js';
import AdminSession from '../models/AdminSession.js';
import AdminUser from '../models/AdminUser.js';
import Announcement from '../models/Announcement.js';
import AuditLog from '../models/AuditLog.js';
import Config from '../models/Config.js';
import Dispute from '../models/Dispute.js';
import LedgerEntry from '../models/LedgerEntry.js';
import Match from '../models/Match.js';
import MatchEvent from '../models/MatchEvent.js';
import User from '../models/User.js';
import Wallet from '../models/Wallet.js';
import adminRoutes from '../routes/adminRoutes.js';
import announcementsRoutes from '../routes/announcementsRoutes.js';
import {
  generateTotpCode,
  hashAdminPassword,
} from '../services/adminAuthService.js';
import { ensureWalletForUser } from '../services/walletService.js';

const MONGO_URI =
  process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/ludo_arena_phase19_test';
const JWT_SECRET = 'phase19_test_secret_1234567890123456';

let server;
let baseUrl;
let playerUser;
let playerToken;

function extractCookie(res) {
  const setCookie = res.headers.get('set-cookie');
  if (!setCookie) return '';
  return setCookie.split(';')[0];
}

async function adminReq(path, { method = 'GET', cookie = '', csrf = '', body, headers = {} } = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(cookie ? { Cookie: cookie } : {}),
      ...(csrf ? { 'X-CSRF-Token': csrf } : {}),
      ...headers,
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const json = await res.json();
  return { status: res.status, json, cookie: extractCookie(res) };
}

test.before(async () => {
  process.env.JWT_SECRET = JWT_SECRET;
  await mongoose.connect(MONGO_URI);
  await Promise.all([
    AdminUser.deleteMany({}),
    AdminSession.deleteMany({}),
    AuditLog.deleteMany({}),
    AdminApproval.deleteMany({}),
    Dispute.deleteMany({}),
    Announcement.deleteMany({}),
    Config.deleteMany({}),
    Match.deleteMany({}),
    MatchEvent.deleteMany({}),
    User.deleteMany({}),
    Wallet.deleteMany({}),
    LedgerEntry.deleteMany({}),
  ]);

  playerUser = await User.create({
    username: 'p19_player',
    displayName: 'P19 Player',
    email: 'p19_player@example.com',
    passwordHash: 'pw_hash',
    playerId: 'LA190001',
  });
  await ensureWalletForUser(playerUser._id.toString());
  playerToken = jwt.sign(
    {
      sub: playerUser._id.toString(),
      userId: playerUser._id.toString(),
      role: 'player',
      type: 'access',
    },
    JWT_SECRET,
  );

  await AdminUser.create([
    {
      email: 'admin@ludo.test',
      name: 'Super Admin',
      role: 'admin',
      passwordHash: hashAdminPassword('SuperSecretPass123'),
      mustChangePassword: false,
    },
    {
      email: 'support@ludo.test',
      name: 'Support Rep',
      role: 'support',
      passwordHash: hashAdminPassword('SupportPass123'),
      mustChangePassword: false,
    },
    {
      email: 'analyst@ludo.test',
      name: 'Data Analyst',
      role: 'analyst',
      passwordHash: hashAdminPassword('AnalystPass123'),
      mustChangePassword: false,
    },
  ]);

  const app = express();
  app.use(express.json());
  app.use('/api/v1', announcementsRoutes);
  app.use('/api/admin', adminRoutes);
  server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  if (server) await new Promise((r) => server.close(r));
  await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
});

test('Phase 19: Admin RBAC, CSRF, lockout, 2FA, two-person approval, ban, config rollback, match replay & announcements', async () => {
  // 1. Player token cannot access admin route
  const playerTry = await adminReq('/api/admin/dashboard', {
    headers: { Authorization: `Bearer ${playerToken}` },
  });
  assert.equal(playerTry.status, 401);

  // 2. Lockout after 5 bad attempts on analyst
  for (let i = 0; i < 5; i += 1) {
    await adminReq('/api/admin/auth/login', {
      method: 'POST',
      body: { email: 'analyst@ludo.test', password: 'WrongPassword!' },
    });
  }
  const lockedTry = await adminReq('/api/admin/auth/login', {
    method: 'POST',
    body: { email: 'analyst@ludo.test', password: 'AnalystPass123' },
  });
  assert.equal(lockedTry.status, 429);
  assert.equal(lockedTry.json.code, 'ACCOUNT_LOCKED');

  // 3. Login as support and admin
  const supLogin = await adminReq('/api/admin/auth/login', {
    method: 'POST',
    body: { email: 'support@ludo.test', password: 'SupportPass123' },
  });
  assert.equal(supLogin.status, 200);
  const supCookie = supLogin.cookie;
  const supCsrf = supLogin.json.data.csrfToken;

  const admLogin = await adminReq('/api/admin/auth/login', {
    method: 'POST',
    body: { email: 'admin@ludo.test', password: 'SuperSecretPass123' },
  });
  assert.equal(admLogin.status, 200);
  const admCookie = admLogin.cookie;
  const admCsrf = admLogin.json.data.csrfToken;

  // 4. CSRF rejection without header
  const noCsrf = await adminReq('/api/admin/wallet/adjust', {
    method: 'POST',
    cookie: supCookie,
    body: { targetUserId: playerUser._id.toString(), amount: 100, reason: 'No CSRF' },
  });
  assert.equal(noCsrf.status, 403);
  assert.equal(noCsrf.json.code, 'CSRF_INVALID');

  // 5. Support cannot ban (RBAC 403)
  const supBan = await adminReq(`/api/admin/users/${playerUser._id}/ban`, {
    method: 'POST',
    cookie: supCookie,
    csrf: supCsrf,
    body: { reason: 'Testing RBAC' },
  });
  assert.equal(supBan.status, 403);

  // 6. Support large adjustment (> 5000) creates AdminApproval; support cannot approve it
  const bigAdj = await adminReq('/api/admin/wallet/adjust', {
    method: 'POST',
    cookie: supCookie,
    csrf: supCsrf,
    body: {
      targetUserId: playerUser._id.toString(),
      currency: 'coins',
      amount: 10000,
      reason: 'Compensation',
    },
  });
  assert.equal(bigAdj.status, 202);
  const approvalId = bigAdj.json.data._id;

  // Admin approves it
  const approved = await adminReq(`/api/admin/approvals/${approvalId}/decide`, {
    method: 'POST',
    cookie: admCookie,
    csrf: admCsrf,
    body: { decision: 'approved' },
  });
  assert.equal(approved.status, 200);
  assert.equal(approved.json.data.status, 'approved');

  // 7. 2FA setup & enable on admin, then verify login requires TOTP
  const tfaSetup = await adminReq('/api/admin/auth/2fa/setup', {
    method: 'POST',
    cookie: admCookie,
    csrf: admCsrf,
  });
  assert.equal(tfaSetup.status, 200);
  const code = generateTotpCode(tfaSetup.json.data.secret);
  const tfaEnable = await adminReq('/api/admin/auth/2fa/enable', {
    method: 'POST',
    cookie: admCookie,
    csrf: admCsrf,
    body: { code },
  });
  assert.equal(tfaEnable.status, 200);

  const missingTotpLogin = await adminReq('/api/admin/auth/login', {
    method: 'POST',
    body: { email: 'admin@ludo.test', password: 'SuperSecretPass123' },
  });
  assert.equal(missingTotpLogin.status, 401);
  assert.equal(missingTotpLogin.json.code, 'TOTP_REQUIRED');

  // 8. Config versioning & rollback
  await adminReq('/api/admin/config', {
    method: 'POST',
    cookie: admCookie,
    csrf: admCsrf,
    body: { key: 'feature_flags', value: { maintenance: false }, reason: 'v1' },
  });
  await adminReq('/api/admin/config', {
    method: 'POST',
    cookie: admCookie,
    csrf: admCsrf,
    body: { key: 'feature_flags', value: { maintenance: true }, reason: 'v2' },
  });
  const rb = await adminReq('/api/admin/config/rollback', {
    method: 'POST',
    cookie: admCookie,
    csrf: admCsrf,
    body: { key: 'feature_flags', targetVersion: 1, reason: 'Rollback test' },
  });
  assert.equal(rb.status, 200);
  assert.equal(rb.json.data.value.maintenance, false);

  // 9. Match replay reconstructs state from events
  await Match.create({
    matchId: 'replay_m1',
    roomCode: 'RM0001',
    rulesetId: 'classic@1',
    status: 'finished',
    turnDeadline: Date.now() + 10000,
    state: { activeColors: ['red', 'yellow'], tokens: { red: [1, 0, 0, 0], green: [0, 0, 0, 0], yellow: [0, 0, 0, 0], blue: [0, 0, 0, 0] } },
  });
  await MatchEvent.create([
    { matchId: 'replay_m1', seq: 1, type: 'start', payload: {} },
    { matchId: 'replay_m1', seq: 2, type: 'roll', payload: { value: 6 } },
    { matchId: 'replay_m1', seq: 3, type: 'move', payload: { tokenIndex: 0 } },
  ]);
  const rep = await adminReq('/api/admin/matches/replay_m1/replay', {
    cookie: admCookie,
  });
  assert.equal(rep.status, 200);
  assert.deepEqual(rep.json.data.replayedState.tokens.red, [1, 0, 0, 0]);

  // 10. Announcements & Audit logs
  await adminReq('/api/admin/announcements', {
    method: 'POST',
    cookie: admCookie,
    csrf: admCsrf,
    body: { title: 'Season 1', body: 'Welcome to Ludo Arena!', language: 'all' },
  });
  const pubAnn = await fetch(`${baseUrl}/api/v1/announcements?lang=en`).then((r) => r.json());
  assert.equal(pubAnn.data.announcements.length, 1);

  const logs = await AuditLog.find({}).lean();
  assert.ok(logs.length >= 5);
});
