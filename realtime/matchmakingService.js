import crypto from 'node:crypto';

const ROOM_CODE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
const ROOM_CODE_LENGTH = 6;

const COLORS_2P = ['red', 'yellow'];
const COLORS_4P = ['red', 'green', 'yellow', 'blue'];

const DEFAULT_QUEUE_TIMEOUT_MS = 45_000;
const DEFAULT_ROOM_EXPIRY_MS = 15 * 60_000;
const DEFAULT_DISCONNECT_GRACE_MS = 15_000;

export function getAllowedColors(playerCount) {
  return playerCount === 2 ? COLORS_2P : COLORS_4P;
}

export function generateRoomCode(existingCodes) {
  for (let attempt = 0; attempt < 32; attempt += 1) {
    let code = '';
    for (let i = 0; i < ROOM_CODE_LENGTH; i += 1) {
      code += ROOM_CODE_ALPHABET[crypto.randomInt(0, ROOM_CODE_ALPHABET.length)];
    }
    if (!existingCodes.has(code)) {
      return code;
    }
  }
  throw new Error('Unable to allocate unique room code');
}

function assignSeatColor(maxPlayers, occupiedPlayers, preferredColor) {
  const allowed = getAllowedColors(maxPlayers);
  const usedColors = new Set(occupiedPlayers.map((p) => p.color));
  if (
    preferredColor &&
    COLORS_4P.includes(preferredColor) &&
    !usedColors.has(preferredColor)
  ) {
    return preferredColor;
  }
  return (
    allowed.find((c) => !usedColors.has(c)) ||
    COLORS_4P.find((c) => !usedColors.has(c)) ||
    allowed[0]
  );
}

function nextSeatIndex(maxPlayers, occupiedPlayers) {
  const usedSeats = new Set(occupiedPlayers.map((p) => p.seat));
  for (let seat = 0; seat < maxPlayers; seat += 1) {
    if (!usedSeats.has(seat)) {
      return seat;
    }
  }
  return occupiedPlayers.length;
}

function serializeRoom(room) {
  return {
    code: room.code,
    kind: room.kind,
    tier: room.tier,
    rulesetId: room.rulesetId,
    maxPlayers: room.maxPlayers,
    hostId: room.hostId,
    state: room.state,
    matchId: room.matchId || null,
    expiresAt: room.expiresAt || null,
    seq: room.seq,
    players: room.players.map((p) => ({
      userId: p.userId,
      username: p.username,
      displayName: p.displayName,
      playerId: p.playerId,
      avatar: p.avatar || 'default',
      profileImageUrl: p.profileImageUrl || null,
      ...(typeof p.level === 'number' ? { level: p.level } : {}),
      ...(typeof p.coins === 'number' ? { coins: p.coins } : {}),
      seat: p.seat,
      color: p.color,
      ready: p.ready,
      connected: p.connected,
      ...(p.reservationId ? { reservationId: p.reservationId } : {}),
    })),
  };
}

