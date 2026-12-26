import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import { Server } from 'socket.io';
import Match from '../models/Match.js';
import MatchEvent from '../models/MatchEvent.js';
import Progress from '../models/Progress.js';
import User from '../models/User.js';
import { getRuleset } from '../game/rulesets.js';
import {
  getQueueCooldown,
  hashDeviceId,
  recordLeaveOrAfk,
} from '../services/fairPlayService.js';
import { getTiersPublicConfig, isModeEnabled } from '../services/configService.js';
import {
  commitTierEntry,
  releaseTierEntry,
  reserveTierEntry,
} from '../services/matchSettlementService.js';
import {
  computeMatchXpAwards,
  grantMatchXp,
} from '../services/progressService.js';
import { recordVerifiedMatchForRewards } from '../services/rewardsService.js';
import {
  getBlockedSetForUser,
  isBlockedBetween,
  validateQuickChatItem,
} from '../services/socialService.js';
import { createMatchmakingService } from './matchmakingService.js';
import { createOnlineMatchService } from './onlineMatchService.js';
import { createTeamCommsService } from './teamCommsService.js';
import {
  REGISTERED_CLIENT_EVENTS,
  validateSocketPayload,
} from './schemas.js';

const DEFAULT_RATE_WINDOW_MS = 5000;
const DEFAULT_RATE_MAX_EVENTS = 25;
const MAX_ACTION_CACHE = 256;

const extractBearerToken = (socket) => {
  const authToken = socket.handshake.auth?.token;
  if (typeof authToken === 'string' && authToken.trim()) {
    return authToken.trim();
  }

  const header = socket.handshake.headers?.authorization;
  if (typeof header === 'string' && header.startsWith('Bearer ')) {
    const t = header.slice(7).trim();
    return t || null;
  }

  return null;
};

const defaultFindActiveUser = async (userId) => {
  const user = await User.findById(userId).select(
    '_id username displayName playerId avatar profileImageUrl accountStatus role level wallet.coins',
  );
  if (!user || user.accountStatus !== 'active') {
    return null;
  }
  return {
    userId: user._id.toString(),
    username: user.username,
    displayName: user.displayName,
    playerId: user.playerId || null,
    avatar: user.avatar || 'default',
    profileImageUrl: user.profileImageUrl || null,
    level: typeof user.level === 'number' ? user.level : 1,
    coins: typeof user.wallet?.coins === 'number' ? user.wallet.coins : 0,
    role: user.role,
  };
};

