import mongoose from 'mongoose';

const blockSchema = new mongoose.Schema(
  {
    blockerId: {
      type: String,
      required: true,
      index: true,
    },
    blockedId: {
      type: String,
      required: true,
      index: true,
    },
    reason: {
      type: String,
      trim: true,
      maxlength: 200,
      default: '',
    },
  },
  {
    timestamps: true,
    versionKey: false,
  },
);

blockSchema.index({ blockerId: 1, blockedId: 1 }, { unique: true });

const Block = mongoose.model('Block', blockSchema);

export default Block;
