import mongoose from 'mongoose';

const fairPlayFlagSchema = new mongoose.Schema(
  {
    flagId: { type: String, required: true, unique: true, index: true },
    userId: { type: String, required: true, index: true },
    matchId: { type: String, default: null, index: true },
    ruleId: { type: String, required: true, index: true },
    severity: {
      type: String,
      enum: ['LOW', 'MEDIUM', 'HIGH'],
      required: true,
      index: true,
    },
    details: { type: mongoose.Schema.Types.Mixed, default: {} },
    status: {
      type: String,
      enum: ['OPEN', 'DISMISSED', 'CONFIRMED', 'ESCALATED'],
      default: 'OPEN',
      index: true,
    },
    reviewedBy: { type: String, default: null },
    reviewNote: { type: String, default: '' },
    reviewedAt: { type: Date, default: null },
  },
  { timestamps: true, collection: 'fairplay_flags' },
);

export default mongoose.model('FairPlayFlag', fairPlayFlagSchema);
