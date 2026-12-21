import express from 'express';
import Announcement from '../models/Announcement.js';

const router = express.Router();

router.get('/announcements', async (req, res) => {
  try {
    const lang = ['en', 'hi'].includes(req.query.lang) ? req.query.lang : 'en';
    const now = new Date();
    const items = await Announcement.find({
      active: true,
      language: { $in: ['all', lang] },
      $and: [
        { $or: [{ startsAt: null }, { startsAt: { $lte: now } }] },
        { $or: [{ endsAt: null }, { endsAt: { $gte: now } }] },
      ],
    })
      .sort({ createdAt: -1 })
      .limit(10)
      .lean();
    return res.status(200).json({ success: true, data: { announcements: items } });
  } catch (err) {
    console.error('GET /v1/announcements error:', err.message);
    return res.status(500).json({ success: false, message: 'Unable to load announcements' });
  }
});

export default router;
