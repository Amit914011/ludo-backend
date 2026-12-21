import mongoose from 'mongoose';
import Progress from '../models/Progress.js';
import User from '../models/User.js';
import { DEFAULT_XP_CONFIG } from './configService.js';
import { creditCoins } from './walletService.js';

export function calculateLevelFromXp(
  xp,
  thresholds = DEFAULT_XP_CONFIG.levelThresholds,
) {
  const cleanXp = Math.max(0, Math.floor(xp || 0));
  let level = 1;
  for (let i = 0; i < thresholds.length; i += 1) {
    if (cleanXp >= thresholds[i]) {
      level = i + 1;
    } else {
      break;
    }
  }
  const currentThreshold = thresholds[level - 1] ?? 0;
  const nextThreshold = thresholds[level] ?? null;
  return {
    xp: cleanXp,
    level,
    currentLevelXp: currentThreshold,
    nextLevelXp: nextThreshold,
  };
}

export async function ensureProgressForUser(rawUserId) {
  const userId = String(rawUserId);
  let doc = await Progress.findOne({ userId });
  if (doc) return doc;

  let seedXp = 0;
  if (mongoose.Types.ObjectId.isValid(userId)) {
    const u = await User.findById(userId).select('experience').lean();
    seedXp = Math.max(0, Math.floor(u?.experience ?? 0));
  }
  const lvlInfo = calculateLevelFromXp(seedXp);

  try {
    doc = await Progress.create({
      userId,
      xp: lvlInfo.xp,
      level: lvlInfo.level,
    });
  } catch (err) {
    if (err?.code !== 11000) throw err;
    doc = await Progress.findOne({ userId });
  }
  return doc;
}

export function computeMatchXpAwards(match, ranking, reason) {
  if (
    !match ||
    reason === 'abandoned' ||
    !ranking ||
    ranking.length === 0
  ) {
    return [];
  }

  const mult =
    match.kind === 'private' ? DEFAULT_XP_CONFIG.privateRoomMultiplier : 1;

  return ranking
    .filter((r) => Boolean(r.userId))
    .map((r) => {
      let base = DEFAULT_XP_CONFIG.quickMatch.completed;
      if (r.rank === 1) {
        base += DEFAULT_XP_CONFIG.quickMatch.winBonus;
      } else if (r.rank === 2 && ranking.length >= 4) {
        base += DEFAULT_XP_CONFIG.quickMatch.secondPlaceBonus;
      }
      return {
        userId: r.userId,
        rank: r.rank,
        xpGained: Math.max(1, Math.round(base * mult)),
      };
    });
}

export async function grantMatchXp({ match, ranking, reason, onRewardHook }) {
  const awards = computeMatchXpAwards(match, ranking, reason);
  if (awards.length === 0) return [];

  const results = [];
  for (const award of awards) {
    await ensureProgressForUser(award.userId);
    const isWin = award.rank === 1;

    // Idempotent per settlementKey = match.matchId
    const updated = await Progress.findOneAndUpdate(
      {
        userId: award.userId,
        grantedMatchKeys: { $ne: match.matchId },
      },
      {
        $inc: {
          xp: award.xpGained,
          'stats.matchesPlayed': 1,
          ...(isWin
            ? { 'stats.wins': 1, 'stats.currentStreak': 1 }
            : { 'stats.losses': 1 }),
        },
        ...(isWin ? {} : { $set: { 'stats.currentStreak': 0 } }),
        $addToSet: { grantedMatchKeys: match.matchId },
      },
      { returnDocument: 'after' },
    );

    if (!updated) {
      results.push({ ...award, idempotent: true });
      continue;
    }

    const lvlInfo = calculateLevelFromXp(updated.xp);
    const bestStreak = isWin
      ? Math.max(updated.stats?.bestStreak || 0, updated.stats?.currentStreak || 0)
      : updated.stats?.bestStreak || 0;

    const leveledUp = lvlInfo.level > updated.level;
    await Progress.updateOne(
      { userId: award.userId },
      {
        $set: {
          level: lvlInfo.level,
          'stats.bestStreak': bestStreak,
        },
      },
    );

    if (mongoose.Types.ObjectId.isValid(award.userId)) {
      await User.updateOne(
        { _id: award.userId },
        {
          $set: {
            level: lvlInfo.level,
            experience: updated.xp,
          },
        },
      );
    }

    if (typeof onRewardHook === 'function') {
      await onRewardHook({
        userId: award.userId,
        isWin,
        matchId: match.matchId,
      });
    }

    results.push({
      ...award,
      newXp: updated.xp,
      newLevel: lvlInfo.level,
      leveledUp,
      idempotent: false,
    });
  }

  return results;
}

export async function getUserProgressSummary(rawUserId) {
  const userId = String(rawUserId);
  const doc = await ensureProgressForUser(userId);
  const lvlInfo = calculateLevelFromXp(doc.xp);

  const availableRewards = Object.entries(DEFAULT_XP_CONFIG.levelRewards)
    .map(([lvlStr, reward]) => ({
      level: Number(lvlStr),
      ...reward,
      claimed: doc.claimedLevelRewards.includes(Number(lvlStr)),
      unlocked: doc.level >= Number(lvlStr),
    }))
    .sort((a, b) => a.level - b.level);

  return {
    xp: lvlInfo.xp,
    level: lvlInfo.level,
    currentLevelXp: lvlInfo.currentLevelXp,
    nextLevelXp: lvlInfo.nextLevelXp,
    claimedLevelRewards: [...doc.claimedLevelRewards],
    availableRewards,
    stats: doc.stats,
  };
}

export async function claimLevelReward({
  userId: rawUserId,
  level,
  creditGemsFn = null,
}) {
  const userId = String(rawUserId);
  const targetLevel = Number(level);
  const rewardCfg = DEFAULT_XP_CONFIG.levelRewards[targetLevel];

  if (!Number.isInteger(targetLevel) || !rewardCfg) {
    return {
      ok: false,
      code: 'INVALID_LEVEL_REWARD',
      message: 'No milestone reward configured for this level.',
    };
  }

  await ensureProgressForUser(userId);

  const updated = await Progress.findOneAndUpdate(
    {
      userId,
      level: { $gte: targetLevel },
      claimedLevelRewards: { $ne: targetLevel },
    },
    {
      $addToSet: { claimedLevelRewards: targetLevel },
    },
    { returnDocument: 'after' },
  );

  if (!updated) {
    const current = await Progress.findOne({ userId }).lean();
    if (current?.claimedLevelRewards?.includes(targetLevel)) {
      return {
        ok: false,
        code: 'ALREADY_CLAIMED',
        message: 'Level reward has already been claimed.',
      };
    }
    return {
      ok: false,
      code: 'LEVEL_NOT_REACHED',
      message: 'You have not reached this level yet.',
    };
  }

  if (rewardCfg.coins > 0) {
    await creditCoins({
      userId,
      amount: rewardCfg.coins,
      reason: 'earn',
      refType: 'level_reward',
      refId: String(targetLevel),
      idempotencyKey: `level-reward:coins:${userId}:${targetLevel}`,
    });
  }

  if (rewardCfg.gems > 0 && typeof creditGemsFn === 'function') {
    await creditGemsFn({
      userId,
      amount: rewardCfg.gems,
      reason: 'earn',
      refType: 'level_reward',
      refId: String(targetLevel),
      idempotencyKey: `level-reward:gems:${userId}:${targetLevel}`,
    });
  }

  return {
    ok: true,
    level: targetLevel,
    reward: rewardCfg,
    claimedLevelRewards: updated.claimedLevelRewards,
  };
}
