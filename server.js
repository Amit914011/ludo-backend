
import http from 'http';
import express from 'express';
import mongoose from 'mongoose';
import cors from 'cors';
import dotenv from 'dotenv';

import authRoutes from './routes/authRoutes.js';
import { getAvatarStorageDir } from './services/mediaStorageService.js';
import achievementsRoutes from './routes/achievementsRoutes.js';
import adminRoutes from './routes/adminRoutes.js';
import announcementsRoutes from './routes/announcementsRoutes.js';
import fairPlayRoutes from './routes/fairPlayRoutes.js';
import configRoutes from './routes/configRoutes.js';
import friendsRoutes from './routes/friendsRoutes.js';
import inventoryRoutes from './routes/inventoryRoutes.js';
import leaderboardsRoutes from './routes/leaderboardsRoutes.js';
import matchesRoutes from './routes/matchesRoutes.js';
import missionsRoutes from './routes/missionsRoutes.js';
import moderationRoutes from './routes/moderationRoutes.js';
import phase20Routes from './routes/phase20Routes.js';
import profileRoutes from './routes/profileRoutes.js';
import progressRoutes from './routes/progressRoutes.js';
import rewardsRoutes from './routes/rewardsRoutes.js';
import shopRoutes from './routes/shopRoutes.js';
import tournamentsRoutes from './routes/tournamentsRoutes.js';
import vipRoutes from './routes/vipRoutes.js';
import walletRoutes from './routes/walletRoutes.js';
import { getFriendIds } from './services/socialService.js';
import { validateEnv } from './config/env.js';
import { attachGameGateway } from './realtime/gameGateway.js';

dotenv.config();

const app = express();
const httpServer = http.createServer(app);
let gateway = null;

// Basic middleware
const adminOrigin = process.env.ADMIN_ORIGIN || 'http://localhost:5173';
app.use(
  '/api/admin',
  cors({
    origin: adminOrigin,
    credentials: true,
  }),
);
app.use(cors());
app.use('/api/auth/me/avatar-photo', express.json({ limit: '3mb' }));
app.use(express.json({ limit: '20kb' }));
app.use(
  '/uploads/avatars',
  express.static(getAvatarStorageDir(), {
    index: false,
    maxAge: '7d',
  }),
);

// Health check
app.get('/api/health', (req, res) => {
  res.status(200).json({
    success: true,
    message: 'Ludo backend is running',
    database:
      mongoose.connection.readyState === 1
        ? 'connected'
        : 'disconnected',
    realtime: gateway ? 'ready' : 'initializing',
  });
});

// Authentication routes
app.use('/api/auth', authRoutes);

// Public config routes
app.use('/api/v1/config', configRoutes);

// Wallet & Ledger routes
app.use('/api/v1/wallet', walletRoutes);

// Progress & XP routes
app.use('/api/v1/progress', progressRoutes);

// Rewards, Spin, Missions & Achievements routes
app.use('/api/v1/rewards', rewardsRoutes);
app.use('/api/v1/missions', missionsRoutes);
app.use('/api/v1/achievements', achievementsRoutes);

// Cosmetic Shop & Inventory routes
app.use('/api/v1/shop', shopRoutes);
app.use('/api/v1/inventory', inventoryRoutes);

// Match History, Profiles & Leaderboards routes
app.use('/api/v1/matches', matchesRoutes);
app.use('/api/v1/leaderboards', leaderboardsRoutes);
app.use('/api/v1', profileRoutes);

// Friends & Moderation routes
app.locals.getFriendIds = getFriendIds;
app.locals.getGatewayPresence = (userId) =>
  gateway ? gateway.getPresence(userId) : { status: 'offline', lastSeenAt: null };
app.locals.getGatewayOnlineCount = () =>
  gateway ? gateway.getOnlineCount() : 0;
app.locals.getActiveMatchForUser = (userId) =>
  gateway ? gateway.onlineMatch.getActiveMatchForUser(userId) : null;
app.locals.hasUserLeftMatch = (userId, matchId) =>
  gateway ? gateway.onlineMatch.hasUserLeftMatch(userId, matchId) : false;
app.locals.leaveMatchForUser = (userId, matchId) =>
  gateway
    ? gateway.onlineMatch.handleLeave(
        { userId },
        { matchId, actionId: `http-leave-${Date.now()}` },
      )
    : null;
app.use('/api/v1/friends', friendsRoutes);
app.use('/api/v1/tournaments', tournamentsRoutes);
app.use('/api/v1', announcementsRoutes);
app.use('/api/v1', vipRoutes);
app.use('/api/v1', phase20Routes);
app.use('/api/v1', fairPlayRoutes);
app.use('/api/v1', moderationRoutes);
app.use('/api/admin', adminRoutes);

// Unknown routes
app.use((req, res) => {
  res.status(404).json({
    success: false,
    message: 'API route not found',
  });
});

// Start server only after env validation and MongoDB connection
async function startServer() {
  try {
    const config = validateEnv(process.env);

    await mongoose.connect(config.mongoUri);

    console.log('MongoDB connected successfully');
    console.log(`Realtime scaling mode: ${config.scalingMode}`);

    gateway = attachGameGateway(httpServer, {
      jwtSecret: config.jwtSecret,
    });

    httpServer.listen(config.port, '0.0.0.0', () => {
      console.log(`Ludo backend running on port ${config.port}`);
      console.log(`Health: http://localhost:${config.port}/api/health`);
    });
  } catch (error) {
    console.error('Backend startup failed:', error.message);
    process.exit(1);
  }
}

const shutdown = async () => {
  try {
    if (gateway) {
      await gateway.close();
    }
    await mongoose.disconnect();
  } finally {
    process.exit(0);
  }
};

process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
process.on('unhandledRejection', (reason) => {
  console.error('Unhandled Promise Rejection:', reason instanceof Error ? reason.message : reason);
});

startServer();
