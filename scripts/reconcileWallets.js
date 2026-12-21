import dotenv from 'dotenv';
import mongoose from 'mongoose';
import { validateEnv } from '../config/env.js';
import { reconcileWallets } from '../services/walletService.js';

dotenv.config();

async function run() {
  const config = validateEnv(process.env);
  await mongoose.connect(config.mongoUri);
  try {
    const report = await reconcileWallets();
    console.log(JSON.stringify(report, null, 2));
    if (!report.reconciled) {
      process.exitCode = 1;
    }
  } finally {
    await mongoose.disconnect();
  }
}

run().catch((err) => {
  console.error('Reconciliation failed:', err.message);
  process.exit(1);
});
