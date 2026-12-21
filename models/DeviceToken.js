import mongoose from 'mongoose';

const deviceTokenSchema = new mongoose.Schema(
  {
    userId: { type: String, required: true, index: true },
    token: { type: String, required: true, unique: true, index: true },
    platform: { type: String, enum: ['android', 'ios', 'web'], default: 'android' },
    active: { type: Boolean, default: true },
    lastSeenAt: { type: Date, default: Date.now },
  },
  { timestamps: true, collection: 'device_tokens' },
);

export default mongoose.model('DeviceToken', deviceTokenSchema);
