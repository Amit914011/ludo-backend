import crypto from 'node:crypto';
import http from 'node:http';
import jwt from 'jsonwebtoken';
import { io as ioClient } from 'socket.io-client';
import { attachGameGateway } from '../realtime/gameGateway.js';

const CONCURRENCY = Number(process.env.LOAD_CONCURRENCY || 40); // even number >= 2
const JWT_SECRET = 'load_test_local_secret_1234567890123456';

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx];
}

async function main() {
  const server = http.createServer();
  const gateway = attachGameGateway(server, {
    jwtSecret: JWT_SECRET,
    allowAllModes: true,
    findActiveUser: async (uid) => ({
      userId: uid,
      username: uid,
      displayName: uid,
      playerId: uid,
      role: 'player',
    }),
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const latencies = [];
  const queueWaits = [];
  let errors = 0;
  let matchesStarted = 0;

  const sockets = [];
  const startWall = Date.now();

  for (let i = 0; i < CONCURRENCY; i += 1) {
    const uid = `load_u_${i}`;
    const tok = jwt.sign({ sub: uid, userId: uid, role: 'player', type: 'access' }, JWT_SECRET);
    const s = ioClient(`${baseUrl}/game`, { auth: { token: tok }, transports: ['websocket'] });
    await new Promise((resolve, reject) => {
      s.once('connect', resolve);
      s.once('connect_error', reject);
    });
    sockets.push({ uid, s });
  }

  await Promise.all(
    sockets.map(
      ({ s }) =>
        new Promise((resolve) => {
          const qStart = Date.now();
          s.once('match:start', (evt) => {
            matchesStarted += 1;
            queueWaits.push(Date.now() - qStart);
            const rStart = Date.now();
            s.emit(
              'match:roll',
              { matchId: evt.matchId, turnId: evt.turnId, actionId: crypto.randomUUID() },
              (ack) => {
                if (ack?.ok) latencies.push(Date.now() - rStart);
                resolve();
              },
            );
          });
          s.emit('queue:join', {
            players: 2,
            tier: 'free',
            rulesetId: 'classic@1',
            actionId: crypto.randomUUID(),
          }, (ack) => {
            if (!ack?.ok) errors += 1;
          });
        }),
    ),
  );

  latencies.sort((a, b) => a - b);
  queueWaits.sort((a, b) => a - b);

  const memMb = Math.round(process.memoryUsage().rss / (1024 * 1024));
  console.log(
    JSON.stringify({
      concurrentSockets: CONCURRENCY,
      matchesFormed: matchesStarted / 2,
      elapsedMs: Date.now() - startWall,
      rollLatencyP50Ms: percentile(latencies, 50),
      rollLatencyP95Ms: percentile(latencies, 95),
      queueWaitP50Ms: percentile(queueWaits, 50),
      errors,
      rssMemoryMb: memMb,
    }),
  );

  sockets.forEach(({ s }) => s.disconnect());
  await gateway.close();
  await new Promise((r) => server.close(r));
}

main().catch((err) => {
  console.error('loadTest failed:', err.message);
  process.exit(1);
});
