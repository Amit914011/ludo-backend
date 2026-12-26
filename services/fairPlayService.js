import crypto from 'node:crypto';
import FairPlayFlag from '../models/FairPlayFlag.js';
import Match from '../models/Match.js';
import QueueCooldown from '../models/QueueCooldown.js';
import RewardHold from '../models/RewardHold.js';
import { creditCoins, creditGems } from './walletService.js';

export const DEFAULT_FAIR_PLAY_CONFIG = {
  repeatedPairingThreshold: 5,
  repeatedPairingWindowHours: 24,
  winTradeStreakThreshold: 4,
  abandonWindowMinutes: 30,
  abandonMaxCount: 3,
  cooldownMinutes: 10,
  minAppVersion: null,
  privateRoomXpMultiplier: 0,
};

export function hashDeviceId(rawDeviceId) {
  if (!rawDeviceId || typeof rawDeviceId !== 'string') return null;
  const clean = rawDeviceId.trim();
  if (!clean) return null;
  return crypto.createHash('sha256').update(clean).digest('hex');
}

export function checkClientVersion(appVersion, minVersion = process.env.MIN_APP_VERSION || null) {
  if (!minVersion) return { ok: true };
  if (!appVersion) return { ok: false, code: 'UPDATE_REQUIRED', minVersion };
  const parse = (v) => String(v).split('.').map((n) => parseInt(n, 10) || 0);
  const a = parse(appVersion);
  const b = parse(minVersion);
  for (let i = 0; i < 3; i += 1) {
    if ((a[i] || 0) > (b[i] || 0)) return { ok: true };
    if ((a[i] || 0) < (b[i] || 0)) return { ok: false, code: 'UPDATE_REQUIRED', minVersion };
  }
  return { ok: true };
}

export async function recordFairPlaySignals({
  matchId,
  players = [],
  kind = 'quick_match',
  durationMs = 0,
  winnerUserId = null,
  endedReason = 'normal',
}) {
  const createdFlags = [];

  // 1. Same device hash across 2+ seats -> HIGH
  const byDevice = new Map();
  for (const p of players) {
    if (!p.deviceHash) continue;
    const arr = byDevice.get(p.deviceHash) || [];
    arr.push(p.userId);
    byDevice.set(p.deviceHash, arr);
  }
  for (const [deviceHash, uids] of byDevice.entries()) {
    if (uids.length >= 2) {
      for (const uid of uids) {
        const f = await FairPlayFlag.create({
          flagId: `fp_${crypto.randomBytes(6).toString('hex')}`,
          userId: uid,
          matchId,
          ruleId: 'SAME_DEVICE_MATCH',
          severity: 'HIGH',
          details: { deviceHashPrefix: deviceHash.slice(0, 12), seatCount: uids.length },
        });
        createdFlags.push(f.toObject());
      }
    }
  }

  // 2. Same IP across 2+ seats -> LOW (signal only)
  const byIp = new Map();
  for (const p of players) {
    if (!p.ip) continue;
    const arr = byIp.get(p.ip) || [];
    arr.push(p.userId);
    byIp.set(p.ip, arr);
  }
  for (const [, uids] of byIp.entries()) {
    if (uids.length >= 2) {
      for (const uid of uids) {
        const f = await FairPlayFlag.create({
          flagId: `fp_${crypto.randomBytes(6).toString('hex')}`,
          userId: uid,
          matchId,
          ruleId: 'SAME_IP_MATCH',
          severity: 'LOW',
          details: { seatCount: uids.length },
        });
        createdFlags.push(f.toObject());
      }
    }
  }

  // 3. Repeated pairing & win-trading for 2P public matches
  if (kind === 'quick_match' && players.length === 2) {
    const [u1, u2] = players.map((p) => p.userId);
    const since = new Date(
      Date.now() - DEFAULT_FAIR_PLAY_CONFIG.repeatedPairingWindowHours * 3600 * 1000,
    );
    const recentMatches = await Match.find({
      kind: 'quick_match',
      createdAt: { $gte: since },
      'players.userId': { $all: [u1, u2] },
    })
      .sort({ createdAt: -1 })
      .limit(10)
      .lean();

    if (recentMatches.length >= DEFAULT_FAIR_PLAY_CONFIG.repeatedPairingThreshold) {
      for (const uid of [u1, u2]) {
        const f = await FairPlayFlag.create({
          flagId: `fp_${crypto.randomBytes(6).toString('hex')}`,
          userId: uid,
          matchId,
          ruleId: 'REPEATED_PAIRING',
          severity: 'MEDIUM',
          details: { pairCount24h: recentMatches.length },
        });
        createdFlags.push(f.toObject());
      }
    }

    const shortOrForfeit = endedReason === 'forfeit' || durationMs < 45_000;
    if (shortOrForfeit && winnerUserId && recentMatches.length >= DEFAULT_FAIR_PLAY_CONFIG.winTradeStreakThreshold) {
      const last4 = recentMatches.slice(0, DEFAULT_FAIR_PLAY_CONFIG.winTradeStreakThreshold);
      const allSameWinner = last4.every(
        (m) =>
          (m.endedReason === 'forfeit' || (m.settledAt && m.createdAt && new Date(m.settledAt) - new Date(m.createdAt) < 45_000)) &&
          m.ranking?.[0]?.userId === winnerUserId,
      );
      if (allSameWinner) {
        const f = await FairPlayFlag.create({
          flagId: `fp_${crypto.randomBytes(6).toString('hex')}`,
          userId: winnerUserId,
          matchId,
          ruleId: 'WIN_TRADING',
          severity: 'HIGH',
          details: { streak: last4.length },
        });
        createdFlags.push(f.toObject());
      }
    }
  }

  return createdFlags;
}

