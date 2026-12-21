import crypto from 'node:crypto';
import Progress from '../models/Progress.js';
import Tournament from '../models/Tournament.js';
import TournamentEntry from '../models/TournamentEntry.js';
import {
  commitReservation,
  creditCoins,
  releaseReservation,
  reserveCoins,
} from './walletService.js';

export function isLiveCoinTournamentsEnabled() {
  return process.env.LIVE_COIN_TOURNAMENTS_ENABLED === 'true';
}

function nextPowerOfTwo(n) {
  let p = 1;
  while (p < n) p *= 2;
  return p;
}

export function buildKnockoutRounds(entrants, tournamentId, thirdPlaceMatch = true) {
  const count = entrants.length;
  const bracketSize = nextPowerOfTwo(Math.max(2, count));
  const totalRounds = Math.log2(bracketSize);
  const seeded = [...entrants].sort((a, b) => a.seed - b.seed);

  const slots = [];
  for (let i = 0; i < bracketSize; i += 1) {
    slots.push(seeded[i] || null);
  }

  const rounds = [];
  const r1Matches = [];
  for (let i = 0; i < bracketSize / 2; i += 1) {
    const p1 = slots[i * 2];
    const p2 = slots[i * 2 + 1];
    const isBye = !p1 || !p2;
    const byeWinner = isBye ? (p1?.userId || p2?.userId || null) : null;
    r1Matches.push({
      matchId: `${tournamentId}-r1-m${i}`,
      slotIndex: i,
      p1UserId: p1?.userId || null,
      p2UserId: p2?.userId || null,
      winnerUserId: byeWinner,
      loserUserId: null,
      bye: isBye,
      isThirdPlace: false,
      status: isBye ? 'bye' : 'ready',
      deadlineAt: isBye ? null : new Date(Date.now() + 60_000),
    });
  }

  rounds.push({
    roundNumber: 1,
    label: totalRounds === 1 ? 'Final' : 'Round 1',
    matches: r1Matches,
  });

  for (let r = 2; r <= totalRounds; r += 1) {
    const matchCount = bracketSize / 2 ** r;
    const label =
      r === totalRounds
        ? 'Final'
        : r === totalRounds - 1
          ? 'Semifinals'
          : `Round ${r}`;
    const matches = [];
    for (let i = 0; i < matchCount; i += 1) {
      matches.push({
        matchId: `${tournamentId}-r${r}-m${i}`,
        slotIndex: i,
        p1UserId: null,
        p2UserId: null,
        winnerUserId: null,
        loserUserId: null,
        bye: false,
        isThirdPlace: false,
        status: 'pending',
      });
    }
    if (r === totalRounds && thirdPlaceMatch && totalRounds >= 2) {
      matches.push({
        matchId: `${tournamentId}-r${r}-third`,
        slotIndex: 1,
        p1UserId: null,
        p2UserId: null,
        winnerUserId: null,
        loserUserId: null,
        bye: false,
        isThirdPlace: true,
        status: 'pending',
      });
    }
    rounds.push({ roundNumber: r, label, matches });
  }

  // Propagate any Round 1 BYE winners immediately into Round 2
  if (rounds.length >= 2) {
    for (const m of rounds[0].matches) {
      if (m.status === 'bye' && m.winnerUserId) {
        const nextSlot = Math.floor(m.slotIndex / 2);
        const nextMatch = rounds[1].matches.find(
          (nm) => !nm.isThirdPlace && nm.slotIndex === nextSlot,
        );
        if (nextMatch) {
          if (m.slotIndex % 2 === 0) nextMatch.p1UserId = m.winnerUserId;
          else nextMatch.p2UserId = m.winnerUserId;
          if (nextMatch.p1UserId && nextMatch.p2UserId) {
            nextMatch.status = 'ready';
            nextMatch.deadlineAt = new Date(Date.now() + 60_000);
          }
        }
      }
    }
  }

  return rounds;
}

