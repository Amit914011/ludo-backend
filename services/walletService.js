import mongoose from 'mongoose';
import LedgerEntry from '../models/LedgerEntry.js';
import User from '../models/User.js';
import Wallet from '../models/Wallet.js';

export function getWelcomeBonusCoins() {
  const raw = process.env.WELCOME_BONUS_COINS;
  if (raw === undefined || raw === '') return 1000;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0) {
    return 1000;
  }
  return parsed;
}

async function syncUserWalletSnapshot(userId, coins, gems) {
  if (!mongoose.Types.ObjectId.isValid(userId)) return;
  await User.updateOne(
    { _id: userId },
    { $set: { 'wallet.coins': coins, 'wallet.gems': gems } },
  );
}

export async function flushPendingOps(userId, options = {}) {
  const wallet = await Wallet.findOne({ userId: String(userId) });
  if (!wallet) return null;

  if (wallet.pendingOps.length > 0) {
    for (const op of [...wallet.pendingOps]) {
      if (options.injectCrashAfterWalletWrite) {
        throw new Error('INJECTED_CRASH_BEFORE_LEDGER_FLUSH');
      }
      try {
        await LedgerEntry.create({
          userId: wallet.userId,
          currency: op.currency || 'coins',
          amount: op.amount,
          balanceAfter: op.balanceAfter,
          reason: op.reason,
          refType: op.refType || null,
          refId: op.refId || null,
          idempotencyKey: op.idempotencyKey,
          meta: op.meta || {},
        });
      } catch (err) {
        if (err?.code !== 11000) {
          throw err;
        }
      }

      if (options.injectCrashAfterLedgerBeforePull) {
        throw new Error('INJECTED_CRASH_BEFORE_OUTBOX_PULL');
      }

      await Wallet.updateOne(
        { userId: wallet.userId },
        { $pull: { pendingOps: { idempotencyKey: op.idempotencyKey } } },
      );
    }
  }

  const refreshed = await Wallet.findOne({ userId: wallet.userId });
  if (refreshed) {
    await syncUserWalletSnapshot(
      refreshed.userId,
      refreshed.coins,
      refreshed.gems,
    );
  }
  return refreshed;
}

export async function ensureWalletForUser(
  rawUserId,
  { isNewRegistration = false } = {},
) {
  const userId = String(rawUserId);
  const existing = await Wallet.findOne({ userId });
  if (existing) {
    return flushPendingOps(userId);
  }

  let initialCoins = isNewRegistration ? getWelcomeBonusCoins() : 0;
  let initialGems = 0;

  if (!isNewRegistration && mongoose.Types.ObjectId.isValid(userId)) {
    const userDoc = await User.findById(userId).select('wallet').lean();
    if (userDoc?.wallet) {
      initialCoins = Math.max(0, Math.floor(userDoc.wallet.coins ?? 0));
      initialGems = Math.max(0, Math.floor(userDoc.wallet.gems ?? 0));
    }
  }

  const reason = isNewRegistration ? 'welcome_bonus' : 'opening_balance';
  const idempotencyKey = `${isNewRegistration ? 'welcome' : 'opening'}:${userId}`;
  const pendingOps =
    initialCoins > 0
      ? [
          {
            idempotencyKey,
            currency: 'coins',
            amount: initialCoins,
            balanceAfter: initialCoins,
            reason,
            refType: 'account',
            refId: userId,
            meta: {},
          },
        ]
      : [];

  try {
    await Wallet.create({
      userId,
      coins: initialCoins,
      reservedCoins: 0,
      gems: initialGems,
      version: 1,
      pendingOps,
      reservations: [],
    });
  } catch (err) {
    if (err?.code !== 11000) {
      throw err;
    }
  }

  return flushPendingOps(userId);
}

