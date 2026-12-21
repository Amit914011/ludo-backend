import express from 'express';
import authMiddleware from '../middleware/authMiddleware.js';
import {
  getMyFullProfile,
  getPublicProfileByPlayerId,
} from '../services/profileLeaderboardService.js';

const router = express.Router();

router.get('/me', authMiddleware, async (req, res) => {
  try {
    const userId = String(req.user.userId || req.user._id);
    const profile = await getMyFullProfile(userId);
    if (!profile) {
      return res.status(404).json({ success: false, message: 'Profile not found' });
    }
    return res.status(200).json({ success: true, data: profile });
  } catch (err) {
    console.error('Get /v1/me error:', err.message);
    return res.status(500).json({ success: false, message: 'Unable to load profile' });
  }
});

router.get('/players/:playerId', authMiddleware, async (req, res) => {
  try {
    const profile = await getPublicProfileByPlayerId(req.params.playerId);
    if (!profile) {
      return res.status(404).json({ success: false, message: 'Player not found' });
    }
    return res.status(200).json({ success: true, data: profile });
  } catch (err) {
    console.error('Get public player error:', err.message);
    return res.status(500).json({ success: false, message: 'Unable to load player profile' });
  }
});

export default router;
