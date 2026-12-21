import mongoose from 'mongoose';
import Config from '../models/Config.js';

export const DEFAULT_TIERS_CONFIG = {
  liveCoinTiersEnabled: false,
  tiers: [
    {
      id: 'free',
      name: 'Free Practice',
      entryFee: 0,
      feePercent: 0,
      enabled: true,
      payouts2p: [0],
      payouts4p: [0, 0],
    },
    {
      id: 'bronze',
      name: 'Bronze Table',
      entryFee: 100,
      feePercent: 10,
      enabled: true,
      payouts2p: [180],
      payouts4p: [250, 110],
    },
    {
      id: 'silver',
      name: 'Silver Table',
      entryFee: 500,
      feePercent: 10,
      enabled: true,
      payouts2p: [900],
      payouts4p: [1200, 600],
    },
    {
      id: 'gold',
      name: 'Gold Table',
      entryFee: 2500,
      feePercent: 10,
      enabled: true,
      payouts2p: [4500],
      payouts4p: [6000, 3000],
    },
  ],
};

export const DEFAULT_XP_CONFIG = {
  levelThresholds: [0, 100, 250, 500, 850, 1300, 1900, 2600, 3500, 4600, 6000],
  quickMatch: {
    completed: 30,
    winBonus: 40,
    secondPlaceBonus: 15,
  },
  privateRoomMultiplier: 0.5,
  levelRewards: {
    2: { coins: 150, gems: 5 },
    3: { coins: 250, gems: 10 },
    4: { coins: 400, gems: 15 },
    5: { coins: 600, gems: 25 },
    6: { coins: 800, gems: 30 },
    7: { coins: 1000, gems: 40 },
    8: { coins: 1200, gems: 50 },
    9: { coins: 1500, gems: 60 },
    10: { coins: 2000, gems: 100 },
  },
};

export const DEFAULT_REWARDS_CONFIG = {
  rewardedAdsEnabled: false,
  dailyAdCap: 3,
  rewardedAdCoins: 300,
  dailySpinsPerDay: 1,
  refillCoins: 100,
  refillMinThreshold: 100,
  firstWinBonus: { coins: 150, gems: 2 },
  dailyCalendar: [
    { day: 1, coins: 100, gems: 0 },
    { day: 2, coins: 150, gems: 1 },
    { day: 3, coins: 200, gems: 1 },
    { day: 4, coins: 250, gems: 2 },
    { day: 5, coins: 350, gems: 3 },
    { day: 6, coins: 450, gems: 4 },
    { day: 7, coins: 750, gems: 10 },
  ],
  spinTable: [
    { id: 's1', label: '100 Coins', currency: 'coins', amount: 100, weight: 30 },
    { id: 's2', label: '250 Coins', currency: 'coins', amount: 250, weight: 25 },
    { id: 's3', label: '500 Coins', currency: 'coins', amount: 500, weight: 15 },
    { id: 's4', label: '2 Gems', currency: 'gems', amount: 2, weight: 15 },
    { id: 's5', label: '5 Gems', currency: 'gems', amount: 5, weight: 10 },
    { id: 's6', label: '1,000 Coins', currency: 'coins', amount: 1000, weight: 5 },
  ],
  missions: [
    {
      id: 'daily_play_2',
      scope: 'daily',
      title: 'Play 2 Online Matches',
      metric: 'matches_played',
      target: 2,
      reward: { coins: 150, gems: 2 },
    },
    {
      id: 'daily_win_1',
      scope: 'daily',
      title: 'Win 1 Online Match',
      metric: 'matches_won',
      target: 1,
      reward: { coins: 250, gems: 3 },
    },
    {
      id: 'weekly_win_5',
      scope: 'weekly',
      title: 'Win 5 Online Matches',
      metric: 'matches_won',
      target: 5,
      reward: { coins: 600, gems: 10 },
    },
  ],
  achievements: [
    {
      id: 'ach_first_win',
      title: 'First Victory',
      metric: 'total_wins',
      target: 1,
      reward: { coins: 200, gems: 5 },
    },
    {
      id: 'ach_veteran_5',
      title: 'Arena Veteran',
      metric: 'total_matches',
      target: 5,
      reward: { coins: 400, gems: 10 },
    },
  ],
};