export async function creditCoins({
  userId: rawUserId,
  amount,
  reason = 'earn',
  refType = null,
  refId = null,
  idempotencyKey,
  meta = {},
  injectCrashAfterWalletWrite = false,
  injectCrashAfterLedgerBeforePull = false,
}) {
  const userId = String(rawUserId);
  if (!Number.isInteger(amount) || amount <= 0) {
    return { ok: false, code: 'INVALID_AMOUNT', message: 'Amount must be a positive integer.' };
  }
  if (!idempotencyKey || typeof idempotencyKey !== 'string') {
    return { ok: false, code: 'MISSING_IDEMPOTENCY_KEY', message: 'idempotencyKey is required.' };
  }

  await ensureWalletForUser(userId);

  const existingEntry = await LedgerEntry.findOne({ idempotencyKey }).lean();
  if (existingEntry) {
    const wallet = await flushPendingOps(userId);
    return { ok: true, idempotent: true, wallet, entry: existingEntry };
  }

  const op = {
    idempotencyKey,
    currency: 'coins',
    amount,
    reason,
    refType,
    refId,
    meta,
    createdAt: new Date(),
  };

  const updated = await Wallet.findOneAndUpdate(
    {
      userId,
      'pendingOps.idempotencyKey': { $ne: idempotencyKey },
    },
    [
      {
        $set: {
          coins: { $add: ['$coins', amount] },
          version: { $add: ['$version', 1] },
          pendingOps: {
            $concatArrays: [
              '$pendingOps',
              [
                {
                  ...op,
                  balanceAfter: { $add: ['$coins', amount] },
                },
              ],
            ],
          },
        },
      },
    ],
    { returnDocument: 'after', updatePipeline: true },
  );

  if (!updated) {
    const wallet = await flushPendingOps(userId);
    const entry = await LedgerEntry.findOne({ idempotencyKey }).lean();
    return { ok: true, idempotent: true, wallet, entry };
  }

  const wallet = await flushPendingOps(userId, {
    injectCrashAfterWalletWrite,
    injectCrashAfterLedgerBeforePull,
  });
  const entry = await LedgerEntry.findOne({ idempotencyKey }).lean();
  return { ok: true, idempotent: false, wallet, entry };
}

export async function debitCoins({
  userId: rawUserId,
  amount,
  reason = 'spend',
  refType = null,
  refId = null,
  idempotencyKey,
  meta = {},
  injectCrashAfterWalletWrite = false,
  injectCrashAfterLedgerBeforePull = false,
}) {
  const userId = String(rawUserId);
  if (!Number.isInteger(amount) || amount <= 0) {
    return { ok: false, code: 'INVALID_AMOUNT', message: 'Amount must be a positive integer.' };
  }
  if (!idempotencyKey || typeof idempotencyKey !== 'string') {
    return { ok: false, code: 'MISSING_IDEMPOTENCY_KEY', message: 'idempotencyKey is required.' };
  }

  await ensureWalletForUser(userId);

  const existingEntry = await LedgerEntry.findOne({ idempotencyKey }).lean();
  if (existingEntry) {
    const wallet = await flushPendingOps(userId);
    return { ok: true, idempotent: true, wallet, entry: existingEntry };
  }

  const op = {
    idempotencyKey,
    currency: 'coins',
    amount: -amount,
    reason,
    refType,
    refId,
    meta,
    createdAt: new Date(),
  };

  const updated = await Wallet.findOneAndUpdate(
    {
      userId,
      coins: { $gte: amount },
      'pendingOps.idempotencyKey': { $ne: idempotencyKey },
    },
    [
      {
        $set: {
          coins: { $subtract: ['$coins', amount] },
          version: { $add: ['$version', 1] },
          pendingOps: {
            $concatArrays: [
              '$pendingOps',
              [
                {
                  ...op,
                  balanceAfter: { $subtract: ['$coins', amount] },
                },
              ],
            ],
          },
        },
      },
    ],
    { returnDocument: 'after', updatePipeline: true },
  );

  if (!updated) {
    const existingAfter = await Wallet.findOne({ userId });
    const pendingDup = existingAfter?.pendingOps?.some(
      (p) => p.idempotencyKey === idempotencyKey,
    );
    if (pendingDup || (await LedgerEntry.findOne({ idempotencyKey }).lean())) {
      const wallet = await flushPendingOps(userId);
      const entry = await LedgerEntry.findOne({ idempotencyKey }).lean();
      return { ok: true, idempotent: true, wallet, entry };
    }
    return {
      ok: false,
      code: 'INSUFFICIENT_COINS',
      message: 'Insufficient coin balance.',
    };
  }

  const wallet = await flushPendingOps(userId, {
    injectCrashAfterWalletWrite,
    injectCrashAfterLedgerBeforePull,
  });
  const entry = await LedgerEntry.findOne({ idempotencyKey }).lean();
  return { ok: true, idempotent: false, wallet, entry };
}

