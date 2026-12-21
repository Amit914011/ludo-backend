import express from 'express';
import authMiddleware from '../middleware/authMiddleware.js';
import Tournament from '../models/Tournament.js';
import TournamentEntry from '../models/TournamentEntry.js';
import {
  checkInTournament,
  isLiveCoinTournamentsEnabled,
  registerForTournament,
  unregisterFromTournament,
} from '../services/tournamentService.js';

const router = express.Router();

router.get('/', authMiddleware, async (req, res) => {
  try {
    const stateFilter = req.query.state ? String(req.query.state) : null;
    const query = stateFilter ? { state: stateFilter } : {};
    const items = await Tournament.find(query)
      .sort({ createdAt: -1 })
      .limit(50)
      .lean();
    return res.status(200).json({
      success: true,
      data: {
        liveCoinTournamentsEnabled: isLiveCoinTournamentsEnabled(),
        tournaments: items,
      },
    });
  } catch (err) {
    console.error('GET /v1/tournaments error:', err.message);
    return res.status(500).json({ success: false, message: 'Unable to load tournaments' });
  }
});

router.get('/:id', authMiddleware, async (req, res) => {
  try {
    const userId = String(req.user.userId || req.user._id);
    const tournament = await Tournament.findOne({ tournamentId: req.params.id }).lean();
    if (!tournament) {
      return res.status(404).json({ success: false, message: 'Tournament not found' });
    }
    const entries = await TournamentEntry.find({
      tournamentId: req.params.id,
      status: { $nin: ['withdrawn', 'refunded'] },
    })
      .sort({ seed: 1 })
      .lean();
    const myEntry = entries.find((e) => e.userId === userId) || null;
    return res.status(200).json({
      success: true,
      data: {
        liveCoinTournamentsEnabled: isLiveCoinTournamentsEnabled(),
        tournament,
        entries,
        myEntry,
      },
    });
  } catch (err) {
    console.error('GET /v1/tournaments/:id error:', err.message);
    return res.status(500).json({ success: false, message: 'Unable to load tournament' });
  }
});

router.post('/:id/register', authMiddleware, async (req, res) => {
  try {
    const userId = String(req.user.userId || req.user._id);
    const displayName = req.user.displayName || req.user.username || 'Player';
    const playerId = req.user.playerId || null;
    const result = await registerForTournament({
      tournamentId: req.params.id,
      userId,
      displayName,
      playerId,
    });
    if (!result.ok) {
      return res.status(result.status || 400).json({
        success: false,
        code: result.code,
        message: result.message,
      });
    }
    return res.status(200).json({ success: true, data: result });
  } catch (err) {
    console.error('POST /v1/tournaments/:id/register error:', err.message);
    return res.status(500).json({ success: false, message: 'Unable to register' });
  }
});

router.delete('/:id/register', authMiddleware, async (req, res) => {
  try {
    const userId = String(req.user.userId || req.user._id);
    const result = await unregisterFromTournament({
      tournamentId: req.params.id,
      userId,
    });
    if (!result.ok) {
      return res.status(result.status || 400).json({
        success: false,
        code: result.code,
        message: result.message,
      });
    }
    return res.status(200).json({ success: true, data: result });
  } catch (err) {
    console.error('DELETE /v1/tournaments/:id/register error:', err.message);
    return res.status(500).json({ success: false, message: 'Unable to unregister' });
  }
});

router.post('/:id/check-in', authMiddleware, async (req, res) => {
  try {
    const userId = String(req.user.userId || req.user._id);
    const result = await checkInTournament({
      tournamentId: req.params.id,
      userId,
    });
    if (!result.ok) {
      return res.status(result.status || 400).json({
        success: false,
        code: result.code,
        message: result.message,
      });
    }
    return res.status(200).json({ success: true, data: result });
  } catch (err) {
    console.error('POST /v1/tournaments/:id/check-in error:', err.message);
    return res.status(500).json({ success: false, message: 'Unable to check in' });
  }
});

export default router;
