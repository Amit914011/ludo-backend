import mongoose from 'mongoose';
import LeaderboardSnapshot from '../models/LeaderboardSnapshot.js';
import Match from '../models/Match.js';
import Progress from '../models/Progress.js';
import User from '../models/User.js';
import { getUserProgressSummary } from './progressService.js';
import { getUtcWeekKey } from './rewardsService.js';
import { getEquippedCosmeticsForUser } from './shopService.js';
import { creditCoins } from './walletService.js';

export async function getMatchHistoryForUser(
  rawUserId,
  { cursor = null, limit = 20 } = {},
) {
  const userId = String(rawUserId);
  const safeLimit = Math.min(50, Math.max(1, Number(limit) || 20));
  const query = {
    'players.userId': userId,
    status: { $in: ['finished', 'abandoned'] },
  };
  if (cursor) {
    if (!mongoose.Types.ObjectId.isValid(cursor)) {
      return { ok: false, code: 'INVALID_CURSOR', message: 'Invalid cursor.' };
    }
    query._id = { $lt: new mongoose.Types.ObjectId(cursor) };
  }

  const rows = await Match.find(query)
    .sort({ _id: -1 })
    .limit(safeLimit + 1)
    .lean();

  const hasMore = rows.length > safeLimit;
  const items = hasMore ? rows.slice(0, safeLimit) : rows;
  const nextCursor = hasMore ? String(items[items.length - 1]._id) : null;

  return {
    ok: true,
    items: items.map((m) => {
      const myRank = (m.ranking || []).find((r) => r.userId === userId);
      const myReward = (m.rewards || []).find((r) => r.userId === userId);
      return {
        id: String(m._id),
        matchId: m.matchId,
        kind: m.kind || 'quick_match',
        tier: m.tier || 'free',
        entryFee: m.entryFee || 0,
        status: m.status,
        endedReason: m.endedReason || null,
        myRank: myRank?.rank ?? null,
        myCoinsReward: myReward?.coins ?? 0,
        playerCount: (m.players || []).length,
        settledAt: m.settledAt || m.updatedAt,
      };
    }),
    nextCursor,
    hasMore,
  };
}

export async function getMatchDetailForUser(rawUserId, matchId) {
  const userId = String(rawUserId);
  const m = await Match.findOne({
    matchId,
    'players.userId': userId,
  }).lean();
  if (!m) {
    return { ok: false, code: 'NOT_FOUND', message: 'Match not found.' };
  }
  return {
    ok: true,
    match: {
      matchId: m.matchId,
      kind: m.kind || 'quick_match',
      tier: m.tier || 'free',
      entryFee: m.entryFee || 0,
      prizePool: m.prizePool || 0,
      status: m.status,
      endedReason: m.endedReason,
      players: (m.players || []).map((p) => ({
        userId: p.userId,
        displayName: p.displayName,
        color: p.color,
      })),
      ranking: m.ranking || [],
      rewards: m.rewards || [],
      settledAt: m.settledAt,
    },
  };
}

export async function getMyFullProfile(rawUserId) {
  const userId = String(rawUserId);
  const user = await User.findById(userId)
    .select(
      'username displayName playerId avatar profileImageUrl countryCode level experience wallet',
    )
    .lean();
  if (!user) return null;

  const progress = await getUserProgressSummary(userId);
  const equipped = await getEquippedCosmeticsForUser(userId);
  const played = progress.stats?.matchesPlayed || 0;
  const wins = progress.stats?.wins || 0;

  return {
    id: String(user._id),
    username: user.username,
    displayName: user.displayName || user.username,
    playerId: user.playerId || null,
    avatar: user.avatar || 'default',
    profileImageUrl: user.profileImageUrl || null,
    countryCode: user.countryCode || null,
    level: progress.level,
    xp: progress.xp,
    nextLevelXp: progress.nextLevelXp,
    equipped,
    stats: {
      ...progress.stats,
      winRate: played > 0 ? Math.round((wins / played) * 100) : 0,
    },
  };
}

