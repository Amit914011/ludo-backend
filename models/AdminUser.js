import mongoose from 'mongoose';

const adminUserSchema = new mongoose.Schema(
  {
    email: {
      type: String,
      required: true,
      unique: true,
      lowercase: true,
      trim: true,
      index: true,
    },
    name: { type: String, required: true, trim: true, maxlength: 80 },
    role: {
      type: String,
      required: true,
      enum: ['admin', 'support', 'moderator', 'analyst'],
      default: 'support',
    },
    passwordHash: { type: String, required: true, select: false },
    mustChangePassword: { type: Boolean, default: true },
    totpEnabled: { type: Boolean, default: false },
    totpSecret: { type: String, default: null, select: false },
    failedAttempts: { type: Number, default: 0 },
    lockedUntil: { type: Date, default: null },
    active: { type: Boolean, default: true },
  },
  { timestamps: true, collection: 'admin_users' },
);

export default mongoose.model('AdminUser', adminUserSchema);
