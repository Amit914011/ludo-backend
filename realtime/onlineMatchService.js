import {
  computeTierPrizes,
  settleMatchEconomy,
} from '../services/matchSettlementService.js';
import { getTierConfigSync } from '../services/configService.js';
import { getRuleset, normalizeRulesetId } from '../game/rulesets.js';
import {
  ORDER,
  applyMatchMove,
  applyMatchRoll,
  getMoveSteps,
  getRanking,
  initTokens,
  rankByQuickProgress,
  resolveCapture,
  rollFairDice,
} from '../game/ludoRules.js';

const DEFAULT_TURN_WINDOW_MS = 0;
const DEFAULT_MAX_CONSECUTIVE_TIMEOUTS = 3;

function serializeMatchState(match) {
  return {
    activeColors: [...match.state.activeColors],
    tokens: {
      red: [...match.state.tokens.red],
      green: [...match.state.tokens.green],
      yellow: [...match.state.tokens.yellow],
      blue: [...match.state.tokens.blue],
    },
    turnIdx: match.state.turnIdx,
    phase: match.state.phase,
    dice: match.state.dice,
    validMoves: [...match.state.validMoves],
    sixes: match.state.sixes,
    winners: [...match.state.winners],
    ...(match.state.rulesetId ? { rulesetId: match.state.rulesetId } : {}),
    ...(match.state.homeLaneUnlocked
      ? { homeLaneUnlocked: { ...match.state.homeLaneUnlocked } }
      : {}),
    ...(match.state.capturesByColor
      ? { capturesByColor: { ...match.state.capturesByColor } }
      : {}),
    ...(match.matchDeadline ? { matchDeadline: match.matchDeadline } : {}),
  };
}

function serializeMatchRecord(match) {
  return {
    matchId: match.matchId,
    roomCode: match.roomCode,
    kind: match.kind || 'quick_match',
    tier: match.tier || 'free',
    entryFee: match.entryFee || 0,
    prizePool: match.prizePool || 0,
    platformFee: match.platformFee || 0,
    rulesetId: match.rulesetId,
    status: match.status,
    seq: match.seq,
    turnCounter: match.turnCounter,
    turnId: match.turnId,
    turnDeadline: match.turnDeadline,
    matchDeadline: match.matchDeadline || null,
    state: serializeMatchState(match),
    players: match.players.map((p) => ({ ...p })),
    ranking: match.ranking ? match.ranking.map((r) => ({ ...r })) : null,
    rewards: match.rewards || [],
    settlementKey: match.settled ? match.matchId : undefined,
    settledAt: match.settledAt || null,
    endedReason: match.endedReason || null,
  };
}

function pickSafeAutoToken(match) {
  const color = match.state.activeColors[match.state.turnIdx];
  const valid = match.state.validMoves;
  if (!valid || valid.length === 0) return null;
  let bestIdx = valid[0];
  let bestProgress = -1;
  for (const idx of valid) {
    const p = match.state.tokens[color][idx] ?? 0;
    if (p > bestProgress) {
      bestProgress = p;
      bestIdx = idx;
    }
  }
  return bestIdx;
}