export async function getPublicProfileByPlayerId(playerId) {
  const cleanId = String(playerId || '').trim().toUpperCase();
  const user = await User.findOne({
    playerId: cleanId,
    accountStatus: 'active',
  })
    .select('_id displayName username playerId avatar countryCode')
    .lean();
  if (!user) return null;

  const progress = await getUserProgressSummary(user._id);
  const equipped = await getEquippedCosmeticsForUser(user._id);
  const isPrivate = user.avatar === 'private_profile';

  return {
    playerId: user.playerId,
    displayName: user.displayName || user.username,
    countryCode: isPrivate ? null : user.countryCode || null,
    level: progress.level,
    equipped,
    stats: isPrivate
      ? null
      : {
          matchesPlayed: progress.stats?.matchesPlayed || 0,
          wins: progress.stats?.wins || 0,
          bestStreak: progress.stats?.bestStreak || 0,
        },
  };
}

export async function getLeaderboard({
  type = 'weekly',
  scope = 'global',
  userId: rawUserId,
  countryCode = null,
  friendIds = null,
  limit = 25,
} = {}) {
  const userId = rawUserId ? String(rawUserId) : null;
  const safeLimit = Math.min(50, Math.max(1, Number(limit) || 25));

  const userFilter = { accountStatus: 'active' };
  if (scope === 'country' && countryCode) {
    userFilter.countryCode = String(countryCode).toUpperCase();
  } else if (scope === 'friends' && Array.isArray(friendIds)) {
    const allowedIds = [...new Set([...friendIds, ...(userId ? [userId] : [])])]
      .filter((id) => mongoose.Types.ObjectId.isValid(id))
      .map((id) => new mongoose.Types.ObjectId(id));
    userFilter._id = { $in: allowedIds };
  }

  const users = await User.find(userFilter)
    .select('_id displayName username playerId countryCode level')
    .lean();
  const userIds = users.map((u) => String(u._id));
  const userMap = new Map(users.map((u) => [String(u._id), u]));

  const progresses = await Progress.find({ userId: { $in: userIds } }).lean();
  const progMap = new Map(progresses.map((p) => [p.userId, p]));

  const rows = userIds.map((uid) => {
    const u = userMap.get(uid);
    const p = progMap.get(uid);
    const wins = p?.stats?.wins || 0;
    const xp = p?.xp || 0;
    const score =
      type === 'all_time' ? wins * 100 + xp : wins * 100 + Math.floor(xp / 2);
    return {
      userId: uid,
      displayName: u.displayName || u.username,
      playerId: u.playerId || null,
      countryCode: u.countryCode || null,
      level: p?.level || u.level || 1,
      wins,
      score,
    };
  });

  rows.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (b.wins !== a.wins) return b.wins - a.wins;
    return a.userId.localeCompare(b.userId);
  });

  const ranked = rows.map((r, idx) => ({ rank: idx + 1, ...r }));
  const myEntry = userId ? ranked.find((r) => r.userId === userId) || null : null;

  return {
    type,
    scope,
    entries: ranked.slice(0, safeLimit),
    myRank: myEntry,
  };
}

const WEEKLY_PRIZES = [500, 300, 150];

export async function settleWeeklyLeaderboard({
  periodKey = getUtcWeekKey(),
} = {}) {
  const existing = await LeaderboardSnapshot.findOne({
    type: 'weekly',
    periodKey,
  }).lean();
  if (existing) {
    return { ok: true, idempotent: true, snapshot: existing };
  }

  const lb = await getLeaderboard({ type: 'weekly', scope: 'global', limit: 3 });
  const winners = lb.entries.slice(0, 3);

  try {
    const snapshot = await LeaderboardSnapshot.create({
      type: 'weekly',
      periodKey,
      entries: winners,
    });

    for (let i = 0; i < winners.length; i += 1) {
      const prize = WEEKLY_PRIZES[i] || 0;
      if (prize > 0) {
        await creditCoins({
          userId: winners[i].userId,
          amount: prize,
          reason: 'earn',
          refType: 'leaderboard',
          refId: `weekly:${periodKey}`,
          idempotencyKey: `lb:weekly:${periodKey}:${winners[i].userId}`,
        });
      }
    }

    return { ok: true, idempotent: false, snapshot };
  } catch (err) {
    if (err?.code === 11000) {
      const snap = await LeaderboardSnapshot.findOne({
        type: 'weekly',
        periodKey,
      }).lean();
      return { ok: true, idempotent: true, snapshot: snap };
    }
    throw err;
  }
}
