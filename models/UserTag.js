import mongoose from 'mongoose';

const userTagSchema = new mongoose.Schema(
  {
    userId: { type: String, required: true, index: true },
    tagId: { type: String, required: true },
    kind: { type: String, enum: ['title', 'badge'], required: true },
    name: { type: String, required: true },
    moderationOnly: { type: Boolean, default: false },
    equipped: { type: Boolean, default: false },
    grantedBy: { type: String, default: 'system' },
  },
  { timestamps: true, collection: 'user_tags' },
);

userTagSchema.index({ userId: 1, tagId: 1 }, { unique: true });

export default mongoose.model('UserTag', userTagSchema);