export async function createTournament(params = {}) {
  const format = params.format || 'SIT_AND_GO';
  if (format === 'TABLE_KNOCKOUT' || format === 'LEAGUE') {
    return {
      ok: false,
      status: 400,
      code: 'FORMAT_DEFERRED',
      message: `${format} format is deferred and not yet enabled.`,
    };
  }
  const entryType = params.entryType === 'coins' ? 'coins' : 'free';
  const entryFee = entryType === 'coins' ? Math.max(1, Math.floor(params.entryFee || 100)) : 0;
  const capacity = Math.max(2, Math.min(64, Math.floor(params.capacity || 4)));
  const minPlayers = Math.max(2, Math.min(capacity, Math.floor(params.minPlayers || 2)));
  const tournamentId =
    params.tournamentId || `trn_${crypto.randomBytes(6).toString('hex')}`;

  const doc = await Tournament.create({
    tournamentId,
    title: String(params.title || 'Ludo Arena Cup').trim(),
    description: String(params.description || 'Knockout tournament').trim(),
    format,
    rulesetId: params.rulesetId || 'classic@1',
    entryType,
    entryFee,
    feePercent: params.feePercent ?? 10,
    promoPoolCoins: Math.max(0, Math.floor(params.promoPoolCoins || 0)),
    capacity,
    minPlayers,
    thirdPlaceMatch: params.thirdPlaceMatch !== false,
    prizeSplit: Array.isArray(params.prizeSplit) && params.prizeSplit.length ? params.prizeSplit : [50, 30, 20],
    xpParticipation: params.xpParticipation ?? 25,
    schedule: {
      registrationOpensAt: params.registrationOpensAt || null,
      startsAt: params.startsAt || null,
      checkInWindowSec: params.checkInWindowSec ?? 300,
      noShowGraceSec: params.noShowGraceSec ?? 60,
    },
    state: params.state || 'DRAFT',
    createdBy: params.createdBy || 'system',
  });

  return { ok: true, tournament: doc.toObject() };
}

export async function openTournamentRegistration(tournamentId) {
  const doc = await Tournament.findOneAndUpdate(
    { tournamentId, state: { $in: ['DRAFT', 'SCHEDULED'] } },
    { $set: { state: 'REGISTRATION_OPEN' } },
    { returnDocument: 'after' },
  ).lean();
  if (!doc) {
    return { ok: false, status: 404, code: 'NOT_FOUND', message: 'Tournament not openable.' };
  }
  return { ok: true, tournament: doc };
}

