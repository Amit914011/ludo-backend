import mongoose from 'mongoose';

const missionProgressSchema = new mongoose.Schema(
  {
    userId: { type: String, required: true, index: true },
    missionId: { type: String, required: true },
    periodKey: { type: String, required: true },
    progress: { type: Number, required: true, default: 0, min: 0 },
    target: { type: Number, required: true, min: 1 },
    claimed: { type: Boolean, required: true, default: false },
    claimedAt: { type: Date, default: null },
  },
  {
    timestamps: true,
    collection: 'mission_progress',
  },
);

missionProgressSchema.index(
  { userId: 1, missionId: 1, periodKey: 1 },
  { unique: true },
);

export default mongoose.model('MissionProgress', missionProgressSchema);