export const DEFAULT_SHOP_CONFIG = {
  iapEnabled: false,
  items: [
    {
      id: 'dice_royal_gold',
      category: 'dice_skin',
      name: 'Royal Gold Dice',
      description: 'Brushed gold finish with ivory pips.',
      rarity: 'rare',
      gemPrice: 15,
      accentColor: '#FFC21A',
      renderSupported: true,
    },
    {
      id: 'dice_emerald',
      category: 'dice_skin',
      name: 'Emerald Dice',
      description: 'Translucent jade dice styling.',
      rarity: 'epic',
      gemPrice: 25,
      accentColor: '#10B981',
      renderSupported: true,
    },
    {
      id: 'board_midnight',
      category: 'board_theme',
      name: 'Midnight Sapphire',
      description: 'Deep obsidian-navy arena frame.',
      rarity: 'rare',
      gemPrice: 30,
      accentColor: '#1E3A8A',
      renderSupported: true,
    },
    {
      id: 'frame_gold_crown',
      category: 'avatar_frame',
      name: 'Champion Gold Frame',
      description: 'Shining antique-gold avatar border.',
      rarity: 'epic',
      gemPrice: 20,
      accentColor: '#F59E0B',
      renderSupported: true,
    },
    {
      id: 'token_ruby',
      category: 'token_style',
      name: 'Ruby Crest Tokens',
      description: 'Catalogued token crest (visual style coming soon).',
      rarity: 'rare',
      gemPrice: 20,
      accentColor: '#E11D48',
      renderSupported: false,
    },
    {
      id: 'title_grandmaster',
      category: 'profile_title',
      name: 'Arena Tactician',
      description: 'Displayable profile title.',
      rarity: 'common',
      gemPrice: 10,
      accentColor: '#38BDF8',
      renderSupported: true,
    },
  ],
};

export const DEFAULT_QUICK_CHAT_CONFIG = {
  messages: [
    { id: 'qc_gl', text: 'Good luck!' },
    { id: 'qc_nice', text: 'Nice move!' },
    { id: 'qc_oops', text: 'Oops!' },
    { id: 'qc_hurry', text: 'Your turn!' },
    { id: 'qc_gg', text: 'Well played!' },
  ],
  emojis: [
    { id: 'em_clap', symbol: '👏' },
    { id: 'em_fire', symbol: '🔥' },
    { id: 'em_laugh', symbol: '😄' },
    { id: 'em_crown', symbol: '👑' },
    { id: 'em_sweat', symbol: '😅' },
  ],
};

export const DEFAULT_MODES_CONFIG = {
  modes: [
    {
      id: 'classic@1',
      name: 'Classic',
      description: 'Traditional 4-token Ludo rules.',
      enabled: true,
      tokensPerPlayer: 4,
      timeLimitSeconds: null,
      xpMultiplier: 1.0,
      rewardMultiplier: 1.0,
    },
    {
      id: 'quick@1',
      name: 'Quick',
      description: '2 tokens per player · 8 min timer.',
      enabled: false,
      tokensPerPlayer: 2,
      timeLimitSeconds: 480,
      xpMultiplier: 1.0,
      rewardMultiplier: 1.0,
    },
    {
      id: 'master@1',
      name: 'Master',
      description: 'Capture 1 opponent to unlock Home Lane.',
      enabled: false,
      tokensPerPlayer: 4,
      timeLimitSeconds: null,
      xpMultiplier: 1.0,
      rewardMultiplier: 1.0,
    },
  ],
};

const CODE_DEFAULTS = {
  match_tiers: DEFAULT_TIERS_CONFIG,
  xp_curve: DEFAULT_XP_CONFIG,
  rewards_config: DEFAULT_REWARDS_CONFIG,
  shop_catalogue: DEFAULT_SHOP_CONFIG,
  quick_chat: DEFAULT_QUICK_CHAT_CONFIG,
  game_modes: DEFAULT_MODES_CONFIG,
};

export async function getConfigValue(key) {
  const fallback = CODE_DEFAULTS[key];
  if (mongoose.connection.readyState === 1) {
    const doc = await Config.findOne({ key }).sort({ version: -1 }).lean();
    if (doc?.value) {
      return doc.value;
    }
  }
  return fallback;
}

export function getTierConfigSync(tierId) {
  return (
    DEFAULT_TIERS_CONFIG.tiers.find((t) => t.id === tierId) ||
    DEFAULT_TIERS_CONFIG.tiers[0]
  );
}

export async function getTiersPublicConfig() {
  const cfg = await getConfigValue('match_tiers');
  const envEnabled = process.env.LIVE_COIN_TIERS_ENABLED === 'true';
  return {
    liveCoinTiersEnabled: envEnabled || Boolean(cfg.liveCoinTiersEnabled),
    tiers: cfg.tiers || DEFAULT_TIERS_CONFIG.tiers,
  };
}

export async function getModesPublicConfig() {
  const cfg = await getConfigValue('game_modes');
  const list = cfg?.modes || DEFAULT_MODES_CONFIG.modes;
  const quickEnv = process.env.QUICK_MODE_ENABLED === 'true';
  const masterEnv = process.env.MASTER_MODE_ENABLED === 'true';
  return {
    modes: list.map((m) => ({
      ...m,
      enabled:
        m.id === 'classic@1'
          ? true
          : m.id === 'quick@1'
            ? Boolean(m.enabled) || quickEnv
            : m.id === 'master@1'
              ? Boolean(m.enabled) || masterEnv
              : Boolean(m.enabled),
    })),
  };
}

export async function isModeEnabled(rulesetId) {
  const norm = rulesetId === 'classic_v1' ? 'classic@1' : rulesetId;
  const { modes } = await getModesPublicConfig();
  const found = modes.find((m) => m.id === norm);
  return Boolean(found && found.enabled);
}
