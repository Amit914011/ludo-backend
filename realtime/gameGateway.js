import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import { Server } from 'socket.io';
import Match from '../models/Match.js';
import MatchEvent from '../models/MatchEvent.js';
import User from '../models/User.js';
import { createMatchmakingService } from './matchmakingService.js';
import { createOnlineMatchService } from './onlineMatchService.js';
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
    '_id username displayName playerId accountStatus role',
  );
  if (!user || user.accountStatus !== 'active') {
    return null;
  }
  return {
    userId: user._id.toString(),
    username: user.username,
    displayName: user.displayName,
    playerId: user.playerId || null,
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

  let matchmaking;

  const defaultMatchStore = {
    saveMatch: async (doc) => {
      if (mongoose.connection.readyState !== 1) return;
      await Match.findOneAndUpdate(
        { matchId: doc.matchId },
        { $set: doc },
        { upsert: true, new: true },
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
    onMatchEnded: (_matchId, roomCode) => {
      if (roomCode) {
        matchmaking?.releaseRoom(roomCode);
      }
    },
  });

  matchmaking = createMatchmakingService({
    queueTimeoutMs: options.queueTimeoutMs,
    roomExpiryMs: options.roomExpiryMs,
    disconnectGraceMs: options.disconnectGraceMs,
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
    }

    const recentTimestamps = [];
    const seenActionIds = new Set();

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
      socket.on(eventName, (payload, ack) => {
        const respondError = (code, message, actionId) => {
          const errObj = actionId ? { code, message, actionId } : { code, message };
          socket.emit('error', errObj);
          if (typeof ack === 'function') {
            ack({ ok: false, ...errObj });
          }
        };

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
            }
            return res;
          },
        };

        const handler = actionHandlers[eventName];
        if (handler) {
          const result = handler();
          if (!result.ok) {
            respondError(result.code, result.message, payload.actionId);
            return;
          }
          if (typeof ack === 'function') {
            ack(result);
          }
          return;
        }

        // Phase 15+ chat handlers will attach here.
        respondError(
          'NOT_IN_MATCH',
          'Chat handlers are not enabled yet.',
          payload.actionId,
        );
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
        matchmaking.handleDisconnect(userId);
        onlineMatch.handleDisconnect(userId);
      }
    });
  });

  return {
    io,
    gameNs,
    matchmaking,
    onlineMatch,
    getPresence: (userId) =>
      presenceByUser.get(userId) || { status: 'offline', lastSeenAt: null },
    close: () =>
      new Promise((resolve) => {
        matchmaking.dispose();
        onlineMatch.dispose();
        io.close(() => resolve());
      }),
  };
}