export async function registerForTournament({
  tournamentId,
  userId,
  displayName,
  playerId = null,
}) {
  const uid = String(userId);
  const existing = await Tournament.findOne({ tournamentId }).lean();
  if (!existing) {
    return { ok: false, status: 404, code: 'NOT_FOUND', message: 'Tournament not found.' };
  }
  if (existing.state !== 'REGISTRATION_OPEN') {
    return {
      ok: false,
      status: 409,
      code: 'REGISTRATION_CLOSED',
      message: 'Tournament registration is not open.',
    };
  }
  if (existing.entryType === 'coins' && !isLiveCoinTournamentsEnabled()) {
    return {
      ok: false,
      status: 403,
      code: 'FEATURE_DISABLED',
      message: 'Coin-entry tournaments are currently disabled.',
    };
  }

  // Idempotent check for already registered user
  const prevEntry = await TournamentEntry.findOne({
    tournamentId,
    userId: uid,
    status: { $in: ['registered', 'checked_in'] },
  }).lean();
  if (prevEntry) {
    return { ok: true, idempotent: true, entry: prevEntry, tournament: existing };
  }

  // Atomic capacity slot claim
  const claimed = await Tournament.findOneAndUpdate(
    {
      tournamentId,
      state: 'REGISTRATION_OPEN',
      registeredCount: { $lt: existing.capacity },
    },
    { $inc: { registeredCount: 1 } },
    { returnDocument: 'after' },
  ).lean();

  if (!claimed) {
    return {
      ok: false,
      status: 409,
      code: 'TOURNAMENT_FULL',
      message: 'Tournament is full or no longer open.',
    };
  }

  const entryKey = `tourney:${tournamentId}:entry:${uid}`;
  if (claimed.entryType === 'coins' && claimed.entryFee > 0) {
    const resResult = await reserveCoins({
      userId: uid,
      amount: claimed.entryFee,
      reservationId: entryKey,
      idempotencyKey: entryKey,
      refType: 'tournament',
      refId: tournamentId,
    });
    if (!resResult.ok) {
      await Tournament.updateOne({ tournamentId }, { $inc: { registeredCount: -1 } });
      return {
        ok: false,
        status: 400,
        code: resResult.code || 'INSUFFICIENT_COINS',
        message: resResult.message || 'Insufficient coins.',
      };
    }
  }

  let entry;
  try {
    entry = await TournamentEntry.findOneAndUpdate(
      { tournamentId, userId: uid },
      {
        $set: {
          displayName: displayName || 'Player',
          playerId,
          status: 'registered',
          seed: claimed.registeredCount,
          entryIdempotencyKey: entryKey,
          entryRefunded: false,
          registeredAt: new Date(),
        },
      },
      { upsert: true, returnDocument: 'after' },
    ).lean();
  } catch (err) {
    await Tournament.updateOne({ tournamentId }, { $inc: { registeredCount: -1 } });
    if (claimed.entryType === 'coins' && claimed.entryFee > 0) {
      await releaseReservation({
        userId: uid,
        reservationId: entryKey,
        idempotencyKey: `tourney:${tournamentId}:rollback:${uid}`,
      }).catch(() => {});
    }
    throw err;
  }

  let finalTournament = claimed;
  if (
    claimed.format === 'SIT_AND_GO' &&
    claimed.registeredCount >= claimed.capacity
  ) {
    const started = await lockAndStartTournament(tournamentId);
    if (started.ok) {
      finalTournament = started.tournament;
    }
  }

  return { ok: true, entry, tournament: finalTournament };
}

export async function unregisterFromTournament({ tournamentId, userId }) {
  const uid = String(userId);
  const t = await Tournament.findOne({ tournamentId }).lean();
  if (!t) {
    return { ok: false, status: 404, code: 'NOT_FOUND', message: 'Tournament not found.' };
  }
  if (t.state !== 'REGISTRATION_OPEN') {
    return {
      ok: false,
      status: 409,
      code: 'CANNOT_UNREGISTER',
      message: 'Cannot unregister after tournament is locked.',
    };
  }

  const entry = await TournamentEntry.findOneAndUpdate(
    { tournamentId, userId: uid, status: { $in: ['registered', 'checked_in'] } },
    { $set: { status: 'withdrawn' } },
    { returnDocument: 'after' },
  ).lean();

  if (!entry) {
    return { ok: false, status: 404, code: 'NOT_REGISTERED', message: 'Not registered.' };
  }

  await Tournament.updateOne(
    { tournamentId, registeredCount: { $gt: 0 } },
    { $inc: { registeredCount: -1 } },
  );

  if (t.entryType === 'coins' && t.entryFee > 0 && !entry.entryRefunded) {
    await releaseReservation({
      userId: uid,
      reservationId: entry.entryIdempotencyKey || `tourney:${tournamentId}:entry:${uid}`,
      idempotencyKey: `tourney:${tournamentId}:refund:${uid}`,
    });
    await TournamentEntry.updateOne(
      { _id: entry._id },
      { $set: { entryRefunded: true, status: 'refunded' } },
    );
  }

  return { ok: true, unregisteredUserId: uid };
}

export async function checkInTournament({ tournamentId, userId }) {
  const uid = String(userId);
  const entry = await TournamentEntry.findOneAndUpdate(
    { tournamentId, userId: uid, status: 'registered' },
    { $set: { status: 'checked_in', checkedInAt: new Date() } },
    { returnDocument: 'after' },
  ).lean();
  if (!entry) {
    return { ok: false, status: 404, code: 'NOT_FOUND', message: 'Registration not found.' };
  }
  return { ok: true, entry };
}

