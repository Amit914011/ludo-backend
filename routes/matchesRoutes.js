import express from 'express';
import authMiddleware from '../middleware/authMiddleware.js';
import {
  getMatchDetailForUser,
  getMatchHistoryForUser,
} from '../services/profileLeaderboardService.js';

const router = express.Router();

router.get('/history', authMiddleware, async (req, res) => {
  try {
    const userId = String(req.user.userId || req.user._id);
    const cursor =
      typeof req.query.cursor === 'string' && req.query.cursor.trim()
        ? req.query.cursor.trim()
        : null;
    const limit =
      typeof req.query.limit === 'string' ? Number(req.query.limit) : 20;

    const result = await getMatchHistoryForUser(userId, { cursor, limit });
    if (!result.ok) {
      return res.status(400).json({
        success: false,
        code: result.code,
        message: result.message,
      });
    }
    return res.status(200).json({ success: true, data: result });
  } catch (err) {
    console.error('Match history error:', err.message);
    return res.status(500).json({ success: false, message: 'Unable to load match history' });
  }
});

router.get('/:id', authMiddleware, async (req, res) => {
  try {
    const userId = String(req.user.userId || req.user._id);
    const result = await getMatchDetailForUser(userId, req.params.id);
    if (!result.ok) {
      return res.status(404).json({
        success: false,
        code: result.code,
        message: result.message,
      });
    }
    return res.status(200).json({ success: true, data: result.match });
  } catch (err) {
    console.error('Match detail error:', err.message);
    return res.status(500).json({ success: false, message: 'Unable to load match details' });
  }
});

export default router;