export async function reserveCoins({
  userId: rawUserId,
  reservationId,
  amount,
  refType = 'match_queue',
  refId = null,
  idempotencyKey,
}) {
  const userId = String(rawUserId);
  if (!Number.isInteger(amount) || amount <= 0) {
    return { ok: false, code: 'INVALID_AMOUNT', message: 'Amount must be a positive integer.' };
  }
  if (!reservationId || !idempotencyKey) {
    return {
      ok: false,
      code: 'INVALID_PAYLOAD',
      message: 'reservationId and idempotencyKey are required.',
    };
  }

  await ensureWalletForUser(userId);

  const existingEntry = await LedgerEntry.findOne({ idempotencyKey }).lean();
  if (existingEntry) {
    const wallet = await flushPendingOps(userId);
    return { ok: true, idempotent: true, wallet, entry: existingEntry };
  }

  const now = new Date();
  const updated = await Wallet.findOneAndUpdate(
    {
      userId,
      coins: { $gte: amount },
      'reservations.reservationId': { $ne: reservationId },
      'pendingOps.idempotencyKey': { $ne: idempotencyKey },
    },
    [
      {
        $set: {
          coins: { $subtract: ['$coins', amount] },
          reservedCoins: { $add: ['$reservedCoins', amount] },
          version: { $add: ['$version', 1] },
          reservations: {
            $concatArrays: [
              '$reservations',
              [
                {
                  reservationId,
                  amount,
                  refType,
                  refId,
                  status: 'reserved',
                  createdAt: now,
                  updatedAt: now,
                },
              ],
            ],
          },
          pendingOps: {
            $concatArrays: [
              '$pendingOps',
              [
                {
                  idempotencyKey,
                  currency: 'coins',
                  amount: -amount,
                  balanceAfter: { $subtract: ['$coins', amount] },
                  reason: 'match_reserve',
                  refType,
                  refId,
                  meta: { reservationId },
                  createdAt: now,
                },
              ],
            ],
          },
        },
      },
    ],
    { returnDocument: 'after', updatePipeline: true },
  );

  if (!updated) {
    const current = await Wallet.findOne({ userId });
    const hasRes = current?.reservations?.some(
      (r) => r.reservationId === reservationId,
    );
    if (hasRes || (await LedgerEntry.findOne({ idempotencyKey }).lean())) {
      const wallet = await flushPendingOps(userId);
      const entry = await LedgerEntry.findOne({ idempotencyKey }).lean();
      return { ok: true, idempotent: true, wallet, entry };
    }
    return {
      ok: false,
      code: 'INSUFFICIENT_COINS',
      message: 'Insufficient coin balance to reserve entry fee.',
    };
  }

  const wallet = await flushPendingOps(userId);
  const entry = await LedgerEntry.findOne({ idempotencyKey }).lean();
  return { ok: true, idempotent: false, wallet, entry };
}

