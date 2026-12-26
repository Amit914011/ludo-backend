import Block from '../models/Block.js';
import Friendship from '../models/Friendship.js';
import Report from '../models/Report.js';
import User from '../models/User.js';
import UserPrivacy from '../models/UserPrivacy.js';
import { DEFAULT_QUICK_CHAT_CONFIG } from './configService.js';

export function makePairKey(userA, userB) {
  const a = String(userA);
  const b = String(userB);
  return a < b ? `${a}:${b}` : `${b}:${a}`;
}

function summarizeUser(user) {
  if (!user) return null;
  return {
    userId: String(user._id),
    username: user.username,
    displayName: user.displayName || user.username,
    playerId: user.playerId || null,
    avatar: user.avatar || 'default',
    level: user.level || 1,
    rating: user.competitive?.rating ?? 1000,
  };
}

export async function isBlockedBetween(userA, userB) {
  const a = String(userA);
  const b = String(userB);
  if (a === b) return false;
  const hit = await Block.findOne({
    $or: [
      { blockerId: a, blockedId: b },
      { blockerId: b, blockedId: a },
    ],
  }).lean();
  return Boolean(hit);
}

export async function getBlockedSetForUser(userId) {
  const uid = String(userId);
  const rows = await Block.find({
    $or: [{ blockerId: uid }, { blockedId: uid }],
  }).lean();
  const set = new Set();
  for (const r of rows) {
    set.add(r.blockerId === uid ? r.blockedId : r.blockerId);
  }
  return set;
}

export async function getPrivacySettings(userId) {
  const uid = String(userId);
  const doc = await UserPrivacy.findOne({ userId: uid }).lean();
  return {
    showOnlineStatus: doc ? doc.showOnlineStatus !== false : true,
  };
}

export async function updatePrivacySettings(userId, { showOnlineStatus }) {
  const uid = String(userId);
  const doc = await UserPrivacy.findOneAndUpdate(
    { userId: uid },
    { $set: { showOnlineStatus: Boolean(showOnlineStatus) } },
    { upsert: true, returnDocument: 'after' },
  ).lean();
  return {
    showOnlineStatus: doc.showOnlineStatus !== false,
  };
}

export async function sendFriendRequest({ requesterId, targetPlayerId }) {
  const reqId = String(requesterId);
  const code = String(targetPlayerId || '').trim().toUpperCase();
  if (!code) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_PLAYER_ID',
      message: 'Player ID is required.',
    };
  }

  const target = await User.findOne({
    playerId: code,
    accountStatus: 'active',
  })
    .select('_id username displayName playerId avatar level competitive.rating')
    .lean();

  if (!target) {
    return {
      ok: false,
      status: 404,
      code: 'USER_NOT_FOUND',
      message: 'Player not found.',
    };
  }

  const targetId = String(target._id);
  if (targetId === reqId) {
    return {
      ok: false,
      status: 400,
      code: 'SELF_ADD_NOT_ALLOWED',
      message: 'You cannot add yourself as a friend.',
    };
  }

  if (await isBlockedBetween(reqId, targetId)) {
    return {
      ok: false,
      status: 403,
      code: 'BLOCKED',
      message: 'Unable to send friend request due to block settings.',
    };
  }

  const pairKey = makePairKey(reqId, targetId);
  const existing = await Friendship.findOne({ pairKey });
  if (existing) {
    if (existing.status === 'accepted') {
      return {
        ok: false,
        status: 409,
        code: 'ALREADY_FRIENDS',
        message: 'You are already friends with this player.',
      };
    }
    if (existing.status === 'pending') {
      return {
        ok: false,
        status: 409,
        code: 'REQUEST_ALREADY_PENDING',
        message: 'A friend request is already pending between you.',
      };
    }
    existing.requesterId = reqId;
    existing.recipientId = targetId;
    existing.status = 'pending';
    existing.acceptedAt = null;
    await existing.save();
    return {
      ok: true,
      friendship: {
        id: String(existing._id),
        status: existing.status,
        target: summarizeUser(target),
      },
    };
  }

  const created = await Friendship.create({
    pairKey,
    requesterId: reqId,
    recipientId: targetId,
    status: 'pending',
  });

  return {
    ok: true,
    friendship: {
      id: String(created._id),
      status: created.status,
      target: summarizeUser(target),
    },
  };
}

