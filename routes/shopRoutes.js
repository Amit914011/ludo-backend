import express from 'express';
import authMiddleware from '../middleware/authMiddleware.js';
import {
  getShopItemsForUser,
  purchaseShopItem,
  verifyDeferredIapPurchase,
} from '../services/shopService.js';

const router = express.Router();

router.get('/items', authMiddleware, async (req, res) => {
  try {
    const userId = String(req.user.userId || req.user._id);
    const data = await getShopItemsForUser(userId);
    return res.status(200).json({ success: true, data });
  } catch (err) {
    console.error('Get shop items error:', err.message);
    return res.status(500).json({ success: false, message: 'Unable to load shop items' });
  }
});

router.post('/purchase', authMiddleware, async (req, res) => {
  try {
    const userId = String(req.user.userId || req.user._id);
    const itemId = req.body?.itemId;
    const idempotencyKey =
      req.headers['idempotency-key'] || req.body?.idempotencyKey;

    const result = await purchaseShopItem({ userId, itemId, idempotencyKey });
    if (!result.ok) {
      return res.status(400).json({
        success: false,
        code: result.code,
        message: result.message,
      });
    }
    return res.status(200).json({ success: true, data: result });
  } catch (err) {
    console.error('Purchase shop item error:', err.message);
    return res.status(500).json({ success: false, message: 'Unable to complete purchase' });
  }
});

// Deferred real-money IAP boundary (disabled)
router.post('/iap/verify', authMiddleware, (_req, res) => {
  const result = verifyDeferredIapPurchase();
  return res.status(403).json({
    success: false,
    code: result.code,
    message: result.message,
  });
});

export default router;
