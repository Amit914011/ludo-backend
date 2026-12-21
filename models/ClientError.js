import mongoose from 'mongoose';

const clientErrorSchema = new mongoose.Schema(
  {
    userId: { type: String, default: null },
    screen: { type: String, maxlength: 80, default: 'unknown' },
    message: { type: String, maxlength: 300, required: true },
    stack: { type: String, maxlength: 1000, default: '' },
    createdAt: { type: Date, default: Date.now, expires: 14 * 86400 },
  },
  { collection: 'client_errors' },
);

export default mongoose.model('ClientError', clientErrorSchema);
