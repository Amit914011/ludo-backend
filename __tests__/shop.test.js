import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import mongoose from 'mongoose';
import authRoutes from '../routes/authRoutes.js';
import shopRoutes from '../routes/shopRoutes.js';
import inventoryRoutes from '../routes/inventoryRoutes.js';
import {
  equipShopItem,
  getEquippedCosmeticsForUser,
  purchaseShopItem,
} from '../services/shopService.js';
import { creditGems, ensureWalletForUser } from '../services/walletService.js';

const TEST_DB_URI = 'mongodb://127.0.0.1:27017/ludo_arena_phase13_test';
const SECRET = 'phase13-test-secret-key-at-least-32-chars';

let appServer;
let baseUrl;

test.before(async () => {
  process.env.JWT_SECRET = SECRET;
  await mongoose.connect(TEST_DB_URI);
  await mongoose.connection.dropDatabase();

  const app = express();
  app.use(express.json());
  app.use('/api/auth', authRoutes);
  app.use('/api/v1/shop', shopRoutes);
  app.use('/api/v1/inventory', inventoryRoutes);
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

test('Shop purchase idempotency, insufficient gems, unowned equip rejection, equip state, and disabled IAP', async () => {
  const regRes = await fetch(`${baseUrl}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      username: 'shop_user_1',
      email: 'shop1@example.com',
      password: 'Password123!',
    }),
  });
  const regBody = await regRes.json();
  const uid = regBody.data.user.id;
  const token = regBody.data.accessToken;

  // Unowned equip rejected
  const unownedEquip = await equipShopItem({
    userId: uid,
    itemId: 'dice_royal_gold',
  });
  assert.equal(unownedEquip.ok, false);
  assert.equal(unownedEquip.code, 'NOT_OWNED');

  // Insufficient gems rejected
  const poorBuy = await purchaseShopItem({
    userId: uid,
    itemId: 'dice_royal_gold',
    idempotencyKey: `buy-poor-${uid}`,
  });
  assert.equal(poorBuy.ok, false);
  assert.equal(poorBuy.code, 'INSUFFICIENT_GEMS');

  // Grant 20 gems, then run concurrent purchases of same 15-gem item
  await creditGems({ userId: uid, amount: 20, idempotencyKey: `g-${uid}` });
  const [b1, b2] = await Promise.all([
    purchaseShopItem({
      userId: uid,
      itemId: 'dice_royal_gold',
      idempotencyKey: `buy-gold-${uid}`,
    }),
    purchaseShopItem({
      userId: uid,
      itemId: 'dice_royal_gold',
      idempotencyKey: `buy-gold-${uid}`,
    }),
  ]);
  assert.equal(b1.ok && b2.ok, true);
  const w = await ensureWalletForUser(uid);
  assert.equal(w.gems, 5);

  // Equip owned item
  const eq = await equipShopItem({ userId: uid, itemId: 'dice_royal_gold' });
  assert.equal(eq.ok, true);
  const equipped = await getEquippedCosmeticsForUser(uid);
  assert.equal(equipped.dice_skin, 'dice_royal_gold');

  // Disabled IAP endpoint returns 403 IAP_DISABLED
  const iapRes = await fetch(`${baseUrl}/api/v1/shop/iap/verify`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ receipt: 'fake' }),
  });
  assert.equal(iapRes.status, 403);
});
