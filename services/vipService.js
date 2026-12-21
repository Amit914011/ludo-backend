import Progress from '../models/Progress.js';
import UserTag from '../models/UserTag.js';
import VipGrant from '../models/VipGrant.js';
import VipPerkClaim from '../models/VipPerkClaim.js';
import { creditCoins } from './walletService.js';

export const DEFAULT_VIP_CONFIG = {
  thresholds: [0, 200, 800, 2500, 7000, 15000],
  points: {
    matchPlayed: 5,
    win: 10,
    missionClaim: 10,
    levelUp: 50,
    tournamentParticipation: 25,
  },
  maxEquippedBadges: 3,
  perks: [
    {
      id: 'perk_vip1_daily',
      minTier: 1,
      name: 'VIP 1 Daily Bonus',
      description: 'Claim +50 bonus coins once per day.',
      period: 'daily',
      coins: 50,
    },
    {
      id: 'perk_vip2_spin',
      minTier: 2,
      name: 'VIP 2 Spin Stipend',
      description: 'Claim +100 bonus coins once per day.',
      period: 'daily',
      coins: 100,
    },
    {
      id: 'perk_vip3_theme',
      minTier: 3,
      name: 'VIP 3 Lounge Gift',
      description: 'Early tournament window + 200 weekly coins.',
      period: 'weekly',
      coins: 200,
    },
    {
      id: 'perk_vip4_friends',
      minTier: 4,
      name: 'VIP 4 Social Chest',
      description: 'Extra friend slots + 400 weekly coins.',
      period: 'weekly',
      coins: 400,
    },
    {
      id: 'perk_vip5_royal',
      minTier: 5,
      name: 'VIP 5 Royal Tribute',
      description: 'Royal profile ring + 750 weekly coins.',
      period: 'weekly',
      coins: 750,
    },
  ],
};

export const DEFAULT_TAGS_CATALOGUE = [
  {
    id: 'tag_champion',
    kind: 'title',
    name: 'Champion',
    howToEarn: 'Win a tournament',
    moderationOnly: false,
  },
  {
    id: 'tag_lucky_six',
    kind: 'badge',
    name: 'Lucky Six',
    howToEarn: 'Roll 100 sixes in online matches',
    moderationOnly: false,
  },
  {
    id: 'tag_token_hunter',
    kind: 'badge',
    name: 'Token Hunter',
    howToEarn: 'Capture 200 opponent tokens',
    moderationOnly: false,
  },
  {
    id: 'tag_marathoner',
    kind: 'badge',
    name: 'Marathoner',
    howToEarn: 'Play 500 online matches',
    moderationOnly: false,
  },
  {
    id: 'tag_streak_master',
    kind: 'badge',
    name: 'Streak Master',
    howToEarn: 'Reach a 7-day login streak',
    moderationOnly: false,
  },
  {
    id: 'tag_verified',
    kind: 'badge',
    name: 'Verified',
    howToEarn: 'Assigned by moderation staff',
    moderationOnly: true,
  },
  {
    id: 'tag_staff',
    kind: 'title',
    name: 'Staff',
    howToEarn: 'Assigned by Ludo Arena admins',
    moderationOnly: true,
  },
];

export function computeVipTier(vipPoints, thresholds = DEFAULT_VIP_CONFIG.thresholds) {
  let tier = 0;
  for (let i = 0; i < thresholds.length; i += 1) {
    if (vipPoints >= thresholds[i]) {
      tier = i;
    }
  }
  return tier;
}

export function getCurrentPeriodKey(period) {
  const now = new Date();
  const y = now.getUTCFullYear();
  const m = String(now.getUTCMonth() + 1).padStart(2, '0');
  const d = String(now.getUTCDate()).padStart(2, '0');
  if (period === 'weekly') {
    const day = now.getUTCDay() || 7;
    const monday = new Date(now);
    monday.setUTCDate(now.getUTCDate() - day + 1);
    return `w-${monday.toISOString().slice(0, 10)}`;
  }
  return `d-${y}-${m}-${d}`;
}

export async function grantVipPoints({ userId, sourceKey, points, reason }) {
  const uid = String(userId);
  const pts = Math.floor(points || 0);
  if (pts <= 0 || !sourceKey) {
    return { ok: false, code: 'INVALID_GRANT', message: 'Invalid VIP grant.' };
  }

  try {
    await VipGrant.create({ userId: uid, sourceKey, points: pts, reason });
  } catch (err) {
    if (err?.code === 11000) {
      const prog = await Progress.findOne({ userId: uid }).lean();
      return {
        ok: true,
        idempotent: true,
        vipPoints: prog?.vipPoints ?? 0,
        vipTier: prog?.vipTier ?? 0,
      };
    }
    throw err;
  }

  const updated = await Progress.findOneAndUpdate(
    { userId: uid },
    { $inc: { vipPoints: pts } },
    { upsert: true, returnDocument: 'after' },
  );

  const newTier = computeVipTier(updated.vipPoints);
  if (newTier !== updated.vipTier) {
    updated.vipTier = newTier;
    await updated.save();
  }

  return {
    ok: true,
    idempotent: false,
    vipPoints: updated.vipPoints,
    vipTier: updated.vipTier,
  };
}

