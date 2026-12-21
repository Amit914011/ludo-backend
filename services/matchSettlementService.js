import { getTierConfigSync } from './configService.js';
import {
  commitReservation,
  creditCoins,
  releaseReservation,
  reserveCoins,
} from './walletService.js';

export async function reserveTierEntry({ userId, tierId, reservationId }) {
  const tier = getTierConfigSync(tierId);
  if (!tier || !tier.enabled) {
    return { ok: false, code: 'INVALID_PAYLOAD', message: 'Invalid match tier.' };
  }
  if (tier.entryFee <= 0) {
    return { ok: true, entryFee: 0, tierId: tier.id };
  }
  const res = await reserveCoins({
    userId,
    reservationId,
    amount: tier.entryFee,
    refType: 'match_queue',
    refId: reservationId,
    idempotencyKey: `reserve:${userId}:${reservationId}`,
  });
  if (!res.ok) return res;
  return { ok: true, entryFee: tier.entryFee, tierId: tier.id, wallet: res.wallet };
}

export async function releaseTierEntry({ userId, reservationId }) {
  return releaseReservation({
    userId,
    reservationId,
    idempotencyKey: `release:${userId}:${reservationId}`,
  });
}

export async function commitTierEntry({ userId, reservationId }) {
  return commitReservation({
    userId,
    reservationId,
    idempotencyKey: `commit:${userId}:${reservationId}`,
  });
}

export function computeTierPrizes(tierId, playerCount, ranking) {
  const tier = getTierConfigSync(tierId);
  const entryFee = tier?.entryFee ?? 0;
  if (entryFee <= 0 || !ranking || ranking.length === 0) {
    return { prizePool: 0, platformFee: 0, payouts: [] };
  }

  const totalPool = entryFee * playerCount;
  const rankPayouts =
    playerCount === 2 ? tier.payouts2p || [] : tier.payouts4p || [];
  let totalPaid = 0;

  const payouts = ranking.map((r, idx) => {
    const prize = rankPayouts[idx] ?? 0;
    totalPaid += prize;
    return {
      userId: r.userId,
      rank: r.rank,
      color: r.color,
      coins: prize,
    };
  });

  return {
    prizePool: totalPool,
    platformFee: Math.max(0, totalPool - totalPaid),
    payouts,
  };
}

export async function settleMatchEconomy({
  match,
  ranking,
  reason,
  hasRolledOnce,
}) {
  const tier = getTierConfigSync(match.tier || 'free');
  const entryFee = tier?.entryFee ?? 0;

  if (entryFee <= 0 || match.kind === 'private') {
    return {
      prizePool: 0,
      platformFee: 0,
      rewards: (ranking || []).map((r) => ({
        userId: r.userId,
        rank: r.rank,
        color: r.color,
        coins: 0,
      })),
    };
  }

  // Appendix H: Before first dice roll -> cancel and full refund
  if (reason === 'abandoned' && !hasRolledOnce) {
    const refunds = [];
    for (const p of match.players) {
      await creditCoins({
        userId: p.userId,
        amount: entryFee,
        reason: 'refund',
        refType: 'match',
        refId: match.matchId,
        idempotencyKey: `refund:${match.matchId}:${p.userId}`,
      });
      refunds.push({
        userId: p.userId,
        rank: 0,
        color: p.color,
        coins: entryFee,
        refunded: true,
      });
    }
    return {
      prizePool: 0,
      platformFee: 0,
      rewards: refunds,
    };
  }

  const { prizePool, platformFee, payouts } = computeTierPrizes(
    match.tier,
    match.players.length,
    ranking,
  );

  for (const p of payouts) {
    if (p.coins > 0 && p.userId) {
      await creditCoins({
        userId: p.userId,
        amount: p.coins,
        reason: 'earn',
        refType: 'match',
        refId: match.matchId,
        idempotencyKey: `prize:${match.matchId}:${p.userId}`,
        meta: { rank: p.rank, tier: match.tier },
      });
    }
  }

  return {
    prizePool,
    platformFee,
    rewards: payouts,
  };
}
