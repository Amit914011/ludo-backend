import express from 'express';
import authMiddleware from '../middleware/authMiddleware.js';
import {
  claimLevelReward,
  getUserProgressSummary,
} from '../services/progressService.js';
import { creditGems } from '../services/walletService.js';

const router = express.Router();

router.get('/', authMiddleware, async (req, res) => {
  try {
    const userId = String(req.user.userId || req.user._id);
    const data = await getUserProgressSummary(userId);
    return res.status(200).json({ success: true, data });
  } catch (err) {
    console.error('Get progress error:', err.message);
    return res.status(500).json({ success: false, message: 'Unable to load progress' });
  }
});

router.post('/level-rewards/claim', authMiddleware, async (req, res) => {
  try {
    const userId = String(req.user.userId || req.user._id);
    const level = Number(req.body?.level);
    const result = await claimLevelReward({
      userId,
      level,
      creditGemsFn: creditGems,
    });
    if (!result.ok) {
      return res.status(400).json({
        success: false,
        code: result.code,
        message: result.message,
      });
    }
    return res.status(200).json({ success: true, data: result });
  } catch (err) {
    console.error('Claim level reward error:', err.message);
    return res.status(500).json({ success: false, message: 'Unable to claim level reward' });
  }
});

export default router;