export async function claimVipPerk({ userId, perkId, periodKeyOverride = null }) {
  const uid = String(userId);
  const perk = DEFAULT_VIP_CONFIG.perks.find((p) => p.id === perkId);
  if (!perk) {
    return { ok: false, status: 404, code: 'PERK_NOT_FOUND', message: 'Perk not found.' };
  }

  const prog = await Progress.findOne({ userId: uid }).lean();
  const tier = prog?.vipTier ?? 0;
  if (tier < perk.minTier) {
    return {
      ok: false,
      status: 403,
      code: 'VIP_TIER_TOO_LOW',
      message: `Requires VIP ${perk.minTier}.`,
    };
  }

  const periodKey = periodKeyOverride || getCurrentPeriodKey(perk.period);
  try {
    await VipPerkClaim.create({
      userId: uid,
      perkId: perk.id,
      periodKey,
      coinsGranted: perk.coins,
    });
  } catch (err) {
    if (err?.code === 11000) {
      return {
        ok: false,
        status: 409,
        code: 'PERK_ALREADY_CLAIMED',
        message: 'Perk already claimed for this period.',
      };
    }
    throw err;
  }

  if (perk.coins > 0) {
    await creditCoins({
      userId: uid,
      amount: perk.coins,
      reason: 'vip_perk',
      refType: 'vip_perk',
      refId: perk.id,
      idempotencyKey: `vip:perk:${uid}:${perk.id}:${periodKey}`,
    });
  }

  return { ok: true, perk, periodKey, coinsGranted: perk.coins };
}

export async function grantTagToUser({
  userId,
  tagId,
  grantedBy = 'system',
  isAdmin = false,
}) {
  const uid = String(userId);
  const def = DEFAULT_TAGS_CATALOGUE.find((t) => t.id === tagId);
  if (!def) {
    return { ok: false, status: 404, code: 'TAG_NOT_FOUND', message: 'Tag not found.' };
  }
  if (def.moderationOnly && !isAdmin) {
    return {
      ok: false,
      status: 403,
      code: 'ADMIN_ONLY_TAG',
      message: 'Moderation tags can only be assigned by an admin.',
    };
  }

  const doc = await UserTag.findOneAndUpdate(
    { userId: uid, tagId: def.id },
    {
      $setOnInsert: {
        kind: def.kind,
        name: def.name,
        moderationOnly: def.moderationOnly,
        equipped: false,
        grantedBy,
      },
    },
    { upsert: true, returnDocument: 'after' },
  ).lean();

  return { ok: true, tag: doc };
}

export async function equipUserTag({ userId, tagId, equipped = true }) {
  const uid = String(userId);
  const owned = await UserTag.findOne({ userId: uid, tagId });
  if (!owned) {
    return {
      ok: false,
      status: 403,
      code: 'TAG_NOT_OWNED',
      message: 'You have not earned this tag.',
    };
  }

  if (equipped) {
    if (owned.kind === 'title') {
      await UserTag.updateMany(
        { userId: uid, kind: 'title', tagId: { $ne: tagId } },
        { $set: { equipped: false } },
      );
    } else if (!owned.equipped) {
      const equippedCount = await UserTag.countDocuments({
        userId: uid,
        kind: 'badge',
        equipped: true,
      });
      if (equippedCount >= DEFAULT_VIP_CONFIG.maxEquippedBadges) {
        return {
          ok: false,
          status: 400,
          code: 'MAX_BADGES_EQUIPPED',
          message: `You can equip up to ${DEFAULT_VIP_CONFIG.maxEquippedBadges} badges.`,
        };
      }
    }
  }

  owned.equipped = Boolean(equipped);
  await owned.save();
  return { ok: true, tag: owned.toObject() };
}

export async function getVipAndTagsSummary(userId) {
  const uid = String(userId);
  const [prog, ownedTags, claims] = await Promise.all([
    Progress.findOne({ userId: uid }).lean(),
    UserTag.find({ userId: uid }).lean(),
    VipPerkClaim.find({ userId: uid }).lean(),
  ]);

  const vipPoints = prog?.vipPoints ?? 0;
  const vipTier = computeVipTier(vipPoints);
  const nextThreshold = DEFAULT_VIP_CONFIG.thresholds[vipTier + 1] ?? null;
  const claimSet = new Set(claims.map((c) => `${c.perkId}:${c.periodKey}`));

  const perks = DEFAULT_VIP_CONFIG.perks.map((p) => {
    const pk = getCurrentPeriodKey(p.period);
    return {
      ...p,
      unlocked: vipTier >= p.minTier,
      claimedThisPeriod: claimSet.has(`${p.id}:${pk}`),
    };
  });

  const ownedMap = new Map(ownedTags.map((t) => [t.tagId, t]));
  const catalogue = DEFAULT_TAGS_CATALOGUE.map((def) => {
    const own = ownedMap.get(def.id);
    return {
      ...def,
      owned: Boolean(own),
      equipped: Boolean(own?.equipped),
    };
  });

  const equippedTitle = ownedTags.find((t) => t.kind === 'title' && t.equipped)?.name || null;
  const equippedBadges = ownedTags
    .filter((t) => t.kind === 'badge' && t.equipped)
    .map((t) => t.name);

  return {
    vipPoints,
    vipTier,
    nextTierPoints: nextThreshold,
    thresholds: DEFAULT_VIP_CONFIG.thresholds,
    perks,
    catalogue,
    equippedTitle,
    equippedBadges,
  };
}