export async function commitReservation({
  userId: rawUserId,
  reservationId,
  idempotencyKey,
}) {
  const userId = String(rawUserId);
  if (!reservationId || !idempotencyKey) {
    return {
      ok: false,
      code: 'INVALID_PAYLOAD',
      message: 'reservationId and idempotencyKey are required.',
    };
  }

  const current = await ensureWalletForUser(userId);
  const existing = current.reservations.find(
    (r) => r.reservationId === reservationId,
  );
  if (!existing) {
    return {
      ok: false,
      code: 'RESERVATION_NOT_FOUND',
      message: 'Reservation not found.',
    };
  }
  if (existing.status === 'committed') {
    const entry = await LedgerEntry.findOne({ idempotencyKey }).lean();
    return { ok: true, idempotent: true, wallet: current, entry };
  }
  if (existing.status === 'released') {
    return {
      ok: false,
      code: 'RESERVATION_ALREADY_RELEASED',
      message: 'Reservation was already released.',
    };
  }

  const now = new Date();
  const amount = existing.amount;
  const updated = await Wallet.findOneAndUpdate(
    {
      userId,
      reservedCoins: { $gte: amount },
      reservations: {
        $elemMatch: { reservationId, status: 'reserved' },
      },
      'pendingOps.idempotencyKey': { $ne: idempotencyKey },
    },
    [
      {
        $set: {
          reservedCoins: { $subtract: ['$reservedCoins', amount] },
          version: { $add: ['$version', 1] },
          reservations: {
            $map: {
              input: '$reservations',
              as: 'r',
              in: {
                $cond: [
                  { $eq: ['$$r.reservationId', reservationId] },
                  { $mergeObjects: ['$$r', { status: 'committed', updatedAt: now }] },
                  '$$r',
                ],
              },
            },
          },
          pendingOps: {
            $concatArrays: [
              '$pendingOps',
              [
                {
                  idempotencyKey,
                  currency: 'coins',
                  amount: 0,
                  balanceAfter: '$coins',
                  reason: 'match_commit',
                  refType: existing.refType || 'match_queue',
                  refId: existing.refId || null,
                  meta: { reservationId, committedAmount: amount },
                  createdAt: now,
                },
              ],
            ],
          },
        },
      },
    ],
    { returnDocument: 'after', updatePipeline: true },
  );

  if (!updated) {
    const reloaded = await flushPendingOps(userId);
    const resNow = reloaded?.reservations?.find(
      (r) => r.reservationId === reservationId,
    );
    if (resNow?.status === 'committed') {
      return { ok: true, idempotent: true, wallet: reloaded };
    }
    return {
      ok: false,
      code: 'RESERVATION_CONFLICT',
      message: 'Unable to commit reservation.',
    };
  }

  const wallet = await flushPendingOps(userId);
  const entry = await LedgerEntry.findOne({ idempotencyKey }).lean();
  return { ok: true, idempotent: false, wallet, entry };
}

export async function releaseReservation({
  userId: rawUserId,
  reservationId,
  idempotencyKey,
}) {
  const userId = String(rawUserId);
  if (!reservationId || !idempotencyKey) {
    return {
      ok: false,
      code: 'INVALID_PAYLOAD',
      message: 'reservationId and idempotencyKey are required.',
    };
  }

  const current = await ensureWalletForUser(userId);
  const existing = current.reservations.find(
    (r) => r.reservationId === reservationId,
  );
  if (!existing) {
    return {
      ok: false,
      code: 'RESERVATION_NOT_FOUND',
      message: 'Reservation not found.',
    };
  }
  if (existing.status === 'released') {
    const entry = await LedgerEntry.findOne({ idempotencyKey }).lean();
    return { ok: true, idempotent: true, wallet: current, entry };
  }
  if (existing.status === 'committed') {
    return {
      ok: false,
      code: 'RESERVATION_ALREADY_COMMITTED',
      message: 'Reservation was already committed.',
    };
  }

  const now = new Date();
  const amount = existing.amount;
  const updated = await Wallet.findOneAndUpdate(
    {
      userId,
      reservedCoins: { $gte: amount },
      reservations: {
        $elemMatch: { reservationId, status: 'reserved' },
      },
      'pendingOps.idempotencyKey': { $ne: idempotencyKey },
    },
    [
      {
        $set: {
          coins: { $add: ['$coins', amount] },
          reservedCoins: { $subtract: ['$reservedCoins', amount] },
          version: { $add: ['$version', 1] },
          reservations: {
            $map: {
              input: '$reservations',
              as: 'r',
              in: {
                $cond: [
                  { $eq: ['$$r.reservationId', reservationId] },
                  { $mergeObjects: ['$$r', { status: 'released', updatedAt: now }] },
                  '$$r',
                ],
              },
            },
          },
          pendingOps: {
            $concatArrays: [
              '$pendingOps',
              [
                {
                  idempotencyKey,
                  currency: 'coins',
                  amount,
                  balanceAfter: { $add: ['$coins', amount] },
                  reason: 'match_release',
                  refType: existing.refType || 'match_queue',
                  refId: existing.refId || null,
                  meta: { reservationId },
                  createdAt: now,
                },
              ],
            ],
          },
        },
      },
    ],
    { returnDocument: 'after', updatePipeline: true },
  );

  if (!updated) {
    const reloaded = await flushPendingOps(userId);
    const resNow = reloaded?.reservations?.find(
      (r) => r.reservationId === reservationId,
    );
    if (resNow?.status === 'released') {
      return { ok: true, idempotent: true, wallet: reloaded };
    }
    return {
      ok: false,
      code: 'RESERVATION_CONFLICT',
      message: 'Unable to release reservation.',
    };
  }

  const wallet = await flushPendingOps(userId);
  const entry = await LedgerEntry.findOne({ idempotencyKey }).lean();
  return { ok: true, idempotent: false, wallet, entry };
}

