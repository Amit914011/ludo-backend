import express from 'express';
import authMiddleware from '../middleware/authMiddleware.js';
import AnalyticsEvent from '../models/AnalyticsEvent.js';
import ClientError from '../models/ClientError.js';
import { getConfigValue } from '../services/configService.js';
import {
  registerDeviceToken,
  unregisterDeviceToken,
} from '../services/pushService.js';
import {
  cancelAccountDeletion,
  getUserSettings,
  requestAccountDeletion,
  updateUserSettings,
} from '../services/settingsDeletionService.js';
import { redactValue } from '../utils/logger.js';

const router = express.Router();

const ALLOWED_ANALYTICS_EVENTS = new Set([
  'app_open',
  'queue_join',
  'match_start',
  'match_finish',
  'return',
]);

const rateMap = new Map();
function allowRate(userId, bucket, maxPerMin = 30) {
  const key = `${bucket}:${userId}`;
  const now = Date.now();
  const arr = (rateMap.get(key) || []).filter((ts) => now - ts < 60_000);
  if (arr.length >= maxPerMin) return false;
  arr.push(now);
  rateMap.set(key, arr);
  return true;
}

router.get('/config/flags', async (_req, res) => {
  try {
    const cfg = await getConfigValue('feature_flags');
    return res.status(200).json({
      success: true,
      data: {
        maintenanceMode: Boolean(cfg?.maintenanceMode),
        liveCoinTiersEnabled: process.env.LIVE_COIN_TIERS_ENABLED === 'true',
        liveCoinTournamentsEnabled:
          process.env.LIVE_COIN_TOURNAMENTS_ENABLED === 'true',
        rewardedAdsEnabled: process.env.REWARDED_ADS_ENABLED === 'true',
        iapEnabled: process.env.IAP_ENABLED === 'true',
        pushEnabled: process.env.PUSH_ENABLED === 'true',
        supportInfo: cfg?.supportInfo || null,
        termsUrl: cfg?.termsUrl || null,
        privacyUrl: cfg?.privacyUrl || null,
      },
    });
  } catch (err) {
    console.error('GET /v1/config/flags error:', err.message);
    return res.status(500).json({ success: false, message: 'Unable to load flags' });
  }
});

router.post('/devices/register', authMiddleware, async (req, res) => {
  const userId = String(req.user.userId || req.user._id);
  const { token, platform } = req.body || {};
  const result = await registerDeviceToken({ userId, token, platform });
  if (!result.ok) {
    return res.status(result.status || 400).json({ success: false, message: result.message });
  }
  return res.status(200).json({ success: true, data: result.device });
});

router.delete('/devices/unregister', authMiddleware, async (req, res) => {
  const userId = String(req.user.userId || req.user._id);
  const { token } = req.body || {};
  await unregisterDeviceToken({ userId, token });
  return res.status(200).json({ success: true });
});

router.get('/settings', authMiddleware, async (req, res) => {
  const userId = String(req.user.userId || req.user._id);
  const data = await getUserSettings(userId);
  return res.status(200).json({ success: true, data });
});

router.patch('/settings', authMiddleware, async (req, res) => {
  const userId = String(req.user.userId || req.user._id);
  const data = await updateUserSettings(userId, req.body || {});
  return res.status(200).json({ success: true, data });
});

router.delete('/me', authMiddleware, async (req, res) => {
  const userId = String(req.user.userId || req.user._id);
  const doc = await requestAccountDeletion(userId);
  return res.status(200).json({
    success: true,
    data: {
      status: doc.status,
      scheduledFor: doc.scheduledFor,
    },
  });
});

router.post('/me/cancel-deletion', authMiddleware, async (req, res) => {
  const userId = String(req.user.userId || req.user._id);
  const doc = await cancelAccountDeletion(userId);
  return res.status(200).json({ success: true, data: doc });
});

router.post('/analytics/events', authMiddleware, async (req, res) => {
  const userId = String(req.user.userId || req.user._id);
  if (!allowRate(userId, 'analytics', 30)) {
    return res.status(429).json({ success: false, code: 'RATE_LIMITED', message: 'Too many analytics requests' });
  }
  const events = Array.isArray(req.body?.events) ? req.body.events : [];
  if (events.length === 0 || events.length > 20) {
    return res.status(400).json({ success: false, code: 'INVALID_BATCH', message: 'events array (1..20) required' });
  }
  if (Buffer.byteLength(JSON.stringify(events), 'utf8') > 8192) {
    return res.status(413).json({ success: false, code: 'PAYLOAD_TOO_LARGE', message: 'Analytics batch too large' });
  }

  const docs = [];
  for (const ev of events) {
    if (!ev || !ALLOWED_ANALYTICS_EVENTS.has(ev.eventName)) {
      return res.status(400).json({
        success: false,
        code: 'INVALID_EVENT_NAME',
        message: `Event ${ev?.eventName} is not whitelisted.`,
      });
    }
    docs.push({
      userId,
      eventName: ev.eventName,
      props: redactValue(ev.props || {}),
    });
  }

  await AnalyticsEvent.insertMany(docs);
  return res.status(202).json({ success: true, accepted: docs.length });
});

router.post('/client-errors', authMiddleware, async (req, res) => {
  const userId = String(req.user.userId || req.user._id);
  if (!allowRate(userId, 'client_error', 10)) {
    return res.status(429).json({ success: false, code: 'RATE_LIMITED' });
  }
  const { screen = 'unknown', message, stack = '' } = req.body || {};
  if (!message) {
    return res.status(400).json({ success: false, message: 'message required' });
  }
  await ClientError.create({
    userId,
    screen: String(screen).slice(0, 80),
    message: String(message).slice(0, 300),
    stack: String(stack).slice(0, 1000),
  });
  return res.status(202).json({ success: true });
});

export default router;
