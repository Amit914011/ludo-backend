import assert from 'node:assert/strict';
import test from 'node:test';
import mongoose from 'mongoose';
import LedgerEntry from '../models/LedgerEntry.js';
import Progress from '../models/Progress.js';
import Tournament from '../models/Tournament.js';
import TournamentEntry from '../models/TournamentEntry.js';
import User from '../models/User.js';
import Wallet from '../models/Wallet.js';
import {
  cancelTournament,
  createTournament,
  lockAndStartTournament,
  openTournamentRegistration,
  registerForTournament,
  reportBracketMatchResult,
  resolveNoShowMatch,
  runTournamentSchedulerTick,
  settleTournament,
  unregisterFromTournament,
} from '../services/tournamentService.js';
import { creditCoins, ensureWalletForUser, reconcileWallets } from '../services/walletService.js';

const MONGO_URI =
  process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/ludo_arena_phase17_test';

let users = [];

test.before(async () => {
  await mongoose.connect(MONGO_URI);
  await Promise.all([
    User.deleteMany({}),
    Wallet.deleteMany({}),
    LedgerEntry.deleteMany({}),
    Progress.deleteMany({}),
    Tournament.deleteMany({}),
    TournamentEntry.deleteMany({}),
  ]);

  for (let i = 1; i <= 8; i += 1) {
    const u = await User.create({
      username: `p17_user_${i}`,
      displayName: `Player ${i}`,
      email: `p17_${i}@example.com`,
      passwordHash: 'pw_hash',
      playerId: `LA17000${i}`,
    });
    await ensureWalletForUser(u._id.toString());
    await creditCoins({
      userId: u._id.toString(),
      amount: 1000,
      reason: 'welcome_bonus',
      idempotencyKey: `p17-seed-${i}`,
    });
    users.push(u._id.toString());
  }
});

test.after(async () => {
  delete process.env.LIVE_COIN_TOURNAMENTS_ENABLED;
  await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
});

test('Phase 17: 4-player Sit-and-Go free lifecycle, 3rd place match, double-settlement & duplicate advancement idempotency', async () => {
  process.env.LIVE_COIN_TOURNAMENTS_ENABLED = 'false';

  const deferred = await createTournament({ format: 'LEAGUE' });
  assert.equal(deferred.ok, false);
  assert.equal(deferred.code, 'FORMAT_DEFERRED');

  const created = await createTournament({
    tournamentId: 'sng_free_4',
    title: 'Free 4P SNG',
    format: 'SIT_AND_GO',
    entryType: 'free',
    capacity: 4,
    promoPoolCoins: 200,
    thirdPlaceMatch: true,
    state: 'DRAFT',
  });
  assert.equal(created.ok, true);
  await openTournamentRegistration('sng_free_4');

  // Register 4 players; 4th registration auto-locks & starts Sit-and-Go!
  for (let i = 0; i < 4; i += 1) {
    const reg = await registerForTournament({
      tournamentId: 'sng_free_4',
      userId: users[i],
      displayName: `Player ${i + 1}`,
    });
    assert.equal(reg.ok, true);
  }

  // Concurrency / over-capacity rejection for 5th user
  const fullReg = await registerForTournament({
    tournamentId: 'sng_free_4',
    userId: users[4],
    displayName: 'Player 5',
  });
  assert.equal(fullReg.ok, false);

  const running = await Tournament.findOne({ tournamentId: 'sng_free_4' }).lean();
  assert.equal(running.state, 'RUNNING');
  assert.equal(running.rounds.length, 2); // Semis + Final(+3rd)

  const semi0 = running.rounds[0].matches[0];
  const semi1 = running.rounds[0].matches[1];

  const r0 = await reportBracketMatchResult({
    tournamentId: 'sng_free_4',
    matchId: semi0.matchId,
    winnerUserId: semi0.p1UserId,
  });
  assert.equal(r0.ok, true);

  // Duplicate bracket result report is idempotent
  const r0Dup = await reportBracketMatchResult({
    tournamentId: 'sng_free_4',
    matchId: semi0.matchId,
    winnerUserId: semi0.p1UserId,
  });
  assert.equal(r0Dup.ok, true);
  assert.equal(r0Dup.idempotent, true);

  await reportBracketMatchResult({
    tournamentId: 'sng_free_4',
    matchId: semi1.matchId,
    winnerUserId: semi1.p1UserId,
  });

  const mid = await Tournament.findOne({ tournamentId: 'sng_free_4' }).lean();
  const finalMatch = mid.rounds[1].matches.find((m) => !m.isThirdPlace);
  const thirdMatch = mid.rounds[1].matches.find((m) => m.isThirdPlace);
  assert.equal(finalMatch.status, 'ready');
  assert.equal(thirdMatch.status, 'ready');

  await reportBracketMatchResult({
    tournamentId: 'sng_free_4',
    matchId: finalMatch.matchId,
    winnerUserId: finalMatch.p1UserId,
  });
  const settled = await reportBracketMatchResult({
    tournamentId: 'sng_free_4',
    matchId: thirdMatch.matchId,
    winnerUserId: thirdMatch.p1UserId,
  });
  assert.equal(settled.tournament.state, 'COMPLETED');
  assert.equal(settled.tournament.winners.first, finalMatch.p1UserId);
  assert.equal(settled.tournament.winners.second, finalMatch.p2UserId);
  assert.equal(settled.tournament.winners.third, thirdMatch.p1UserId);

  // Double settlement is idempotent
  const dupSettle = await settleTournament('sng_free_4');
  assert.equal(dupSettle.ok, true);
  assert.equal(dupSettle.idempotent, true);
});

