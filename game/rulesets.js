export const RULESETS = {
  'classic@1': {
    id: 'classic@1',
    name: 'Classic',
    description: 'Traditional 4-token Ludo rules.',
    tokensPerPlayer: 4,
    requireCaptureToEnterHomeLane: false,
    timeLimitSeconds: null,
    endOnFirstFinish: false,
  },
  'quick@1': {
    id: 'quick@1',
    name: 'Quick',
    description: '2 tokens per player with an 8-minute match timer.',
    tokensPerPlayer: 2,
    requireCaptureToEnterHomeLane: false,
    timeLimitSeconds: 480,
    endOnFirstFinish: true,
  },
  'master@1': {
    id: 'master@1',
    name: 'Master',
    description: 'Capture at least one opponent token to unlock your Home Lane.',
    tokensPerPlayer: 4,
    requireCaptureToEnterHomeLane: true,
    timeLimitSeconds: null,
    endOnFirstFinish: false,
  },
};

export function normalizeRulesetId(rulesetId) {
  if (!rulesetId || rulesetId === 'classic_v1') return 'classic@1';
  return String(rulesetId).trim();
}

export function getRuleset(rulesetId) {
  const norm = normalizeRulesetId(rulesetId);
  return RULESETS[norm] || null;
}

export function listAllRulesets() {
  return Object.values(RULESETS);
}
