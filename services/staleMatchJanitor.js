import Match from '../models/Match.js';

export async function runStaleMatchJanitor({
  onlineMatch = null,
  matchmaking = null,
  staleMinutes = Number(process.env.STALE_MATCH_MINUTES || 5),
  now = Date.now(),
} = {}) {
  const cutoffMs = staleMinutes * 60_000;
  let resolvedMatches = 0;
  let repairedLocks = 0;

  if (onlineMatch?.getAllActiveMatches) {
    for (const match of onlineMatch.getAllActiveMatches()) {
      const anyConnected = (match.players || []).some(
        (p) => p.connected && !p.left,
      );
      const lastTs =
        match.events?.length > 0
          ? match.events[match.events.length - 1].ts
          : match.startedAt || now;
      if (!anyConnected && now - lastTs >= cutoffMs) {
        onlineMatch.finalizeMatch(match, 'abandoned', []);
        if (matchmaking?.releaseRoom && match.roomCode) {
          matchmaking.releaseRoom(match.roomCode);
        }
        resolvedMatches += 1;
      }
    }
    if (onlineMatch.repairOrphanLocks) {
      repairedLocks += onlineMatch.repairOrphanLocks();
    }
  }

  // Also check persisted active matches in MongoDB when DB is connected
  try {
    const staleDate = new Date(now - cutoffMs);
    const dbStale = await Match.find({
      status: 'active',
      updatedAt: { $lte: staleDate },
    }).lean();
    for (const doc of dbStale) {
      const anyConnected = (doc.players || []).some(
        (p) => p.connected && !p.left,
      );
      if (!anyConnected) {
        await Match.updateOne(
          { matchId: doc.matchId, status: 'active' },
          {
            $set: {
              status: 'abandoned',
              endedReason: 'abandoned',
              settledAt: new Date(now),
              ranking: [],
            },
          },
        );
        resolvedMatches += 1;
      }
    }
  } catch {
    // Non-fatal if DB is not connected in unit tests
  }

  return { resolvedMatches, repairedLocks };
}
