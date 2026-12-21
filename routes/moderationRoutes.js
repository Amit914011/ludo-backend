import express from 'express';
import authMiddleware from '../middleware/authMiddleware.js';
import {
  blockUser,
  createReport,
  listBlocks,
  unblockUser,
} from '../services/socialService.js';

const router = express.Router();

router.get('/blocks', authMiddleware, async (req, res) => {
  try {
    const blockerId = String(req.user.userId || req.user._id);
    const blocks = await listBlocks(blockerId);
    return res.status(200).json({ success: true, data: { blocks } });
  } catch (err) {
    console.error('GET /v1/blocks error:', err.message);
    return res.status(500).json({ success: false, message: 'Unable to load blocks' });
  }
});

router.post('/blocks', authMiddleware, async (req, res) => {
  try {
    const blockerId = String(req.user.userId || req.user._id);
    const { targetUserId, reason } = req.body || {};
    const result = await blockUser({ blockerId, targetUserId, reason });
    if (!result.ok) {
      return res.status(result.status || 400).json({
        success: false,
        code: result.code,
        message: result.message,
      });
    }
    return res.status(201).json({ success: true, data: result });
  } catch (err) {
    console.error('POST /v1/blocks error:', err.message);
    return res.status(500).json({ success: false, message: 'Unable to block user' });
  }
});

router.delete('/blocks/:targetUserId', authMiddleware, async (req, res) => {
  try {
    const blockerId = String(req.user.userId || req.user._id);
    const result = await unblockUser({
      blockerId,
      targetUserId: req.params.targetUserId,
    });
    return res.status(200).json({ success: true, data: result });
  } catch (err) {
    console.error('DELETE /v1/blocks/:targetUserId error:', err.message);
    return res.status(500).json({ success: false, message: 'Unable to unblock user' });
  }
});

router.post('/reports', authMiddleware, async (req, res) => {
  try {
    const reporterId = String(req.user.userId || req.user._id);
    const { targetUserId, matchId, reason, details } = req.body || {};
    const result = await createReport({
      reporterId,
      targetUserId,
      matchId,
      reason,
      details,
    });
    if (!result.ok) {
      return res.status(result.status || 400).json({
        success: false,
        code: result.code,
        message: result.message,
      });
    }
    return res.status(201).json({ success: true, data: result.report });
  } catch (err) {
    console.error('POST /v1/reports error:', err.message);
    return res.status(500).json({ success: false, message: 'Unable to submit report' });
  }
});

export default router;
