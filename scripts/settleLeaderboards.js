import dotenv from 'dotenv';
import mongoose from 'mongoose';
import { validateEnv } from '../config/env.js';
import { settleWeeklyLeaderboard } from '../services/profileLeaderboardService.js';

dotenv.config();

async function run() {
  const config = validateEnv(process.env);
  await mongoose.connect(config.mongoUri);
  try {
    const res = await settleWeeklyLeaderboard();
    console.log(JSON.stringify(res, null, 2));
  } finally {
    await mongoose.disconnect();
  }
}

run().catch((err) => {
  console.error('Leaderboard settlement failed:', err.message);
  process.exit(1);
});
