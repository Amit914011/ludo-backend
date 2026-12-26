import mongoose from 'mongoose';

const queueCooldownSchema = new mongoose.Schema(
  {
    userId: { type: String, required: true, unique: true, index: true },
    recentAbandons: { type: [Date], default: [] },
    cooldownUntil: { type: Date, default: null },
    strikeCount: { type: Number, default: 0 },
  },
  { timestamps: true, collection: 'queue_cooldowns' },
);

export default mongoose.model('QueueCooldown', queueCooldownSchema);
