import { applyMatchMove, applyMatchRoll, createMatchState } from '../game/ludoRules.js';
import Match from '../models/Match.js';
import MatchEvent from '../models/MatchEvent.js';

export async function replayMatchById(matchId, upToSeq = null) {
  const match = await Match.findOne({ matchId }).lean();
  if (!match) {
    return { ok: false, status: 404, code: 'NOT_FOUND', message: 'Match not found.' };
  }

  const events = await MatchEvent.find({ matchId })
    .sort({ seq: 1 })
    .lean();

  const activeColors = match.state?.activeColors || [];
  let state = createMatchState(
    Math.max(2, activeColors.length || 2),
    activeColors[0] || 'red',
    match.rulesetId || 'classic@1',
  );
  if (activeColors.length > 0) {
    state.activeColors = [...activeColors];
    state.turnIdx = 0;
  }

  const targetSeq = upToSeq !== null ? Number(upToSeq) : Number.MAX_SAFE_INTEGER;
  const timeline = [];

  for (const ev of events) {
    if (ev.seq > targetSeq) break;
    if (ev.type === 'roll' && ev.payload?.value) {
      state = applyMatchRoll(state, ev.payload.value);
    } else if (ev.type === 'move' && Number.isInteger(ev.payload?.tokenIndex)) {
      state = applyMatchMove(state, ev.payload.tokenIndex);
    }
    timeline.push({
      seq: ev.seq,
      type: ev.type,
      userId: ev.userId,
      payload: ev.payload,
      ts: ev.ts,
    });
  }

  return {
    ok: true,
    match: {
      matchId: match.matchId,
      rulesetId: match.rulesetId,
      status: match.status,
      tier: match.tier,
      players: match.players,
      ranking: match.ranking,
      rewards: match.rewards,
      settlementKey: match.settlementKey || null,
      settledAt: match.settledAt || null,
      recordedTokens: match.state?.tokens || null,
    },
    replayedState: state,
    timeline,
  };
}