export async function respondFriendRequest({ userId, friendshipId, action }) {
  const uid = String(userId);
  if (action !== 'accept' && action !== 'decline') {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_ACTION',
      message: 'Action must be accept or decline.',
    };
  }

  const doc = await Friendship.findById(friendshipId);
  if (!doc || doc.recipientId !== uid || doc.status !== 'pending') {
    return {
      ok: false,
      status: 404,
      code: 'REQUEST_NOT_FOUND',
      message: 'Pending friend request not found.',
    };
  }

  if (action === 'accept' && (await isBlockedBetween(uid, doc.requesterId))) {
    return {
      ok: false,
      status: 403,
      code: 'BLOCKED',
      message: 'Cannot accept request while blocked.',
    };
  }

  doc.status = action === 'accept' ? 'accepted' : 'declined';
  doc.acceptedAt = action === 'accept' ? new Date() : null;
  await doc.save();

  return {
    ok: true,
    friendship: {
      id: String(doc._id),
      status: doc.status,
      requesterId: doc.requesterId,
      recipientId: doc.recipientId,
    },
  };
}

export async function removeFriend({ userId, friendUserId }) {
  const uid = String(userId);
  const fid = String(friendUserId);
  const pairKey = makePairKey(uid, fid);
  const res = await Friendship.deleteOne({ pairKey, status: 'accepted' });
  if (!res.deletedCount) {
    return {
      ok: false,
      status: 404,
      code: 'FRIEND_NOT_FOUND',
      message: 'Friendship not found.',
    };
  }
  return { ok: true, removedUserId: fid };
}

export async function getFriendIds(userId) {
  const uid = String(userId);
  const rows = await Friendship.find({
    status: 'accepted',
    $or: [{ requesterId: uid }, { recipientId: uid }],
  }).lean();
  return rows.map((r) => (r.requesterId === uid ? r.recipientId : r.requesterId));
}

export async function listFriendsAndRequests({ userId, getPresence }) {
  const uid = String(userId);
  const [acceptedRows, incomingRows, outgoingRows, privacy] = await Promise.all([
    Friendship.find({
      status: 'accepted',
      $or: [{ requesterId: uid }, { recipientId: uid }],
    }).lean(),
    Friendship.find({ status: 'pending', recipientId: uid }).lean(),
    Friendship.find({ status: 'pending', requesterId: uid }).lean(),
    getPrivacySettings(uid),
  ]);

  const userIds = new Set();
  for (const r of acceptedRows) {
    userIds.add(r.requesterId === uid ? r.recipientId : r.requesterId);
  }
  for (const r of incomingRows) userIds.add(r.requesterId);
  for (const r of outgoingRows) userIds.add(r.recipientId);

  const idArr = Array.from(userIds);
  const [users, privacies] = await Promise.all([
    idArr.length
      ? User.find({ _id: { $in: idArr } })
          .select('_id username displayName playerId avatar level competitive.rating')
          .lean()
      : [],
    idArr.length ? UserPrivacy.find({ userId: { $in: idArr } }).lean() : [],
  ]);

  const userMap = new Map(users.map((u) => [String(u._id), summarizeUser(u)]));
  const privacyMap = new Map(
    privacies.map((p) => [p.userId, p.showOnlineStatus !== false]),
  );

  const friends = acceptedRows
    .map((r) => {
      const fid = r.requesterId === uid ? r.recipientId : r.requesterId;
      const summary = userMap.get(fid);
      if (!summary) return null;
      const allowsPresence = privacyMap.get(fid) !== false;
      const rawPresence = allowsPresence && getPresence ? getPresence(fid) : null;
      const presence = allowsPresence
        ? rawPresence?.status || 'offline'
        : 'offline';
      return {
        ...summary,
        friendshipId: String(r._id),
        presence,
      };
    })
    .filter(Boolean);

  const incoming = incomingRows
    .map((r) => ({
      id: String(r._id),
      createdAt: r.createdAt,
      user: userMap.get(r.requesterId) || null,
    }))
    .filter((r) => r.user !== null);

  const outgoing = outgoingRows
    .map((r) => ({
      id: String(r._id),
      createdAt: r.createdAt,
      user: userMap.get(r.recipientId) || null,
    }))
    .filter((r) => r.user !== null);

  return {
    friends,
    requests: { incoming, outgoing },
    privacy,
  };
}