export async function lockAndStartTournament(tournamentId) {
  const locked = await Tournament.findOneAndUpdate(
    { tournamentId, state: 'REGISTRATION_OPEN' },
    { $set: { state: 'LOCKED' } },
    { returnDocument: 'after' },
  ).lean();

  if (!locked) {
    const cur = await Tournament.findOne({ tournamentId }).lean();
    if (!cur) return { ok: false, status: 404, code: 'NOT_FOUND', message: 'Not found.' };
    return { ok: true, idempotent: true, tournament: cur };
  }

  const entrants = await TournamentEntry.find({
    tournamentId,
    status: { $in: ['registered', 'checked_in'] },
  })
    .sort({ seed: 1, registeredAt: 1 })
    .lean();

  if (entrants.length < locked.minPlayers) {
    return cancelTournament(tournamentId, 'minimum_not_met');
  }

  if (locked.entryType === 'coins' && locked.entryFee > 0) {
    for (const e of entrants) {
      await commitReservation({
        userId: e.userId,
        reservationId: e.entryIdempotencyKey || `tourney:${tournamentId}:entry:${e.userId}`,
        idempotencyKey: `tourney:${tournamentId}:commit:${e.userId}`,
        reason: 'tournament_entry',
        refType: 'tournament',
        refId: tournamentId,
      });
    }
  }

  const rounds = buildKnockoutRounds(
    entrants,
    tournamentId,
    locked.thirdPlaceMatch,
  );

  const running = await Tournament.findOneAndUpdate(
    { tournamentId, state: 'LOCKED' },
    { $set: { state: 'RUNNING', rounds } },
    { returnDocument: 'after' },
  ).lean();

  return { ok: true, tournament: running };
}

export async function cancelTournament(tournamentId, reason = 'cancelled_by_admin') {
  const t = await Tournament.findOneAndUpdate(
    {
      tournamentId,
      state: { $nin: ['COMPLETED', 'CANCELLED', 'SETTLING'] },
    },
    { $set: { state: 'CANCELLED', cancelledReason: reason } },
    { returnDocument: 'after' },
  ).lean();

  if (!t) {
    const cur = await Tournament.findOne({ tournamentId }).lean();
    if (cur?.state === 'CANCELLED') {
      return { ok: true, idempotent: true, tournament: cur };
    }
    return { ok: false, status: 409, code: 'CANNOT_CANCEL', message: 'Cannot cancel tournament.' };
  }

  if (t.entryType === 'coins' && t.entryFee > 0) {
    const entries = await TournamentEntry.find({
      tournamentId,
      entryRefunded: false,
      status: { $in: ['registered', 'checked_in', 'eliminated'] },
    }).lean();

    for (const e of entries) {
      const refundKey = `tourney:${tournamentId}:cancel_refund:${e.userId}`;
      // Try releasing if still reserved; if already committed, credit compensating refund
      const rel = await releaseReservation({
        userId: e.userId,
        reservationId: e.entryIdempotencyKey || `tourney:${tournamentId}:entry:${e.userId}`,
        idempotencyKey: refundKey,
      });
      if (!rel.ok) {
        await creditCoins({
          userId: e.userId,
          amount: t.entryFee,
          reason: 'tournament_refund',
          refType: 'tournament',
          refId: tournamentId,
          idempotencyKey: refundKey,
        });
      }
      await TournamentEntry.updateOne(
        { _id: e._id },
        { $set: { entryRefunded: true, status: 'refunded' } },
      );
    }
  }

  return { ok: true, tournament: t };
}

