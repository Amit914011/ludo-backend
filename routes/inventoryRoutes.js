import express from 'express';
import authMiddleware from '../middleware/authMiddleware.js';
import {
  equipShopItem,
  getEquippedCosmeticsForUser,
} from '../services/shopService.js';

const router = express.Router();

router.get('/', authMiddleware, async (req, res) => {
  try {
    const userId = String(req.user.userId || req.user._id);
    const equipped = await getEquippedCosmeticsForUser(userId);
    return res.status(200).json({ success: true, data: { equipped } });
  } catch (err) {
    console.error('Get inventory error:', err.message);
    return res.status(500).json({ success: false, message: 'Unable to load inventory' });
  }
});

router.post('/equip', authMiddleware, async (req, res) => {
  try {
    const userId = String(req.user.userId || req.user._id);
    const result = await equipShopItem({
      userId,
      itemId: req.body?.itemId,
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
    console.error('Equip item error:', err.message);
    return res.status(500).json({ success: false, message: 'Unable to equip item' });
  }
});

export default router;
