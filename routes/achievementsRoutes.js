import express from 'express';
import authMiddleware from '../middleware/authMiddleware.js';
import {
  claimAchievementReward,
  getAchievementsForUser,
} from '../services/rewardsService.js';

const router = express.Router();

router.get('/', authMiddleware, async (req, res) => {
  try {
    const userId = String(req.user.userId || req.user._id);
    const items = await getAchievementsForUser(userId);
    return res.status(200).json({ success: true, data: { items } });
  } catch (err) {
    console.error('Get achievements error:', err.message);
    return res.status(500).json({ success: false, message: 'Unable to load achievements' });
  }
});

router.post('/:id/claim', authMiddleware, async (req, res) => {
  try {
    const userId = String(req.user.userId || req.user._id);
    const result = await claimAchievementReward(userId, req.params.id);
    if (!result.ok) {
      return res.status(400).json({ success: false, code: result.code, message: result.message });
    }
    return res.status(200).json({ success: true, data: result });
  } catch (err) {
    console.error('Claim achievement error:', err.message);
    return res.status(500).json({ success: false, message: 'Unable to claim achievement reward' });
  }
});

export default router;
