import mongoose from 'mongoose';

const leaderboardSnapshotSchema = new mongoose.Schema(
  {
    type: {
      type: String,
      required: true,
      enum: ['weekly', 'monthly', 'all_time'],
    },
    periodKey: { type: String, required: true },
    entries: { type: [mongoose.Schema.Types.Mixed], default: [] },
    settledAt: { type: Date, default: Date.now },
  },
  {
    timestamps: true,
    collection: 'leaderboard_snapshots',
  },
);

leaderboardSnapshotSchema.index({ type: 1, periodKey: 1 }, { unique: true });

export default mongoose.model('LeaderboardSnapshot', leaderboardSnapshotSchema);
