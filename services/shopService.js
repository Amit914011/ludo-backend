import InventoryItem from '../models/InventoryItem.js';
import { DEFAULT_SHOP_CONFIG } from './configService.js';
import { debitGems, ensureWalletForUser } from './walletService.js';

export async function getShopItemsForUser(rawUserId) {
  const userId = String(rawUserId);
  const ownedDocs = await InventoryItem.find({ userId }).lean();
  const ownedById = new Map(ownedDocs.map((d) => [d.itemId, d]));

  return {
    iapEnabled:
      process.env.IAP_ENABLED === 'true' || DEFAULT_SHOP_CONFIG.iapEnabled,
    items: DEFAULT_SHOP_CONFIG.items.map((item) => {
      const inv = ownedById.get(item.id);
      return {
        ...item,
        owned: Boolean(inv),
        equipped: Boolean(inv?.equipped),
      };
    }),
  };
}

export async function purchaseShopItem({
  userId: rawUserId,
  itemId,
  idempotencyKey,
}) {
  const userId = String(rawUserId);
  const item = DEFAULT_SHOP_CONFIG.items.find((i) => i.id === itemId);
  if (!item) {
    return { ok: false, code: 'ITEM_NOT_FOUND', message: 'Shop item not found.' };
  }
  if (!idempotencyKey || typeof idempotencyKey !== 'string') {
    return {
      ok: false,
      code: 'MISSING_IDEMPOTENCY_KEY',
      message: 'idempotencyKey is required.',
    };
  }

  const existingOwned = await InventoryItem.findOne({ userId, itemId }).lean();
  if (existingOwned) {
    if (existingOwned.idempotencyKey === idempotencyKey) {
      const wallet = await ensureWalletForUser(userId);
      return {
        ok: true,
        idempotent: true,
        item: existingOwned,
        wallet: { coins: wallet.coins, gems: wallet.gems },
      };
    }
    return {
      ok: false,
      code: 'ALREADY_OWNED',
      message: 'You already own this cosmetic item.',
    };
  }

  const debitRes = await debitGems({
    userId,
    amount: item.gemPrice,
    reason: 'purchase',
    refType: 'shop_item',
    refId: itemId,
    idempotencyKey,
  });
  if (!debitRes.ok) {
    return debitRes;
  }

  try {
    const created = await InventoryItem.create({
      userId,
      itemId,
      category: item.category,
      equipped: false,
      idempotencyKey,
    });
    return {
      ok: true,
      idempotent: false,
      item: created,
      wallet: {
        coins: debitRes.wallet.coins,
        gems: debitRes.wallet.gems,
      },
    };
  } catch (err) {
    if (err?.code === 11000) {
      const inv = await InventoryItem.findOne({ userId, itemId }).lean();
      return {
        ok: true,
        idempotent: true,
        item: inv,
        wallet: {
          coins: debitRes.wallet.coins,
          gems: debitRes.wallet.gems,
        },
      };
    }
    throw err;
  }
}

export async function equipShopItem({ userId: rawUserId, itemId }) {
  const userId = String(rawUserId);
  const target = await InventoryItem.findOne({ userId, itemId });
  if (!target) {
    return {
      ok: false,
      code: 'NOT_OWNED',
      message: 'You must purchase this item before equipping it.',
    };
  }

  await InventoryItem.updateMany(
    { userId, category: target.category, itemId: { $ne: itemId } },
    { $set: { equipped: false } },
  );
  target.equipped = true;
  await target.save();

  return {
    ok: true,
    equippedItem: {
      itemId: target.itemId,
      category: target.category,
      equipped: true,
    },
  };
}

export async function getEquippedCosmeticsForUser(rawUserId) {
  const userId = String(rawUserId);
  const equipped = await InventoryItem.find({ userId, equipped: true }).lean();
  const map = {};
  for (const row of equipped) {
    map[row.category] = row.itemId;
  }
  return map;
}

export function verifyDeferredIapPurchase() {
  return {
    ok: false,
    code: 'IAP_DISABLED',
    message: 'Real-money purchases are disabled until separately approved.',
  };
}
