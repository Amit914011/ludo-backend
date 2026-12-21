import mongoose from 'mongoose';

const adminSessionSchema = new mongoose.Schema(
  {
    sessionId: { type: String, required: true, unique: true, index: true },
    adminId: { type: String, required: true, index: true },
    email: { type: String, required: true },
    role: { type: String, required: true },
    csrfToken: { type: String, required: true },
    lastActivityAt: { type: Date, default: Date.now },
    expiresAt: { type: Date, required: true, index: { expires: 0 } },
  },
  { timestamps: true, collection: 'admin_sessions' },
);

export default mongoose.model('AdminSession', adminSessionSchema);
