import mongoose from 'mongoose';

const userPrivacySchema = new mongoose.Schema(
  {
    userId: {
      type: String,
      required: true,
      unique: true,
      index: true,
    },
    showOnlineStatus: {
      type: Boolean,
      default: true,
    },
  },
  {
    timestamps: true,
    versionKey: false,
  },
);

const UserPrivacy = mongoose.model('UserPrivacy', userPrivacySchema);

export default UserPrivacy;
