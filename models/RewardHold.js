import mongoose from 'mongoose';

const rewardHoldSchema = new mongoose.Schema(
  {
    holdId: { type: String, required: true, unique: true, index: true },
    userId: { type: String, required: true, index: true },
    matchId: { type: String, required: true, index: true },
    currency: { type: String, enum: ['coins', 'gems'], default: 'coins' },
    amount: { type: Number, required: true, min: 1 },
    reason: { type: String, required: true },
    flagIds: { type: [String], default: [] },
    status: {
      type: String,
      enum: ['PENDING_REVIEW', 'RELEASED', 'REJECTED'],
      default: 'PENDING_REVIEW',
      index: true,
    },
    executionKey: { type: String, unique: true, sparse: true },
    reviewedBy: { type: String, default: null },
    reviewNote: { type: String, default: '' },
    resolvedAt: { type: Date, default: null },
  },
  { timestamps: true, collection: 'reward_holds' },
);

rewardHoldSchema.index({ matchId: 1, userId: 1 }, { unique: true });

export default mongoose.model('RewardHold', rewardHoldSchema);