export function createMatchmakingService(options = {}) {
  const queueTimeoutMs = options.queueTimeoutMs ?? DEFAULT_QUEUE_TIMEOUT_MS;
  const roomExpiryMs = options.roomExpiryMs ?? DEFAULT_ROOM_EXPIRY_MS;
  const disconnectGraceMs =
    options.disconnectGraceMs ?? DEFAULT_DISCONNECT_GRACE_MS;

  const emitToUser = options.emitToUser || (() => {});
  const emitToRoom = options.emitToRoom || (() => {});
  const joinRoomChannel = options.joinRoomChannel || (() => {});
  const leaveRoomChannel = options.leaveRoomChannel || (() => {});
  const onMatchCreated = options.onMatchCreated || (() => {});
  const onQueueRemoved = options.onQueueRemoved || (() => {});

  // Queue buckets: key -> Array<QueueEntry>
  const queueBuckets = new Map();
  // Active queue entry by userId
  const queueByUser = new Map();
  // Rooms by normalized uppercase code
  const roomsByCode = new Map();
  // Active room code by userId
  const roomCodeByUser = new Map();
  // Disconnect grace timers for private room seats: userId -> Timeout
  const disconnectTimersByUser = new Map();

  const clearDisconnectTimer = (userId) => {
    const timer = disconnectTimersByUser.get(userId);
    if (timer) {
      clearTimeout(timer);
      disconnectTimersByUser.delete(userId);
    }
  };

  const clearRoomExpiryTimer = (room) => {
    if (room.expiryTimer) {
      clearTimeout(room.expiryTimer);
      room.expiryTimer = null;
    }
  };

  const deleteRoom = (room) => {
    clearRoomExpiryTimer(room);
    for (const member of room.players) {
      clearDisconnectTimer(member.userId);
      if (roomCodeByUser.get(member.userId) === room.code) {
        roomCodeByUser.delete(member.userId);
      }
      leaveRoomChannel(member.userId, room.code);
    }
    roomsByCode.delete(room.code);
  };

  const scheduleRoomExpiry = (room) => {
    clearRoomExpiryTimer(room);
    if (roomExpiryMs <= 0) return;

    room.expiresAt = Date.now() + roomExpiryMs;
    room.expiryTimer = setTimeout(() => {
      const current = roomsByCode.get(room.code);
      if (!current || current.state !== 'waiting') {
        return;
      }
      current.state = 'expired';
      current.seq += 1;
      const snapshot = serializeRoom(current);
      emitToRoom(current.code, 'room:update', snapshot);
      for (const member of current.players) {
        emitToUser(member.userId, 'error', {
          code: 'ROOM_EXPIRED',
          message: 'Private room expired due to inactivity.',
        });
      }
      deleteRoom(current);
    }, roomExpiryMs);
  };

  const makeBucketKey = (rulesetId, players, tier) =>
    `${rulesetId}:${players}:${tier}`;

  const removeQueueEntry = (userId) => {
    const entry = queueByUser.get(userId);
    if (!entry) return null;

    if (entry.timeoutTimer) {
      clearTimeout(entry.timeoutTimer);
      entry.timeoutTimer = null;
    }
    queueByUser.delete(userId);

    const bucket = queueBuckets.get(entry.bucketKey);
    if (bucket) {
      const idx = bucket.findIndex((item) => item.userId === userId);
      if (idx !== -1) {
        bucket.splice(idx, 1);
      }
      if (bucket.length === 0) {
        queueBuckets.delete(entry.bucketKey);
      } else {
        for (const remaining of bucket) {
          emitToUser(remaining.userId, 'queue:status', {
            state: 'searching',
            waitedMs: Date.now() - remaining.joinedAt,
            playersFound: bucket.length,
            playersNeeded: remaining.players,
            tier: remaining.tier,
            rulesetId: remaining.rulesetId,
          });
        }
      }
    }

    return entry;
  };

  const isUserBusy = (userId) =>
    queueByUser.has(userId) || roomCodeByUser.has(userId);

  const joinQueue = (user, payload) => {
    const { userId } = user;
    if (isUserBusy(userId)) {
      return {
        ok: false,
        code: 'ALREADY_IN_MATCH',
        message: 'Already in an active queue or room.',
      };
    }

    const { players, tier, rulesetId, preferredColor, reservationId } = payload;
    const bucketKey = makeBucketKey(rulesetId, players, tier);
    const now = Date.now();

    const entry = {
      userId,
      username: user.username,
      displayName: user.displayName || user.username,
      playerId: user.playerId || null,
      avatar: user.avatar || 'default',
      profileImageUrl: user.profileImageUrl || null,
      ...(typeof user.level === 'number' ? { level: user.level } : {}),
      ...(typeof user.coins === 'number' ? { coins: user.coins } : {}),
      preferredColor: preferredColor || null,
      reservationId: reservationId || null,
      players,
      tier,
      rulesetId,
      bucketKey,
      joinedAt: now,
      timeoutTimer: null,
    };

    let bucket = queueBuckets.get(bucketKey);
    if (!bucket) {
      bucket = [];
      queueBuckets.set(bucketKey, bucket);
    }

    queueByUser.set(userId, entry);
    bucket.push(entry);

    if (bucket.length >= players) {
      const matchedEntries = bucket.splice(0, players);
      if (bucket.length === 0) {
        queueBuckets.delete(bucketKey);
      }

      for (const m of matchedEntries) {
        if (m.timeoutTimer) {
          clearTimeout(m.timeoutTimer);
          m.timeoutTimer = null;
        }
        queueByUser.delete(m.userId);
      }

      const code = generateRoomCode(roomsByCode);
      const matchId = crypto.randomUUID();
      const roomPlayers = [];
      for (const m of matchedEntries) {
        const seat = nextSeatIndex(players, roomPlayers);
        const color = assignSeatColor(players, roomPlayers, m.preferredColor);
        roomPlayers.push({
          userId: m.userId,
          username: m.username,
          displayName: m.displayName,
          playerId: m.playerId,
          avatar: m.avatar || 'default',
          profileImageUrl: m.profileImageUrl || null,
          ...(typeof m.level === 'number' ? { level: m.level } : {}),
          ...(typeof m.coins === 'number' ? { coins: m.coins } : {}),
          seat,
          color,
          ready: true,
          connected: true,
          reservationId: m.reservationId || null,
        });
      }

      const room = {
        code,
        kind: 'quick_match',
        tier,
        rulesetId,
        maxPlayers: players,
        hostId: roomPlayers[0].userId,
        state: 'started',
        matchId,
        seq: 1,
        players: roomPlayers,
        expiresAt: null,
        expiryTimer: null,
      };
      roomsByCode.set(code, room);

      for (const member of roomPlayers) {
        roomCodeByUser.set(member.userId, code);
        joinRoomChannel(member.userId, code);
      }

      const snapshot = serializeRoom(room);
      for (const m of matchedEntries) {
        emitToUser(m.userId, 'queue:status', {
          state: 'matched',
          waitedMs: Date.now() - m.joinedAt,
          playersFound: players,
          playersNeeded: players,
          tier,
          rulesetId,
          code,
          matchId,
        });
      }
      emitToRoom(code, 'room:update', snapshot);
      onMatchCreated(snapshot);

      return {
        ok: true,
        status: 'matched',
        code,
        matchId,
        room: snapshot,
      };
    }

    if (queueTimeoutMs > 0) {
      entry.timeoutTimer = setTimeout(() => {
        const removed = removeQueueEntry(userId);
        if (!removed) return;
        onQueueRemoved(removed);
        emitToUser(userId, 'queue:status', {
          state: 'timeout',
          waitedMs: Date.now() - removed.joinedAt,
          playersFound: 0,
          playersNeeded: removed.players,
          tier: removed.tier,
          rulesetId: removed.rulesetId,
          message: 'No opponents found. Queue timed out.',
        });
      }, queueTimeoutMs);
    }

    for (const waiting of bucket) {
      emitToUser(waiting.userId, 'queue:status', {
        state: 'searching',
        waitedMs: Date.now() - waiting.joinedAt,
        playersFound: bucket.length,
        playersNeeded: players,
        tier,
        rulesetId,
      });
    }

    return {
      ok: true,
      status: 'searching',
      playersFound: bucket.length,
      playersNeeded: players,
    };
  };

  const cancelQueue = (user) => {
    const removed = removeQueueEntry(user.userId);
    if (!removed) {
      return {
        ok: false,
        code: 'NOT_IN_QUEUE',
        message: 'Not currently in a matchmaking queue.',
      };
    }

    onQueueRemoved(removed);

    const statusPayload = {
      state: 'cancelled',
      waitedMs: Date.now() - removed.joinedAt,
      playersFound: 0,
      playersNeeded: removed.players,
      tier: removed.tier,
      rulesetId: removed.rulesetId,
    };
    emitToUser(user.userId, 'queue:status', statusPayload);
    return { ok: true, status: 'cancelled' };
  };

  const createPrivateRoom = (user, payload) => {
    const { userId } = user;
    if (isUserBusy(userId)) {
      return {
        ok: false,
        code: 'ALREADY_IN_MATCH',
        message: 'Already in an active queue or room.',
      };
    }

    const { players, rulesetId, preferredColor } = payload;
    if (preferredColor !== undefined && !COLORS_4P.includes(preferredColor)) {
      return {
        ok: false,
        code: 'INVALID_COLOR',
        message: 'Invalid token color selected.',
      };
    }
    const code = generateRoomCode(roomsByCode);
    const color = assignSeatColor(players, [], preferredColor);

    const room = {
      code,
      kind: 'private',
      tier: 'free', // Private rooms enforce free-play by default
      rulesetId,
      maxPlayers: players,
      hostId: userId,
      state: 'waiting',
      matchId: null,
      seq: 1,
      players: [
        {
          userId,
          username: user.username,
          displayName: user.displayName || user.username,
          playerId: user.playerId || null,
          avatar: user.avatar || 'default',
          ...(typeof user.level === 'number' ? { level: user.level } : {}),
          ...(typeof user.coins === 'number' ? { coins: user.coins } : {}),
          seat: 0,
          color,
          ready: true,
          connected: true,
        },
      ],
      expiresAt: null,
      expiryTimer: null,
    };

    roomsByCode.set(code, room);
    roomCodeByUser.set(userId, code);
    scheduleRoomExpiry(room);
    joinRoomChannel(userId, code);

    const snapshot = serializeRoom(room);
    emitToUser(userId, 'room:update', snapshot);
    return { ok: true, room: snapshot };
  };

  const joinPrivateRoom = (user, payload) => {
    const { userId } = user;
    const code = payload.code.trim().toUpperCase();
    const room = roomsByCode.get(code);

    if (!room) {
      return {
        ok: false,
        code: 'ROOM_NOT_FOUND',
        message: 'Room not found or already closed.',
      };
    }

    if (room.state === 'expired') {
      return {
        ok: false,
        code: 'ROOM_EXPIRED',
        message: 'This room has expired.',
      };
    }

    if (room.state !== 'waiting') {
      return {
        ok: false,
        code: 'ROOM_FULL',
        message: 'This match has already started.',
      };
    }

    if (room.players.some((p) => p.userId === userId)) {
      return {
        ok: false,
        code: 'ALREADY_IN_MATCH',
        message: 'You are already in this room.',
      };
    }

    if (isUserBusy(userId)) {
      return {
        ok: false,
        code: 'ALREADY_IN_MATCH',
        message: 'Already in another queue or room.',
      };
    }

    if (room.players.length >= room.maxPlayers) {
      return {
        ok: false,
        code: 'ROOM_FULL',
        message: 'Room is full.',
      };
    }

    if (payload.preferredColor !== undefined && !COLORS_4P.includes(payload.preferredColor)) {
      return {
        ok: false,
        code: 'INVALID_COLOR',
        message: 'Invalid token color selected.',
      };
    }

    const usedColors = new Set(room.players.map((p) => p.color));
    const availableColors = COLORS_4P.filter((c) => !usedColors.has(c));
    if (payload.preferredColor && usedColors.has(payload.preferredColor)) {
      return {
        ok: false,
        code: 'COLOR_TAKEN',
        message: 'Selected token color is already taken in this room.',
        availableColors,
      };
    }
    if (availableColors.length === 0) {
      return {
        ok: false,
        code: 'NO_COLORS_AVAILABLE',
        message: 'No unique token colors remain in this room.',
      };
    }

    const seat = nextSeatIndex(room.maxPlayers, room.players);
    const color = assignSeatColor(
      room.maxPlayers,
      room.players,
      payload.preferredColor,
    );

    room.players.push({
      userId,
      username: user.username,
      displayName: user.displayName || user.username,
      playerId: user.playerId || null,
      avatar: user.avatar || 'default',
      profileImageUrl: user.profileImageUrl || null,
      ...(typeof user.level === 'number' ? { level: user.level } : {}),
      ...(typeof user.coins === 'number' ? { coins: user.coins } : {}),
      seat,
      color,
      ready: false,
      connected: true,
    });
    room.seq += 1;
    roomCodeByUser.set(userId, code);
    joinRoomChannel(userId, code);

    const snapshot = serializeRoom(room);
    emitToRoom(code, 'room:update', snapshot);
    onMatchCreated(snapshot);
    return { ok: true, room: snapshot };
  };

  const setReady = (user, payload) => {
    const { userId } = user;
    const activeCode = roomCodeByUser.get(userId);
    const requestedCode = payload.code ? payload.code.trim().toUpperCase() : null;
    const code = requestedCode || activeCode;

    if (!code || activeCode !== code) {
      return {
        ok: false,
        code: 'NOT_IN_MATCH',
        message: 'You are not in this room.',
      };
    }

    const room = roomsByCode.get(code);
    if (!room) {
      return {
        ok: false,
        code: 'ROOM_NOT_FOUND',
        message: 'Room not found.',
      };
    }

    if (room.state !== 'waiting') {
      return {
        ok: false,
        code: 'INVALID_PAYLOAD',
        message: 'Cannot change ready state after match start.',
      };
    }

    const member = room.players.find((p) => p.userId === userId);
    if (!member) {
      return {
        ok: false,
        code: 'NOT_IN_MATCH',
        message: 'You are not a member of this room.',
      };
    }

    member.ready = Boolean(payload.ready);
    room.seq += 1;
    const snapshot = serializeRoom(room);
    emitToRoom(code, 'room:update', snapshot);
    onMatchCreated(snapshot);
    return { ok: true, room: snapshot };
  };

  const setRoomPlayers = (user, payload) => {
    const { userId } = user;
    const code = payload.code.trim().toUpperCase();
    const room = roomsByCode.get(code);

    if (!room) {
      return {
        ok: false,
        code: 'ROOM_NOT_FOUND',
        message: 'Room not found.',
      };
    }

    if (room.hostId !== userId) {
      return {
        ok: false,
        code: 'UNAUTHORIZED',
        message: 'Only the room host can change player count.',
      };
    }

    if (room.state !== 'waiting') {
      return {
        ok: false,
        code: 'INVALID_PAYLOAD',
        message: 'Cannot change player count after match start.',
      };
    }

    if (payload.players < room.players.length) {
      return {
        ok: false,
        code: 'INVALID_PAYLOAD',
        message: 'Cannot set player count below current occupancy.',
      };
    }

    room.maxPlayers = payload.players;
    const allowed = getAllowedColors(room.maxPlayers);
    const assigned = [];
    room.players.forEach((p, idx) => {
      p.seat = idx;
      const keepColor = allowed.includes(p.color) ? p.color : undefined;
      p.color = assignSeatColor(room.maxPlayers, assigned, keepColor);
      assigned.push(p);
    });
    room.seq += 1;
    const snapshot = serializeRoom(room);
    emitToRoom(code, 'room:update', snapshot);
    onMatchCreated(snapshot);
    return { ok: true, room: snapshot };
  };

  const kickPlayer = (user, payload) => {
    const { userId } = user;
    const code = payload.code.trim().toUpperCase();
    const targetUserId = payload.userId.trim();
    const room = roomsByCode.get(code);

    if (!room) {
      return {
        ok: false,
        code: 'ROOM_NOT_FOUND',
        message: 'Room not found.',
      };
    }

    if (room.hostId !== userId) {
      return {
        ok: false,
        code: 'UNAUTHORIZED',
        message: 'Only the room host can kick players.',
      };
    }

    if (targetUserId === userId) {
      return {
        ok: false,
        code: 'INVALID_PAYLOAD',
        message: 'Host cannot kick themselves.',
      };
    }

    if (room.state !== 'waiting') {
      return {
        ok: false,
        code: 'INVALID_PAYLOAD',
        message: 'Cannot kick players after match start.',
      };
    }

    const idx = room.players.findIndex((p) => p.userId === targetUserId);
    if (idx === -1) {
      return {
        ok: false,
        code: 'NOT_IN_MATCH',
        message: 'Target player is not in this room.',
      };
    }

    room.players.splice(idx, 1);
    clearDisconnectTimer(targetUserId);
    if (roomCodeByUser.get(targetUserId) === code) {
      roomCodeByUser.delete(targetUserId);
    }
    leaveRoomChannel(targetUserId, code);

    emitToUser(targetUserId, 'room:kicked', {
      code,
      reason: 'Removed by room host.',
    });

    room.seq += 1;
    const snapshot = serializeRoom(room);
    emitToRoom(code, 'room:update', snapshot);
    onMatchCreated(snapshot);
    return { ok: true, room: snapshot };
  };

  const leaveRoom = (user, payload) => {
    const { userId } = user;
    const code = payload.code.trim().toUpperCase();
    const room = roomsByCode.get(code);

    if (!room) {
      return {
        ok: false,
        code: 'ROOM_NOT_FOUND',
        message: 'Room not found.',
      };
    }

    const idx = room.players.findIndex((p) => p.userId === userId);
    if (idx === -1) {
      return {
        ok: false,
        code: 'NOT_IN_MATCH',
        message: 'You are not in this room.',
      };
    }

    clearDisconnectTimer(userId);
    room.players.splice(idx, 1);
    if (roomCodeByUser.get(userId) === code) {
      roomCodeByUser.delete(userId);
    }
    leaveRoomChannel(userId, code);

    if (room.players.length === 0) {
      deleteRoom(room);
      return { ok: true, closed: true, code };
    }

    if (room.hostId === userId) {
      room.hostId = room.players[0].userId;
      room.players[0].ready = true;
    }

    room.seq += 1;
    const snapshot = serializeRoom(room);
    emitToRoom(code, 'room:update', snapshot);
    return { ok: true, closed: false, room: snapshot };
  };

  const startPrivateRoom = (user, payload) => {
    const { userId } = user;
    const code = payload.code.trim().toUpperCase();
    const room = roomsByCode.get(code);

    if (!room) {
      return {
        ok: false,
        code: 'ROOM_NOT_FOUND',
        message: 'Room not found.',
      };
    }

    if (room.hostId !== userId) {
      return {
        ok: false,
        code: 'UNAUTHORIZED',
        message: 'Only the room host can start the match.',
      };
    }

    if (room.state === 'expired') {
      return {
        ok: false,
        code: 'ROOM_EXPIRED',
        message: 'This room has expired.',
      };
    }

    if (room.state !== 'waiting') {
      return {
        ok: false,
        code: 'INVALID_PAYLOAD',
        message: 'Room has already started.',
      };
    }

    if (room.players.length < 2) {
      return {
        ok: false,
        code: 'INSUFFICIENT_PLAYERS',
        message: 'At least 2 players are required to start.',
      };
    }

    const unready = room.players.find((p) => !p.ready);
    if (unready) {
      return {
        ok: false,
        code: 'PLAYERS_NOT_READY',
        message: 'All players must be ready before starting.',
      };
    }

    clearRoomExpiryTimer(room);
    room.state = 'started';
    room.matchId = crypto.randomUUID();
    room.seq += 1;
    const snapshot = serializeRoom(room);
    emitToRoom(code, 'room:update', snapshot);
    onMatchCreated(snapshot);
    return { ok: true, room: snapshot };
  };

  const handleReconnect = (userId) => {
    clearDisconnectTimer(userId);
    const code = roomCodeByUser.get(userId);
    if (!code) return null;
    const room = roomsByCode.get(code);
    if (!room) {
      roomCodeByUser.delete(userId);
      return null;
    }

    joinRoomChannel(userId, code);
    const member = room.players.find((p) => p.userId === userId);
    if (member && !member.connected) {
      member.connected = true;
      room.seq += 1;
      emitToRoom(code, 'room:update', serializeRoom(room));
    }
    return serializeRoom(room);
  };

  const handleDisconnect = (userId) => {
    // Always remove from matchmaking queue immediately on disconnect
    const removedQueue = removeQueueEntry(userId);
    if (removedQueue) {
      onQueueRemoved(removedQueue);
    }

    const code = roomCodeByUser.get(userId);
    if (!code) return;
    const room = roomsByCode.get(code);
    if (!room) {
      roomCodeByUser.delete(userId);
      return;
    }

    const member = room.players.find((p) => p.userId === userId);
    if (!member) return;

    member.connected = false;
    room.seq += 1;
    emitToRoom(code, 'room:update', serializeRoom(room));

    if (room.state === 'waiting') {
      clearDisconnectTimer(userId);
      const timer = setTimeout(() => {
        disconnectTimersByUser.delete(userId);
        const current = roomsByCode.get(code);
        if (!current || current.state !== 'waiting') return;
        const m = current.players.find((p) => p.userId === userId);
        if (!m || m.connected) return;
        leaveRoom({ userId }, { code });
      }, disconnectGraceMs);
      disconnectTimersByUser.set(userId, timer);
    }
  };

  const dispose = () => {
    for (const entry of queueByUser.values()) {
      if (entry.timeoutTimer) {
        clearTimeout(entry.timeoutTimer);
      }
    }
    queueByUser.clear();
    queueBuckets.clear();

    for (const timer of disconnectTimersByUser.values()) {
      clearTimeout(timer);
    }
    disconnectTimersByUser.clear();

    for (const room of roomsByCode.values()) {
      clearRoomExpiryTimer(room);
    }
    roomsByCode.clear();
    roomCodeByUser.clear();
  };

  return {
    joinQueue,
    cancelQueue,
    createPrivateRoom,
    joinPrivateRoom,
    setReady,
    setRoomPlayers,
    kickPlayer,
    leaveRoom,
    startPrivateRoom,
    handleReconnect,
    handleDisconnect,
    releaseRoom: (code) => {
      const room = roomsByCode.get(String(code).trim().toUpperCase());
      if (room) {
        deleteRoom(room);
      }
    },
    releaseUserFromRoom: (userId) => {
      const code = roomCodeByUser.get(userId);
      if (code) {
        roomCodeByUser.delete(userId);
        leaveRoomChannel(userId, code);
      }
    },
    getRoom: (code) => {
      const r = roomsByCode.get(String(code).trim().toUpperCase());
      return r ? serializeRoom(r) : null;
    },
    getUserRoomCode: (userId) => roomCodeByUser.get(userId) || null,
    isUserBusy: (userId) =>
      queueByUser.has(userId) || roomCodeByUser.has(userId),
    getQueueSize: (rulesetId, players, tier) =>
      (queueBuckets.get(makeBucketKey(rulesetId, players, tier)) || []).length,
    dispose,
  };
}