export function attachGameGateway(httpServer, options = {}) {
  const jwtSecret = options.jwtSecret || process.env.JWT_SECRET;
  const findActiveUser = options.findActiveUser || defaultFindActiveUser;
  const rateWindowMs = options.rateWindowMs ?? DEFAULT_RATE_WINDOW_MS;
  const rateMaxEvents = options.rateMaxEvents ?? DEFAULT_RATE_MAX_EVENTS;

  const io = new Server(httpServer, {
    cors: {
      origin: options.corsOrigin ?? '*',
      methods: ['GET', 'POST'],
    },
    pingInterval: 20000,
    pingTimeout: 15000,
    maxHttpBufferSize: 16 * 1024,
  });

  const gameNs = io.of('/game');
  const activeSocketsByUser = new Map();
  const presenceByUser = new Map();
  const quickMatchInvites = new Map();
  const activeInviteByUser = new Map();
  const quickInviteTimeoutMs = options.quickInviteTimeoutMs ?? 45_000;

  const emitPresenceChanged = () => {
    gameNs.emit('presence:playersChanged', {
      onlinePlayers: activeSocketsByUser.size,
      ts: Date.now(),
    });
  };

  const getUserAvailability = (uid) => {
    if (onlineMatch?.getActiveMatchForUser(uid)) return 'in_match';
    if (matchmaking?.isUserBusy?.(uid) || activeInviteByUser.has(uid)) return 'busy';
    return 'available';
  };

  const serializeQuickInvite = (inv) => ({
    inviteId: inv.inviteId,
    hostId: inv.hostId,
    hostName: inv.hostUser.displayName || inv.hostUser.username,
    hostPlayerId: inv.hostUser.playerId || null,
    hostAvatar: inv.hostUser.avatar || 'default',
    hostProfileImageUrl: inv.hostUser.profileImageUrl || null,
    players: inv.players,
    tier: inv.tier,
    rulesetId: inv.rulesetId,
    state: inv.state,
    reason: inv.reason || null,
    expiresAt: inv.expiresAt,
    opponents: inv.opponentOrder.map((oid) => {
      const entry = inv.opponents.get(oid);
      return {
        userId: oid,
        username: entry.user.username,
        displayName: entry.user.displayName || entry.user.username,
        playerId: entry.user.playerId || null,
        avatar: entry.user.avatar || 'default',
        profileImageUrl: entry.user.profileImageUrl || null,
        status: entry.status,
      };
    }),
  });

  const releaseQuickInviteReservations = async (inv) => {
    if (!inv || inv.tier === 'free') return;
    const jobs = [];
    for (const [uid, resId] of inv.reservations.entries()) {
      jobs.push(
        releaseTierEntry({ userId: uid, reservationId: resId }).catch(() => {}),
      );
    }
    inv.reservations.clear();
    await Promise.all(jobs);
  };

  const cleanupQuickInvite = (inv) => {
    if (!inv) return;
    if (inv.timer) {
      clearTimeout(inv.timer);
      inv.timer = null;
    }
    if (activeInviteByUser.get(inv.hostId) === inv.inviteId) {
      activeInviteByUser.delete(inv.hostId);
    }
    for (const oid of inv.opponentOrder) {
      if (activeInviteByUser.get(oid) === inv.inviteId) {
        activeInviteByUser.delete(oid);
      }
    }
    quickMatchInvites.delete(inv.inviteId);
  };

  const abortQuickInvite = async (inv, state, reason, notifyUsers = true) => {
    if (!inv || inv.state !== 'pending') return;
    inv.state = state;
    inv.reason = reason;
    cleanupQuickInvite(inv);
    await releaseQuickInviteReservations(inv);
    if (notifyUsers) {
      const payload = serializeQuickInvite(inv);
      const targets = [inv.hostId, ...inv.opponentOrder];
      for (const uid of targets) {
        const s = activeSocketsByUser.get(uid);
        if (s?.connected) {
          s.emit('quickmatch:inviteUpdated', payload);
        }
      }
    }
    emitPresenceChanged();
  };

  const getDiscoverableOnlinePlayers = async (requesterUserId) => {
    const blockedSet =
      mongoose.connection.readyState === 1
        ? await getBlockedSetForUser(requesterUserId)
        : new Set();

    const candidates = [];
    for (const [uid, sock] of activeSocketsByUser.entries()) {
      if (uid === requesterUserId) continue;
      if (!sock?.connected || !sock.data?.user) continue;
      if (blockedSet.has(uid)) continue;
      candidates.push(sock.data.user);
    }

    const progressByUser = new Map();
    if (candidates.length > 0 && mongoose.connection.readyState === 1) {
      try {
        const docs = await Progress.find({
          userId: { $in: candidates.map((c) => c.userId) },
        })
          .select('userId level xp stats.matchesPlayed stats.wins')
          .lean();
        for (const doc of docs) {
          progressByUser.set(doc.userId, doc);
        }
      } catch {
        // Omit progress fields gracefully if unavailable
      }
    }

    return candidates.map((u) => {
      const prog = progressByUser.get(u.userId);
      const matchesPlayed = prog?.stats?.matchesPlayed;
      const wins = prog?.stats?.wins;
      const winRate =
        typeof matchesPlayed === 'number' &&
        matchesPlayed > 0 &&
        typeof wins === 'number'
          ? Math.round((wins / matchesPlayed) * 100)
          : undefined;
      return {
        userId: u.userId,
        username: u.username,
        displayName: u.displayName || u.username,
        playerId: u.playerId || null,
        avatar: u.avatar || 'default',
        profileImageUrl: u.profileImageUrl || null,
        online: true,
        availability: getUserAvailability(u.userId),
        ...(typeof prog?.level === 'number' ? { level: prog.level } : {}),
        ...(typeof prog?.xp === 'number' ? { xp: prog.xp } : {}),
        ...(typeof wins === 'number' ? { wins } : {}),
        ...(winRate !== undefined ? { winRate } : {}),
      };
    });
  };

  let matchmaking;
  let teamComms;

  const defaultMatchStore = {
    saveMatch: async (doc) => {
      if (mongoose.connection.readyState !== 1) return;
      await Match.findOneAndUpdate(
        { matchId: doc.matchId },
        { $set: doc },
        { upsert: true, returnDocument: 'after' },
      );
    },
    loadActiveMatches: async () => {
      if (mongoose.connection.readyState !== 1) return [];
      return Match.find({ status: 'active' }).lean();
    },
  };

  const onlineMatch = createOnlineMatchService({
    rollDice: options.rollDice,
    turnWindowMs: options.turnWindowMs,
    maxConsecutiveTimeouts: options.maxConsecutiveTimeouts,
    matchStore: options.matchStore || defaultMatchStore,
    onMatchSettled:
      options.onMatchSettled ||
      (async (match, ranking, reason) => {
        if (mongoose.connection.readyState !== 1) return;
        await grantMatchXp({
          match,
          ranking,
          reason,
          onRewardHook: async ({ userId: uid, isWin }) => {
            await recordVerifiedMatchForRewards({ userId: uid, isWin });
          },
        });
      }),
    computeXpPreview:
      options.computeXpPreview ||
      ((match, ranking, reason) =>
        computeMatchXpAwards(match, ranking, reason)),
    persistEvent:
      options.persistEvent ||
      (async (entry) => {
        if (mongoose.connection.readyState === 1) {
          await MatchEvent.create(entry);
        }
      }),
    emitToUser: (targetUserId, event, data) => {
      const targetSocket = activeSocketsByUser.get(targetUserId);
      if (targetSocket?.connected) {
        targetSocket.emit(event, data);
      }
    },
    emitToMatch: (matchId, event, data) => {
      gameNs.to(`match:${matchId}`).emit(event, data);
    },
    joinMatchChannel: (targetUserId, matchId) => {
      const targetSocket = activeSocketsByUser.get(targetUserId);
      if (targetSocket) {
        targetSocket.join(`match:${matchId}`);
      }
    },
    leaveMatchChannel: (targetUserId, matchId) => {
      const targetSocket = activeSocketsByUser.get(targetUserId);
      if (targetSocket) {
        targetSocket.leave(`match:${matchId}`);
      }
    },
    onMatchEnded: (matchId, roomCode) => {
      if (roomCode) {
        matchmaking?.releaseRoom(roomCode);
      }
      teamComms?.cleanupMatch(matchId);
      emitPresenceChanged();
    },
  });

  matchmaking = createMatchmakingService({
    queueTimeoutMs: options.queueTimeoutMs,
    roomExpiryMs: options.roomExpiryMs,
    disconnectGraceMs: options.disconnectGraceMs,
    onQueueRemoved: (entry) => {
      if (entry?.reservationId && entry?.tier && entry.tier !== 'free') {
        void releaseTierEntry({
          userId: entry.userId,
          reservationId: entry.reservationId,
        }).catch(() => {});
      }
    },
    onMatchCreated: (roomSnapshot) => {
      onlineMatch.createMatch(roomSnapshot);
    },
    emitToUser: (targetUserId, event, data) => {
      const targetSocket = activeSocketsByUser.get(targetUserId);
      if (targetSocket?.connected) {
        targetSocket.emit(event, data);
      }
    },
    emitToRoom: (code, event, data) => {
      gameNs.to(`room:${code}`).emit(event, data);
    },
    joinRoomChannel: (targetUserId, code) => {
      const targetSocket = activeSocketsByUser.get(targetUserId);
      if (targetSocket) {
        targetSocket.join(`room:${code}`);
      }
    },
    leaveRoomChannel: (targetUserId, code) => {
      const targetSocket = activeSocketsByUser.get(targetUserId);
      if (targetSocket) {
        targetSocket.leave(`room:${code}`);
      }
    },
  });

  teamComms = createTeamCommsService({
    getMatch: (id) => onlineMatch.getMatch(id),
    emitToUser: (targetUserId, event, data) => {
      const targetSocket = activeSocketsByUser.get(targetUserId);
      if (targetSocket?.connected) {
        targetSocket.emit(event, data);
      }
    },
    emitToTeamRoom: (roomName, event, data) => {
      gameNs.to(roomName).emit(event, data);
    },
    joinTeamRoom: (targetUserId, roomName) => {
      const targetSocket = activeSocketsByUser.get(targetUserId);
      if (targetSocket) {
        targetSocket.join(roomName);
      }
    },
    leaveTeamRoom: (targetUserId, roomName) => {
      const targetSocket = activeSocketsByUser.get(targetUserId);
      if (targetSocket) {
        targetSocket.leave(roomName);
      }
    },
  });

  gameNs.use(async (socket, next) => {
    try {
      const token = extractBearerToken(socket);
      if (!token) {
        return next(new Error('AUTH_REQUIRED'));
      }

      if (!jwtSecret) {
        return next(new Error('SERVER_CONFIG_ERROR'));
      }

      let decoded;
      try {
        decoded = jwt.verify(token, jwtSecret, { algorithms: ['HS256'] });
      } catch {
        return next(new Error('SESSION_EXPIRED'));
      }

      if (!decoded?.sub || typeof decoded.sub !== 'string') {
        return next(new Error('SESSION_EXPIRED'));
      }

      const activeUser = await findActiveUser(decoded.sub);
      if (!activeUser) {
        return next(new Error('SESSION_EXPIRED'));
      }

      socket.data.user = activeUser;
      return next();
    } catch {
      return next(new Error('AUTH_REQUIRED'));
    }
  });

  gameNs.on('connection', (socket) => {
    const user = socket.data.user;
    const { userId } = user;

    const refreshSocketUser = async () => {
      try {
        const fresh = await findActiveUser(userId);
        if (fresh) {
          Object.assign(user, fresh);
          socket.data.user = user;
        }
      } catch {
        // Keep existing snapshot if lookup fails
      }
      return user;
    };

    // Evict any stale/duplicate socket for the same userId
    const priorSocket = activeSocketsByUser.get(userId);
    if (priorSocket && priorSocket.id !== socket.id) {
      priorSocket.emit('error', {
        code: 'SESSION_REPLACED',
        message: 'Connected from another session.',
      });
      priorSocket.disconnect(true);
    }

    activeSocketsByUser.set(userId, socket);
    presenceByUser.set(userId, {
      status: 'online',
      lastSeenAt: Date.now(),
      socketId: socket.id,
    });

    const restoredRoom = matchmaking.handleReconnect(userId);
    if (restoredRoom) {
      socket.emit('room:update', restoredRoom);
    }

    const restoredMatch = onlineMatch.handleReconnect(userId);
    if (restoredMatch) {
      socket.emit('match:state', restoredMatch);
      const activeSnapshot = onlineMatch.getActiveMatchForUser(userId);
      if (activeSnapshot) {
        socket.emit('match:active', activeSnapshot);
      }
    }

    const pendingInvId = activeInviteByUser.get(userId);
    if (pendingInvId) {
      const pendingInv = quickMatchInvites.get(pendingInvId);
      if (pendingInv && pendingInv.state === 'pending') {
        const oppEntry = pendingInv.opponents.get(userId);
        if (oppEntry && oppEntry.status === 'pending') {
          socket.emit('quickmatch:inviteReceived', serializeQuickInvite(pendingInv));
        } else {
          socket.emit('quickmatch:inviteUpdated', serializeQuickInvite(pendingInv));
        }
      }
    }

    const recentTimestamps = [];
    const recentChatTimestamps = [];
    const seenActionIds = new Set();
    const chatRateWindowMs = options.chatRateWindowMs ?? DEFAULT_RATE_WINDOW_MS;
    const chatRateMaxEvents = options.chatRateMaxEvents ?? 3;

    const checkChatRateLimit = () => {
      const now = Date.now();
      while (
        recentChatTimestamps.length > 0 &&
        now - recentChatTimestamps[0] > chatRateWindowMs
      ) {
        recentChatTimestamps.shift();
      }
      if (recentChatTimestamps.length >= chatRateMaxEvents) {
        return false;
      }
      recentChatTimestamps.push(now);
      return true;
    };

    const checkRateLimit = () => {
      const now = Date.now();
      while (
        recentTimestamps.length > 0 &&
        now - recentTimestamps[0] > rateWindowMs
      ) {
        recentTimestamps.shift();
      }
      if (recentTimestamps.length >= rateMaxEvents) {
        return false;
      }
      recentTimestamps.push(now);
      return true;
    };

    const recordActionId = (actionId) => {
      if (seenActionIds.has(actionId)) {
        return false;
      }
      seenActionIds.add(actionId);
      if (seenActionIds.size > MAX_ACTION_CACHE) {
        const first = seenActionIds.values().next().value;
        seenActionIds.delete(first);
      }
      return true;
    };

    for (const eventName of REGISTERED_CLIENT_EVENTS) {
      socket.on(eventName, async (payload, ack) => {
        const respondError = (code, message, actionId, extra = {}) => {
          const errObj = actionId
            ? { code, message, actionId, ...extra }
            : { code, message, ...extra };
          socket.emit('error', errObj);
          if (typeof ack === 'function') {
            ack({ ok: false, ...errObj });
          }
        };

        try {

        if (!checkRateLimit()) {
          respondError('RATE_LIMITED', 'Too many requests. Slow down.');
          return;
        }

        const validation = validateSocketPayload(eventName, payload);
        if (!validation.ok) {
          respondError(validation.code, validation.message);
          return;
        }

        if (payload.actionId && !recordActionId(payload.actionId)) {
          respondError(
            'DUPLICATE_ACTION',
            'Duplicate action ignored.',
            payload.actionId,
          );
          return;
        }

        if (eventName === 'presence:ping') {
          const now = Date.now();
          presenceByUser.set(userId, {
            status: 'online',
            lastSeenAt: now,
            socketId: socket.id,
          });
          if (typeof ack === 'function') {
            ack({ ok: true, ts: now, status: 'online' });
          }
          return;
        }

        if (eventName === 'queue:join' || eventName === 'room:create') {
          const rs = getRuleset(payload.rulesetId);
          if (!rs) {
            respondError(
              'INVALID_MODE',
              'Unknown game mode ruleset.',
              payload.actionId,
            );
            return;
          }
          const modeOk =
            options.allowAllModes === true ||
            (await isModeEnabled(payload.rulesetId));
          if (!modeOk) {
            respondError(
              'MODE_DISABLED',
              'This game mode is currently disabled.',
              payload.actionId,
            );
            return;
          }
        }

        if (eventName === 'queue:join' && mongoose.connection.readyState === 1) {
          const until = await getQueueCooldown(userId);
          if (until) {
            respondError(
              'QUEUE_COOLDOWN',
              'Queue cooldown active due to recent abandons.',
              payload.actionId,
              { until },
            );
            return;
          }
        }

        if (eventName === 'queue:join' && payload.tier !== 'free') {
          const tiersCfg = await getTiersPublicConfig();
          const liveEnabled =
            options.liveCoinTiersEnabled !== undefined
              ? options.liveCoinTiersEnabled
              : tiersCfg.liveCoinTiersEnabled;
          if (!liveEnabled) {
            respondError(
              'FEATURE_DISABLED',
              'Paid coin tiers are currently disabled.',
              payload.actionId,
            );
            return;
          }
          const reservationId = `res-${userId}-${payload.actionId}`;
          const resResult = await reserveTierEntry({
            userId,
            tierId: payload.tier,
            reservationId,
          });
          if (!resResult.ok) {
            respondError(resResult.code, resResult.message, payload.actionId);
            return;
          }
          const qResult = matchmaking.joinQueue(user, {
            ...payload,
            reservationId,
          });
          if (!qResult.ok) {
            await releaseTierEntry({ userId, reservationId }).catch(() => {});
            respondError(qResult.code, qResult.message, payload.actionId);
            return;
          }
          if (qResult.status === 'matched' && qResult.room) {
            await Promise.all(
              qResult.room.players
                .filter((p) => p.reservationId)
                .map((p) =>
                  commitTierEntry({
                    userId: p.userId,
                    reservationId: p.reservationId,
                  }),
                ),
            );
          }
          if (typeof ack === 'function') {
            ack(qResult);
          }
          return;
        }

        const actionHandlers = {
          'queue:join': () => matchmaking.joinQueue(user, payload),
          'queue:cancel': () => matchmaking.cancelQueue(user),
          'room:create': () => matchmaking.createPrivateRoom(user, payload),
          'room:join': () => matchmaking.joinPrivateRoom(user, payload),
          'room:ready': () => matchmaking.setReady(user, payload),
          'room:setPlayers': () => matchmaking.setRoomPlayers(user, payload),
          'room:kick': () => matchmaking.kickPlayer(user, payload),
          'room:leave': () => matchmaking.leaveRoom(user, payload),
          'room:start': () => matchmaking.startPrivateRoom(user, payload),
          'match:roll': () => onlineMatch.handleRoll(user, payload),
          'match:move': () => onlineMatch.handleMove(user, payload),
          'match:resync': () => onlineMatch.handleResync(user, payload),
          'match:leave': () => {
            const res = onlineMatch.handleLeave(user, payload);
            if (res.ok) {
              matchmaking.releaseUserFromRoom(userId);
              teamComms.removeUserFromMatch(userId, payload.matchId);
              if (mongoose.connection.readyState === 1) {
                void recordLeaveOrAfk(userId).catch(() => {});
              }
              emitPresenceChanged();
            }
            return res;
          },
          'teamChat:join': () => teamComms.joinChat(user, payload),
          'teamChat:send': () => {
            if (!checkChatRateLimit()) {
              return {
                ok: false,
                code: 'CHAT_RATE_LIMITED',
                message: 'Team chat rate limit exceeded. Please wait.',
              };
            }
            return teamComms.sendChat(user, payload);
          },
          'teamChat:react': () => teamComms.reactToMessage(user, payload),
          'teamChat:typing': () => teamComms.setTyping(user, payload),
          'teamChat:leave': () => teamComms.leaveChat(user, payload),
          'teamVoice:join': () => teamComms.joinVoice(user, payload),
          'teamVoice:offer': () =>
            teamComms.relaySignal(user, 'teamVoice:offer', payload),
          'teamVoice:answer': () =>
            teamComms.relaySignal(user, 'teamVoice:answer', payload),
          'teamVoice:iceCandidate': () =>
            teamComms.relaySignal(user, 'teamVoice:iceCandidate', payload),
          'teamVoice:leave': () => teamComms.leaveVoice(user, payload),
          'teamVoice:status': () => teamComms.setVoiceStatus(user, payload),
        };

        if (
          eventName === 'queue:join' ||
          eventName === 'room:create' ||
          eventName === 'room:join'
        ) {
          await refreshSocketUser();
        }

        const handler = actionHandlers[eventName];
        if (handler) {
          const result = handler();
          if (!result.ok) {
            const extra =
              result.code === 'ALREADY_IN_MATCH'
                ? onlineMatch.getActiveMatchForUser(userId) || {
                    canRejoin: false,
                    canLeave: true,
                  }
                : result.availableColors
                  ? { availableColors: result.availableColors }
                  : {};
            respondError(result.code, result.message, payload.actionId, extra);
            return;
          }
          if (typeof ack === 'function') {
            ack(result);
          }
          return;
        }

        if (eventName === 'chat:quick' || eventName === 'chat:emoji') {
          const matchState = onlineMatch.getMatch(payload.matchId);
          if (
            !matchState ||
            !matchState.players.some((p) => p.userId === userId)
          ) {
            respondError(
              'NOT_IN_MATCH',
              'You are not a participant in this match.',
              payload.actionId,
            );
            return;
          }

          const isEmoji = eventName === 'chat:emoji';
          const itemId = isEmoji ? payload.emojiId : payload.messageId;
          const validItem = validateQuickChatItem({
            kind: isEmoji ? 'emoji' : 'quick',
            id: itemId,
          });
          if (!validItem) {
            respondError(
              'INVALID_CHAT_ID',
              'Chat item is not in the approved list.',
              payload.actionId,
            );
            return;
          }

          if (!checkChatRateLimit()) {
            respondError(
              'CHAT_RATE_LIMITED',
              'Chat rate limit exceeded. Please wait.',
              payload.actionId,
            );
            return;
          }

          const blockedSet =
            mongoose.connection.readyState === 1
              ? await getBlockedSetForUser(userId)
              : new Set();

          const chatPayload = {
            matchId: payload.matchId,
            userId,
            displayName: user.displayName || user.username,
            id: itemId,
            ...(isEmoji
              ? { emojiId: itemId, emoji: validItem.emoji }
              : { messageId: itemId, text: validItem.text }),
            ts: Date.now(),
          };

          for (const participant of matchState.players) {
            if (blockedSet.has(participant.userId)) continue;
            const targetSocket = activeSocketsByUser.get(participant.userId);
            if (targetSocket) {
              targetSocket.emit(eventName, chatPayload);
            }
          }

          if (typeof ack === 'function') {
            ack({ ok: true, ...chatPayload });
          }
          return;
        }

        if (eventName === 'room:invite' || eventName === 'match:rematchInvite') {
          const room = matchmaking.getRoom(payload.roomCode);
          if (!room) {
            respondError(
              'ROOM_NOT_FOUND',
              'Room not found or expired.',
              payload.actionId,
            );
            return;
          }
          if (!room.players.some((p) => p.userId === userId)) {
            respondError(
              'NOT_IN_ROOM',
              'You must be inside the room to invite players.',
              payload.actionId,
            );
            return;
          }
          if (room.state === 'started' || room.players.length >= room.maxPlayers) {
            respondError(
              'ROOM_UNAVAILABLE',
              'Room is already full or started.',
              payload.actionId,
            );
            return;
          }

          if (
            mongoose.connection.readyState === 1 &&
            (await isBlockedBetween(userId, payload.targetUserId))
          ) {
            respondError(
              'BLOCKED',
              'Cannot invite this player due to block settings.',
              payload.actionId,
            );
            return;
          }

          const targetSocket = activeSocketsByUser.get(payload.targetUserId);
          const invitePayload = {
            roomCode: room.code,
            maxPlayers: room.maxPlayers,
            tier: room.tier,
            fromUser: {
              userId,
              username: user.username,
              displayName: user.displayName || user.username,
              playerId: user.playerId || null,
            },
            ts: Date.now(),
          };
          if (targetSocket) {
            targetSocket.emit(eventName, invitePayload);
          }

          if (typeof ack === 'function') {
            ack({ ok: true, delivered: Boolean(targetSocket), roomCode: room.code });
          }
          return;
        }

        if (eventName === 'presence:list') {
          const players = await getDiscoverableOnlinePlayers(userId);
          if (typeof ack === 'function') {
            ack({ ok: true, players });
          }
          return;
        }

        if (eventName === 'quickmatch:pending') {
          const existingInvId = activeInviteByUser.get(userId);
          const existingInv = existingInvId ? quickMatchInvites.get(existingInvId) : null;
          if (typeof ack === 'function') {
            ack({
              ok: true,
              invite:
                existingInv && existingInv.state === 'pending'
                  ? serializeQuickInvite(existingInv)
                  : null,
            });
          }
          return;
        }

        if (eventName === 'quickmatch:invite') {
          await refreshSocketUser();
          const { opponentIds, players, tier, rulesetId, preferredColor } =
            payload;

          if (opponentIds.includes(userId)) {
            respondError(
              'SELF_INVITE',
              'You cannot select yourself as an opponent.',
              payload.actionId,
            );
            return;
          }

          if (players === 3 && tier !== 'free') {
            respondError(
              'INVALID_TIER',
              'Paid coin tables are not supported for 3-player matches.',
              payload.actionId,
            );
            return;
          }

          const rs = getRuleset(rulesetId);
          if (!rs) {
            respondError(
              'INVALID_MODE',
              'Unknown game mode ruleset.',
              payload.actionId,
            );
            return;
          }
          const modeOk =
            options.allowAllModes === true || (await isModeEnabled(rulesetId));
          if (!modeOk) {
            respondError(
              'MODE_DISABLED',
              'This game mode is currently disabled.',
              payload.actionId,
            );
            return;
          }

          if (mongoose.connection.readyState === 1) {
            const until = await getQueueCooldown(userId);
            if (until) {
              respondError(
                'QUEUE_COOLDOWN',
                'Queue cooldown active due to recent abandons.',
                payload.actionId,
                { until },
              );
              return;
            }
          }

          const existingHostInvId = activeInviteByUser.get(userId);
          const existingHostInv = existingHostInvId
            ? quickMatchInvites.get(existingHostInvId)
            : null;
          if (
            existingHostInv &&
            existingHostInv.state === 'pending' &&
            existingHostInv.hostId === userId &&
            existingHostInv.players === players &&
            existingHostInv.tier === tier &&
            existingHostInv.rulesetId === rulesetId &&
            existingHostInv.opponentOrder.length === opponentIds.length &&
            existingHostInv.opponentOrder.every((id, idx) => id === opponentIds[idx])
          ) {
            if (typeof ack === 'function') {
              ack({ ok: true, invite: serializeQuickInvite(existingHostInv) });
            }
            return;
          }

          if (getUserAvailability(userId) !== 'available') {
            respondError(
              'ALREADY_BUSY',
              'You already have an active match, room, or pending invitation.',
              payload.actionId,
            );
            return;
          }

          if (tier !== 'free') {
            const tiersCfg = await getTiersPublicConfig();
            const liveEnabled =
              options.liveCoinTiersEnabled !== undefined
                ? options.liveCoinTiersEnabled
                : tiersCfg.liveCoinTiersEnabled;
            if (!liveEnabled) {
              respondError(
                'FEATURE_DISABLED',
                'Paid coin tiers are currently disabled.',
                payload.actionId,
              );
              return;
            }
          }

          // Revalidate every selected opponent before creating the invite
          const opponentEntries = new Map();
          for (const oid of opponentIds) {
            const targetSock = activeSocketsByUser.get(oid);
            if (!targetSock?.connected || !targetSock.data?.user) {
              respondError(
                'PLAYER_OFFLINE',
                'One or more selected players went offline.',
                payload.actionId,
                { targetUserId: oid },
              );
              return;
            }
            if (
              mongoose.connection.readyState === 1 &&
              (await isBlockedBetween(userId, oid))
            ) {
              respondError(
                'BLOCKED',
                'Cannot invite a blocked player.',
                payload.actionId,
                { targetUserId: oid },
              );
              return;
            }
            const avail = getUserAvailability(oid);
            if (avail !== 'available') {
              respondError(
                'PLAYER_UNAVAILABLE',
                'One or more selected players are no longer available.',
                payload.actionId,
                { targetUserId: oid, availability: avail },
              );
              return;
            }
            opponentEntries.set(oid, {
              user: targetSock.data.user,
              status: 'pending',
            });
          }

          const inviteId = `qinv_${crypto.randomBytes(6).toString('hex')}`;
          const reservations = new Map();
          if (tier !== 'free') {
            const resId = `res-${userId}-${inviteId}`;
            const resResult = await reserveTierEntry({
              userId,
              tierId: tier,
              reservationId: resId,
            });
            if (!resResult.ok) {
              respondError(
                resResult.code,
                resResult.message,
                payload.actionId,
              );
              return;
            }
            reservations.set(userId, resId);
          }

          const inv = {
            inviteId,
            hostId: userId,
            hostUser: user,
            preferredColor: preferredColor || null,
            players,
            tier,
            rulesetId,
            opponentOrder: [...opponentIds],
            opponents: opponentEntries,
            reservations,
            state: 'pending',
            reason: null,
            expiresAt: Date.now() + quickInviteTimeoutMs,
            timer: null,
          };

          activeInviteByUser.set(userId, inviteId);
          for (const oid of opponentIds) {
            activeInviteByUser.set(oid, inviteId);
          }
          quickMatchInvites.set(inviteId, inv);

          if (quickInviteTimeoutMs > 0) {
            inv.timer = setTimeout(() => {
              void abortQuickInvite(
                inv,
                'expired',
                'Invitation expired before all players accepted.',
              );
            }, quickInviteTimeoutMs);
          }

          const serialized = serializeQuickInvite(inv);
          for (const oid of opponentIds) {
            const targetSock = activeSocketsByUser.get(oid);
            if (targetSock?.connected) {
              targetSock.emit('quickmatch:inviteReceived', serialized);
            }
          }
          emitPresenceChanged();

          if (typeof ack === 'function') {
            ack({ ok: true, invite: serialized });
          }
          return;
        }

        if (eventName === 'quickmatch:respond') {
          await refreshSocketUser();
          const inv = quickMatchInvites.get(payload.inviteId);
          if (!inv) {
            respondError(
              'INVITE_NOT_FOUND',
              'Invitation is no longer active.',
              payload.actionId,
            );
            return;
          }

          const entry = inv.opponents.get(userId);
          if (!entry) {
            respondError(
              'INVALID_INVITE_ACTION',
              'You do not have a pending response for this invitation.',
              payload.actionId,
            );
            return;
          }

          if (entry.status === 'accepted' && payload.accept) {
            if (typeof ack === 'function') {
              ack({
                ok: true,
                invite: serializeQuickInvite(inv),
                ...(inv.matchId ? { matchId: inv.matchId } : {}),
              });
            }
            return;
          }

          if (inv.state !== 'pending' || entry.status !== 'pending') {
            respondError(
              'INVALID_INVITE_ACTION',
              'Invitation is no longer pending.',
              payload.actionId,
            );
            return;
          }

          if (!payload.accept) {
            entry.status = 'rejected';
            await abortQuickInvite(
              inv,
              'rejected',
              `${user.displayName || user.username} declined the invitation.`,
            );
            if (typeof ack === 'function') {
              ack({ ok: true, invite: serializeQuickInvite(inv) });
            }
            return;
          }

          if (inv.tier !== 'free') {
            const resId = `res-${userId}-${inv.inviteId}`;
            const resResult = await reserveTierEntry({
              userId,
              tierId: inv.tier,
              reservationId: resId,
            });
            if (!resResult.ok) {
              entry.status = 'rejected';
              await abortQuickInvite(
                inv,
                'failed',
                `${user.displayName || user.username} could not cover the table entry fee.`,
              );
              respondError(
                resResult.code,
                resResult.message,
                payload.actionId,
              );
              return;
            }
            inv.reservations.set(userId, resId);
          }

          entry.status = 'accepted';
          const allAccepted = inv.opponentOrder.every(
            (oid) => inv.opponents.get(oid)?.status === 'accepted',
          );

          if (!allAccepted) {
            const updated = serializeQuickInvite(inv);
            const notifyTargets = [inv.hostId, ...inv.opponentOrder];
            for (const uid of notifyTargets) {
              const s = activeSocketsByUser.get(uid);
              if (s?.connected) {
                s.emit('quickmatch:inviteUpdated', updated);
              }
            }
            if (typeof ack === 'function') {
              ack({ ok: true, invite: updated });
            }
            return;
          }

          if (inv.starting || inv.state !== 'pending') {
            if (typeof ack === 'function') {
              ack({
                ok: true,
                invite: serializeQuickInvite(inv),
                ...(inv.matchId ? { matchId: inv.matchId } : {}),
              });
            }
            return;
          }
          inv.starting = true;

          // Revalidate all participants are still connected & not in another match before creating match
          const allUsers = [
            inv.hostUser,
            ...inv.opponentOrder.map((oid) => inv.opponents.get(oid).user),
          ];
          const disconnectedUser = allUsers.find(
            (u) => !activeSocketsByUser.get(u.userId)?.connected,
          );
          if (disconnectedUser) {
            await abortQuickInvite(
              inv,
              'disconnected',
              `${disconnectedUser.displayName || disconnectedUser.username} disconnected before match start.`,
            );
            respondError(
              'PLAYER_OFFLINE',
              'A selected player disconnected before match start.',
              payload.actionId,
            );
            return;
          }

          const busyUser = allUsers.find(
            (u) =>
              onlineMatch.getActiveMatchForUser(u.userId) ||
              matchmaking.isUserBusy?.(u.userId),
          );
          if (busyUser) {
            await abortQuickInvite(
              inv,
              'failed',
              `${busyUser.displayName || busyUser.username} is no longer available.`,
            );
            respondError(
              'PLAYER_UNAVAILABLE',
              'A selected player is no longer available.',
              payload.actionId,
            );
            return;
          }

          if (inv.tier !== 'free') {
            await Promise.all(
              Array.from(inv.reservations.entries()).map(([uid, resId]) =>
                commitTierEntry({ userId: uid, reservationId: resId }),
              ),
            );
            inv.reservations.clear();
          }

          inv.state = 'started';
          cleanupQuickInvite(inv);

          const colors =
            inv.players === 2
              ? ['red', 'yellow']
              : inv.players === 3
                ? ['red', 'green', 'yellow']
                : ['red', 'green', 'yellow', 'blue'];
          if (
            inv.preferredColor &&
            colors.includes(inv.preferredColor) &&
            inv.preferredColor !== colors[0]
          ) {
            const idx = colors.indexOf(inv.preferredColor);
            [colors[0], colors[idx]] = [colors[idx], colors[0]];
          }

          const matchId = `m_${crypto.randomBytes(6).toString('hex')}`;
          const roomCode = `QM${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
          const roomSnapshot = {
            code: roomCode,
            kind: 'quick_match',
            tier: inv.tier,
            rulesetId: inv.rulesetId,
            maxPlayers: inv.players,
            hostId: inv.hostId,
            state: 'started',
            matchId,
            expiresAt: null,
            seq: 1,
            players: allUsers.map((u, seat) => ({
              userId: u.userId,
              username: u.username,
              displayName: u.displayName || u.username,
              playerId: u.playerId || null,
              avatar: u.avatar || 'default',
              profileImageUrl: u.profileImageUrl || null,
              ...(typeof u.level === 'number' ? { level: u.level } : {}),
              ...(typeof u.coins === 'number' ? { coins: u.coins } : {}),
              seat,
              color: colors[seat],
              ready: true,
              connected: true,
            })),
          };

          const startedPayload = {
            ...serializeQuickInvite(inv),
            matchId,
          };
          for (const u of allUsers) {
            const s = activeSocketsByUser.get(u.userId);
            if (s?.connected) {
              s.emit('quickmatch:inviteUpdated', startedPayload);
            }
          }

          onlineMatch.createMatch(roomSnapshot);
          emitPresenceChanged();

          if (typeof ack === 'function') {
            ack({ ok: true, invite: startedPayload, matchId });
          }
          return;
        }

        if (eventName === 'quickmatch:cancelInvite') {
          const inv = quickMatchInvites.get(payload.inviteId);
          if (!inv || inv.state !== 'pending') {
            respondError(
              'INVITE_NOT_FOUND',
              'Invitation is no longer active.',
              payload.actionId,
            );
            return;
          }
          if (inv.hostId !== userId) {
            respondError(
              'FORBIDDEN',
              'Only the host can cancel this invitation.',
              payload.actionId,
            );
            return;
          }
          await abortQuickInvite(
            inv,
            'cancelled',
            'Host cancelled the invitation.',
          );
          if (typeof ack === 'function') {
            ack({ ok: true, invite: serializeQuickInvite(inv) });
          }
          return;
        }

        respondError(
          'UNKNOWN_EVENT',
          'Unsupported event.',
          payload.actionId,
        );
        } catch (err) {
          console.error(`Socket handler error (${eventName}):`, err?.message);
          respondError(
            'INTERNAL_ERROR',
            'Unable to process action right now.',
            payload?.actionId,
          );
        }
      });
    }

    socket.on('disconnect', () => {
      if (activeSocketsByUser.get(userId)?.id === socket.id) {
        activeSocketsByUser.delete(userId);
        presenceByUser.set(userId, {
          status: 'offline',
          lastSeenAt: Date.now(),
          socketId: null,
        });
        const pendingInviteId = activeInviteByUser.get(userId);
        if (pendingInviteId) {
          const inv = quickMatchInvites.get(pendingInviteId);
          if (inv) {
            void abortQuickInvite(
              inv,
              'disconnected',
              `${user.displayName || user.username} disconnected.`,
            );
          }
        }
        matchmaking.handleDisconnect(userId);
        onlineMatch.handleDisconnect(userId);
        teamComms.handleDisconnect(userId);
        gameNs.emit('presence:stats', { onlinePlayers: activeSocketsByUser.size });
        emitPresenceChanged();
      }
    });

    gameNs.emit('presence:stats', { onlinePlayers: activeSocketsByUser.size });
    emitPresenceChanged();
  });

  return {
    io,
    gameNs,
    matchmaking,
    onlineMatch,
    getOnlineCount: () => activeSocketsByUser.size,
    getPresence: (userId) =>
      presenceByUser.get(userId) || { status: 'offline', lastSeenAt: null },
    close: () =>
      new Promise((resolve) => {
        for (const inv of quickMatchInvites.values()) {
          if (inv.timer) clearTimeout(inv.timer);
        }
        quickMatchInvites.clear();
        activeInviteByUser.clear();
        matchmaking.dispose();
        onlineMatch.dispose();
        io.close(() => resolve());
      }),
  };
}
