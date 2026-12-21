import express from 'express';
import authMiddleware from '../middleware/authMiddleware.js';
import {
  listFriendsAndRequests,
  removeFriend,
  respondFriendRequest,
  sendFriendRequest,
  updatePrivacySettings,
} from '../services/socialService.js';

const router = express.Router();

router.get('/', authMiddleware, async (req, res) => {
  try {
    const userId = String(req.user.userId || req.user._id);
    const getPresence = req.app.locals.getGatewayPresence;
    const data = await listFriendsAndRequests({ userId, getPresence });
    return res.status(200).json({ success: true, data });
  } catch (err) {
    console.error('Get /v1/friends error:', err.message);
    return res.status(500).json({ success: false, message: 'Unable to load friends' });
  }
});

router.post('/requests', authMiddleware, async (req, res) => {
  try {
    const requesterId = String(req.user.userId || req.user._id);
    const { targetPlayerId } = req.body || {};
    const result = await sendFriendRequest({ requesterId, targetPlayerId });
    if (!result.ok) {
      return res.status(result.status || 400).json({
        success: false,
        code: result.code,
        message: result.message,
      });
    }
    return res.status(201).json({ success: true, data: result.friendship });
  } catch (err) {
    console.error('POST /v1/friends/requests error:', err.message);
    return res.status(500).json({ success: false, message: 'Unable to send friend request' });
  }
});

router.post('/requests/:id/accept', authMiddleware, async (req, res) => {
  try {
    const userId = String(req.user.userId || req.user._id);
    const result = await respondFriendRequest({
      userId,
      friendshipId: req.params.id,
      action: 'accept',
    });
    if (!result.ok) {
      return res.status(result.status || 400).json({
        success: false,
        code: result.code,
        message: result.message,
      });
    }
    return res.status(200).json({ success: true, data: result.friendship });
  } catch (err) {
    console.error('POST /v1/friends/requests/:id/accept error:', err.message);
    return res.status(500).json({ success: false, message: 'Unable to accept request' });
  }
});

router.post('/requests/:id/decline', authMiddleware, async (req, res) => {
  try {
    const userId = String(req.user.userId || req.user._id);
    const result = await respondFriendRequest({
      userId,
      friendshipId: req.params.id,
      action: 'decline',
    });
    if (!result.ok) {
      return res.status(result.status || 400).json({
        success: false,
        code: result.code,
        message: result.message,
      });
    }
    return res.status(200).json({ success: true, data: result.friendship });
  } catch (err) {
    console.error('POST /v1/friends/requests/:id/decline error:', err.message);
    return res.status(500).json({ success: false, message: 'Unable to decline request' });
  }
});

router.delete('/:friendUserId', authMiddleware, async (req, res) => {
  try {
    const userId = String(req.user.userId || req.user._id);
    const result = await removeFriend({
      userId,
      friendUserId: req.params.friendUserId,
    });
    if (!result.ok) {
      return res.status(result.status || 404).json({
        success: false,
        code: result.code,
        message: result.message,
      });
    }
    return res.status(200).json({ success: true, data: result });
  } catch (err) {
    console.error('DELETE /v1/friends/:friendUserId error:', err.message);
    return res.status(500).json({ success: false, message: 'Unable to remove friend' });
  }
});

router.patch('/privacy', authMiddleware, async (req, res) => {
  try {
    const userId = String(req.user.userId || req.user._id);
    const { showOnlineStatus } = req.body || {};
    if (typeof showOnlineStatus !== 'boolean') {
      return res.status(400).json({
        success: false,
        message: 'showOnlineStatus boolean is required.',
      });
    }
    const data = await updatePrivacySettings(userId, { showOnlineStatus });
    return res.status(200).json({ success: true, data });
  } catch (err) {
    console.error('PATCH /v1/friends/privacy error:', err.message);
    return res.status(500).json({ success: false, message: 'Unable to update privacy' });
  }
});

export default router;
