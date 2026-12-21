import mongoose from 'mongoose';

const userAchievementSchema = new mongoose.Schema(
  {
    userId: { type: String, required: true, index: true },
    achievementId: { type: String, required: true },
    progress: { type: Number, required: true, default: 0, min: 0 },
    target: { type: Number, required: true, min: 1 },
    claimed: { type: Boolean, required: true, default: false },
    unlockedAt: { type: Date, default: null },
  },
  {
    timestamps: true,
    collection: 'user_achievements',
  },
);

userAchievementSchema.index({ userId: 1, achievementId: 1 }, { unique: true });

export default mongoose.model('UserAchievement', userAchievementSchema);
