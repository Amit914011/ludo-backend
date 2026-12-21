import express from 'express';
import authMiddleware from '../middleware/authMiddleware.js';
import {
  claimCoinRefill,
  claimDailyReward,
  claimRewardedAd,
  getDailyStatus,
  spinDailyWheel,
} from '../services/rewardsService.js';

const router = express.Router();

router.get('/status', authMiddleware, async (req, res) => {
  try {
    const userId = String(req.user.userId || req.user._id);
    const data = await getDailyStatus(userId);
    return res.status(200).json({ success: true, data });
  } catch (err) {
    console.error('Get reward status error:', err.message);
    return res.status(500).json({ success: false, message: 'Unable to load rewards status' });
  }
});

router.post('/daily/claim', authMiddleware, async (req, res) => {
  try {
    const userId = String(req.user.userId || req.user._id);
    const result = await claimDailyReward(userId);
    if (!result.ok) {
      return res.status(400).json({ success: false, code: result.code, message: result.message });
    }
    return res.status(200).json({ success: true, data: result });
  } catch (err) {
    console.error('Daily claim error:', err.message);
    return res.status(500).json({ success: false, message: 'Unable to claim daily reward' });
  }
});

router.post('/spin', authMiddleware, async (req, res) => {
  try {
    const userId = String(req.user.userId || req.user._id);
    const result = await spinDailyWheel(userId);
    if (!result.ok) {
      return res.status(400).json({ success: false, code: result.code, message: result.message });
    }
    return res.status(200).json({ success: true, data: result });
  } catch (err) {
    console.error('Spin error:', err.message);
    return res.status(500).json({ success: false, message: 'Unable to spin wheel' });
  }
});

router.post('/refill', authMiddleware, async (req, res) => {
  try {
    const userId = String(req.user.userId || req.user._id);
    const result = await claimCoinRefill(userId);
    if (!result.ok) {
      return res.status(400).json({ success: false, code: result.code, message: result.message });
    }
    return res.status(200).json({ success: true, data: result });
  } catch (err) {
    console.error('Refill error:', err.message);
    return res.status(500).json({ success: false, message: 'Unable to claim coin refill' });
  }
});

router.post('/ad/claim', authMiddleware, async (req, res) => {
  try {
    const userId = String(req.user.userId || req.user._id);
    const result = await claimRewardedAd({
      userId,
      verificationToken: req.body?.verificationToken,
    });
    if (!result.ok) {
      const status = result.code === 'FEATURE_DISABLED' ? 403 : 400;
      return res.status(status).json({ success: false, code: result.code, message: result.message });
    }
    return res.status(200).json({ success: true, data: result });
  } catch (err) {
    console.error('Ad claim error:', err.message);
    return res.status(500).json({ success: false, message: 'Unable to claim ad reward' });
  }
});

export default router;
