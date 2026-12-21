import crypto from 'node:crypto';

export const ORDER = ['red', 'green', 'yellow', 'blue'];

export const OPPOSITE = {
  red: 'yellow',
  yellow: 'red',
  green: 'blue',
  blue: 'green',
};

// index in 52-cell outer loop where each color enters the board
export const OFFSET = {
  green: 0,
  yellow: 13,
  blue: 26,
  red: 39,
};

export const SAFE_IDX = new Set([0, 8, 13, 21, 26, 34, 39, 47]);

export function rollFairDice() {
  return crypto.randomInt(1, 7);
}

export function initTokens() {
  return {
    red: [0, 0, 0, 0],
    green: [0, 0, 0, 0],
    yellow: [0, 0, 0, 0],
    blue: [0, 0, 0, 0],
  };
}

export function trackIndex(color, p) {
  return (OFFSET[color] + p - 1) % 52;
}

export function isSafeAt(color, p) {
  return p >= 1 && p <= 51 && SAFE_IDX.has(trackIndex(color, p));
}

export function getValid(color, d, toks) {
  const out = [];
  toks[color].forEach((p, i) => {
    if (p === 0 ? d === 6 : p + d <= 57) {
      out.push(i);
    }
  });
  return out;
}

export function getActiveColors(players, humanColor) {
  const n = Math.max(2, Math.min(players, 4));
  if (n === 2) {
    return ORDER.filter((c) => c === humanColor || c === OPPOSITE[humanColor]);
  }
  const h = ORDER.indexOf(humanColor);
  const picked = [0, 1, 2, 3].map((k) => ORDER[(h + k) % 4]).slice(0, n);
  return ORDER.filter((c) => picked.includes(c));
}

export function resolveCapture(toks, color, np, activeColors) {
  let captured = false;
  const capturedTokens = [];
  if (np < 1 || np > 51 || isSafeAt(color, np)) {
    return { tokens: toks, captured, capturedTokens };
  }
  const idx = trackIndex(color, np);
  const after = { ...toks };
  for (const o of activeColors) {
    if (o === color) continue;
    after[o] = toks[o].map((q, tokenIdx) => {
      if (q >= 1 && q <= 51 && trackIndex(o, q) === idx) {
        captured = true;
        capturedTokens.push({ color: o, tokenIndex: tokenIdx });
        return 0;
      }
      return q;
    });
  }
  return { tokens: captured ? after : toks, captured, capturedTokens };
}

export function hasExtraTurn(finished, dice, captured, reachedHome) {
  return !finished && (dice === 6 || captured || reachedHome);
}

export function getMoveSteps(cur, dice) {
  if (cur === 0) {
    return dice === 6 ? [1] : [];
  }
  if (dice <= 0 || cur + dice > 57) {
    return [];
  }
  return Array.from({ length: dice }, (_, idx) => cur + idx + 1);
}

export function getRanking(winners, activeColors) {
  return [...winners, ...activeColors.filter((c) => !winners.includes(c))];
}

export function isGameOver(winners, playerCount) {
  return winners.length >= Math.max(1, playerCount - 1);
}

export function recordFinishedPlayer(winners, color) {
  return winners.includes(color) ? winners : [...winners, color];
}

export function getNextTurnIndex(turnIdx, activeColors, done) {
  const n = activeColors.length;
  let idx = turnIdx;
  for (let k = 0; k < n; k += 1) {
    idx = (idx + 1) % n;
    if (!done.includes(activeColors[idx])) break;
  }
  return idx;
}

export function createMatchState(players, humanColor = 'red') {
  const activeColors = getActiveColors(players, humanColor);
  const startIdx = Math.max(0, activeColors.indexOf(humanColor));
  return {
    activeColors,
    tokens: initTokens(),
    turnIdx: startIdx,
    phase: 'roll',
    dice: null,
    validMoves: [],
    sixes: 0,
    winners: [],
  };
}

export function applyMatchRoll(state, dice) {
  if (
    state.phase !== 'roll' ||
    !Number.isInteger(dice) ||
    dice < 1 ||
    dice > 6
  ) {
    return state;
  }

  const currentColor = state.activeColors[state.turnIdx];
  if (!currentColor || state.winners.includes(currentColor)) {
    return state;
  }

  const streak = dice === 6 ? state.sixes + 1 : 0;
  if (streak >= 3) {
    return {
      ...state,
      turnIdx: getNextTurnIndex(
        state.turnIdx,
        state.activeColors,
        state.winners,
      ),
      phase: 'roll',
      dice: null,
      validMoves: [],
      sixes: 0,
    };
  }

  const validMoves = getValid(currentColor, dice, state.tokens);
  if (validMoves.length === 0) {
    return {
      ...state,
      turnIdx: getNextTurnIndex(
        state.turnIdx,
        state.activeColors,
        state.winners,
      ),
      phase: 'roll',
      dice: null,
      validMoves: [],
      sixes: 0,
    };
  }

  return {
    ...state,
    phase: 'move',
    dice,
    validMoves,
    sixes: streak,
  };
}

export function applyMatchMove(state, tokenIndex) {
  if (state.phase !== 'move' || state.dice == null) {
    return state;
  }

  const currentColor = state.activeColors[state.turnIdx];
  if (
    !currentColor ||
    state.winners.includes(currentColor) ||
    !state.validMoves.includes(tokenIndex)
  ) {
    return state;
  }

  const cur = state.tokens[currentColor][tokenIndex];
  const steps = getMoveSteps(cur, state.dice);
  if (steps.length === 0) {
    return state;
  }

  const np = steps[steps.length - 1];
  let nextTokens = {
    red: [...state.tokens.red],
    green: [...state.tokens.green],
    yellow: [...state.tokens.yellow],
    blue: [...state.tokens.blue],
    [currentColor]: state.tokens[currentColor].map((p, k) =>
      k === tokenIndex ? np : p,
    ),
  };

  const captureResult = resolveCapture(
    nextTokens,
    currentColor,
    np,
    state.activeColors,
  );
  nextTokens = captureResult.tokens;

  const finished = nextTokens[currentColor].every((p) => p === 57);
  const nextWinners = finished
    ? recordFinishedPlayer(state.winners, currentColor)
    : state.winners;

  if (isGameOver(nextWinners, state.activeColors.length)) {
    return {
      ...state,
      tokens: nextTokens,
      phase: 'over',
      dice: null,
      validMoves: [],
      winners: nextWinners,
    };
  }

  const extra = hasExtraTurn(
    finished,
    state.dice,
    captureResult.captured,
    np === 57,
  );

  if (extra) {
    return {
      ...state,
      tokens: nextTokens,
      phase: 'roll',
      dice: null,
      validMoves: [],
      winners: nextWinners,
    };
  }

  return {
    ...state,
    tokens: nextTokens,
    turnIdx: getNextTurnIndex(
      state.turnIdx,
      state.activeColors,
      nextWinners,
    ),
    phase: 'roll',
    dice: null,
    validMoves: [],
    sixes: 0,
    winners: nextWinners,
  };
}
