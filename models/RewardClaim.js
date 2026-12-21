import mongoose from 'mongoose';

const rewardClaimSchema = new mongoose.Schema(
  {
    userId: { type: String, required: true, index: true },
    type: {
      type: String,
      required: true,
      enum: ['daily', 'spin', 'first_win', 'refill', 'rewarded_ad'],
    },
    periodKey: { type: String, required: true },
    streakDay: { type: Number, default: 1 },
    meta: { type: mongoose.Schema.Types.Mixed, default: {} },
  },
  {
    timestamps: { createdAt: true, updatedAt: false },
    collection: 'reward_claims',
  },
);

rewardClaimSchema.index({ userId: 1, type: 1, periodKey: 1 }, { unique: true });

export default mongoose.model('RewardClaim', rewardClaimSchema);
