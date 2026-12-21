import mongoose from 'mongoose';

const configSchema = new mongoose.Schema(
  {
    key: { type: String, required: true, index: true },
    version: { type: Number, required: true, default: 1 },
    value: { type: mongoose.Schema.Types.Mixed, required: true },
    updatedBy: { type: String, default: 'system' },
  },
  {
    timestamps: true,
    collection: 'config',
  },
);

configSchema.index({ key: 1, version: 1 }, { unique: true });

export default mongoose.model('Config', configSchema);
