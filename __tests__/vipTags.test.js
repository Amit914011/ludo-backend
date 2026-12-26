import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import express from 'express';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import LedgerEntry from '../models/LedgerEntry.js';
import Progress from '../models/Progress.js';
import User from '../models/User.js';
import UserTag from '../models/UserTag.js';
import VipGrant from '../models/VipGrant.js';
import VipPerkClaim from '../models/VipPerkClaim.js';
import Wallet from '../models/Wallet.js';
import vipRoutes from '../routes/vipRoutes.js';
import {
  claimVipPerk,
  equipUserTag,
  getVipAndTagsSummary,
  grantTagToUser,
  grantVipPoints,
} from '../services/vipService.js';
import { ensureWalletForUser } from '../services/walletService.js';

const MONGO_URI =
  process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/ludo_arena_phase18_test';
const JWT_SECRET = 'phase18_test_secret_1234567890123456';

let userA;
let tokenA;
let server;
let baseUrl;

test.before(async () => {
  process.env.JWT_SECRET = JWT_SECRET;
  await mongoose.connect(MONGO_URI);
  await Promise.all([
    User.deleteMany({}),
    Wallet.deleteMany({}),
    LedgerEntry.deleteMany({}),
    Progress.deleteMany({}),
    VipGrant.deleteMany({}),
    VipPerkClaim.deleteMany({}),
    UserTag.deleteMany({}),
  ]);
  await Promise.all([
    VipGrant.init(),
    VipPerkClaim.init(),
    UserTag.init(),
  ]);

  userA = await User.create({
    username: 'p18_vip_user',
    displayName: 'VIP Tester',
    email: 'p18_vip@example.com',
    passwordHash: 'pw_hash',
    playerId: 'LA180001',
  });
  await ensureWalletForUser(userA._id.toString());

  tokenA = jwt.sign(
    {
      sub: userA._id.toString(),
      userId: userA._id.toString(),
      username: userA.username,
      role: 'player',
      type: 'access',
    },
    JWT_SECRET,
    { expiresIn: '1h' },
  );

  const app = express();
  app.use(express.json());
  app.use('/api/v1', vipRoutes);
  server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  if (server) await new Promise((r) => server.close(r));
  await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
});

test('Phase 18: VIP points idempotency, multi-tier jump, perk claim once per period, tag ownership & admin-only moderation tags', async () => {
  const uid = userA._id.toString();

  // Duplicate sourceKey grant is idempotent
  const g1 = await grantVipPoints({
    userId: uid,
    sourceKey: 'match:m1:played',
    points: 200,
    reason: 'match_played',
  });
  assert.equal(g1.ok, true);
  assert.equal(g1.vipTier, 1);

  const g1Dup = await grantVipPoints({
    userId: uid,
    sourceKey: 'match:m1:played',
    points: 200,
    reason: 'match_played',
  });
  assert.equal(g1Dup.idempotent, true);
  assert.equal(g1Dup.vipPoints, 200);

  // Multi-tier jump: +2300 => 2500 => VIP 3
  const g2 = await grantVipPoints({
    userId: uid,
    sourceKey: 'tourney:t1:play',
    points: 2300,
    reason: 'tournament',
  });
  assert.equal(g2.vipPoints, 2500);
  assert.equal(g2.vipTier, 3);

  // Claim VIP 1 perk once, second claim in same period rejected
  const c1 = await claimVipPerk({
    userId: uid,
    perkId: 'perk_vip1_daily',
    periodKeyOverride: 'd-2026-12-21',
  });
  assert.equal(c1.ok, true);
  assert.equal(c1.coinsGranted, 50);

  const c1Dup = await claimVipPerk({
    userId: uid,
    perkId: 'perk_vip1_daily',
    periodKeyOverride: 'd-2026-12-21',
  });
  assert.equal(c1Dup.ok, false);
  assert.equal(c1Dup.code, 'PERK_ALREADY_CLAIMED');

  // Cannot claim VIP 5 perk at VIP 3
  const cHigh = await claimVipPerk({
    userId: uid,
    perkId: 'perk_vip5_royal',
  });
  assert.equal(cHigh.ok, false);
  assert.equal(cHigh.code, 'VIP_TIER_TOO_LOW');

  // Non-admin cannot grant moderation-only tag
  const modDenied = await grantTagToUser({
    userId: uid,
    tagId: 'tag_verified',
    isAdmin: false,
  });
  assert.equal(modDenied.ok, false);
  assert.equal(modDenied.code, 'ADMIN_ONLY_TAG');

  // Cannot equip unowned tag
  const unownedEquip = await equipUserTag({
    userId: uid,
    tagId: 'tag_champion',
    equipped: true,
  });
  assert.equal(unownedEquip.ok, false);
  assert.equal(unownedEquip.code, 'TAG_NOT_OWNED');

  // Grant & equip title + badge
  await grantTagToUser({ userId: uid, tagId: 'tag_champion', isAdmin: false });
  await grantTagToUser({ userId: uid, tagId: 'tag_lucky_six', isAdmin: false });
  await equipUserTag({ userId: uid, tagId: 'tag_champion', equipped: true });
  await equipUserTag({ userId: uid, tagId: 'tag_lucky_six', equipped: true });

  const summary = await getVipAndTagsSummary(uid);
  assert.equal(summary.equippedTitle, 'Champion');
  assert.deepEqual(summary.equippedBadges, ['Lucky Six']);

  // REST GET /api/v1/vip returns real summary
  const res = await fetch(`${baseUrl}/api/v1/vip`, {
    headers: { Authorization: `Bearer ${tokenA}` },
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.data.vipTier, 3);
  assert.equal(body.data.equippedTitle, 'Champion');
});
