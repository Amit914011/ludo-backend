import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import { io as ioClient } from 'socket.io-client';

const BASE_URL = process.env.SIM_BASE_URL || 'http://127.0.0.1:5000';
const JWT_SECRET = process.env.JWT_SECRET;
const PLAYERS = Number(process.env.SIM_PLAYERS || 2);
const RULESET = process.env.SIM_RULESET || 'classic@1';

if (!JWT_SECRET) {
  console.error('Set JWT_SECRET to run simulateMatch.js');
  process.exit(1);
}

function makeBotToken(id) {
  return jwt.sign({ sub: id, userId: id, role: 'player', type: 'access' }, JWT_SECRET, {
    expiresIn: '1h',
  });
}

async function main() {
  const sockets = [];
  for (let i = 0; i < PLAYERS; i += 1) {
    const uid = `sim_bot_${i}_${crypto.randomBytes(3).toString('hex')}`;
    const sock = ioClient(`${BASE_URL}/game`, {
      auth: { token: makeBotToken(uid) },
      transports: ['websocket'],
    });
    await new Promise((resolve, reject) => {
      sock.once('connect', resolve);
      sock.once('connect_error', reject);
    });
    sockets.push({ uid, sock });
  }

  let matchId = null;
  let turnId = null;
  let activeColor = null;
  const colorByUser = new Map();

  for (const bot of sockets) {
    bot.sock.on('match:start', (evt) => {
      matchId = evt.matchId;
      turnId = evt.turnId;
      activeColor = evt.state.activeColors[evt.state.turnIdx];
      for (const p of evt.players) colorByUser.set(p.userId, p.color);
    });
    bot.sock.on('match:turnChanged', (evt) => {
      turnId = evt.turnId;
      activeColor = evt.color;
    });
    bot.sock.on('match:finished', (evt) => {
      console.log('Simulated match finished:', evt.ranking);
      sockets.forEach((b) => b.sock.disconnect());
      process.exit(0);
    });
  }

  for (const bot of sockets) {
    bot.sock.emit('queue:join', {
      players: PLAYERS,
      tier: 'free',
      rulesetId: RULESET,
      actionId: crypto.randomUUID(),
    });
  }

  setInterval(() => {
    if (!matchId || !turnId || !activeColor) return;
    const activeBot = sockets.find((b) => colorByUser.get(b.uid) === activeColor);
    if (!activeBot) return;
    activeBot.sock.emit(
      'match:roll',
      { matchId, turnId, actionId: crypto.randomUUID() },
      (rollAck) => {
        if (rollAck?.ok && rollAck.legalMoves?.length > 0) {
          activeBot.sock.emit('match:move', {
            matchId,
            turnId: rollAck.turnId,
            tokenIndex: rollAck.legalMoves[0],
            actionId: crypto.randomUUID(),
          });
        }
      },
    );
  }, 80);
}

main().catch((err) => {
  console.error('simulateMatch failed:', err.message);
  process.exit(1);
});
