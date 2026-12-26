import express from 'express';
import authMiddleware from '../middleware/authMiddleware.js';
import Dispute from '../models/Dispute.js';
import RewardHold from '../models/RewardHold.js';

const router = express.Router();

router.get('/wallet/holds', authMiddleware, async (req, res) => {
  const userId = String(req.user.userId || req.user._id);
  const holds = await RewardHold.find({ userId }).sort({ createdAt: -1 }).limit(30).lean();
  return res.status(200).json({ success: true, data: { holds } });
});

router.get('/appeals', authMiddleware, async (req, res) => {
  const userId = String(req.user.userId || req.user._id);
  const appeals = await Dispute.find({ userId, type: 'APPEAL' })
    .sort({ createdAt: -1 })
    .limit(20)
    .lean();
  return res.status(200).json({ success: true, data: { appeals } });
});

router.post('/appeals', authMiddleware, async (req, res) => {
  const userId = String(req.user.userId || req.user._id);
  const { matchId = null, reason } = req.body || {};
  if (!reason || !String(reason).trim()) {
    return res.status(400).json({ success: false, message: 'Appeal reason is required.' });
  }
  const doc = await Dispute.create({
    userId,
    type: 'APPEAL',
    matchId: matchId ? String(matchId) : null,
    description: String(reason).trim().slice(0, 600),
    status: 'OPEN',
  });
  return res.status(201).json({ success: true, data: doc });
});

export default router;
