
import http from 'http';
import express from 'express';
import mongoose from 'mongoose';
import cors from 'cors';
import dotenv from 'dotenv';

import authRoutes from './routes/authRoutes.js';
import walletRoutes from './routes/walletRoutes.js';
import { validateEnv } from './config/env.js';
import { attachGameGateway } from './realtime/gameGateway.js';

dotenv.config();

const app = express();
const httpServer = http.createServer(app);
let gateway = null;

// Basic middleware
app.use(cors());
app.use(express.json({ limit: '20kb' }));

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

// Wallet & Ledger routes
app.use('/api/v1/wallet', walletRoutes);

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

startServer();
