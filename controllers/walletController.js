import {
  ensureWalletForUser,
  getWalletLedger,
} from '../services/walletService.js';

export const getWallet = async (req, res) => {
  try {
    const userId = String(req.user.userId || req.user._id);
    const wallet = await ensureWalletForUser(userId, {
      isNewRegistration: false,
    });

    return res.status(200).json({
      success: true,
      data: {
        coins: wallet.coins,
        reservedCoins: wallet.reservedCoins,
        gems: wallet.gems,
        version: wallet.version,
      },
    });
  } catch (error) {
    console.error('Get wallet error:', error.message);
    return res.status(500).json({
      success: false,
      message: 'Unable to load wallet balance',
    });
  }
};

export const getLedger = async (req, res) => {
  try {
    const userId = String(req.user.userId || req.user._id);
    const cursor =
      typeof req.query.cursor === 'string' && req.query.cursor.trim()
        ? req.query.cursor.trim()
        : null;
    const limit =
      typeof req.query.limit === 'string' ? Number(req.query.limit) : 20;

    const result = await getWalletLedger(userId, { cursor, limit });
    if (!result.ok) {
      return res.status(400).json({
        success: false,
        code: result.code,
        message: result.message,
      });
    }

    return res.status(200).json({
      success: true,
      data: {
        items: result.items,
        nextCursor: result.nextCursor,
        hasMore: result.hasMore,
      },
    });
  } catch (error) {
    console.error('Get wallet ledger error:', error.message);
    return res.status(500).json({
      success: false,
      message: 'Unable to load transaction history',
    });
  }
};

export const rejectDirectBalanceMutation = (_req, res) => {
  return res.status(403).json({
    success: false,
    code: 'FORBIDDEN',
    message: 'Wallet balances cannot be modified directly by clients.',
  });
};