test('Phase 17: Coin tournament gate when disabled, coin reserve/unregister/cancel refunds, minimum-not-met, byes & no-show', async () => {
  // 1. Coin tournament rejected when LIVE_COIN_TOURNAMENTS_ENABLED=false
  process.env.LIVE_COIN_TOURNAMENTS_ENABLED = 'false';
  await createTournament({
    tournamentId: 'coin_cup_1',
    title: 'Coin Cup',
    format: 'SCHEDULED_KNOCKOUT',
    entryType: 'coins',
    entryFee: 100,
    capacity: 8,
    minPlayers: 4,
    state: 'REGISTRATION_OPEN',
  });
  const blockedReg = await registerForTournament({
    tournamentId: 'coin_cup_1',
    userId: users[0],
    displayName: 'Player 1',
  });
  assert.equal(blockedReg.ok, false);
  assert.equal(blockedReg.code, 'FEATURE_DISABLED');

  // 2. Enable flag for test -> register, unregister refunds once, cancel refunds remaining
  process.env.LIVE_COIN_TOURNAMENTS_ENABLED = 'true';
  await registerForTournament({
    tournamentId: 'coin_cup_1',
    userId: users[0],
    displayName: 'Player 1',
  });
  await registerForTournament({
    tournamentId: 'coin_cup_1',
    userId: users[1],
    displayName: 'Player 2',
  });

  const unreg = await unregisterFromTournament({
    tournamentId: 'coin_cup_1',
    userId: users[0],
  });
  assert.equal(unreg.ok, true);

  // Minimum-not-met (1 < 4) -> auto-cancel + refund Player 2
  const minLock = await lockAndStartTournament('coin_cup_1');
  assert.equal(minLock.tournament.state, 'CANCELLED');
  assert.equal(minLock.tournament.cancelledReason, 'minimum_not_met');

  // Cancel again is idempotent
  const dupCancel = await cancelTournament('coin_cup_1', 'dup');
  assert.equal(dupCancel.ok, true);
  assert.equal(dupCancel.idempotent, true);

  // 3. 5 entrants in 8-capacity bracket (byes!) + no-show + prize math reconciliation
  await createTournament({
    tournamentId: 'coin_cup_5',
    title: '5P Bye Cup',
    format: 'SCHEDULED_KNOCKOUT',
    entryType: 'coins',
    entryFee: 100,
    feePercent: 10,
    capacity: 8,
    minPlayers: 4,
    thirdPlaceMatch: true,
    state: 'SCHEDULED',
    registrationOpensAt: new Date(Date.now() - 10_000),
    startsAt: new Date(Date.now() + 60_000),
  });

  // Scheduler opens registration
  const tick1 = await runTournamentSchedulerTick(new Date());
  assert.ok(tick1.opened >= 1);

  for (let i = 0; i < 5; i += 1) {
    const r = await registerForTournament({
      tournamentId: 'coin_cup_5',
      userId: users[i],
      displayName: `Player ${i + 1}`,
    });
    assert.equal(r.ok, true);
  }

  const started = await lockAndStartTournament('coin_cup_5');
  assert.equal(started.tournament.state, 'RUNNING');
  assert.equal(started.tournament.rounds.length, 3); // R1 (8-slot), Semis, Final

  // Resolve all non-bye R1 matches using no-show (earliest seed wins)
  for (const m of started.tournament.rounds[0].matches) {
    if (m.status === 'ready') {
      await resolveNoShowMatch({ tournamentId: 'coin_cup_5', matchId: m.matchId });
    }
  }

  const afterR1 = await Tournament.findOne({ tournamentId: 'coin_cup_5' }).lean();
  for (const m of afterR1.rounds[1].matches) {
    if (m.status === 'ready') {
      await reportBracketMatchResult({
        tournamentId: 'coin_cup_5',
        matchId: m.matchId,
        winnerUserId: m.p1UserId,
      });
    }
  }

  const afterR2 = await Tournament.findOne({ tournamentId: 'coin_cup_5' }).lean();
  for (const m of afterR2.rounds[2].matches) {
    if (m.status === 'ready') {
      await reportBracketMatchResult({
        tournamentId: 'coin_cup_5',
        matchId: m.matchId,
        winnerUserId: m.p1UserId,
      });
    }
  }

  const finalDoc = await Tournament.findOne({ tournamentId: 'coin_cup_5' }).lean();
  assert.equal(finalDoc.state, 'COMPLETED');

  // Ledger reconciliation 100% intact
  const recon = await reconcileWallets();
  assert.equal(recon.reconciled, true);
  assert.equal(recon.discrepancyCount, 0);
});
