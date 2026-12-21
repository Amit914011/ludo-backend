import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import express from 'express';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import { io as ioClient } from 'socket.io-client';
import Block from '../models/Block.js';
import Friendship from '../models/Friendship.js';
import LeaderboardSnapshot from '../models/LeaderboardSnapshot.js';
import Report from '../models/Report.js';
import User from '../models/User.js';
import UserPrivacy from '../models/UserPrivacy.js';
import { attachGameGateway } from '../realtime/gameGateway.js';
import friendsRoutes from '../routes/friendsRoutes.js';
import leaderboardsRoutes from '../routes/leaderboardsRoutes.js';
import moderationRoutes from '../routes/moderationRoutes.js';
import { getFriendIds } from '../services/socialService.js';

const MONGO_URI =
  process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/ludo_arena_phase15_test';
const JWT_SECRET = 'phase15_test_secret_1234567890123456';

let httpServer;
let gateway;
let baseUrl;
let app;

let userA;
let userB;
let userC;
let tokenA;
let tokenB;
let tokenC;

function makeToken(u) {
  return jwt.sign(
    {
      sub: u._id.toString(),
      userId: u._id.toString(),
      username: u.username,
      role: 'player',
      type: 'access',
    },
    JWT_SECRET,
    { expiresIn: '1h' },
  );
}

async function apiFetch(path, { method = 'GET', token, body } = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const json = await res.json();
  return { status: res.status, json };
}

function connectSocket(token) {
  return new Promise((resolve, reject) => {
    const socket = ioClient(`${baseUrl}/game`, {
      auth: { token },
      transports: ['websocket'],
      forceNew: true,
    });
    socket.once('connect', () => resolve(socket));
    socket.once('connect_error', reject);
  });
}

function emitAck(socket, event, payload) {
  return new Promise((resolve) => {
    socket.emit(event, payload, (ack) => resolve(ack));
  });
}

