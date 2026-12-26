
import express from 'express';

import {
  register,
  login,
  refreshSession,
  getMe,
  updateMe,
  deleteMe,
  logout,
  uploadAvatarPhoto,
  removeAvatarPhoto,
  changePassword,
} from '../controllers/authController.js';
import {
  forgotPassword,
  verifyResetOtp,
  resetPassword,
} from '../controllers/passwordResetController.js';

import authMiddleware from '../middleware/authMiddleware.js';

const router = express.Router();

// Public routes
router.post('/register', register);
router.post('/login', login);
router.post('/refresh', refreshSession);
router.post('/forgot-password', (req, res) => forgotPassword(req, res));
router.post('/verify-reset-otp', verifyResetOtp);
router.post('/reset-password', resetPassword);

// Protected routes
router.get('/me', authMiddleware, getMe);
router.patch('/me', authMiddleware, updateMe);
router.post('/me/avatar-photo', authMiddleware, uploadAvatarPhoto);
router.delete('/me/avatar-photo', authMiddleware, removeAvatarPhoto);
router.post('/change-password', authMiddleware, changePassword);
router.delete('/me', authMiddleware, deleteMe);
router.post('/logout', authMiddleware, logout);

export default router;
