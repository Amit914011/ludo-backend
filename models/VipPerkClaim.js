import mongoose from 'mongoose';

const vipPerkClaimSchema = new mongoose.Schema(
  {
    userId: { type: String, required: true, index: true },
    perkId: { type: String, required: true },
    periodKey: { type: String, required: true },
    coinsGranted: { type: Number, default: 0 },
  },
  { timestamps: true, collection: 'vip_perk_claims' },
);

vipPerkClaimSchema.index(
  { userId: 1, perkId: 1, periodKey: 1 },
  { unique: true },
);

export default mongoose.model('VipPerkClaim', vipPerkClaimSchema);