test.before(async () => {
  await mongoose.connect(MONGO_URI);
  await Promise.all([
    User.deleteMany({}),
    Friendship.deleteMany({}),
    Block.deleteMany({}),
    Report.deleteMany({}),
    UserPrivacy.deleteMany({}),
    LeaderboardSnapshot.deleteMany({}),
  ]);

  userA = await User.create({
    username: 'p15_alice',
    displayName: 'Alice',
    email: 'p15_alice@example.com',
    passwordHash: 'hashed_pw_1',
    playerId: 'LA150001',
    competitive: { rating: 1200 },
  });
  userB = await User.create({
    username: 'p15_bob',
    displayName: 'Bob',
    email: 'p15_bob@example.com',
    passwordHash: 'hashed_pw_2',
    playerId: 'LA150002',
    competitive: { rating: 1350 },
  });
  userC = await User.create({
    username: 'p15_charlie',
    displayName: 'Charlie',
    email: 'p15_charlie@example.com',
    passwordHash: 'hashed_pw_3',
    playerId: 'LA150003',
    competitive: { rating: 1500 },
  });

  tokenA = makeToken(userA);
  tokenB = makeToken(userB);
  tokenC = makeToken(userC);

  process.env.JWT_SECRET = JWT_SECRET;

  app = express();
  app.use(express.json());
  app.locals.getFriendIds = getFriendIds;
  app.locals.getGatewayPresence = (uid) =>
    gateway ? gateway.getPresence(uid) : { status: 'offline', lastSeenAt: null };
  app.use('/api/v1/friends', friendsRoutes);
  app.use('/api/v1/leaderboards', leaderboardsRoutes);
  app.use('/api/v1', moderationRoutes);

  httpServer = http.createServer(app);
  gateway = attachGameGateway(httpServer, {
    jwtSecret: JWT_SECRET,
    chatRateWindowMs: 5000,
    chatRateMaxEvents: 3,
  });

  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const addr = httpServer.address();
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

test.after(async () => {
  if (gateway) await gateway.close();
  if (httpServer) await new Promise((r) => httpServer.close(r));
  await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
});

test('Phase 15: Friend requests, self-add, duplicate, accept, presence privacy, and friends leaderboard', async () => {
  // Self-add rejected
  const selfRes = await apiFetch('/api/v1/friends/requests', {
    method: 'POST',
    token: tokenA,
    body: { targetPlayerId: 'LA150001' },
  });
  assert.equal(selfRes.status, 400);
  assert.equal(selfRes.json.code, 'SELF_ADD_NOT_ALLOWED');

  // Send request A -> B
  const reqRes = await apiFetch('/api/v1/friends/requests', {
    method: 'POST',
    token: tokenA,
    body: { targetPlayerId: 'LA150002' },
  });
  assert.equal(reqRes.status, 201);
  const reqId = reqRes.json.data.id;

  // Duplicate request rejected
  const dupRes = await apiFetch('/api/v1/friends/requests', {
    method: 'POST',
    token: tokenA,
    body: { targetPlayerId: 'LA150002' },
  });
  assert.equal(dupRes.status, 409);
  assert.equal(dupRes.json.code, 'REQUEST_ALREADY_PENDING');

  // B accepts
  const accRes = await apiFetch(`/api/v1/friends/requests/${reqId}/accept`, {
    method: 'POST',
    token: tokenB,
  });
  assert.equal(accRes.status, 200);
  assert.equal(accRes.json.data.status, 'accepted');

  // Connect B socket -> presence online for A
  const sockB = await connectSocket(tokenB);
  const listA1 = await apiFetch('/api/v1/friends', { token: tokenA });
  assert.equal(listA1.status, 200);
  assert.equal(listA1.json.data.friends.length, 1);
  assert.equal(listA1.json.data.friends[0].presence, 'online');

  // B toggles privacy to hide online status
  const privRes = await apiFetch('/api/v1/friends/privacy', {
    method: 'PATCH',
    token: tokenB,
    body: { showOnlineStatus: false },
  });
  assert.equal(privRes.status, 200);
  assert.equal(privRes.json.data.showOnlineStatus, false);

  const listA2 = await apiFetch('/api/v1/friends', { token: tokenA });
  assert.equal(listA2.json.data.friends[0].presence, 'offline');
  sockB.disconnect();

  // Friends leaderboard scope only includes A & B, not C
  const lbRes = await apiFetch('/api/v1/leaderboards/all_time?scope=friends', {
    token: tokenA,
  });
  assert.equal(lbRes.status, 200);
  const lbIds = lbRes.json.data.entries.map((e) => e.userId);
  assert.ok(lbIds.includes(userA._id.toString()));
  assert.ok(lbIds.includes(userB._id.toString()));
  assert.ok(!lbIds.includes(userC._id.toString()));
});

test('Phase 15: Quick chat, emoji reactions, rate limit, invalid IDs, room invites, blocks & reports', async () => {
  const sockA = await connectSocket(tokenA);
  const sockB = await connectSocket(tokenB);

  try {
    // A creates a 2P private room
    const createRes = await emitAck(sockA, 'room:create', {
      players: 2,
      rulesetId: 'classic_v1',
      actionId: 'p15_create_1',
    });
    assert.equal(createRes.ok, true);
    const roomCode = createRes.room.code;

    // A invites B -> delivered
    let receivedInvite = null;
    sockB.once('room:invite', (data) => {
      receivedInvite = data;
    });
    const invAck = await emitAck(sockA, 'room:invite', {
      targetUserId: userB._id.toString(),
      roomCode,
      actionId: 'p15_inv_1',
    });
    assert.equal(invAck.ok, true);
    assert.equal(invAck.delivered, true);
    assert.equal(receivedInvite?.roomCode, roomCode);

    // Invalid room code invite rejected
    const badInvAck = await emitAck(sockA, 'room:invite', {
      targetUserId: userB._id.toString(),
      roomCode: 'ZZZZZZ',
      actionId: 'p15_inv_bad',
    });
    assert.equal(badInvAck.ok, false);
    assert.equal(badInvAck.code, 'ROOM_NOT_FOUND');

    // B joins and both ready + start match
    const joinRes = await emitAck(sockB, 'room:join', {
      code: roomCode,
      actionId: 'p15_join_1',
    });
    assert.equal(joinRes.ok, true);
    await emitAck(sockA, 'room:ready', {
      code: roomCode,
      ready: true,
      actionId: 'p15_ready_a',
    });
    await emitAck(sockB, 'room:ready', {
      code: roomCode,
      ready: true,
      actionId: 'p15_ready_b',
    });
    const startRes = await emitAck(sockA, 'room:start', {
      code: roomCode,
      actionId: 'p15_start_1',
    });
    assert.equal(startRes.ok, true);
    const matchId = startRes.matchId || startRes.room?.matchId;

    // Invite to started/full room fails
    const startedInvAck = await emitAck(sockA, 'room:invite', {
      targetUserId: userC._id.toString(),
      roomCode,
      actionId: 'p15_inv_started',
    });
    assert.equal(startedInvAck.ok, false);
    assert.equal(startedInvAck.code, 'ROOM_UNAVAILABLE');

    // Invalid chat message ID rejected
    const badChatAck = await emitAck(sockA, 'chat:quick', {
      matchId,
      messageId: 'free_text_not_allowed',
      actionId: 'p15_chat_bad',
    });
    assert.equal(badChatAck.ok, false);
    assert.equal(badChatAck.code, 'INVALID_CHAT_ID');

    // Valid quick chat & emoji delivered to B, and rate limit enforced at 4th event
    const receivedChats = [];
    sockB.on('chat:quick', (d) => receivedChats.push(d));
    sockB.on('chat:emoji', (d) => receivedChats.push(d));

    const c1 = await emitAck(sockA, 'chat:quick', {
      matchId,
      messageId: 'qc_gl',
      actionId: 'p15_c1',
    });
    const c2 = await emitAck(sockA, 'chat:emoji', {
      matchId,
      emojiId: 'em_fire',
      actionId: 'p15_c2',
    });
    const c3 = await emitAck(sockA, 'chat:quick', {
      matchId,
      messageId: 'qc_nice',
      actionId: 'p15_c3',
    });
    const c4 = await emitAck(sockA, 'chat:quick', {
      matchId,
      messageId: 'qc_gg',
      actionId: 'p15_c4',
    });

    assert.equal(c1.ok, true);
    assert.equal(c2.ok, true);
    assert.equal(c3.ok, true);
    assert.equal(c4.ok, false);
    assert.equal(c4.code, 'CHAT_RATE_LIMITED');
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(receivedChats.length, 3);

    // B blocks A -> removes friendship and prevents friend request & room invite
    const blkRes = await apiFetch('/api/v1/blocks', {
      method: 'POST',
      token: tokenB,
      body: { targetUserId: userA._id.toString(), reason: 'spam' },
    });
    assert.equal(blkRes.status, 201);

    const blockedReq = await apiFetch('/api/v1/friends/requests', {
      method: 'POST',
      token: tokenA,
      body: { targetPlayerId: 'LA150002' },
    });
    assert.equal(blockedReq.status, 403);
    assert.equal(blockedReq.json.code, 'BLOCKED');

    // A leaves match so A can create a new room and try to invite B -> BLOCKED
    await emitAck(sockA, 'match:leave', {
      matchId,
      actionId: 'p15_leave_1',
    });

    const room2 = await emitAck(sockA, 'room:create', {
      players: 2,
      rulesetId: 'classic_v1',
      actionId: 'p15_create_2',
    });
    assert.equal(room2.ok, true);
    const blockedInv = await emitAck(sockA, 'room:invite', {
      targetUserId: userB._id.toString(),
      roomCode: room2.room.code,
      actionId: 'p15_inv_blocked',
    });
    assert.equal(blockedInv.ok, false);
    assert.equal(blockedInv.code, 'BLOCKED');

    // Report persistence
    const repRes = await apiFetch('/api/v1/reports', {
      method: 'POST',
      token: tokenB,
      body: {
        targetUserId: userA._id.toString(),
        matchId,
        reason: 'Abusive behavior',
        details: 'Test report evidence',
      },
    });
    assert.equal(repRes.status, 201);
    assert.equal(repRes.json.data.matchId, matchId);
    assert.equal(repRes.json.data.status, 'open');

    const dbReport = await Report.findById(repRes.json.data.id).lean();
    assert.ok(dbReport);
    assert.equal(dbReport.reason, 'Abusive behavior');
  } finally {
    sockA.disconnect();
    sockB.disconnect();
  }
});
