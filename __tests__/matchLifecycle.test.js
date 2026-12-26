import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import jwt from 'jsonwebtoken';
import { io as ioClient } from 'socket.io-client';
import { attachGameGateway } from '../realtime/gameGateway.js';

const SECRET = 'test-secret-key-at-least-32-chars-long';

function makeToken(userId) {
  return jwt.sign({ sub: userId, role: 'user' }, SECRET, {
    algorithm: 'HS256',
    expiresIn: '1h',
  });
}

function makeUsers(ids) {
  const map = new Map();
  for (const id of ids) {
    map.set(id, {
      userId: id,
      username: `user_${id}`,
      displayName: `Player ${id}`,
      playerId: `LA-${id.toUpperCase()}`,
      role: 'user',
    });
  }
  return map;
}

function createMemoryMatchStore() {
  const docs = new Map();
  return {
    docs,
    saveMatch: async (doc) => {
      docs.set(doc.matchId, JSON.parse(JSON.stringify(doc)));
    },
    loadActiveMatches: async () =>
      Array.from(docs.values()).filter((d) => d.status === 'active'),
  };
}

async function startTestGateway(users, gatewayOptions = {}) {
  const server = http.createServer();
  const gateway = attachGameGateway(server, {
    jwtSecret: SECRET,
    findActiveUser: async (id) => users.get(id) || null,
    ...gatewayOptions,
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}/game`;

  const clients = [];
  const connectUser = (userId) =>
    new Promise((resolve, reject) => {
      const client = ioClient(baseUrl, {
        transports: ['websocket'],
        auth: { token: makeToken(userId) },
        reconnection: false,
      });
      clients.push(client);
      client.once('connect', () => resolve(client));
      client.once('connect_error', reject);
    });

  const cleanup = async () => {
    for (const c of clients) {
      c.disconnect();
    }
    await gateway.close();
    await new Promise((resolve) => server.close(resolve));
  };

  return { gateway, connectUser, cleanup };
}

function emitWithAck(socket, event, payload) {
  return new Promise((resolve) => {
    socket.emit(event, payload, (res) => resolve(res));
  });
}

function waitForEvent(socket, event, predicate = () => true) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`Timed out waiting for ${event}`)),
      2500,
    );
    const handler = (data) => {
      if (predicate(data)) {
        clearTimeout(timer);
        socket.off(event, handler);
        resolve(data);
      }
    };
    socket.on(event, handler);
  });
}

test('Turn timer auto-rolls/auto-moves, marks AFK autoplay, and simple disconnect never grants instant win', async () => {
  const users = makeUsers(['u1', 'u2']);
  const diceSeq = [6, 3, 2];
  let idx = 0;

  const { gateway, connectUser, cleanup } = await startTestGateway(users, {
    turnWindowMs: 80,
    maxConsecutiveTimeouts: 2,
    rollDice: () => diceSeq[idx++] ?? 1,
  });

  try {
    const s1 = await connectUser('u1');
    const s2 = await connectUser('u2');

    const start1P = waitForEvent(s1, 'match:start');
    await emitWithAck(s1, 'queue:join', {
      players: 2,
      tier: 'free',
      rulesetId: 'classic@1',
      actionId: 't-q1',
    });
    await emitWithAck(s2, 'queue:join', {
      players: 2,
      tier: 'free',
      rulesetId: 'classic@1',
      actionId: 't-q2',
    });
    const start1 = await start1P;

    // Wait for first timeout -> auto-roll 6 + auto-move token 0 to 1
    const autoMoved = await waitForEvent(
      s2,
      'match:tokenMoved',
      (e) => e.auto === true,
    );
    assert.equal(autoMoved.state.tokens.red[0], 1);

    // Wait for second consecutive timeout on u1 -> transitions u1 to autoplay
    const autoplayEvt = await waitForEvent(
      s2,
      'match:playerStatus',
      (e) => e.userId === 'u1' && e.status === 'autoplay',
    );
    assert.equal(autoplayEvt.status, 'autoplay');

    // Simple disconnect of u1 -> emits reconnecting, does NOT award instant win
    const reconnectingP = waitForEvent(
      s2,
      'match:playerStatus',
      (e) => e.userId === 'u1' && e.status === 'reconnecting',
    );
    s1.disconnect();
    await reconnectingP;

    const match = gateway.onlineMatch.getMatch(start1.matchId);
    assert.notEqual(match.status, 'finished');

    // Idempotent finalization test: calling finalizeMatch twice produces at most one SETTLED record
    const rec1 = gateway.onlineMatch.finalizeMatch(match, 'completed');
    const rec2 = gateway.onlineMatch.finalizeMatch(match, 'completed');
    assert.equal(rec1.settlementKey, start1.matchId);
    assert.equal(rec2.settlementKey, start1.matchId);
    assert.equal(match.settled, true);
  } finally {
    await cleanup();
  }
});

test('Active match and turn timer survive server process restart via matchStore', async () => {
  const users = makeUsers(['r1', 'r2']);
  const matchStore = createMemoryMatchStore();

  const gw1 = await startTestGateway(users, {
    turnWindowMs: 220,
    matchStore,
    rollDice: () => 4,
  });

  let matchId;
  let turnId;
  try {
    const s1 = await gw1.connectUser('r1');
    const s2 = await gw1.connectUser('r2');

    const start1P = waitForEvent(s1, 'match:start');
    await emitWithAck(s1, 'queue:join', {
      players: 2,
      tier: 'free',
      rulesetId: 'classic@1',
      actionId: 'rs-1',
    });
    await emitWithAck(s2, 'queue:join', {
      players: 2,
      tier: 'free',
      rulesetId: 'classic@1',
      actionId: 'rs-2',
    });
    const start1 = await start1P;
    matchId = start1.matchId;
    turnId = start1.turnId;

    // Wait briefly so async saveMatch completes before simulated process restart
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(matchStore.docs.get(matchId)?.status, 'active');
  } finally {
    await gw1.cleanup();
  }

  // Start second gateway process backed by the same matchStore
  const gw2 = await startTestGateway(users, {
    turnWindowMs: 220,
    matchStore,
    rollDice: () => 4,
  });

  try {
    const restoredCount = await gw2.gateway.onlineMatch.restoreActiveMatches();
    assert.equal(restoredCount, 1);

    const s1Re = await gw2.connectUser('r1');
    const s2Re = await gw2.connectUser('r2');

    const resyncRes = await emitWithAck(s1Re, 'match:resync', {
      matchId,
      lastSeq: 0,
    });
    assert.equal(resyncRes.ok, true);
    assert.equal(resyncRes.turnId, turnId);

    // Restored timer or manual roll works seamlessly after restart
    const rollRes = await emitWithAck(s1Re, 'match:roll', {
      matchId,
      turnId,
      actionId: 'post-restart-roll',
    });
    assert.equal(rollRes.ok, true);
    assert.equal(rollRes.value, 4);

    // Verify s2Re received turnChanged
    const turnEvt = await waitForEvent(s2Re, 'match:turnChanged');
    assert.equal(turnEvt.color, 'yellow');
  } finally {
    await gw2.cleanup();
  }
});

test('All players disconnecting abandons match after grace period and clears In Match status on reopen', async () => {
  const { createOnlineMatchService } = await import('../realtime/onlineMatchService.js');
  const endedMatches = [];
  const svc = createOnlineMatchService({
    abandonGraceMs: 40,
    turnWindowMs: 5000,
    onMatchEnded: (matchId, roomCode) => endedMatches.push({ matchId, roomCode }),
  });

  try {
    const match = svc.createMatch({
      matchId: 'm_abandon_1',
      roomCode: 'RM1',
      rulesetId: 'ludo_classic_2p',
      players: [
        { userId: 'u1', displayName: 'A', playerId: 'LA-1', seat: 0, color: 'red' },
        { userId: 'u2', displayName: 'B', playerId: 'LA-2', seat: 1, color: 'yellow' },
      ],
    });

    assert.equal(svc.getActiveMatchForUser('u1')?.matchId, match.matchId);
    assert.equal(svc.getActiveMatchForUser('u2')?.matchId, match.matchId);

    // Duplicate disconnect calls are idempotent and do not corrupt state
    svc.handleDisconnect('u1');
    svc.handleDisconnect('u1');
    // Disconnecting u1 alone keeps u2 in the active match
    assert.equal(svc.getActiveMatchForUser('u2')?.matchId, match.matchId);

    // Disconnecting u2 leaves all active players disconnected -> abandoned after grace
    svc.handleDisconnect('u2');
    await new Promise((r) => setTimeout(r, 90));

    assert.equal(endedMatches.length, 1);
    assert.equal(svc.getActiveMatchForUser('u1'), null);
    assert.equal(svc.getActiveMatchForUser('u2'), null);
    assert.equal(svc.handleReconnect('u1'), null);
    assert.equal(svc.handleReconnect('u2'), null);
  } finally {
    svc.dispose();
  }
});