export async function reportBracketMatchResult({
  tournamentId,
  matchId,
  winnerUserId,
}) {
  const t = await Tournament.findOne({ tournamentId });
  if (!t || t.state !== 'RUNNING') {
    return { ok: false, status: 409, code: 'NOT_RUNNING', message: 'Tournament not running.' };
  }

  let foundRoundIdx = -1;
  let foundMatch = null;
  for (let rIdx = 0; rIdx < t.rounds.length; rIdx += 1) {
    const m = t.rounds[rIdx].matches.find((item) => item.matchId === matchId);
    if (m) {
      foundRoundIdx = rIdx;
      foundMatch = m;
      break;
    }
  }

  if (!foundMatch) {
    return { ok: false, status: 404, code: 'MATCH_NOT_FOUND', message: 'Bracket match not found.' };
  }

  if (foundMatch.status === 'completed' || foundMatch.status === 'bye') {
    return { ok: true, idempotent: true, tournament: t.toObject() };
  }

  const wId = String(winnerUserId);
  if (wId !== foundMatch.p1UserId && wId !== foundMatch.p2UserId) {
    return { ok: false, status: 400, code: 'INVALID_WINNER', message: 'Winner is not in this match.' };
  }
  const lId = wId === foundMatch.p1UserId ? foundMatch.p2UserId : foundMatch.p1UserId;

  foundMatch.winnerUserId = wId;
  foundMatch.loserUserId = lId;
  foundMatch.status = 'completed';

  if (lId && !foundMatch.isThirdPlace) {
    await TournamentEntry.updateOne(
      { tournamentId, userId: lId },
      { $set: { status: 'eliminated' } },
    );
  }

  const isLastRound = foundRoundIdx === t.rounds.length - 1;
  if (!isLastRound) {
    const nextRound = t.rounds[foundRoundIdx + 1];
    const nextSlot = Math.floor(foundMatch.slotIndex / 2);
    const nextMatch = nextRound.matches.find(
      (nm) => !nm.isThirdPlace && nm.slotIndex === nextSlot,
    );
    if (nextMatch) {
      if (foundMatch.slotIndex % 2 === 0) nextMatch.p1UserId = wId;
      else nextMatch.p2UserId = wId;
      if (nextMatch.p1UserId && nextMatch.p2UserId) {
        nextMatch.status = 'ready';
        nextMatch.deadlineAt = new Date(Date.now() + 60_000);
      }
    }

    // Semifinal losers feed 3rd-place match if enabled
    if (foundRoundIdx === t.rounds.length - 2 && t.thirdPlaceMatch && lId) {
      const thirdMatch = nextRound.matches.find((nm) => nm.isThirdPlace);
      if (thirdMatch) {
        if (foundMatch.slotIndex % 2 === 0) thirdMatch.p1UserId = lId;
        else thirdMatch.p2UserId = lId;
        if (thirdMatch.p1UserId && thirdMatch.p2UserId) {
          thirdMatch.status = 'ready';
          thirdMatch.deadlineAt = new Date(Date.now() + 60_000);
        }
      }
    }
  }

  await t.save();

  const finalRound = t.rounds[t.rounds.length - 1];
  const finalDone = finalRound.matches.every(
    (m) => m.status === 'completed' || m.status === 'bye' || (!m.p1UserId && !m.p2UserId),
  );

  if (finalDone) {
    return settleTournament(tournamentId);
  }

  return { ok: true, tournament: t.toObject() };
}

export async function resolveNoShowMatch({ tournamentId, matchId, presentUserId = null }) {
  const t = await Tournament.findOne({ tournamentId }).lean();
  if (!t || t.state !== 'RUNNING') {
    return { ok: false, status: 409, code: 'NOT_RUNNING', message: 'Tournament not running.' };
  }
  let target = null;
  for (const r of t.rounds) {
    const m = r.matches.find((item) => item.matchId === matchId);
    if (m) {
      target = m;
      break;
    }
  }
  if (!target || target.status === 'completed') {
    return { ok: true, idempotent: true, tournament: t };
  }

  let winner = presentUserId ? String(presentUserId) : null;
  if (!winner) {
    // Both no-show: earlier seed/registration wins deterministically
    const entries = await TournamentEntry.find({
      tournamentId,
      userId: { $in: [target.p1UserId, target.p2UserId].filter(Boolean) },
    })
      .sort({ seed: 1, registeredAt: 1 })
      .lean();
    winner = entries[0]?.userId || target.p1UserId;
  }

  await Tournament.updateOne(
    { tournamentId, 'rounds.matches.matchId': matchId },
    { $set: { 'rounds.$[].matches.$[m].noShowResolvedAt': new Date() } },
    { arrayFilters: [{ 'm.matchId': matchId }] },
  ).catch(() => {});

  return reportBracketMatchResult({
    tournamentId,
    matchId,
    winnerUserId: winner,
  });
}

