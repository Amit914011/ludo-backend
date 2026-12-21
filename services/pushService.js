import DeviceToken from '../models/DeviceToken.js';
import UserSettings from '../models/UserSettings.js';
import { logger } from '../utils/logger.js';

export const NOTIFICATION_CATEGORIES = [
  'friend_invite',
  'tournament_starting',
  'daily_reward_ready',
  'match_found',
];

export class LogPushProvider {
  constructor() {
    this.sentLog = [];
  }

  async send({ token, category, title, body, data }) {
    this.sentLog.push({ token, category, title, body, data, ts: Date.now() });
    logger.info('push:dev_log', { category, title });
    return { ok: true };
  }
}

export class FcmPushProvider {
  isConfigured() {
    return (
      process.env.PUSH_ENABLED === 'true' &&
      Boolean(process.env.FCM_PROJECT_ID) &&
      Boolean(process.env.FCM_SERVER_KEY)
    );
  }

  async send({ token, category, title, body, data }) {
    if (!this.isConfigured()) {
      return { ok: false, skipped: true, reason: 'PUSH_DISABLED' };
    }
    try {
      const res = await fetch('https://fcm.googleapis.com/fcm/send', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `key=${process.env.FCM_SERVER_KEY}`,
        },
        body: JSON.stringify({
          to: token,
          notification: { title, body },
          data: { category, ...(data || {}) },
        }),
      });
      if (!res.ok) {
        return { ok: false, code: 'FCM_HTTP_ERROR' };
      }
      return { ok: true };
    } catch {
      return { ok: false, code: 'FCM_NETWORK_ERROR' };
    }
  }
}

export function getActivePushProvider() {
  if (process.env.PUSH_ENABLED === 'true') {
    return new FcmPushProvider();
  }
  return new LogPushProvider();
}

export async function registerDeviceToken({ userId, token, platform = 'android' }) {
  const uid = String(userId);
  const cleanToken = String(token || '').trim();
  if (!cleanToken) {
    return { ok: false, status: 400, message: 'Device token is required.' };
  }
  const doc = await DeviceToken.findOneAndUpdate(
    { token: cleanToken },
    { $set: { userId: uid, platform, active: true, lastSeenAt: new Date() } },
    { upsert: true, returnDocument: 'after' },
  ).lean();
  return { ok: true, device: doc };
}

export async function unregisterDeviceToken({ userId, token }) {
  await DeviceToken.deleteOne({ userId: String(userId), token: String(token || '').trim() });
  return { ok: true };
}

export async function sendPushToUser({
  userId,
  category,
  title,
  body,
  data = {},
  provider = null,
}) {
  if (!NOTIFICATION_CATEGORIES.includes(category)) {
    return { ok: false, skipped: true, reason: 'INVALID_CATEGORY' };
  }

  const uid = String(userId);
  const settings = await UserSettings.findOne({ userId: uid }).lean();
  if (settings?.notifications?.[category] === false) {
    return { ok: false, skipped: true, reason: 'OPTED_OUT' };
  }

  const tokens = await DeviceToken.find({ userId: uid, active: true }).lean();
  if (tokens.length === 0) {
    return { ok: true, sent: 0 };
  }

  const activeProvider = provider || getActivePushProvider();
  let sent = 0;
  let pruned = 0;

  for (const t of tokens) {
    try {
      const res = await activeProvider.send({
        token: t.token,
        category,
        title,
        body,
        data,
      });
      if (res?.ok) {
        sent += 1;
      } else if (res?.code === 'INVALID_TOKEN') {
        await DeviceToken.deleteOne({ _id: t._id });
        pruned += 1;
      }
    } catch {
      // Quiet failure guaranteed
    }
  }

  return { ok: true, sent, pruned };
}
