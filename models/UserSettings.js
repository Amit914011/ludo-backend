import mongoose from 'mongoose';

const userSettingsSchema = new mongoose.Schema(
  {
    userId: { type: String, required: true, unique: true, index: true },
    language: { type: String, enum: ['en', 'hi'], default: 'en' },
    soundEnabled: { type: Boolean, default: true },
    musicEnabled: { type: Boolean, default: true },
    vibrationEnabled: { type: Boolean, default: true },
    notifications: {
      friend_invite: { type: Boolean, default: true },
      tournament_starting: { type: Boolean, default: true },
      daily_reward_ready: { type: Boolean, default: true },
      match_found: { type: Boolean, default: true },
    },
  },
  { timestamps: true, collection: 'user_settings' },
);

export default mongoose.model('UserSettings', userSettingsSchema);