export async function blockUser({ blockerId, targetUserId, reason = '' }) {
  const bid = String(blockerId);
  const tid = String(targetUserId || '').trim();
  if (!tid) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_TARGET',
      message: 'targetUserId is required.',
    };
  }
  if (bid === tid) {
    return {
      ok: false,
      status: 400,
      code: 'SELF_BLOCK_NOT_ALLOWED',
      message: 'You cannot block yourself.',
    };
  }

  await Block.findOneAndUpdate(
    { blockerId: bid, blockedId: tid },
    { $set: { reason: String(reason || '').slice(0, 200) } },
    { upsert: true, returnDocument: 'after' },
  );

  // Blocking removes any existing friendship or pending request.
  await Friendship.deleteOne({ pairKey: makePairKey(bid, tid) });

  return { ok: true, blockedUserId: tid };
}

export async function unblockUser({ blockerId, targetUserId }) {
  const bid = String(blockerId);
  const tid = String(targetUserId || '').trim();
  await Block.deleteOne({ blockerId: bid, blockedId: tid });
  return { ok: true, unblockedUserId: tid };
}

export async function listBlocks(blockerId) {
  const bid = String(blockerId);
  const rows = await Block.find({ blockerId: bid }).sort({ createdAt: -1 }).lean();
  const ids = rows.map((r) => r.blockedId);
  const users = ids.length
    ? await User.find({ _id: { $in: ids } })
        .select('_id username displayName playerId avatar level')
        .lean()
    : [];
  const userMap = new Map(users.map((u) => [String(u._id), summarizeUser(u)]));
  return rows.map((r) => ({
    blockedUserId: r.blockedId,
    reason: r.reason || '',
    createdAt: r.createdAt,
    user: userMap.get(r.blockedId) || null,
  }));
}

export async function createReport({
  reporterId,
  targetUserId,
  matchId = null,
  reason,
  details = '',
}) {
  const rid = String(reporterId);
  const tid = String(targetUserId || '').trim();
  const cleanReason = String(reason || '').trim();
  if (!tid || !cleanReason) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_REPORT',
      message: 'targetUserId and reason are required.',
    };
  }
  if (rid === tid) {
    return {
      ok: false,
      status: 400,
      code: 'SELF_REPORT_NOT_ALLOWED',
      message: 'You cannot report yourself.',
    };
  }

  const report = await Report.create({
    reporterId: rid,
    targetUserId: tid,
    matchId: matchId ? String(matchId).trim() : null,
    reason: cleanReason.slice(0, 200),
    details: String(details || '').trim().slice(0, 500),
    status: 'open',
  });

  return {
    ok: true,
    report: {
      id: String(report._id),
      reporterId: report.reporterId,
      targetUserId: report.targetUserId,
      matchId: report.matchId,
      reason: report.reason,
      status: report.status,
      createdAt: report.createdAt,
    },
  };
}

export function getQuickChatCatalogue() {
  return DEFAULT_QUICK_CHAT_CONFIG;
}

export function validateQuickChatItem({ kind, id }) {
  const list =
    kind === 'emoji'
      ? DEFAULT_QUICK_CHAT_CONFIG.emojis
      : DEFAULT_QUICK_CHAT_CONFIG.messages;
  return list.find((item) => item.id === id) || null;
}
