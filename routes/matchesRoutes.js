import express from 'express';
import authMiddleware from '../middleware/authMiddleware.js';
import Match from '../models/Match.js';
import {
  getMatchDetailForUser,
  getMatchHistoryForUser,
} from '../services/profileLeaderboardService.js';

const router = express.Router();
const ackedMatchesByUser = new Map();

router.get('/active', authMiddleware, async (req, res) => {
  try {
    const userId = String(req.user.userId || req.user._id);
    const liveActive = req.app.locals.getActiveMatchForUser
      ? req.app.locals.getActiveMatchForUser(userId)
      : null;

    let active = liveActive;
    if (!active) {
      const dbActive = await Match.findOne({
        status: 'active',
        players: { $elemMatch: { userId, left: { $ne: true } } },
      })
        .sort({ createdAt: -1 })
        .lean();
      if (
        dbActive &&
        !(
          req.app.locals.hasUserLeftMatch &&
          req.app.locals.hasUserLeftMatch(userId, dbActive.matchId)
        )
      ) {
        active = {
          matchId: dbActive.matchId,
          rulesetId: dbActive.rulesetId,
          tier: dbActive.tier,
          players: dbActive.players,
          state: dbActive.state,
          lastSeq: dbActive.seq,
          startedAt: dbActive.createdAt,
        };
      }
    }

    const tenMinAgo = new Date(Date.now() - 10 * 60_000);
    const recentDoc = await Match.findOne({
      'players.userId': userId,
      status: { $in: ['finished', 'abandoned'] },
      settledAt: { $gte: tenMinAgo },
    })
      .sort({ settledAt: -1 })
      .lean();

    const ackSet = ackedMatchesByUser.get(userId);
    const recentFinished =
      recentDoc && !(ackSet && ackSet.has(recentDoc.matchId))
        ? {
            matchId: recentDoc.matchId,
            status: recentDoc.status,
            ranking: recentDoc.ranking || [],
            rewards: recentDoc.rewards || [],
            settledAt: recentDoc.settledAt,
          }
        : null;

    return res.status(200).json({ success: true, data: { active, recentFinished } });
  } catch (err) {
    console.error('GET /v1/matches/active error:', err.message);
    return res.status(500).json({ success: false, message: 'Unable to check active match' });
  }
});

router.post('/:id/ack', authMiddleware, async (req, res) => {
  const userId = String(req.user.userId || req.user._id);
  const set = ackedMatchesByUser.get(userId) || new Set();
  set.add(req.params.id);
  ackedMatchesByUser.set(userId, set);
  return res.status(200).json({ success: true });
});

router.post('/:id/leave', authMiddleware, async (req, res) => {
  try {
    const userId = String(req.user.userId || req.user._id);
    const matchId = String(req.params.id || '').trim();
    if (!matchId) {
      return res.status(400).json({ success: false, message: 'matchId is required' });
    }
    if (req.app.locals.leaveMatchForUser) {
      req.app.locals.leaveMatchForUser(userId, matchId);
    }
    await Match.updateOne(
      { matchId, 'players.userId': userId },
      { $set: { 'players.$.left': true, 'players.$.connected': false } },
    );
    return res.status(200).json({ success: true, matchId });
  } catch (err) {
    console.error('POST /v1/matches/:id/leave error:', err.message);
    return res.status(500).json({ success: false, message: 'Unable to leave match' });
  }
});

router.get('/history', authMiddleware, async (req, res) => {
  try {
    const userId = String(req.user.userId || req.user._id);
    const cursor =
      typeof req.query.cursor === 'string' && req.query.cursor.trim()
        ? req.query.cursor.trim()
        : null;
    const limit =
      typeof req.query.limit === 'string' ? Number(req.query.limit) : 20;

    const result = await getMatchHistoryForUser(userId, { cursor, limit });
    if (!result.ok) {
      return res.status(400).json({
        success: false,
        code: result.code,
        message: result.message,
      });
    }
    return res.status(200).json({ success: true, data: result });
  } catch (err) {
    console.error('Match history error:', err.message);
    return res.status(500).json({ success: false, message: 'Unable to load match history' });
  }
});

router.get('/:id', authMiddleware, async (req, res) => {
  try {
    const userId = String(req.user.userId || req.user._id);
    const result = await getMatchDetailForUser(userId, req.params.id);
    if (!result.ok) {
      return res.status(404).json({
        success: false,
        code: result.code,
        message: result.message,
      });
    }
    return res.status(200).json({ success: true, data: result.match });
  } catch (err) {
    console.error('Match detail error:', err.message);
    return res.status(500).json({ success: false, message: 'Unable to load match details' });
  }
});

export default router;