export async function recoverOrphanedReservations({
  maxAgeMs = 10 * 60_000,
} = {}) {
  const cutoff = new Date(Date.now() - maxAgeMs);
  const wallets = await Wallet.find({
    reservations: {
      $elemMatch: { status: 'reserved', createdAt: { $lte: cutoff } },
    },
  });

  const released = [];
  for (const w of wallets) {
    for (const r of w.reservations) {
      if (r.status === 'reserved' && new Date(r.createdAt) <= cutoff) {
        const res = await releaseReservation({
          userId: w.userId,
          reservationId: r.reservationId,
          idempotencyKey: `orphan-release:${w.userId}:${r.reservationId}`,
        });
        if (res.ok) {
          released.push({
            userId: w.userId,
            reservationId: r.reservationId,
            amount: r.amount,
          });
        }
      }
    }
  }
  return released;
}

/**
 * Non-mutating reconciliation report: compares every Wallet.coins against SUM(ledger_entries.amount).
 */
export async function reconcileWallets({ orphanAgeMs = 10 * 60_000 } = {}) {
  const wallets = await Wallet.find({}).lean();
  const ledgerSums = await LedgerEntry.aggregate([
    { $match: { currency: 'coins' } },
    { $group: { _id: '$userId', total: { $sum: '$amount' } } },
  ]);
  const sumByUser = new Map(ledgerSums.map((row) => [row._id, row.total]));

  const cutoff = Date.now() - orphanAgeMs;
  const discrepancies = [];
  const pendingOutboxUsers = [];
  const orphanedReservations = [];

  for (const w of wallets) {
    const ledgerTotal = sumByUser.get(w.userId) ?? 0;
    if (w.coins !== ledgerTotal) {
      discrepancies.push({
        userId: w.userId,
        walletCoins: w.coins,
        ledgerTotal,
        delta: w.coins - ledgerTotal,
        pendingOpsCount: (w.pendingOps || []).length,
      });
    }
    if ((w.pendingOps || []).length > 0) {
      pendingOutboxUsers.push({
        userId: w.userId,
        pendingOpsCount: w.pendingOps.length,
      });
    }
    for (const r of w.reservations || []) {
      if (r.status === 'reserved' && new Date(r.createdAt).getTime() <= cutoff) {
        orphanedReservations.push({
          userId: w.userId,
          reservationId: r.reservationId,
          amount: r.amount,
          createdAt: r.createdAt,
        });
      }
    }
  }

  return {
    checkedWallets: wallets.length,
    discrepancyCount: discrepancies.length,
    discrepancies,
    pendingOutboxUsers,
    orphanedReservations,
    reconciled: discrepancies.length === 0,
  };
}

export async function getWalletLedger(
  rawUserId,
  { cursor = null, limit = 20 } = {},
) {
  const userId = String(rawUserId);
  await ensureWalletForUser(userId);

  const safeLimit = Math.min(50, Math.max(1, Number(limit) || 20));
  const query = { userId };

  if (cursor) {
    if (!mongoose.Types.ObjectId.isValid(cursor)) {
      return { ok: false, code: 'INVALID_CURSOR', message: 'Invalid cursor.' };
    }
    query._id = { $lt: new mongoose.Types.ObjectId(cursor) };
  }

  const rows = await LedgerEntry.find(query)
    .sort({ _id: -1 })
    .limit(safeLimit + 1)
    .lean();

  const hasMore = rows.length > safeLimit;
  const items = hasMore ? rows.slice(0, safeLimit) : rows;
  const nextCursor = hasMore ? String(items[items.length - 1]._id) : null;

  return {
    ok: true,
    items: items.map((item) => ({
      id: String(item._id),
      currency: item.currency,
      amount: item.amount,
      balanceAfter: item.balanceAfter,
      reason: item.reason,
      refType: item.refType,
      refId: item.refId,
      idempotencyKey: item.idempotencyKey,
      createdAt: item.createdAt,
    })),
    nextCursor,
    hasMore,
  };
}

