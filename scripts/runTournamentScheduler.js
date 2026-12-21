import dotenv from 'dotenv';
import mongoose from 'mongoose';
import { validateEnv } from '../config/env.js';
import { runTournamentSchedulerTick } from '../services/tournamentService.js';

dotenv.config();

async function main() {
  const cfg = validateEnv(process.env);
  await mongoose.connect(cfg.mongoUri);
  try {
    const res = await runTournamentSchedulerTick(new Date());
    console.log('Tournament scheduler tick:', res);
  } finally {
    await mongoose.disconnect();
  }
}

main().catch((err) => {
  console.error('Tournament scheduler failed:', err.message);
  process.exit(1);
});
