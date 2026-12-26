import express from 'express';
import {
  DEFAULT_REWARDS_CONFIG,
  getConfigValue,
  getModesPublicConfig,
  getTiersPublicConfig,
} from '../services/configService.js';

const router = express.Router();

router.get('/tiers', async (_req, res) => {
  try {
    const data = await getTiersPublicConfig();
    return res.status(200).json({ success: true, data });
  } catch (err) {
    console.error('Get tiers config error:', err.message);
    return res.status(500).json({ success: false, message: 'Unable to load tiers config' });
  }
});

router.get('/modes', async (_req, res) => {
  try {
    const data = await getModesPublicConfig();
    return res.status(200).json({ success: true, data });
  } catch (err) {
    console.error('Get modes config error:', err.message);
    return res.status(500).json({ success: false, message: 'Unable to load modes config' });
  }
});

router.get('/rewards', async (_req, res) => {
  try {
    const cfg = await getConfigValue('rewards_config');
    return res.status(200).json({
      success: true,
      data: {
        rewardedAdsEnabled:
          process.env.REWARDED_ADS_ENABLED === 'true' ||
          Boolean(cfg?.rewardedAdsEnabled),
        dailySpinsPerDay: cfg?.dailySpinsPerDay ?? DEFAULT_REWARDS_CONFIG.dailySpinsPerDay,
        refillCoins: cfg?.refillCoins ?? DEFAULT_REWARDS_CONFIG.refillCoins,
        dailyCalendar: cfg?.dailyCalendar ?? DEFAULT_REWARDS_CONFIG.dailyCalendar,
        spinTable: (cfg?.spinTable ?? DEFAULT_REWARDS_CONFIG.spinTable).map((s) => ({
          id: s.id,
          label: s.label,
          currency: s.currency,
          amount: s.amount,
        })),
      },
    });
  } catch (err) {
    console.error('Get rewards config error:', err.message);
    return res.status(500).json({ success: false, message: 'Unable to load rewards config' });
  }
});

router.get('/live-stats', (req, res) => {
  const getCount = req.app?.locals?.getGatewayOnlineCount;
  const onlinePlayers = typeof getCount === 'function' ? Number(getCount()) || 0 : 0;
  return res.status(200).json({
    success: true,
    data: { onlinePlayers },
  });
});

export default router;
