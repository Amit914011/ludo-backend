import mongoose from 'mongoose';

const vipGrantSchema = new mongoose.Schema(
  {
    userId: { type: String, required: true, index: true },
    sourceKey: { type: String, required: true },
    points: { type: Number, required: true, min: 1 },
    reason: { type: String, required: true },
  },
  { timestamps: true, collection: 'vip_grants' },
);

vipGrantSchema.index({ userId: 1, sourceKey: 1 }, { unique: true });

export default mongoose.model('VipGrant', vipGrantSchema);
