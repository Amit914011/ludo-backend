import crypto from 'node:crypto';
import MissionProgress from '../models/MissionProgress.js';
import RewardClaim from '../models/RewardClaim.js';
import UserAchievement from '../models/UserAchievement.js';
import { DEFAULT_REWARDS_CONFIG } from './configService.js';
import {
  creditCoins,
  creditGems,
  ensureWalletForUser,
} from './walletService.js';

export function getUtcDayKey(now = new Date()) {
  return now.toISOString().slice(0, 10);
}

export function getUtcYesterdayKey(now = new Date()) {
  const prev = new Date(now.getTime() - 86_400_000);
  return prev.toISOString().slice(0, 10);
}

export function getUtcWeekKey(now = new Date()) {
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const dayNum = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil(((d - yearStart) / 86_400_000 + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
}

export async function getDailyStatus(rawUserId, now = new Date()) {
  const userId = String(rawUserId);
  const todayKey = getUtcDayKey(now);
  const yesterdayKey = getUtcYesterdayKey(now);

  const todayClaim = await RewardClaim.findOne({
    userId,
    type: 'daily',
    periodKey: todayKey,
  }).lean();

  const yesterdayClaim = await RewardClaim.findOne({
    userId,
    type: 'daily',
    periodKey: yesterdayKey,
  }).lean();

  const lastClaim = await RewardClaim.findOne({ userId, type: 'daily' })
    .sort({ createdAt: -1 })
    .lean();

  let currentStreakDay = 1;
  if (todayClaim) {
    currentStreakDay = todayClaim.streakDay;
  } else if (yesterdayClaim) {
    currentStreakDay = (yesterdayClaim.streakDay % 7) + 1;
  } else if (!lastClaim) {
    currentStreakDay = 1;
  }

  const spinsToday = await RewardClaim.countDocuments({
    userId,
    type: 'spin',
    periodKey: { $regex: `^${todayKey}:` },
  });

  const refillClaim = await RewardClaim.findOne({
    userId,
    type: 'refill',
    periodKey: todayKey,
  }).lean();

  return {
    dayKey: todayKey,
    resetTimezone: 'UTC (00:00 UTC)',
    dailyClaimedToday: Boolean(todayClaim),
    currentStreakDay,
    calendar: DEFAULT_REWARDS_CONFIG.dailyCalendar,
    spinsRemaining: Math.max(
      0,
      DEFAULT_REWARDS_CONFIG.dailySpinsPerDay - spinsToday,
    ),
    refillClaimedToday: Boolean(refillClaim),
  };
}

export async function claimDailyReward(rawUserId, now = new Date()) {
  const userId = String(rawUserId);
  const todayKey = getUtcDayKey(now);
  const yesterdayKey = getUtcYesterdayKey(now);

  const yesterdayClaim = await RewardClaim.findOne({
    userId,
    type: 'daily',
    periodKey: yesterdayKey,
  }).lean();
  const streakDay = yesterdayClaim
    ? (yesterdayClaim.streakDay % 7) + 1
    : 1;

  const rewardCfg =
    DEFAULT_REWARDS_CONFIG.dailyCalendar[streakDay - 1] ||
    DEFAULT_REWARDS_CONFIG.dailyCalendar[0];

  try {
    await RewardClaim.create({
      userId,
      type: 'daily',
      periodKey: todayKey,
      streakDay,
      meta: rewardCfg,
    });
  } catch (err) {
    if (err?.code === 11000) {
      return {
        ok: false,
        code: 'ALREADY_CLAIMED',
        message: 'Daily reward already claimed for today (UTC).',
      };
    }
    throw err;
  }

  if (rewardCfg.coins > 0) {
    await creditCoins({
      userId,
      amount: rewardCfg.coins,
      reason: 'earn',
      refType: 'daily_reward',
      refId: todayKey,
      idempotencyKey: `daily:coins:${userId}:${todayKey}`,
    });
  }
  if (rewardCfg.gems > 0) {
    await creditGems({
      userId,
      amount: rewardCfg.gems,
      reason: 'earn',
      refType: 'daily_reward',
      refId: todayKey,
      idempotencyKey: `daily:gems:${userId}:${todayKey}`,
    });
  }

  const wallet = await ensureWalletForUser(userId);
  return {
    ok: true,
    dayKey: todayKey,
    streakDay,
    reward: rewardCfg,
    wallet: { coins: wallet.coins, gems: wallet.gems },
  };
}

function pickWeightedSpinSlot(table) {
  const totalWeight = table.reduce((acc, s) => acc + (s.weight || 1), 0);
  let roll = crypto.randomInt(0, totalWeight);
  for (let i = 0; i < table.length; i += 1) {
    roll -= table[i].weight || 1;
    if (roll < 0) return { slot: table[i], index: i };
  }
  return { slot: table[0], index: 0 };
}

export async function spinDailyWheel(rawUserId, now = new Date()) {
  const userId = String(rawUserId);
  const todayKey = getUtcDayKey(now);
  const maxSpins = DEFAULT_REWARDS_CONFIG.dailySpinsPerDay;

  let slotIdx = -1;
  const { slot, index } = pickWeightedSpinSlot(
    DEFAULT_REWARDS_CONFIG.spinTable,
  );

  for (let attempt = 0; attempt < maxSpins; attempt += 1) {
    try {
      await RewardClaim.create({
        userId,
        type: 'spin',
        periodKey: `${todayKey}:${attempt}`,
        meta: { slotId: slot.id, amount: slot.amount, currency: slot.currency },
      });
      slotIdx = attempt;
      break;
    } catch (err) {
      if (err?.code !== 11000) throw err;
    }
  }

  if (slotIdx === -1) {
    return {
      ok: false,
      code: 'SPIN_LIMIT_REACHED',
      message: 'No daily spins remaining today (UTC).',
    };
  }

  const idempKey = `spin:${userId}:${todayKey}:${slotIdx}`;
  if (slot.currency === 'gems') {
    await creditGems({
      userId,
      amount: slot.amount,
      reason: 'earn',
      refType: 'daily_spin',
      refId: todayKey,
      idempotencyKey: idempKey,
    });
  } else {
    await creditCoins({
      userId,
      amount: slot.amount,
      reason: 'earn',
      refType: 'daily_spin',
      refId: todayKey,
      idempotencyKey: idempKey,
    });
  }

  const wallet = await ensureWalletForUser(userId);
  return {
    ok: true,
    segmentIndex: index,
    reward: {
      id: slot.id,
      label: slot.label,
      currency: slot.currency,
      amount: slot.amount,
    },
    spinsRemaining: Math.max(0, maxSpins - (slotIdx + 1)),
    wallet: { coins: wallet.coins, gems: wallet.gems },
  };
}

export async function claimCoinRefill(rawUserId, now = new Date()) {
  const userId = String(rawUserId);
  const todayKey = getUtcDayKey(now);
  const wallet = await ensureWalletForUser(userId);

  if (wallet.coins >= DEFAULT_REWARDS_CONFIG.refillMinThreshold) {
    return {
      ok: false,
      code: 'REFILL_NOT_ELIGIBLE',
      message: `Coin refill is available when balance is below ${DEFAULT_REWARDS_CONFIG.refillMinThreshold} coins.`,
    };
  }

  try {
    await RewardClaim.create({
      userId,
      type: 'refill',
      periodKey: todayKey,
      meta: { coins: DEFAULT_REWARDS_CONFIG.refillCoins },
    });
  } catch (err) {
    if (err?.code === 11000) {
      return {
        ok: false,
        code: 'ALREADY_CLAIMED',
        message: 'Daily safety-net coin refill already claimed today.',
      };
    }
    throw err;
  }

  const credit = await creditCoins({
    userId,
    amount: DEFAULT_REWARDS_CONFIG.refillCoins,
    reason: 'earn',
    refType: 'coin_refill',
    refId: todayKey,
    idempotencyKey: `refill:${userId}:${todayKey}`,
  });

  return {
    ok: true,
    coinsAdded: DEFAULT_REWARDS_CONFIG.refillCoins,
    wallet: { coins: credit.wallet.coins, gems: credit.wallet.gems },
  };
}

export async function claimRewardedAd({
  userId: rawUserId,
  verificationToken,
  now = new Date(),
  adsEnabledOverride,
}) {
  const enabled =
    adsEnabledOverride !== undefined
      ? adsEnabledOverride
      : process.env.REWARDED_ADS_ENABLED === 'true' ||
        DEFAULT_REWARDS_CONFIG.rewardedAdsEnabled;

  if (!enabled) {
    return {
      ok: false,
      code: 'FEATURE_DISABLED',
      message: 'Rewarded video ads are disabled pending policy review.',
    };
  }

  if (!verificationToken || typeof verificationToken !== 'string') {
    return {
      ok: false,
      code: 'INVALID_PAYLOAD',
      message: 'Ad verification token is required.',
    };
  }

  const userId = String(rawUserId);
  const todayKey = getUtcDayKey(now);
  const cap = DEFAULT_REWARDS_CONFIG.dailyAdCap;
  let claimedIdx = -1;
  for (let i = 0; i < cap; i += 1) {
    try {
      await RewardClaim.create({
        userId,
        type: 'rewarded_ad',
        periodKey: `${todayKey}:${i}`,
        meta: { coins: DEFAULT_REWARDS_CONFIG.rewardedAdCoins },
      });
      claimedIdx = i;
      break;
    } catch (err) {
      if (err?.code !== 11000) throw err;
    }
  }
  if (claimedIdx === -1) {
    return {
      ok: false,
      code: 'AD_CAP_REACHED',
      message: 'Daily rewarded ad cap reached.',
    };
  }

  const credit = await creditCoins({
    userId,
    amount: DEFAULT_REWARDS_CONFIG.rewardedAdCoins,
    reason: 'earn',
    refType: 'rewarded_ad',
    refId: todayKey,
    idempotencyKey: `ad:${userId}:${todayKey}:${claimedIdx}`,
  });

  return {
    ok: true,
    coinsAdded: DEFAULT_REWARDS_CONFIG.rewardedAdCoins,
    wallet: { coins: credit.wallet.coins, gems: credit.wallet.gems },
  };
}

export async function recordVerifiedMatchForRewards({
  userId: rawUserId,
  isWin,
  now = new Date(),
}) {
  const userId = String(rawUserId);
  const dayKey = getUtcDayKey(now);
  const weekKey = getUtcWeekKey(now);

  // First win of the day bonus
  if (isWin) {
    try {
      await RewardClaim.create({
        userId,
        type: 'first_win',
        periodKey: dayKey,
        meta: DEFAULT_REWARDS_CONFIG.firstWinBonus,
      });
      await creditCoins({
        userId,
        amount: DEFAULT_REWARDS_CONFIG.firstWinBonus.coins,
        reason: 'earn',
        refType: 'first_win',
        refId: dayKey,
        idempotencyKey: `first-win:coins:${userId}:${dayKey}`,
      });
      await creditGems({
        userId,
        amount: DEFAULT_REWARDS_CONFIG.firstWinBonus.gems,
        reason: 'earn',
        refType: 'first_win',
        refId: dayKey,
        idempotencyKey: `first-win:gems:${userId}:${dayKey}`,
      });
    } catch (err) {
      if (err?.code !== 11000) throw err;
    }
  }

  // Update configured missions
  for (const m of DEFAULT_REWARDS_CONFIG.missions) {
    const pKey = m.scope === 'weekly' ? weekKey : dayKey;
    const incBy =
      m.metric === 'matches_played'
        ? 1
        : m.metric === 'matches_won' && isWin
          ? 1
          : 0;
    if (incBy > 0) {
      await MissionProgress.findOneAndUpdate(
        { userId, missionId: m.id, periodKey: pKey },
        {
          $inc: { progress: incBy },
          $setOnInsert: { target: m.target, claimed: false },
        },
        { upsert: true },
      );
    }
  }

  // Update configured achievements
  for (const a of DEFAULT_REWARDS_CONFIG.achievements) {
    const incBy =
      a.metric === 'total_matches'
        ? 1
        : a.metric === 'total_wins' && isWin
          ? 1
          : 0;
    if (incBy > 0) {
      const updated = await UserAchievement.findOneAndUpdate(
        { userId, achievementId: a.id },
        {
          $inc: { progress: incBy },
          $setOnInsert: { target: a.target, claimed: false },
        },
        { upsert: true, returnDocument: 'after' },
      );
      if (updated && updated.progress >= a.target && !updated.unlockedAt) {
        await UserAchievement.updateOne(
          { _id: updated._id, unlockedAt: null },
          { $set: { unlockedAt: new Date() } },
        );
      }
    }
  }
}

export async function getMissionsForUser(rawUserId, now = new Date()) {
  const userId = String(rawUserId);
  const dayKey = getUtcDayKey(now);
  const weekKey = getUtcWeekKey(now);

  const docs = await MissionProgress.find({
    userId,
    periodKey: { $in: [dayKey, weekKey] },
  }).lean();
  const byKey = new Map(docs.map((d) => [`${d.missionId}:${d.periodKey}`, d]));

  return DEFAULT_REWARDS_CONFIG.missions.map((m) => {
    const pKey = m.scope === 'weekly' ? weekKey : dayKey;
    const doc = byKey.get(`${m.id}:${pKey}`);
    const progress = Math.min(m.target, doc?.progress ?? 0);
    return {
      id: m.id,
      scope: m.scope,
      periodKey: pKey,
      title: m.title,
      progress,
      target: m.target,
      completed: progress >= m.target,
      claimed: Boolean(doc?.claimed),
      reward: m.reward,
    };
  });
}

export async function claimMissionReward(
  rawUserId,
  missionId,
  now = new Date(),
) {
  const userId = String(rawUserId);
  const def = DEFAULT_REWARDS_CONFIG.missions.find((m) => m.id === missionId);
  if (!def) {
    return { ok: false, code: 'NOT_FOUND', message: 'Mission not found.' };
  }
  const pKey =
    def.scope === 'weekly' ? getUtcWeekKey(now) : getUtcDayKey(now);

  const updated = await MissionProgress.findOneAndUpdate(
    {
      userId,
      missionId,
      periodKey: pKey,
      progress: { $gte: def.target },
      claimed: false,
    },
    { $set: { claimed: true, claimedAt: new Date() } },
    { returnDocument: 'after' },
  );

  if (!updated) {
    const cur = await MissionProgress.findOne({
      userId,
      missionId,
      periodKey: pKey,
    }).lean();
    if (cur?.claimed) {
      return {
        ok: false,
        code: 'ALREADY_CLAIMED',
        message: 'Mission reward already claimed.',
      };
    }
    return {
      ok: false,
      code: 'MISSION_INCOMPLETE',
      message: 'Mission target not yet reached.',
    };
  }

  if (def.reward.coins > 0) {
    await creditCoins({
      userId,
      amount: def.reward.coins,
      reason: 'earn',
      refType: 'mission',
      refId: `${missionId}:${pKey}`,
      idempotencyKey: `mission:coins:${userId}:${missionId}:${pKey}`,
    });
  }
  if (def.reward.gems > 0) {
    await creditGems({
      userId,
      amount: def.reward.gems,
      reason: 'earn',
      refType: 'mission',
      refId: `${missionId}:${pKey}`,
      idempotencyKey: `mission:gems:${userId}:${missionId}:${pKey}`,
    });
  }

  const wallet = await ensureWalletForUser(userId);
  return {
    ok: true,
    missionId,
    reward: def.reward,
    wallet: { coins: wallet.coins, gems: wallet.gems },
  };
}

export async function getAchievementsForUser(rawUserId) {
  const userId = String(rawUserId);
  const docs = await UserAchievement.find({ userId }).lean();
  const byId = new Map(docs.map((d) => [d.achievementId, d]));

  return DEFAULT_REWARDS_CONFIG.achievements.map((a) => {
    const doc = byId.get(a.id);
    const progress = Math.min(a.target, doc?.progress ?? 0);
    return {
      id: a.id,
      title: a.title,
      progress,
      target: a.target,
      unlocked: progress >= a.target,
      claimed: Boolean(doc?.claimed),
      reward: a.reward,
    };
  });
}

export async function claimAchievementReward(rawUserId, achievementId) {
  const userId = String(rawUserId);
  const def = DEFAULT_REWARDS_CONFIG.achievements.find(
    (a) => a.id === achievementId,
  );
  if (!def) {
    return { ok: false, code: 'NOT_FOUND', message: 'Achievement not found.' };
  }

  const updated = await UserAchievement.findOneAndUpdate(
    {
      userId,
      achievementId,
      progress: { $gte: def.target },
      claimed: false,
    },
    { $set: { claimed: true } },
    { returnDocument: 'after' },
  );

  if (!updated) {
    const cur = await UserAchievement.findOne({ userId, achievementId }).lean();
    if (cur?.claimed) {
      return {
        ok: false,
        code: 'ALREADY_CLAIMED',
        message: 'Achievement reward already claimed.',
      };
    }
    return {
      ok: false,
      code: 'ACHIEVEMENT_LOCKED',
      message: 'Achievement not yet unlocked.',
    };
  }

  if (def.reward.coins > 0) {
    await creditCoins({
      userId,
      amount: def.reward.coins,
      reason: 'earn',
      refType: 'achievement',
      refId: achievementId,
      idempotencyKey: `ach:coins:${userId}:${achievementId}`,
    });
  }
  if (def.reward.gems > 0) {
    await creditGems({
      userId,
      amount: def.reward.gems,
      reason: 'earn',
      refType: 'achievement',
      refId: achievementId,
      idempotencyKey: `ach:gems:${userId}:${achievementId}`,
    });
  }

  const wallet = await ensureWalletForUser(userId);
  return {
    ok: true,
    achievementId,
    reward: def.reward,
    wallet: { coins: wallet.coins, gems: wallet.gems },
  };
}
