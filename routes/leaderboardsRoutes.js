import express from 'express';
import authMiddleware from '../middleware/authMiddleware.js';
import User from '../models/User.js';
import { getLeaderboard } from '../services/profileLeaderboardService.js';

const router = express.Router();

router.get('/:type', authMiddleware, async (req, res) => {
  try {
    const userId = String(req.user.userId || req.user._id);
    const type = ['weekly', 'monthly', 'all_time'].includes(req.params.type)
      ? req.params.type
      : 'weekly';
    const scope = ['global', 'country', 'friends'].includes(req.query.scope)
      ? req.query.scope
      : 'global';

    let countryCode = null;
    if (scope === 'country') {
      const me = await User.findById(userId).select('countryCode').lean();
      countryCode = me?.countryCode || null;
    }

    let friendIds = null;
    if (scope === 'friends' && typeof req.app.locals.getFriendIds === 'function') {
      friendIds = await req.app.locals.getFriendIds(userId);
    }

    const data = await getLeaderboard({
      type,
      scope,
      userId,
      countryCode,
      friendIds,
    });
    return res.status(200).json({ success: true, data });
  } catch (err) {
    console.error('Leaderboard error:', err.message);
    return res.status(500).json({ success: false, message: 'Unable to load leaderboard' });
  }
});

router.post('/:type/score', authMiddleware, (_req, res) => {
  return res.status(403).json({
    success: false,
    code: 'FORBIDDEN',
    message: 'Client-submitted leaderboard scores are rejected.',
  });
});

export default router;
