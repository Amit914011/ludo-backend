import mongoose from 'mongoose';

const adminApprovalSchema = new mongoose.Schema(
  {
    requesterId: { type: String, required: true },
    requesterEmail: { type: String, required: true },
    requesterRole: { type: String, required: true },
    actionType: { type: String, enum: ['wallet_adjustment'], default: 'wallet_adjustment' },
    targetUserId: { type: String, required: true },
    currency: { type: String, enum: ['coins', 'gems'], required: true },
    amount: { type: Number, required: true },
    reason: { type: String, required: true },
    status: {
      type: String,
      enum: ['pending', 'approved', 'rejected'],
      default: 'pending',
      index: true,
    },
    approverId: { type: String, default: null },
    approverEmail: { type: String, default: null },
    resolvedAt: { type: Date, default: null },
    executionKey: { type: String, unique: true, sparse: true },
  },
  { timestamps: true, collection: 'admin_approvals' },
);

export default mongoose.model('AdminApproval', adminApprovalSchema);