export async function creditGems({
  userId: rawUserId,
  amount,
  reason = 'earn',
  refType = null,
  refId = null,
  idempotencyKey,
  meta = {},
}) {
  const userId = String(rawUserId);
  if (!Number.isInteger(amount) || amount <= 0) {
    return {
      ok: false,
      code: 'INVALID_AMOUNT',
      message: 'Gem amount must be a positive integer.',
    };
  }
  if (!idempotencyKey || typeof idempotencyKey !== 'string') {
    return {
      ok: false,
      code: 'MISSING_IDEMPOTENCY_KEY',
      message: 'idempotencyKey is required.',
    };
  }

  await ensureWalletForUser(userId);
  const existingEntry = await LedgerEntry.findOne({ idempotencyKey }).lean();
  if (existingEntry) {
    const wallet = await flushPendingOps(userId);
    return { ok: true, idempotent: true, wallet, entry: existingEntry };
  }

  const updated = await Wallet.findOneAndUpdate(
    { userId, 'pendingOps.idempotencyKey': { $ne: idempotencyKey } },
    [
      {
        $set: {
          gems: { $add: ['$gems', amount] },
          version: { $add: ['$version', 1] },
          pendingOps: {
            $concatArrays: [
              '$pendingOps',
              [
                {
                  idempotencyKey,
                  currency: 'gems',
                  amount,
                  balanceAfter: { $add: ['$gems', amount] },
                  reason,
                  refType,
                  refId,
                  meta,
                  createdAt: new Date(),
                },
              ],
            ],
          },
        },
      },
    ],
    { returnDocument: 'after', updatePipeline: true },
  );

  if (!updated) {
    const wallet = await flushPendingOps(userId);
    const entry = await LedgerEntry.findOne({ idempotencyKey }).lean();
    return { ok: true, idempotent: true, wallet, entry };
  }

  const wallet = await flushPendingOps(userId);
  const entry = await LedgerEntry.findOne({ idempotencyKey }).lean();
  return { ok: true, idempotent: false, wallet, entry };
}

export async function debitGems({
  userId: rawUserId,
  amount,
  reason = 'spend',
  refType = null,
  refId = null,
  idempotencyKey,
  meta = {},
}) {
  const userId = String(rawUserId);
  if (!Number.isInteger(amount) || amount <= 0) {
    return {
      ok: false,
      code: 'INVALID_AMOUNT',
      message: 'Gem amount must be a positive integer.',
    };
  }
  if (!idempotencyKey || typeof idempotencyKey !== 'string') {
    return {
      ok: false,
      code: 'MISSING_IDEMPOTENCY_KEY',
      message: 'idempotencyKey is required.',
    };
  }

  await ensureWalletForUser(userId);
  const existingEntry = await LedgerEntry.findOne({ idempotencyKey }).lean();
  if (existingEntry) {
    const wallet = await flushPendingOps(userId);
    return { ok: true, idempotent: true, wallet, entry: existingEntry };
  }

  const updated = await Wallet.findOneAndUpdate(
    {
      userId,
      gems: { $gte: amount },
      'pendingOps.idempotencyKey': { $ne: idempotencyKey },
    },
    [
      {
        $set: {
          gems: { $subtract: ['$gems', amount] },
          version: { $add: ['$version', 1] },
          pendingOps: {
            $concatArrays: [
              '$pendingOps',
              [
                {
                  idempotencyKey,
                  currency: 'gems',
                  amount: -amount,
                  balanceAfter: { $subtract: ['$gems', amount] },
                  reason,
                  refType,
                  refId,
                  meta,
                  createdAt: new Date(),
                },
              ],
            ],
          },
        },
      },
    ],
    { returnDocument: 'after', updatePipeline: true },
  );

  if (!updated) {
    const current = await Wallet.findOne({ userId });
    const pendingDup = current?.pendingOps?.some(
      (p) => p.idempotencyKey === idempotencyKey,
    );
    if (pendingDup || (await LedgerEntry.findOne({ idempotencyKey }).lean())) {
      const wallet = await flushPendingOps(userId);
      const entry = await LedgerEntry.findOne({ idempotencyKey }).lean();
      return { ok: true, idempotent: true, wallet, entry };
    }
    return {
      ok: false,
      code: 'INSUFFICIENT_GEMS',
      message: 'Insufficient gem balance.',
    };
  }

  const wallet = await flushPendingOps(userId);
  const entry = await LedgerEntry.findOne({ idempotencyKey }).lean();
  return { ok: true, idempotent: false, wallet, entry };
}
