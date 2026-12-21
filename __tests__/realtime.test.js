import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import jwt from 'jsonwebtoken';
import { io as ioClient } from 'socket.io-client';
import { validateEnv } from '../config/env.js';
import { validateSocketPayload } from '../realtime/schemas.js';
import { attachGameGateway } from '../realtime/gameGateway.js';

const TEST_SECRET = 'test-secret-key-at-least-32-characters-long';

const startTestGateway = async (opts = {}) => {
  const server = http.createServer();
  const gateway = attachGameGateway(server, {
    jwtSecret: TEST_SECRET,
    findActiveUser: async (userId) => ({
      userId,
      username: 'tester',
      displayName: 'Tester',
      playerId: 'LA-123456',
      role: 'player',
    }),
    ...opts,
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const url = `http://127.0.0.1:${addr.port}/game`;

  return {
    url,
    gateway,
    stop: async () => {
      await gateway.close();
      await new Promise((resolve) => server.close(resolve));
    },
  };
};

test('validateEnv validates required variables and Redis scaling mode', () => {
  assert.throws(() => validateEnv({}), /MONGODB_URI/);
  assert.throws(
    () => validateEnv({ MONGODB_URI: 'mongodb://localhost/ludo', JWT_SECRET: 'short' }),
    /JWT_SECRET/,
  );

  const single = validateEnv({
    MONGODB_URI: 'mongodb://localhost/ludo',
    JWT_SECRET: TEST_SECRET,
  });
  assert.equal(single.scalingMode, 'single-instance-memory');
  assert.equal(single.redisUrl, null);
});

test('validateSocketPayload enforces required fields, rejects unknown fields, and caps payload size', () => {
  assert.equal(validateSocketPayload('presence:ping', {}).ok, true);
  assert.equal(
    validateSocketPayload('presence:ping', { extra: 1 }).code,
    'INVALID_PAYLOAD',
  );
  assert.equal(
    validateSocketPayload('match:move', {
      matchId: 'm1',
      turnId: 't1',
      tokenIndex: 9,
      actionId: 'a1',
    }).code,
    'INVALID_PAYLOAD',
  );
  assert.equal(
    validateSocketPayload('queue:join', {
      players: 2,
      tier: 'free',
      rulesetId: 'classic@1',
      actionId: 'a'.repeat(3000),
    }).code,
    'INVALID_PAYLOAD',
  );
});

test('gateway rejects unauthenticated and expired sockets, accepts authenticated sockets, and handles ping + duplicate/rate-limit', async () => {
  const { url, gateway, stop } = await startTestGateway({
    rateWindowMs: 5000,
    rateMaxEvents: 4,
  });

  try {
    // 1. Unauthenticated rejected
    await assert.rejects(
      () =>
        new Promise((resolve, reject) => {
          const s = ioClient(url, {
            transports: ['websocket'],
            reconnection: false,
          });
          s.on('connect', () => {
            s.close();
            resolve();
          });
          s.on('connect_error', (err) => {
            s.close();
            reject(err);
          });
        }),
      /AUTH_REQUIRED/,
    );

    // 2. Expired JWT rejected
    const expired = jwt.sign({ sub: 'u1', role: 'player' }, TEST_SECRET, {
      expiresIn: -10,
      algorithm: 'HS256',
    });
    await assert.rejects(
      () =>
        new Promise((resolve, reject) => {
          const s = ioClient(url, {
            transports: ['websocket'],
            reconnection: false,
            auth: { token: expired },
          });
          s.on('connect', () => {
            s.close();
            resolve();
          });
          s.on('connect_error', (err) => {
            s.close();
            reject(err);
          });
        }),
      /SESSION_EXPIRED/,
    );

    // 3. Valid JWT connects, presence:ping works, invalid/duplicate/rate-limit rejected
    const valid = jwt.sign({ sub: 'u1', role: 'player' }, TEST_SECRET, {
      expiresIn: '15m',
      algorithm: 'HS256',
    });
    const client1 = ioClient(url, {
      transports: ['websocket'],
      reconnection: false,
      auth: { token: valid },
    });

    await new Promise((resolve, reject) => {
      client1.on('connect', resolve);
      client1.on('connect_error', reject);
    });

    assert.equal(gateway.getPresence('u1').status, 'online');

    const pingAck = await new Promise((resolve) =>
      client1.emit('presence:ping', {}, resolve),
    );
    assert.equal(pingAck.ok, true);

    const unknownFieldAck = await new Promise((resolve) =>
      client1.emit('presence:ping', { bad: true }, resolve),
    );
    assert.equal(unknownFieldAck.code, 'INVALID_PAYLOAD');

    const firstMatchAck = await new Promise((resolve) =>
      client1.emit(
        'match:roll',
        { matchId: 'm1', turnId: 't1', actionId: 'act-1' },
        resolve,
      ),
    );
    assert.equal(firstMatchAck.code, 'NOT_IN_MATCH');

    const dupAck = await new Promise((resolve) =>
      client1.emit(
        'match:roll',
        { matchId: 'm1', turnId: 't1', actionId: 'act-1' },
        resolve,
      ),
    );
    assert.equal(dupAck.code, 'DUPLICATE_ACTION');

    // 5th event in window hits RATE_LIMITED
    const rateAck = await new Promise((resolve) =>
      client1.emit('presence:ping', {}, resolve),
    );
    assert.equal(rateAck.code, 'RATE_LIMITED');

    // 4. Duplicate socket for same user evicts client1
    const client1Disconnected = new Promise((resolve) =>
      client1.on('disconnect', resolve),
    );
    const client2 = ioClient(url, {
      transports: ['websocket'],
      reconnection: false,
      auth: { token: valid },
    });
    await new Promise((resolve, reject) => {
      client2.on('connect', resolve);
      client2.on('connect_error', reject);
    });
    await client1Disconnected;

    client2.close();
  } finally {
    await stop();
  }
});