export function createOnlineMatchService(options = {}) {
  const rollDice = options.rollDice || rollFairDice;
  const persistEvent = options.persistEvent || null;
  const matchStore = options.matchStore || null;
  const turnWindowMs = options.turnWindowMs ?? DEFAULT_TURN_WINDOW_MS;
  const maxConsecutiveTimeouts =
    options.maxConsecutiveTimeouts ?? DEFAULT_MAX_CONSECUTIVE_TIMEOUTS;
  const abandonGraceMs = options.abandonGraceMs ?? 15_000;

  const emitToUser = options.emitToUser || (() => {});
  const emitToMatch = options.emitToMatch || (() => {});
  const joinMatchChannel = options.joinMatchChannel || (() => {});
  const leaveMatchChannel = options.leaveMatchChannel || (() => {});
  const onMatchEnded = options.onMatchEnded || (() => {});
  const onMatchSettled = options.onMatchSettled || null;
  const computeXpPreview = options.computeXpPreview || null;

  // matchId -> MatchRecord
  const matchesById = new Map();
  // userId -> active matchId
  const activeMatchByUser = new Map();
  // userId -> Set<matchId> explicitly left or settled
  const leftMatchesByUser = new Map();
  // matchId -> Timeout when all remaining active players are disconnected
  const allDisconnectedTimers = new Map();
  const clearAllDisconnectedTimer = (matchId) => {
    const timer = allDisconnectedTimers.get(matchId);
    if (timer) {
      clearTimeout(timer);
      allDisconnectedTimers.delete(matchId);
    }
  };
  const markUserLeftMatch = (userId, matchId) => {
    if (!userId || !matchId) return;
    let set = leftMatchesByUser.get(userId);
    if (!set) {
      set = new Set();
      leftMatchesByUser.set(userId, set);
    }
    set.add(matchId);
  };
  // matchId -> Timeout
  const turnTimersByMatch = new Map();
  // matchId -> match-time-limit Timeout (Quick mode)
  const matchTimersByMatch = new Map();
  // matchId -> settled record (idempotency guard: settlementKey = matchId)
  const settledRecords = new Map();

  const clearTurnTimer = (matchId) => {
    const t = turnTimersByMatch.get(matchId);
    if (t) {
      clearTimeout(t);
      turnTimersByMatch.delete(matchId);
    }
  };

  const clearMatchTimer = (matchId) => {
    const t = matchTimersByMatch.get(matchId);
    if (t) {
      clearTimeout(t);
      matchTimersByMatch.delete(matchId);
    }
  };

  const persistMatchSnapshot = (match) => {
    if (!matchStore?.saveMatch) return;
    Promise.resolve(matchStore.saveMatch(serializeMatchRecord(match))).catch(
      () => {
        // Non-fatal fallback when DB is unavailable
      },
    );
  };

  const appendEvent = (match, type, userId, turnId, actionId, payload) => {
    const entry = {
      matchId: match.matchId,
      seq: match.seq,
      type,
      userId: userId || null,
      turnId: turnId || null,
      actionId: actionId || null,
      payload: payload || {},
      ts: Date.now(),
    };
    match.events.push(entry);
    if (typeof persistEvent === 'function') {
      Promise.resolve(persistEvent(entry)).catch(() => {
        // Non-fatal in-memory fallback when DB is not connected
      });
    }
    return entry;
  };

  const getCurrentTurnPlayer = (match) => {
    const currentColor = match.state.activeColors[match.state.turnIdx];
    return match.players.find((p) => p.color === currentColor) || null;
  };

  const buildRankingPayload = (match) => {
    const orderedColors = getRanking(
      match.state.winners,
      match.state.activeColors,
    );
    return orderedColors.map((color, idx) => {
      const p = match.players.find((m) => m.color === color);
      return {
        rank: idx + 1,
        color,
        userId: p?.userId || null,
        displayName: p?.displayName || color.toUpperCase(),
        playerId: p?.playerId || null,
      };
    });
  };

  const buildQuickTimeoutRanking = (match) => {
    const orderedColors = rankByQuickProgress(
      match.state,
      match.state.activeColors,
    );
    return orderedColors.map((color, idx) => {
      const p = match.players.find((m) => m.color === color);
      return {
        rank: idx + 1,
        color,
        userId: p?.userId || null,
        displayName: p?.displayName || color.toUpperCase(),
        playerId: p?.playerId || null,
      };
    });
  };

  const finalizeMatch = (match, reason, rankingOverride = null) => {
    if (match.settled || settledRecords.has(match.matchId)) {
      return settledRecords.get(match.matchId) || null;
    }

    clearTurnTimer(match.matchId);
    clearMatchTimer(match.matchId);
    match.settled = true;
    match.settledAt = new Date();
    match.endedReason = reason;
    match.status = reason === 'abandoned' ? 'abandoned' : 'finished';
    match.state.phase = 'over';
    match.state.dice = null;
    match.state.validMoves = [];
    match.seq += 1;
    match.ranking =
      rankingOverride !== null
        ? rankingOverride
        : reason === 'abandoned'
          ? []
          : buildRankingPayload(match);

    const hasRolledOnce = match.events.some((e) => e.type === 'roll');
    const isPreRollRefund =
      reason === 'abandoned' &&
      !hasRolledOnce &&
      (match.entryFee || 0) > 0 &&
      match.kind !== 'private';

    let rewardsPayload = [];
    if (isPreRollRefund) {
      rewardsPayload = match.players.map((p) => ({
        userId: p.userId,
        rank: 0,
        color: p.color,
        coins: match.entryFee,
        refunded: true,
      }));
    } else if (
      match.tier &&
      match.tier !== 'free' &&
      match.kind !== 'private' &&
      reason !== 'abandoned'
    ) {
      const calc = computeTierPrizes(
        match.tier,
        match.players.length,
        match.ranking,
      );
      match.prizePool = calc.prizePool;
      match.platformFee = calc.platformFee;
      rewardsPayload = calc.payouts;
    }

    match.rewards = rewardsPayload;
    const xpPayload = computeXpPreview
      ? computeXpPreview(match, match.ranking, reason)
      : [];

    const record = {
      settlementKey: match.matchId,
      matchId: match.matchId,
      status: match.status,
      reason,
      ranking: match.ranking,
      rewards: rewardsPayload,
      xp: xpPayload,
      settledAt: match.settledAt,
    };
    settledRecords.set(match.matchId, record);

    appendEvent(match, 'finish', null, match.turnId, null, {
      ranking: match.ranking,
      rewards: rewardsPayload,
      reason,
      settlementKey: match.matchId,
    });
    persistMatchSnapshot(match);

    if (
      (match.entryFee || 0) > 0 &&
      match.kind !== 'private' &&
      (reason !== 'abandoned' || !hasRolledOnce)
    ) {
      void settleMatchEconomy({
        match,
        ranking: match.ranking,
        reason,
        hasRolledOnce,
      }).catch(() => {});
    }

    if (typeof onMatchSettled === 'function') {
      void Promise.resolve(
        onMatchSettled(match, match.ranking, reason, hasRolledOnce),
      ).catch(() => {});
    }

    emitToMatch(match.matchId, 'match:finished', {
      matchId: match.matchId,
      seq: match.seq,
      reason,
      ranking: match.ranking,
      rewards: rewardsPayload,
      xp: xpPayload,
    });

    for (const p of match.players) {
      markUserLeftMatch(p.userId, match.matchId);
      if (activeMatchByUser.get(p.userId) === match.matchId) {
        activeMatchByUser.delete(p.userId);
      }
    }
    clearAllDisconnectedTimer(match.matchId);
    onMatchEnded(match.matchId, match.roomCode);
    return record;
  };

  const nextTurnToken = (match, customWindowMs = turnWindowMs) => {
    match.turnCounter += 1;
    match.turnId = `turn-${match.turnCounter}`;
    match.turnDeadline = Date.now() + customWindowMs;
    return match.turnId;
  };

  const executeRollInternal = (match, userId, turnId, actionId, isAuto) => {
    const value = rollDice();
    if (!Number.isInteger(value) || value < 1 || value > 6) {
      return {
        ok: false,
        code: 'SERVER_ERROR',
        message: 'Invalid server dice generation.',
      };
    }

    const prevTurnIdx = match.state.turnIdx;
    const prevColor = match.state.activeColors[prevTurnIdx];
    const nextState = applyMatchRoll(match.state, value);
    match.state = nextState;
    match.seq += 1;

    const threeSixesForfeit =
      nextState.phase === 'roll' &&
      value === 6 &&
      nextState.turnIdx !== prevTurnIdx;

    const nextTurnId = nextTurnToken(match);
    const legalMoves =
      nextState.phase === 'move' ? [...nextState.validMoves] : [];

    appendEvent(match, 'roll', userId, turnId, actionId, {
      color: prevColor,
      value,
      legalMoves,
      threeSixesForfeit,
      nextTurnIdx: nextState.turnIdx,
      auto: Boolean(isAuto),
    });

    const rolledEvent = {
      matchId: match.matchId,
      seq: match.seq,
      userId,
      color: prevColor,
      value,
      legalMoves,
      turnId: nextTurnId,
      turnDeadline: match.turnDeadline,
      threeSixesForfeit,
      auto: Boolean(isAuto),
      state: serializeMatchState(match),
    };
    emitToMatch(match.matchId, 'match:diceRolled', rolledEvent);

    if (nextState.phase === 'roll') {
      const nextPlayer = getCurrentTurnPlayer(match);
      emitToMatch(match.matchId, 'match:turnChanged', {
        matchId: match.matchId,
        seq: match.seq,
        userId: nextPlayer?.userId || null,
        color: nextState.activeColors[nextState.turnIdx],
        turnId: match.turnId,
        turnDeadline: match.turnDeadline,
      });
    }

    persistMatchSnapshot(match);
    scheduleTurnTimer(match);

    return {
      ok: true,
      matchId: match.matchId,
      seq: match.seq,
      value,
      legalMoves,
      turnId: match.turnId,
      turnDeadline: match.turnDeadline,
      state: serializeMatchState(match),
    };
  };

  const executeMoveInternal = (
    match,
    userId,
    turnId,
    tokenIndex,
    actionId,
    isAuto,
  ) => {
    const currentColor = match.state.activeColors[match.state.turnIdx];
    const from = match.state.tokens[currentColor][tokenIndex];
    const dice = match.state.dice;
    const steps = getMoveSteps(from, dice);
    const to = steps[steps.length - 1];

    const previewCapture = resolveCapture(
      {
        ...match.state.tokens,
        [currentColor]: match.state.tokens[currentColor].map((p, i) =>
          i === tokenIndex ? to : p,
        ),
      },
      currentColor,
      to,
      match.state.activeColors,
    );

    const prevTurnIdx = match.state.turnIdx;
    const nextState = applyMatchMove(match.state, tokenIndex);
    match.state = nextState;
    match.seq += 1;

    const extraTurn =
      nextState.phase === 'roll' && nextState.turnIdx === prevTurnIdx;

    const nextTurnId = nextTurnToken(match);

    appendEvent(match, 'move', userId, turnId, actionId, {
      color: currentColor,
      tokenIndex,
      from,
      to,
      steps,
      captured: previewCapture.capturedTokens,
      extraTurn,
      auto: Boolean(isAuto),
    });

    const stateSnapshot = serializeMatchState(match);
    const movedEvent = {
      matchId: match.matchId,
      seq: match.seq,
      userId,
      color: currentColor,
      tokenIndex,
      from,
      to,
      steps,
      captured: previewCapture.capturedTokens,
      extraTurn,
      auto: Boolean(isAuto),
      turnId: nextTurnId,
      turnDeadline: match.turnDeadline,
      state: stateSnapshot,
    };
    emitToMatch(match.matchId, 'match:tokenMoved', movedEvent);

    if (nextState.phase === 'over') {
      finalizeMatch(match, 'completed');
    } else {
      const nextPlayer = getCurrentTurnPlayer(match);
      match.seq += 1;
      emitToMatch(match.matchId, 'match:turnChanged', {
        matchId: match.matchId,
        seq: match.seq,
        userId: nextPlayer?.userId || null,
        color: nextState.activeColors[nextState.turnIdx],
        turnId: match.turnId,
        turnDeadline: match.turnDeadline,
      });
      persistMatchSnapshot(match);
      scheduleTurnTimer(match);
    }

    return {
      ok: true,
      matchId: match.matchId,
      seq: match.seq,
      turnId: match.turnId,
      turnDeadline: match.turnDeadline,
      state: stateSnapshot,
      ranking: match.ranking,
    };
  };

  function handleTurnTimeout(matchId, expectedTurnId) {
    const match = matchesById.get(matchId);
    if (
      !match ||
      match.settled ||
      match.state.phase === 'over' ||
      match.turnId !== expectedTurnId ||
      match.timeoutLock
    ) {
      return;
    }

    match.timeoutLock = true;
    try {
      const turnPlayer = getCurrentTurnPlayer(match);
      if (!turnPlayer) return;

      turnPlayer.consecutiveTimeouts =
        (turnPlayer.consecutiveTimeouts || 0) + 1;

      if (
        !turnPlayer.autoplay &&
        turnPlayer.consecutiveTimeouts >= maxConsecutiveTimeouts
      ) {
        turnPlayer.autoplay = true;
        match.seq += 1;
        emitToMatch(match.matchId, 'match:playerStatus', {
          matchId: match.matchId,
          seq: match.seq,
          userId: turnPlayer.userId,
          status: 'autoplay',
        });
      }

      // If every remaining active player is both disconnected and on AFK autoplay, abandon match cleanly
      const activePlayers = match.players.filter(
        (p) => !p.left && !match.state.winners.includes(p.color),
      );
      if (
        activePlayers.length > 0 &&
        activePlayers.every((p) => p.autoplay && !p.connected)
      ) {
        finalizeMatch(match, 'abandoned', []);
        return;
      }

      if (match.state.phase === 'roll') {
        const rollOutcome = executeRollInternal(
          match,
          turnPlayer.userId,
          expectedTurnId,
          `auto-roll-${expectedTurnId}`,
          true,
        );
        if (
          rollOutcome.ok &&
          match.state.phase === 'move' &&
          match.state.validMoves.length > 0
        ) {
          const autoToken = pickSafeAutoToken(match);
          if (autoToken !== null) {
            executeMoveInternal(
              match,
              turnPlayer.userId,
              match.turnId,
              autoToken,
              `auto-move-${match.turnId}`,
              true,
            );
          }
        }
      } else if (match.state.phase === 'move') {
        const autoToken = pickSafeAutoToken(match);
        if (autoToken !== null) {
          executeMoveInternal(
            match,
            turnPlayer.userId,
            expectedTurnId,
            autoToken,
            `auto-move-${expectedTurnId}`,
            true,
          );
        }
      }
    } finally {
      match.timeoutLock = false;
    }
  }

  function scheduleTurnTimer(match, delayOverrideMs) {
    clearTurnTimer(match.matchId);
    if (
      turnWindowMs <= 0 ||
      match.settled ||
      match.state.phase === 'over'
    ) {
      return;
    }

    const expectedTurnId = match.turnId;
    const delay =
      delayOverrideMs ?? Math.max(20, match.turnDeadline - Date.now());
    const timer = setTimeout(() => {
      turnTimersByMatch.delete(match.matchId);
      handleTurnTimeout(match.matchId, expectedTurnId);
    }, delay);
    turnTimersByMatch.set(match.matchId, timer);
  }

  function scheduleMatchTimer(match) {
    clearMatchTimer(match.matchId);
    if (!match.matchDeadline || match.settled || match.state.phase === 'over') {
      return;
    }
    const delay = match.matchDeadline - Date.now();
    if (delay <= 0) {
      finalizeMatch(match, 'time_limit', buildQuickTimeoutRanking(match));
      return;
    }
    const timer = setTimeout(() => {
      matchTimersByMatch.delete(match.matchId);
      const live = matchesById.get(match.matchId);
      if (!live || live.settled || live.state.phase === 'over') return;
      finalizeMatch(live, 'time_limit', buildQuickTimeoutRanking(live));
    }, delay);
    matchTimersByMatch.set(match.matchId, timer);
  }

  const createMatch = (room) => {
    const matchId = room.matchId;
    if (!matchId || matchesById.has(matchId)) {
      return matchesById.get(matchId) || null;
    }

    const ruleset = getRuleset(room.rulesetId) || getRuleset('classic@1');
    const normRulesetId = normalizeRulesetId(ruleset.id);
    const roomColors = room.players.map((p) => p.color);
    const activeColors = ORDER.filter((c) => roomColors.includes(c));
    const players = room.players.map((p) => ({
      userId: p.userId,
      username: p.username,
      displayName: p.displayName || p.username,
      playerId: p.playerId || null,
      avatar: p.avatar || 'default',
      profileImageUrl: p.profileImageUrl || null,
      ...(typeof p.level === 'number' ? { level: p.level } : {}),
      ...(typeof p.coins === 'number' ? { coins: p.coins } : {}),
      seat: p.seat,
      color: p.color,
      connected: p.connected !== false,
      left: false,
      consecutiveTimeouts: 0,
      autoplay: false,
    }));

    const tierCfg = getTierConfigSync(room.tier || 'free');
    const timeLimitMs = ruleset.timeLimitSeconds
      ? options.quickMatchTimeLimitMs ?? ruleset.timeLimitSeconds * 1000
      : null;
    const match = {
      matchId,
      roomCode: room.code,
      kind: room.kind || 'quick_match',
      tier: room.tier || 'free',
      entryFee: room.kind === 'private' ? 0 : tierCfg.entryFee || 0,
      prizePool: 0,
      platformFee: 0,
      rulesetId: room.rulesetId || 'classic@1',
      status: 'active',
      players,
      state: {
        activeColors,
        tokens: initTokens(ruleset.tokensPerPlayer),
        turnIdx: 0,
        phase: 'roll',
        dice: null,
        validMoves: [],
        sixes: 0,
        winners: [],
        ...(normRulesetId !== 'classic@1'
          ? {
              rulesetId: normRulesetId,
              homeLaneUnlocked: {
                red: !ruleset.requireCaptureToEnterHomeLane,
                green: !ruleset.requireCaptureToEnterHomeLane,
                yellow: !ruleset.requireCaptureToEnterHomeLane,
                blue: !ruleset.requireCaptureToEnterHomeLane,
              },
              capturesByColor: { red: 0, green: 0, yellow: 0, blue: 0 },
            }
          : {}),
      },
      seq: 1,
      turnCounter: 1,
      turnId: 'turn-1',
      turnDeadline: Date.now() + turnWindowMs,
      matchDeadline: timeLimitMs ? Date.now() + timeLimitMs : null,
      events: [],
      actionOutcomes: new Map(),
      ranking: null,
      settled: false,
      settledAt: null,
      endedReason: null,
      timeoutLock: false,
    };

    matchesById.set(matchId, match);
    appendEvent(match, 'start', null, match.turnId, null, {
      rulesetId: match.rulesetId,
      activeColors,
      players: players.map((p) => ({
        userId: p.userId,
        color: p.color,
        seat: p.seat,
      })),
    });
    persistMatchSnapshot(match);

    const stateSnapshot = serializeMatchState(match);
    for (const p of players) {
      activeMatchByUser.set(p.userId, matchId);
      joinMatchChannel(p.userId, matchId);
      emitToUser(p.userId, 'match:start', {
        matchId,
        seat: p.seat,
        color: p.color,
        players: players.map((m) => ({
          userId: m.userId,
          displayName: m.displayName,
          playerId: m.playerId,
          avatar: m.avatar || 'default',
          profileImageUrl: m.profileImageUrl || null,
          ...(typeof m.level === 'number' ? { level: m.level } : {}),
          ...(typeof m.coins === 'number' ? { coins: m.coins } : {}),
          seat: m.seat,
          color: m.color,
          connected: m.connected,
        })),
        rulesetId: match.rulesetId,
        state: stateSnapshot,
        seq: match.seq,
        turnId: match.turnId,
        turnDeadline: match.turnDeadline,
      });
    }

    scheduleTurnTimer(match);
    scheduleMatchTimer(match);
    return match;
  };

  const restoreActiveMatches = async () => {
    if (!matchStore?.loadActiveMatches) return 0;
    const docs = await matchStore.loadActiveMatches();
    let restoredCount = 0;
    for (const doc of docs) {
      if (!doc || doc.status !== 'active' || matchesById.has(doc.matchId)) {
        continue;
      }
      const match = {
        matchId: doc.matchId,
        roomCode: doc.roomCode,
        rulesetId: doc.rulesetId || 'classic@1',
        status: 'active',
        players: (doc.players || []).map((p) => ({ ...p })),
        state: doc.state,
        seq: doc.seq || 1,
        turnCounter: doc.turnCounter || 1,
        turnId: doc.turnId || 'turn-1',
        turnDeadline: doc.turnDeadline || Date.now() + turnWindowMs,
        matchDeadline: doc.matchDeadline || null,
        events: [],
        actionOutcomes: new Map(),
        ranking: null,
        settled: false,
        settledAt: null,
        endedReason: null,
        timeoutLock: false,
      };
      matchesById.set(match.matchId, match);
      for (const p of match.players) {
        if (!p.left) {
          activeMatchByUser.set(p.userId, match.matchId);
        }
      }
      scheduleTurnTimer(match);
      scheduleMatchTimer(match);
      restoredCount += 1;
    }
    return restoredCount;
  };

  const validateMemberAndTurn = (match, userId, turnId, expectedPhase) => {
    const member = match.players.find((p) => p.userId === userId && !p.left);
    if (!member) {
      return {
        ok: false,
        code: 'NOT_IN_MATCH',
        message: 'You are not an active participant in this match.',
      };
    }

    if (match.state.phase === 'over' || match.settled) {
      return {
        ok: false,
        code: 'INVALID_PAYLOAD',
        message: 'This match has already finished.',
      };
    }

    const turnPlayer = getCurrentTurnPlayer(match);
    if (!turnPlayer || turnPlayer.userId !== userId) {
      return {
        ok: false,
        code: 'NOT_YOUR_TURN',
        message: 'It is not your turn.',
      };
    }

    if (match.state.phase !== expectedPhase) {
      return {
        ok: false,
        code: 'NOT_YOUR_TURN',
        message:
          expectedPhase === 'roll'
            ? 'Move a token before rolling again.'
            : 'Roll the dice before moving a token.',
      };
    }

    if (turnId !== match.turnId) {
      return {
        ok: false,
        code: 'STALE_TURN',
        message: 'Turn reference is stale. Resyncing state.',
      };
    }

    return { ok: true, member };
  };

  const handleRoll = (user, payload) => {
    const { userId } = user;
    const match = matchesById.get(payload.matchId);
    if (!match) {
      return {
        ok: false,
        code: 'NOT_IN_MATCH',
        message: 'Match not found.',
      };
    }

    if (payload.actionId && match.actionOutcomes.has(payload.actionId)) {
      return match.actionOutcomes.get(payload.actionId);
    }

    const check = validateMemberAndTurn(match, userId, payload.turnId, 'roll');
    if (!check.ok) {
      return check;
    }

    clearTurnTimer(match.matchId);
    check.member.consecutiveTimeouts = 0;
    if (check.member.autoplay) {
      check.member.autoplay = false;
      match.seq += 1;
      emitToMatch(match.matchId, 'match:playerStatus', {
        matchId: match.matchId,
        seq: match.seq,
        userId,
        status: 'online',
      });
    }

    const outcome = executeRollInternal(
      match,
      userId,
      payload.turnId,
      payload.actionId,
      false,
    );
    if (outcome.ok && payload.actionId) {
      match.actionOutcomes.set(payload.actionId, outcome);
    }
    return outcome;
  };

  const handleMove = (user, payload) => {
    const { userId } = user;
    const match = matchesById.get(payload.matchId);
    if (!match) {
      return {
        ok: false,
        code: 'NOT_IN_MATCH',
        message: 'Match not found.',
      };
    }

    if (payload.actionId && match.actionOutcomes.has(payload.actionId)) {
      return match.actionOutcomes.get(payload.actionId);
    }

    const check = validateMemberAndTurn(match, userId, payload.turnId, 'move');
    if (!check.ok) {
      return check;
    }

    const { tokenIndex } = payload;
    if (!match.state.validMoves.includes(tokenIndex)) {
      return {
        ok: false,
        code: 'ILLEGAL_MOVE',
        message: 'Selected token cannot legally move.',
      };
    }

    clearTurnTimer(match.matchId);
    check.member.consecutiveTimeouts = 0;
    if (check.member.autoplay) {
      check.member.autoplay = false;
      match.seq += 1;
      emitToMatch(match.matchId, 'match:playerStatus', {
        matchId: match.matchId,
        seq: match.seq,
        userId,
        status: 'online',
      });
    }

    const outcome = executeMoveInternal(
      match,
      userId,
      payload.turnId,
      tokenIndex,
      payload.actionId,
      false,
    );
    if (outcome.ok && payload.actionId) {
      match.actionOutcomes.set(payload.actionId, outcome);
    }
    return outcome;
  };

  const handleResync = (user, payload) => {
    const match = matchesById.get(payload.matchId);
    if (!match) {
      return {
        ok: false,
        code: 'NOT_IN_MATCH',
        message: 'Match not found.',
      };
    }

    const member = match.players.find((p) => p.userId === user.userId);
    if (!member) {
      return {
        ok: false,
        code: 'NOT_IN_MATCH',
        message: 'You are not a member of this match.',
      };
    }

    const lastSeq = Number.isInteger(payload.lastSeq) ? payload.lastSeq : 0;
    const eventsAfter = match.events.filter((e) => e.seq > lastSeq);

    const snapshot = {
      matchId: match.matchId,
      seq: match.seq,
      turnId: match.turnId,
      turnDeadline: match.turnDeadline,
      state: serializeMatchState(match),
      players: match.players.map((p) => ({
        userId: p.userId,
        displayName: p.displayName,
        playerId: p.playerId,
        avatar: p.avatar || 'default',
        profileImageUrl: p.profileImageUrl || null,
        ...(typeof p.level === 'number' ? { level: p.level } : {}),
        ...(typeof p.coins === 'number' ? { coins: p.coins } : {}),
        seat: p.seat,
        color: p.color,
        connected: p.connected,
        left: p.left,
      })),
      ranking: match.ranking,
      eventsAfter,
    };

    emitToUser(user.userId, 'match:state', snapshot);
    return { ok: true, ...snapshot };
  };

  const handleLeave = (user, payload) => {
    const { userId } = user;
    markUserLeftMatch(userId, payload.matchId);
    const match = matchesById.get(payload.matchId);
    if (!match) {
      if (activeMatchByUser.get(userId) === payload.matchId) {
        activeMatchByUser.delete(userId);
      }
      return {
        ok: false,
        code: 'NOT_IN_MATCH',
        message: 'Match not found.',
      };
    }

    const member = (match.players || []).find((p) => p.userId === userId);
    if (!member) {
      if (activeMatchByUser.get(userId) === match.matchId) {
        activeMatchByUser.delete(userId);
      }
      return {
        ok: false,
        code: 'NOT_IN_MATCH',
        message: 'You are not a member of this match.',
      };
    }

    member.left = true;
    member.connected = false;
    if (activeMatchByUser.get(userId) === match.matchId) {
      activeMatchByUser.delete(userId);
    }
    leaveMatchChannel(userId, match.matchId);

    // Defensive recovery if stored match state is corrupt
    if (
      !match.state ||
      !Array.isArray(match.state.activeColors) ||
      !Array.isArray(match.state.winners)
    ) {
      finalizeMatch(match, 'abandoned', []);
      return { ok: true, matchId: match.matchId, recoveredFromCorruptState: true };
    }

    match.seq += 1;
    appendEvent(match, 'forfeit', userId, match.turnId, payload.actionId, {
      color: member.color,
    });
    persistMatchSnapshot(match);
    emitToMatch(match.matchId, 'match:playerStatus', {
      matchId: match.matchId,
      seq: match.seq,
      userId,
      status: 'left',
    });

    if (match.state.phase !== 'over' && !match.settled) {
      const remaining = match.players.filter(
        (p) => !p.left && !match.state.winners.includes(p.color),
      );
      if (remaining.length <= 1) {
        if (
          remaining.length === 1 &&
          !match.state.winners.includes(remaining[0].color)
        ) {
          match.state.winners.push(remaining[0].color);
        }
        finalizeMatch(match, 'forfeit');
      } else {
        const turnPlayer = getCurrentTurnPlayer(match);
        if (turnPlayer?.userId === userId) {
          const n = match.state.activeColors.length;
          let idx = match.state.turnIdx;
          for (let k = 0; k < n; k += 1) {
            idx = (idx + 1) % n;
            const c = match.state.activeColors[idx];
            const p = match.players.find((m) => m.color === c);
            if (p && !p.left && !match.state.winners.includes(c)) {
              break;
            }
          }
          match.state.turnIdx = idx;
          match.state.phase = 'roll';
          match.state.dice = null;
          match.state.validMoves = [];
          match.state.sixes = 0;
          nextTurnToken(match);
          const nextPlayer = getCurrentTurnPlayer(match);
          match.seq += 1;
          emitToMatch(match.matchId, 'match:turnChanged', {
            matchId: match.matchId,
            seq: match.seq,
            userId: nextPlayer?.userId || null,
            color: match.state.activeColors[match.state.turnIdx],
            turnId: match.turnId,
            turnDeadline: match.turnDeadline,
          });
          persistMatchSnapshot(match);
          scheduleTurnTimer(match);
        }
      }
    }

    return { ok: true, matchId: match.matchId };
  };

  const handleReconnect = (userId) => {
    const matchId = activeMatchByUser.get(userId);
    if (!matchId) return null;
    const match = matchesById.get(matchId);
    if (!match || match.settled || match.state?.phase === 'over') {
      activeMatchByUser.delete(userId);
      leaveMatchChannel(userId, matchId);
      return null;
    }

    const member = match.players.find((p) => p.userId === userId);
    if (!member || member.left) {
      activeMatchByUser.delete(userId);
      leaveMatchChannel(userId, matchId);
      return null;
    }

    clearAllDisconnectedTimer(matchId);
    joinMatchChannel(userId, matchId);
    member.connected = true;
    member.consecutiveTimeouts = 0;
    member.autoplay = false;
    match.seq += 1;
    emitToMatch(matchId, 'match:playerStatus', {
      matchId,
      seq: match.seq,
      userId,
      status: 'online',
    });

    return {
      matchId: match.matchId,
      seq: match.seq,
      turnId: match.turnId,
      turnDeadline: match.turnDeadline,
      state: serializeMatchState(match),
      players: match.players.map((p) => ({
        userId: p.userId,
        displayName: p.displayName,
        playerId: p.playerId,
        avatar: p.avatar || 'default',
        profileImageUrl: p.profileImageUrl || null,
        ...(typeof p.level === 'number' ? { level: p.level } : {}),
        ...(typeof p.coins === 'number' ? { coins: p.coins } : {}),
        seat: p.seat,
        color: p.color,
        connected: p.connected,
        left: p.left,
      })),
      ranking: match.ranking,
    };
  };

  const handleDisconnect = (userId) => {
    const matchId = activeMatchByUser.get(userId);
    if (!matchId) return;
    const match = matchesById.get(matchId);
    if (!match || match.state.phase === 'over' || match.settled) {
      activeMatchByUser.delete(userId);
      return;
    }
    const member = match.players.find((p) => p.userId === userId);
    if (!member || member.left) {
      activeMatchByUser.delete(userId);
      return;
    }

    member.connected = false;
    match.seq += 1;
    emitToMatch(matchId, 'match:playerStatus', {
      matchId,
      seq: match.seq,
      userId,
      status: 'reconnecting',
    });
    persistMatchSnapshot(match);

    const activePlayers = match.players.filter(
      (p) => !p.left && !match.state.winners.includes(p.color),
    );
    if (activePlayers.length > 0 && activePlayers.every((p) => !p.connected)) {
      clearAllDisconnectedTimer(matchId);
      const timer = setTimeout(() => {
        allDisconnectedTimers.delete(matchId);
        const current = matchesById.get(matchId);
        if (!current || current.settled || current.state?.phase === 'over') {
          return;
        }
        const remaining = current.players.filter(
          (p) => !p.left && !current.state.winners.includes(p.color),
        );
        if (remaining.length > 0 && remaining.every((p) => !p.connected)) {
          finalizeMatch(current, 'abandoned', []);
        }
      }, abandonGraceMs);
      allDisconnectedTimers.set(matchId, timer);
    }
  };

  return {
    createMatch,
    restoreActiveMatches,
    handleRoll,
    handleMove,
    handleResync,
    handleLeave,
    handleReconnect,
    handleDisconnect,
    finalizeMatch,
    getMatch: (matchId) => matchesById.get(matchId) || null,
    getMatchEvents: (matchId) =>
      [...(matchesById.get(matchId)?.events || [])],
    getSettledRecord: (matchId) => settledRecords.get(matchId) || null,
    getUserMatchId: (userId) => activeMatchByUser.get(userId) || null,
    hasUserLeftMatch: (userId, matchId) => {
      if (leftMatchesByUser.get(userId)?.has(matchId)) return true;
      const m = matchesById.get(matchId);
      if (!m) return false;
      const me = m.players?.find((p) => p.userId === userId);
      return Boolean(m.settled || m.state?.phase === 'over' || !me || me.left);
    },
    getActiveMatchForUser: (userId) => {
      const mid = activeMatchByUser.get(userId);
      if (!mid) return null;
      const m = matchesById.get(mid);
      const me = m?.players?.find((p) => p.userId === userId);
      if (!m || m.settled || m.state?.phase === 'over' || !me || me.left) {
        activeMatchByUser.delete(userId);
        return null;
      }
      return {
        matchId: m.matchId,
        rulesetId: m.rulesetId,
        tier: m.tier || 'free',
        players: m.players.map((p) => ({
          userId: p.userId,
          displayName: p.displayName,
          playerId: p.playerId,
          avatar: p.avatar || 'default',
          seat: p.seat,
          color: p.color,
          connected: p.connected,
          left: p.left,
        })),
        state: serializeMatchState(m),
        seq: m.seq,
        turnId: m.turnId,
        turnDeadline: m.turnDeadline,
        startedAt: m.events?.[0]?.ts || Date.now(),
        canRejoin: true,
        canLeave: true,
      };
    },
    getAllActiveMatches: () =>
      Array.from(matchesById.values()).filter(
        (m) => !m.settled && m.state?.phase !== 'over',
      ),
    repairOrphanLocks: () => {
      let repaired = 0;
      for (const [uid, mid] of activeMatchByUser.entries()) {
        const m = matchesById.get(mid);
        if (!m || m.settled || m.state?.phase === 'over') {
          activeMatchByUser.delete(uid);
          repaired += 1;
        }
      }
      return repaired;
    },
    dispose: () => {
      for (const timer of turnTimersByMatch.values()) {
        clearTimeout(timer);
      }
      turnTimersByMatch.clear();
      for (const timer of matchTimersByMatch.values()) {
        clearTimeout(timer);
      }
      matchTimersByMatch.clear();
      for (const timer of allDisconnectedTimers.values()) {
        clearTimeout(timer);
      }
      allDisconnectedTimers.clear();
      matchesById.clear();
      activeMatchByUser.clear();
    },
  };
}