export async function settleTournament(tournamentId) {
  const settling = await Tournament.findOneAndUpdate(
    { tournamentId, state: 'RUNNING' },
    { $set: { state: 'SETTLING' } },
    { returnDocument: 'after' },
  ).lean();

  if (!settling) {
    const cur = await Tournament.findOne({ tournamentId }).lean();
    if (!cur) return { ok: false, status: 404, code: 'NOT_FOUND', message: 'Not found.' };
    return { ok: true, idempotent: true, tournament: cur };
  }

  const finalRound = settling.rounds[settling.rounds.length - 1];
  const mainFinal = finalRound?.matches.find((m) => !m.isThirdPlace);
  const thirdMatch = finalRound?.matches.find((m) => m.isThirdPlace);

  const first = mainFinal?.winnerUserId || null;
  const second = mainFinal?.loserUserId || null;
  const third = thirdMatch?.winnerUserId || null;

  const entries = await TournamentEntry.find({
    tournamentId,
    status: { $nin: ['withdrawn', 'refunded'] },
  }).lean();

  const totalPool =
    settling.entryType === 'coins'
      ? Math.floor(
          settling.entryFee *
            entries.length *
            (1 - (settling.feePercent || 0) / 100),
        )
      : Math.max(0, settling.promoPoolCoins || 0);

  const split = settling.prizeSplit || [50, 30, 20];
  const rankedUsers = [first, second, third].filter(Boolean);
  const payouts = [];

  for (let i = 0; i < rankedUsers.length; i += 1) {
    const uid = rankedUsers[i];
    const pct = split[i] || 0;
    const prizeCoins = Math.floor((totalPool * pct) / 100);
    if (prizeCoins > 0) {
      await creditCoins({
        userId: uid,
        amount: prizeCoins,
        reason: 'tournament_prize',
        refType: 'tournament',
        refId: tournamentId,
        idempotencyKey: `tourney:${tournamentId}:prize:${uid}`,
      });
    }
    await TournamentEntry.updateOne(
      { tournamentId, userId: uid },
      {
        $set: {
          placement: i + 1,
          prizePaid: true,
          status: i === 0 ? 'winner' : 'eliminated',
        },
      },
    );
    payouts.push({ rank: i + 1, userId: uid, coins: prizeCoins });
  }

  // Participation XP
  if ((settling.xpParticipation || 0) > 0) {
    for (const e of entries) {
      await Progress.updateOne(
        { userId: e.userId },
        { $inc: { xp: settling.xpParticipation } },
        { upsert: true },
      ).catch(() => {});
    }
  }

  const completed = await Tournament.findOneAndUpdate(
    { tournamentId, state: 'SETTLING' },
    {
      $set: {
        state: 'COMPLETED',
        winners: { first, second, third },
        settlementKey: tournamentId,
        settledAt: new Date(),
      },
    },
    { returnDocument: 'after' },
  ).lean();

  return { ok: true, tournament: completed, payouts };
}

export async function runTournamentSchedulerTick(now = new Date()) {
  const toOpen = await Tournament.find({
    state: 'SCHEDULED',
    'schedule.registrationOpensAt': { $lte: now },
  }).lean();
  for (const t of toOpen) {
    await openTournamentRegistration(t.tournamentId);
  }

  const toStart = await Tournament.find({
    state: 'REGISTRATION_OPEN',
    format: 'SCHEDULED_KNOCKOUT',
    'schedule.startsAt': { $lte: now },
  }).lean();
  for (const t of toStart) {
    await lockAndStartTournament(t.tournamentId);
  }

  return {
    opened: toOpen.length,
    started: toStart.length,
  };
}
