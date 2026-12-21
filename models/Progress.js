import mongoose from 'mongoose';

const progressSchema = new mongoose.Schema(
  {
    userId: { type: String, required: true, unique: true, index: true },
    xp: { type: Number, required: true, default: 0, min: 0 },
    level: { type: Number, required: true, default: 1, min: 1 },
    vipPoints: { type: Number, required: true, default: 0, min: 0 },
    vipTier: { type: Number, required: true, default: 0, min: 0 },
    claimedLevelRewards: { type: [Number], default: [] },
    grantedMatchKeys: { type: [String], default: [] },
    stats: {
      matchesPlayed: { type: Number, default: 0, min: 0 },
      wins: { type: Number, default: 0, min: 0 },
      losses: { type: Number, default: 0, min: 0 },
      abandoned: { type: Number, default: 0, min: 0 },
      currentStreak: { type: Number, default: 0, min: 0 },
      bestStreak: { type: Number, default: 0, min: 0 },
      captures: { type: Number, default: 0, min: 0 },
    },
  },
  {
    timestamps: true,
    collection: 'progress',
  },
);

export default mongoose.model('Progress', progressSchema);
