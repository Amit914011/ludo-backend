import dotenv from 'dotenv';
import mongoose from 'mongoose';
import { validateEnv } from '../config/env.js';
import { runStaleMatchJanitor } from '../services/staleMatchJanitor.js';

dotenv.config();

async function main() {
  const cfg = validateEnv(process.env);
  await mongoose.connect(cfg.mongoUri);
  try {
    const res = await runStaleMatchJanitor();
    console.log('Stale match janitor:', res);
  } finally {
    await mongoose.disconnect();
  }
}

main().catch((err) => {
  console.error('Stale match janitor failed:', err.message);
  process.exit(1);
});