export async function createRewardHoldIfFlagged({
  matchId,
  userId,
  currency = 'coins',
  amount,
}) {
  if (!amount || amount <= 0) return { held: false };
  const highFlags = await FairPlayFlag.find({
    matchId,
    userId: String(userId),
    severity: 'HIGH',
    status: { $in: ['OPEN', 'CONFIRMED', 'ESCALATED'] },
  }).lean();

  if (highFlags.length === 0) {
    return { held: false };
  }

  const hold = await RewardHold.findOneAndUpdate(
    { matchId, userId: String(userId) },
    {
      $setOnInsert: {
        holdId: `hold_${crypto.randomBytes(6).toString('hex')}`,
        currency,
        amount,
        reason: `HIGH fair-play signal: ${highFlags.map((f) => f.ruleId).join(', ')}`,
        flagIds: highFlags.map((f) => f.flagId),
        status: 'PENDING_REVIEW',
      },
    },
    { upsert: true, returnDocument: 'after' },
  ).lean();

  return { held: true, hold };
}

export async function recordLeaveOrAfk(userId) {
  const uid = String(userId);
  const now = new Date();
  const cutoff = new Date(
    now.getTime() - DEFAULT_FAIR_PLAY_CONFIG.abandonWindowMinutes * 60_000,
  );
  const doc = (await QueueCooldown.findOne({ userId: uid })) || new QueueCooldown({ userId: uid });
  const recent = (doc.recentAbandons || []).filter((d) => new Date(d) >= cutoff);
  recent.push(now);
  doc.recentAbandons = recent;
  if (recent.length >= DEFAULT_FAIR_PLAY_CONFIG.abandonMaxCount) {
    doc.cooldownUntil = new Date(
      now.getTime() + DEFAULT_FAIR_PLAY_CONFIG.cooldownMinutes * 60_000,
    );
    doc.strikeCount = (doc.strikeCount || 0) + 1;
  }
  await doc.save();
  return doc.toObject();
}

export async function getQueueCooldown(userId) {
  const doc = await QueueCooldown.findOne({ userId: String(userId) }).lean();
  if (!doc?.cooldownUntil) return null;
  if (new Date(doc.cooldownUntil).getTime() <= Date.now()) return null;
  return doc.cooldownUntil;
}

export async function releaseRewardHold({ holdId, actorEmail, reason }) {
  if (!reason || !String(reason).trim()) {
    return { ok: false, status: 400, message: 'Reason is required.' };
  }
  const key = `hold:release:${holdId}`;
  const updated = await RewardHold.findOneAndUpdate(
    { holdId, status: 'PENDING_REVIEW' },
    {
      $set: {
        status: 'RELEASED',
        executionKey: key,
        reviewedBy: actorEmail,
        reviewNote: String(reason).trim(),
        resolvedAt: new Date(),
      },
    },
    { returnDocument: 'after' },
  ).lean();

  if (!updated) {
    const existing = await RewardHold.findOne({ holdId }).lean();
    if (existing?.status === 'RELEASED') {
      return { ok: true, idempotent: true, hold: existing };
    }
    return { ok: false, status: 404, message: 'Pending hold not found.' };
  }

  if (updated.currency === 'gems') {
    await creditGems({
      userId: updated.userId,
      amount: updated.amount,
      reason: 'admin_adjustment',
      refType: 'reward_hold',
      refId: holdId,
      idempotencyKey: key,
    });
  } else {
    await creditCoins({
      userId: updated.userId,
      amount: updated.amount,
      reason: 'admin_adjustment',
      refType: 'reward_hold',
      refId: holdId,
      idempotencyKey: key,
    });
  }

  return { ok: true, hold: updated };
}

export async function rejectRewardHold({ holdId, actorEmail, reason }) {
  if (!reason || !String(reason).trim()) {
    return { ok: false, status: 400, message: 'Reason is required.' };
  }
  const updated = await RewardHold.findOneAndUpdate(
    { holdId, status: 'PENDING_REVIEW' },
    {
      $set: {
        status: 'REJECTED',
        reviewedBy: actorEmail,
        reviewNote: String(reason).trim(),
        resolvedAt: new Date(),
      },
    },
    { returnDocument: 'after' },
  ).lean();
  if (!updated) {
    return { ok: false, status: 404, message: 'Pending hold not found.' };
  }
  return { ok: true, hold: updated };
}
