import express from 'express';
import authMiddleware from '../middleware/authMiddleware.js';
import {
  claimVipPerk,
  equipUserTag,
  getVipAndTagsSummary,
} from '../services/vipService.js';

const router = express.Router();

router.get('/vip', authMiddleware, async (req, res) => {
  try {
    const userId = String(req.user.userId || req.user._id);
    const data = await getVipAndTagsSummary(userId);
    return res.status(200).json({ success: true, data });
  } catch (err) {
    console.error('GET /v1/vip error:', err.message);
    return res.status(500).json({ success: false, message: 'Unable to load VIP summary' });
  }
});

router.post('/vip/perks/:perkId/claim', authMiddleware, async (req, res) => {
  try {
    const userId = String(req.user.userId || req.user._id);
    const result = await claimVipPerk({ userId, perkId: req.params.perkId });
    if (!result.ok) {
      return res.status(result.status || 400).json({
        success: false,
        code: result.code,
        message: result.message,
      });
    }
    return res.status(200).json({ success: true, data: result });
  } catch (err) {
    console.error('POST /v1/vip/perks/:perkId/claim error:', err.message);
    return res.status(500).json({ success: false, message: 'Unable to claim VIP perk' });
  }
});

router.post('/tags/:tagId/equip', authMiddleware, async (req, res) => {
  try {
    const userId = String(req.user.userId || req.user._id);
    const equipped = req.body?.equipped !== false;
    const result = await equipUserTag({
      userId,
      tagId: req.params.tagId,
      equipped,
    });
    if (!result.ok) {
      return res.status(result.status || 400).json({
        success: false,
        code: result.code,
        message: result.message,
      });
    }
    return res.status(200).json({ success: true, data: result.tag });
  } catch (err) {
    console.error('POST /v1/tags/:tagId/equip error:', err.message);
    return res.status(500).json({ success: false, message: 'Unable to equip tag' });
  }
});

export default router;
