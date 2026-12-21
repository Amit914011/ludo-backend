import Block from '../models/Block.js';
import DeletionRequest from '../models/DeletionRequest.js';
import DeviceToken from '../models/DeviceToken.js';
import Friendship from '../models/Friendship.js';
import Report from '../models/Report.js';
import User from '../models/User.js';
import UserPrivacy from '../models/UserPrivacy.js';
import UserSettings from '../models/UserSettings.js';

const COOLING_OFF_DAYS = 7;

export async function getUserSettings(userId) {
  const uid = String(userId);
  const [settings, privacy] = await Promise.all([
    UserSettings.findOne({ userId: uid }).lean(),
    UserPrivacy.findOne({ userId: uid }).lean(),
  ]);
  return {
    language: settings?.language || 'en',
    soundEnabled: settings ? settings.soundEnabled !== false : true,
    musicEnabled: settings ? settings.musicEnabled !== false : true,
    vibrationEnabled: settings ? settings.vibrationEnabled !== false : true,
    showOnlineStatus: privacy ? privacy.showOnlineStatus !== false : true,
    notifications: {
      friend_invite: settings?.notifications?.friend_invite !== false,
      tournament_starting: settings?.notifications?.tournament_starting !== false,
      daily_reward_ready: settings?.notifications?.daily_reward_ready !== false,
      match_found: settings?.notifications?.match_found !== false,
    },
  };
}

export async function updateUserSettings(userId, patch = {}) {
  const uid = String(userId);
  const update = {};
  if (patch.language === 'en' || patch.language === 'hi') {
    update.language = patch.language;
  }
  if (typeof patch.soundEnabled === 'boolean') update.soundEnabled = patch.soundEnabled;
  if (typeof patch.musicEnabled === 'boolean') update.musicEnabled = patch.musicEnabled;
  if (typeof patch.vibrationEnabled === 'boolean') update.vibrationEnabled = patch.vibrationEnabled;

  if (patch.notifications && typeof patch.notifications === 'object') {
    for (const k of [
      'friend_invite',
      'tournament_starting',
      'daily_reward_ready',
      'match_found',
    ]) {
      if (typeof patch.notifications[k] === 'boolean') {
        update[`notifications.${k}`] = patch.notifications[k];
      }
    }
  }

  if (Object.keys(update).length > 0) {
    await UserSettings.findOneAndUpdate(
      { userId: uid },
      { $set: update },
      { upsert: true },
    );
  }

  if (typeof patch.showOnlineStatus === 'boolean') {
    await UserPrivacy.findOneAndUpdate(
      { userId: uid },
      { $set: { showOnlineStatus: patch.showOnlineStatus } },
      { upsert: true },
    );
  }

  return getUserSettings(uid);
}

export async function requestAccountDeletion(userId, coolingOffDays = COOLING_OFF_DAYS) {
  const uid = String(userId);
  const now = new Date();
  const scheduledFor = new Date(now.getTime() + coolingOffDays * 86400 * 1000);
  const doc = await DeletionRequest.findOneAndUpdate(
    { userId: uid },
    {
      $set: {
        status: 'pending',
        requestedAt: now,
        scheduledFor,
        completedAt: null,
      },
    },
    { upsert: true, returnDocument: 'after' },
  ).lean();
  return doc;
}

export async function cancelAccountDeletion(userId) {
  const uid = String(userId);
  return DeletionRequest.findOneAndUpdate(
    { userId: uid, status: 'pending' },
    { $set: { status: 'cancelled' } },
    { returnDocument: 'after' },
  ).lean();
}

export async function executeDueAccountDeletions(now = new Date()) {
  const due = await DeletionRequest.find({
    status: 'pending',
    scheduledFor: { $lte: now },
  }).lean();

  let processed = 0;
  for (const req of due) {
    const uid = req.userId;
    await Promise.all([
      User.updateOne(
        { _id: uid },
        {
          $set: {
            displayName: 'Deleted Player',
            username: `deleted_${uid.slice(-8)}`,
            email: `deleted_${uid}@anonymized.local`,
            avatar: 'default',
            accountStatus: 'deleted',
          },
          $unset: { countryCode: '' },
        },
      ),
      DeviceToken.deleteMany({ userId: uid }),
      Friendship.deleteMany({ $or: [{ requesterId: uid }, { recipientId: uid }] }),
      Block.deleteMany({ $or: [{ blockerId: uid }, { blockedId: uid }] }),
      UserSettings.deleteMany({ userId: uid }),
      UserPrivacy.deleteMany({ userId: uid }),
      Report.updateMany(
        { $or: [{ reporterId: uid }, { targetUserId: uid }] },
        { $set: { details: '[ANONYMIZED]' } },
      ),
    ]);

    await DeletionRequest.updateOne(
      { _id: req._id },
      { $set: { status: 'completed', completedAt: new Date() } },
    );
    processed += 1;
  }

  return { processed };
}
