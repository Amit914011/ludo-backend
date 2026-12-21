import mongoose from 'mongoose';

const friendshipSchema = new mongoose.Schema(
  {
    pairKey: {
      type: String,
      required: true,
      unique: true,
      index: true,
    },
    requesterId: {
      type: String,
      required: true,
      index: true,
    },
    recipientId: {
      type: String,
      required: true,
      index: true,
    },
    status: {
      type: String,
      enum: ['pending', 'accepted', 'declined'],
      default: 'pending',
      index: true,
    },
    acceptedAt: {
      type: Date,
      default: null,
    },
  },
  {
    timestamps: true,
    versionKey: false,
  },
);

friendshipSchema.index({ requesterId: 1, status: 1 });
friendshipSchema.index({ recipientId: 1, status: 1 });

const Friendship = mongoose.model('Friendship', friendshipSchema);

export default Friendship;
