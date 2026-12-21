import express from 'express';
import {
  getLedger,
  getWallet,
  rejectDirectBalanceMutation,
} from '../controllers/walletController.js';
import authMiddleware from '../middleware/authMiddleware.js';

const router = express.Router();

router.get('/', authMiddleware, getWallet);
router.get('/ledger', authMiddleware, getLedger);

// Clients can never set or mutate balances directly
router.post('/', authMiddleware, rejectDirectBalanceMutation);
router.patch('/', authMiddleware, rejectDirectBalanceMutation);
router.put('/', authMiddleware, rejectDirectBalanceMutation);

export default router;
