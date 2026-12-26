import mongoose from 'mongoose';
import MatchEvent from '../models/MatchEvent.js';

export function analyzeRollDistribution(rolls) {
  const counts = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0, 6: 0 };
  let total = 0;
  let sixStreak = 0;
  let maxSixStreak = 0;

  for (const r of rolls) {
    if (r >= 1 && r <= 6) {
      counts[r] += 1;
      total += 1;
      if (r === 6) {
        sixStreak += 1;
        if (sixStreak > maxSixStreak) maxSixStreak = sixStreak;
      } else {
        sixStreak = 0;
      }
    }
  }

  if (total === 0) {
    return { total: 0, counts, chiSquare: 0, maxSixStreak: 0, anomaly: false };
  }

  const expected = total / 6;
  let chiSquare = 0;
  for (let face = 1; face <= 6; face += 1) {
    const diff = counts[face] - expected;
    chiSquare += (diff * diff) / expected;
  }

  // Critical value df=5 at p=0.01 is 15.09
  const anomaly = (total >= 60 && chiSquare > 15.09) || maxSixStreak >= 6;
  return {
    total,
    counts,
    chiSquare: Number(chiSquare.toFixed(3)),
    maxSixStreak,
    anomaly,
  };
}

export async function runReadOnlyRngAudit() {
  const events = await MatchEvent.find({ type: 'roll' }).select('payload.value').lean();
  const rolls = events.map((e) => e.payload?.value).filter(Number.isInteger);
  return analyzeRollDistribution(rolls);
}

if (import.meta.url === `file://${process.argv[1]?.replace(/\\/g, '/')}`) {
  const uri = process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/ludo_arena';
  mongoose
    .connect(uri)
    .then(() => runReadOnlyRngAudit())
    .then((report) => {
      console.log('RNG Audit Report (read-only):', report);
      return mongoose.disconnect();
    })
    .catch((err) => {
      console.error('RNG Audit failed:', err.message);
      process.exit(1);
    });
}
