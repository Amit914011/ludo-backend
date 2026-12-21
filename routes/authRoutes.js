
import express from 'express';

import {
  register,
  login,
  getMe,
  updateMe,
  deleteMe,
  logout,
} from '../controllers/authController.js';

import authMiddleware from '../middleware/authMiddleware.js';

const router = express.Router();

// Public routes
router.post('/register', register);
router.post('/login', login);

// Protected routes
router.get('/me', authMiddleware, getMe);
router.patch('/me', authMiddleware, updateMe);
router.delete('/me', authMiddleware, deleteMe);
router.post('/logout', authMiddleware, logout);

export default router;
