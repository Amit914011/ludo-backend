import mongoose from 'mongoose';

const deletionRequestSchema = new mongoose.Schema(
  {
    userId: { type: String, required: true, unique: true, index: true },
    status: {
      type: String,
      enum: ['pending', 'cancelled', 'completed'],
      default: 'pending',
    },
    requestedAt: { type: Date, default: Date.now },
    scheduledFor: { type: Date, required: true },
    completedAt: { type: Date, default: null },
  },
  { timestamps: true, collection: 'deletion_requests' },
);

export default mongoose.model('DeletionRequest', deletionRequestSchema);
