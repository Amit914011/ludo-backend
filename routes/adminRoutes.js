import crypto from 'node:crypto';
import express from 'express';
import {
  ADMIN_COOKIE_NAME,
  adminAuthMiddleware,
  requireAdminPermission,
} from '../middleware/adminAuthMiddleware.js';
import AdminApproval from '../models/AdminApproval.js';
import AdminSession from '../models/AdminSession.js';
import AdminUser from '../models/AdminUser.js';
import Announcement from '../models/Announcement.js';
import AuditLog from '../models/AuditLog.js';
import Config from '../models/Config.js';
import Dispute from '../models/Dispute.js';
import FairPlayFlag from '../models/FairPlayFlag.js';
import LedgerEntry from '../models/LedgerEntry.js';
import Match from '../models/Match.js';
import Progress from '../models/Progress.js';
import Report from '../models/Report.js';
import RewardHold from '../models/RewardHold.js';
import Tournament from '../models/Tournament.js';
import User from '../models/User.js';
import UserTag from '../models/UserTag.js';
import {
  ADMIN_ROLES,
  generateTotpSecret,
  hashAdminPassword,
  loginAdmin,
  recordAudit,
  verifyTotpCode,
} from '../services/adminAuthService.js';
import { replayMatchById } from '../services/matchReplayService.js';
import { rejectRewardHold, releaseRewardHold } from '../services/fairPlayService.js';
import {
  cancelTournament,
  createTournament,
  openTournamentRegistration,
} from '../services/tournamentService.js';
import { grantTagToUser } from '../services/vipService.js';
import {
  creditCoins,
  creditGems,
  debitCoins,
  debitGems,
  ensureWalletForUser,
  reconcileWallets,
} from '../services/walletService.js';

const router = express.Router();

const SUPPORT_MAX_COINS_DIRECT = 5000;
const SUPPORT_MAX_GEMS_DIRECT = 100;

function setSessionCookie(res, sessionId) {
  res.cookie(ADMIN_COOKIE_NAME, sessionId, {
    httpOnly: true,
    sameSite: 'strict',
    path: '/api/admin',
    maxAge: 30 * 60_000,
  });
}

// --- Auth ---
router.post('/auth/login', async (req, res) => {
  try {
    const { email, password, totpCode } = req.body || {};
    const result = await loginAdmin({ email, password, totpCode });
    if (!result.ok) {
      return res.status(result.status).json({
        success: false,
        code: result.code,
        message: result.message,
      });
    }
    setSessionCookie(res, result.sessionId);
    return res.status(200).json({
      success: true,
      data: {
        admin: result.admin,
        csrfToken: result.csrfToken,
      },
    });
  } catch (err) {
    console.error('Admin login error:', err.message);
    return res.status(500).json({ success: false, message: 'Login failed' });
  }
});

router.use(adminAuthMiddleware);

router.post('/auth/logout', async (req, res) => {
  await AdminSession.deleteOne({ sessionId: req.admin.sessionId }).catch(() => {});
  res.clearCookie(ADMIN_COOKIE_NAME, { path: '/api/admin' });
  return res.status(200).json({ success: true });
});

router.get('/auth/me', (req, res) => {
  return res.status(200).json({
    success: true,
    data: {
      admin: {
        adminId: req.admin.adminId,
        email: req.admin.email,
        name: req.admin.name,
        role: req.admin.role,
        mustChangePassword: req.admin.mustChangePassword,
        totpEnabled: req.admin.totpEnabled,
      },
      csrfToken: req.admin.csrfToken,
    },
  });
});

router.post('/auth/change-password', async (req, res) => {
  const { newPassword } = req.body || {};
  if (!newPassword || String(newPassword).length < 10) {
    return res.status(400).json({
      success: false,
      message: 'Password must be at least 10 characters.',
    });
  }
  await AdminUser.updateOne(
    { _id: req.admin.adminId },
    {
      $set: {
        passwordHash: hashAdminPassword(String(newPassword)),
        mustChangePassword: false,
      },
    },
  );
  await recordAudit({
    actor: req.admin,
    action: 'admin:change_password',
    targetType: 'admin_user',
    targetId: req.admin.adminId,
    reason: 'Password updated',
    ip: req.ip,
  });
  return res.status(200).json({ success: true });
});

router.post('/auth/2fa/setup', async (req, res) => {
  const secret = generateTotpSecret();
  await AdminUser.updateOne(
    { _id: req.admin.adminId },
    { $set: { totpSecret: secret, totpEnabled: false } },
  );
  return res.status(200).json({
    success: true,
    data: {
      secret,
      otpauthUrl: `otpauth://totp/LudoArenaAdmin:${encodeURIComponent(req.admin.email)}?secret=${secret}&issuer=LudoArena`,
    },
  });
});

router.post('/auth/2fa/enable', async (req, res) => {
  const { code } = req.body || {};
  const admin = await AdminUser.findById(req.admin.adminId).select('+totpSecret');
  if (!admin?.totpSecret || !verifyTotpCode(admin.totpSecret, code)) {
    return res.status(400).json({
      success: false,
      code: 'INVALID_TOTP',
      message: 'Invalid 2FA code.',
    });
  }
  admin.totpEnabled = true;
  await admin.save();
  await recordAudit({
    actor: req.admin,
    action: 'admin:enable_2fa',
    targetType: 'admin_user',
    targetId: req.admin.adminId,
    ip: req.ip,
  });
  return res.status(200).json({ success: true });
});

// --- Dashboard ---
router.get('/dashboard', requireAdminPermission('dashboard:read'), async (req, res) => {
  try {
    const [
      totalUsers,
      activeMatches,
      totalMatches,
      openReports,
      openDisputes,
      pendingApprovals,
      recon,
      ledgerAgg,
    ] = await Promise.all([
      User.countDocuments({}),
      Match.countDocuments({ status: 'active' }),
      Match.countDocuments({}),
      Report.countDocuments({ status: 'open' }),
      Dispute.countDocuments({ status: { $in: ['OPEN', 'IN_REVIEW', 'ESCALATED'] } }),
      AdminApproval.countDocuments({ status: 'pending' }),
      reconcileWallets(),
      LedgerEntry.aggregate([
        {
          $group: {
            _id: { currency: '$currency', sign: { $cond: [{ $gte: ['$amount', 0] }, 'minted', 'burned'] } },
            total: { $sum: '$amount' },
          },
        },
      ]),
    ]);

    return res.status(200).json({
      success: true,
      data: {
        totalUsers,
        activeMatches,
        totalMatches,
        openReports,
        openDisputes,
        pendingApprovals,
        reconciliation: {
          reconciled: recon.reconciled,
          discrepancyCount: recon.discrepancyCount,
          checkedWallets: recon.checkedWallets,
        },
        economy: ledgerAgg,
      },
    });
  } catch (err) {
    console.error('Admin dashboard error:', err.message);
    return res.status(500).json({ success: false, message: 'Unable to load dashboard' });
  }
});

// --- Users & Moderation ---
router.get('/users', requireAdminPermission('users:read'), async (req, res) => {
  const q = String(req.query.q || '').trim();
  const filter = q
    ? {
        $or: [
          { username: { $regex: q, $options: 'i' } },
          { displayName: { $regex: q, $options: 'i' } },
          { playerId: { $regex: q, $options: 'i' } },
        ],
      }
    : {};
  const users = await User.find(filter)
    .select('_id username displayName playerId accountStatus level wallet createdAt')
    .sort({ createdAt: -1 })
    .limit(50)
    .lean();
  return res.status(200).json({ success: true, data: { users } });
});

router.get('/users/:id', requireAdminPermission('users:read'), async (req, res) => {
  const uid = req.params.id;
  const user = await User.findById(uid).select('-passwordHash').lean();
  if (!user) {
    return res.status(404).json({ success: false, message: 'User not found' });
  }
  const [wallet, progress, tags, reports, matches] = await Promise.all([
    ensureWalletForUser(uid),
    Progress.findOne({ userId: uid }).lean(),
    UserTag.find({ userId: uid }).lean(),
    Report.find({ targetUserId: uid }).sort({ createdAt: -1 }).limit(20).lean(),
    Match.find({ 'players.userId': uid }).sort({ createdAt: -1 }).limit(20).lean(),
  ]);
  return res.status(200).json({
    success: true,
    data: { user, wallet, progress, tags, reports, matches },
  });
});

router.post('/users/:id/ban', requireAdminPermission('users:ban'), async (req, res) => {
  const uid = req.params.id;
  const { reason } = req.body || {};
  if (!reason || !String(reason).trim()) {
    return res.status(400).json({ success: false, message: 'Reason is required.' });
  }
  const before = await User.findById(uid).select('accountStatus').lean();
  if (!before) {
    return res.status(404).json({ success: false, message: 'User not found' });
  }
  await User.updateOne({ _id: uid }, { $set: { accountStatus: 'suspended' } });
  if (typeof req.app.locals.disconnectUserSocket === 'function') {
    req.app.locals.disconnectUserSocket(uid, 'ACCOUNT_SUSPENDED');
  }
  await recordAudit({
    actor: req.admin,
    action: 'user:ban',
    targetType: 'user',
    targetId: uid,
    before,
    after: { accountStatus: 'suspended' },
    reason,
    ip: req.ip,
  });
  return res.status(200).json({ success: true, data: { accountStatus: 'suspended' } });
});

router.post('/users/:id/unban', requireAdminPermission('users:ban'), async (req, res) => {
  const uid = req.params.id;
  const { reason } = req.body || {};
  if (!reason || !String(reason).trim()) {
    return res.status(400).json({ success: false, message: 'Reason is required.' });
  }
  const before = await User.findById(uid).select('accountStatus').lean();
  if (!before) {
    return res.status(404).json({ success: false, message: 'User not found' });
  }
  await User.updateOne({ _id: uid }, { $set: { accountStatus: 'active' } });
  await recordAudit({
    actor: req.admin,
    action: 'user:unban',
    targetType: 'user',
    targetId: uid,
    before,
    after: { accountStatus: 'active' },
    reason,
    ip: req.ip,
  });
  return res.status(200).json({ success: true, data: { accountStatus: 'active' } });
});

router.post('/users/:id/tags', requireAdminPermission('users:tags'), async (req, res) => {
  const { tagId, reason } = req.body || {};
  const result = await grantTagToUser({
    userId: req.params.id,
    tagId,
    grantedBy: req.admin.email,
    isAdmin: true,
  });
  if (!result.ok) {
    return res.status(result.status || 400).json({
      success: false,
      code: result.code,
      message: result.message,
    });
  }
  await recordAudit({
    actor: req.admin,
    action: 'user:grant_tag',
    targetType: 'user',
    targetId: req.params.id,
    after: { tagId },
    reason: reason || 'Admin tag grant',
    ip: req.ip,
  });
  return res.status(200).json({ success: true, data: result.tag });
});

// --- Wallet Adjustments & Two-Person Approvals ---
async function executeAdjustment({ userId, currency, amount, key }) {
  if (currency === 'gems') {
    return amount > 0
      ? creditGems({
          userId,
          amount,
          reason: 'admin_adjustment',
          refType: 'admin_adjustment',
          refId: key,
          idempotencyKey: key,
        })
      : debitGems({
          userId,
          amount: Math.abs(amount),
          reason: 'admin_adjustment',
          refType: 'admin_adjustment',
          refId: key,
          idempotencyKey: key,
        });
  }
  return amount > 0
    ? creditCoins({
        userId,
        amount,
        reason: 'admin_adjustment',
        refType: 'admin_adjustment',
        refId: key,
        idempotencyKey: key,
      })
    : debitCoins({
        userId,
        amount: Math.abs(amount),
        reason: 'admin_adjustment',
        refType: 'admin_adjustment',
        refId: key,
        idempotencyKey: key,
      });
}

router.post('/wallet/adjust', requireAdminPermission('wallet:adjust'), async (req, res) => {
  const { targetUserId, currency = 'coins', amount, reason } = req.body || {};
  const num = Number(amount);
  if (!targetUserId || !Number.isInteger(num) || num === 0 || !String(reason || '').trim()) {
    return res.status(400).json({
      success: false,
      message: 'targetUserId, non-zero integer amount, and reason are required.',
    });
  }
  if (!['coins', 'gems'].includes(currency)) {
    return res.status(400).json({ success: false, message: 'currency must be coins or gems' });
  }

  const absAmount = Math.abs(num);
  const needsApproval =
    req.admin.role !== 'admin' &&
    ((currency === 'coins' && absAmount > SUPPORT_MAX_COINS_DIRECT) ||
      (currency === 'gems' && absAmount > SUPPORT_MAX_GEMS_DIRECT));

  if (needsApproval) {
    const approval = await AdminApproval.create({
      requesterId: req.admin.adminId,
      requesterEmail: req.admin.email,
      requesterRole: req.admin.role,
      targetUserId: String(targetUserId),
      currency,
      amount: num,
      reason: String(reason).trim(),
      status: 'pending',
    });
    await recordAudit({
      actor: req.admin,
      action: 'wallet:request_approval',
      targetType: 'user',
      targetId: targetUserId,
      after: { approvalId: approval._id, currency, amount: num },
      reason,
      ip: req.ip,
    });
    return res.status(202).json({
      success: true,
      pendingApproval: true,
      data: approval,
    });
  }

  const key = `admin:adj:${crypto.randomBytes(8).toString('hex')}`;
  const result = await executeAdjustment({
    userId: String(targetUserId),
    currency,
    amount: num,
    key,
  });
  if (!result.ok) {
    return res.status(400).json({ success: false, code: result.code, message: result.message });
  }
  await recordAudit({
    actor: req.admin,
    action: 'wallet:adjust',
    targetType: 'user',
    targetId: targetUserId,
    after: { currency, amount: num, idempotencyKey: key },
    reason,
    ip: req.ip,
  });
  return res.status(200).json({ success: true, data: result.wallet });
});

router.get('/approvals', requireAdminPermission('approvals:decide'), async (_req, res) => {
  const items = await AdminApproval.find({}).sort({ createdAt: -1 }).limit(50).lean();
  return res.status(200).json({ success: true, data: { approvals: items } });
});

router.post('/approvals/:id/decide', requireAdminPermission('approvals:decide'), async (req, res) => {
  const { decision } = req.body || {};
  if (!['approved', 'rejected'].includes(decision)) {
    return res.status(400).json({ success: false, message: 'decision must be approved or rejected' });
  }
  const doc = await AdminApproval.findById(req.params.id);
  if (!doc || doc.status !== 'pending') {
    return res.status(404).json({ success: false, message: 'Pending approval not found' });
  }
  if (doc.requesterId === req.admin.adminId) {
    return res.status(403).json({
      success: false,
      code: 'SELF_APPROVAL_FORBIDDEN',
      message: 'A different admin must approve this request.',
    });
  }

  doc.status = decision;
  doc.approverId = req.admin.adminId;
  doc.approverEmail = req.admin.email;
  doc.resolvedAt = new Date();

  if (decision === 'approved') {
    const key = `admin:approval:${doc._id}`;
    doc.executionKey = key;
    const adj = await executeAdjustment({
      userId: doc.targetUserId,
      currency: doc.currency,
      amount: doc.amount,
      key,
    });
    if (!adj.ok) {
      return res.status(400).json({ success: false, code: adj.code, message: adj.message });
    }
  }
  await doc.save();

  await recordAudit({
    actor: req.admin,
    action: `approval:${decision}`,
    targetType: 'admin_approval',
    targetId: doc._id,
    after: { decision, amount: doc.amount, currency: doc.currency },
    reason: doc.reason,
    ip: req.ip,
  });
  return res.status(200).json({ success: true, data: doc });
});

// --- Reports & Disputes ---
router.get('/reports', requireAdminPermission('reports:read'), async (_req, res) => {
  const reports = await Report.find({}).sort({ createdAt: -1 }).limit(50).lean();
  return res.status(200).json({ success: true, data: { reports } });
});

router.patch('/reports/:id', requireAdminPermission('reports:write'), async (req, res) => {
  const { status, reason } = req.body || {};
  if (!['open', 'reviewed', 'resolved'].includes(status)) {
    return res.status(400).json({ success: false, message: 'Invalid status' });
  }
  const updated = await Report.findByIdAndUpdate(
    req.params.id,
    { $set: { status } },
    { returnDocument: 'after' },
  ).lean();
  if (!updated) return res.status(404).json({ success: false, message: 'Report not found' });
  await recordAudit({
    actor: req.admin,
    action: 'report:update',
    targetType: 'report',
    targetId: req.params.id,
    after: { status },
    reason: reason || 'Report triaged',
    ip: req.ip,
  });
  return res.status(200).json({ success: true, data: updated });
});

router.get('/disputes', requireAdminPermission('disputes:read'), async (_req, res) => {
  const disputes = await Dispute.find({}).sort({ createdAt: -1 }).limit(50).lean();
  return res.status(200).json({ success: true, data: { disputes } });
});

router.post('/disputes', requireAdminPermission('disputes:write'), async (req, res) => {
  const { userId, type, matchId, tournamentId, description } = req.body || {};
  const doc = await Dispute.create({
    userId: String(userId),
    type,
    matchId: matchId || null,
    tournamentId: tournamentId || null,
    description: String(description || ''),
    status: 'OPEN',
  });
  await recordAudit({
    actor: req.admin,
    action: 'dispute:create',
    targetType: 'dispute',
    targetId: doc._id,
    after: { type, status: 'OPEN' },
    ip: req.ip,
  });
  return res.status(201).json({ success: true, data: doc });
});

router.patch('/disputes/:id', requireAdminPermission('disputes:write'), async (req, res) => {
  const { status, note, reason } = req.body || {};
  const doc = await Dispute.findById(req.params.id);
  if (!doc) return res.status(404).json({ success: false, message: 'Dispute not found' });
  const before = { status: doc.status };
  if (status && ['OPEN', 'IN_REVIEW', 'RESOLVED', 'ESCALATED'].includes(status)) {
    doc.status = status;
  }
  if (note) {
    doc.notes.push({ authorId: req.admin.adminId, text: String(note) });
  }
  await doc.save();
  await recordAudit({
    actor: req.admin,
    action: 'dispute:update',
    targetType: 'dispute',
    targetId: doc._id,
    before,
    after: { status: doc.status },
    reason: reason || note || 'Dispute updated',
    ip: req.ip,
  });
  return res.status(200).json({ success: true, data: doc });
});

// --- Config Versioning & Rollback ---
router.get('/config', requireAdminPermission('config:read'), async (_req, res) => {
  const versions = await Config.find({}).sort({ key: 1, version: -1 }).lean();
  return res.status(200).json({ success: true, data: { versions } });
});

router.post('/config', requireAdminPermission('config:write'), async (req, res) => {
  const { key, value, reason } = req.body || {};
  if (!key || !value || typeof value !== 'object') {
    return res.status(400).json({ success: false, message: 'key and object value required.' });
  }
  const latest = await Config.findOne({ key }).sort({ version: -1 }).lean();
  const nextVer = (latest?.version || 0) + 1;
  const created = await Config.create({
    key,
    version: nextVer,
    value,
    updatedBy: req.admin.email,
  });
  await recordAudit({
    actor: req.admin,
    action: 'config:create_version',
    targetType: 'config',
    targetId: `${key}:v${nextVer}`,
    before: latest?.value || null,
    after: value,
    reason: reason || 'Config version published',
    ip: req.ip,
  });
  return res.status(201).json({ success: true, data: created });
});

router.post('/config/rollback', requireAdminPermission('config:write'), async (req, res) => {
  const { key, targetVersion, reason } = req.body || {};
  const target = await Config.findOne({ key, version: Number(targetVersion) }).lean();
  if (!target) {
    return res.status(404).json({ success: false, message: 'Target config version not found.' });
  }
  const latest = await Config.findOne({ key }).sort({ version: -1 }).lean();
  const nextVer = (latest?.version || 0) + 1;
  const created = await Config.create({
    key,
    version: nextVer,
    value: target.value,
    updatedBy: req.admin.email,
  });
  await recordAudit({
    actor: req.admin,
    action: 'config:rollback',
    targetType: 'config',
    targetId: `${key}:v${nextVer}`,
    before: latest?.value || null,
    after: target.value,
    reason: reason || `Rollback to v${targetVersion}`,
    ip: req.ip,
  });
  return res.status(200).json({ success: true, data: created });
});

// --- Tournaments Admin ---
router.get('/tournaments', requireAdminPermission('tournaments:read'), async (_req, res) => {
  const items = await Tournament.find({}).sort({ createdAt: -1 }).limit(50).lean();
  return res.status(200).json({ success: true, data: { tournaments: items } });
});

router.post('/tournaments', requireAdminPermission('tournaments:write'), async (req, res) => {
  const resCreate = await createTournament({
    ...(req.body || {}),
    createdBy: req.admin.email,
  });
  if (!resCreate.ok) {
    return res.status(resCreate.status || 400).json({
      success: false,
      code: resCreate.code,
      message: resCreate.message,
    });
  }
  await recordAudit({
    actor: req.admin,
    action: 'tournament:create',
    targetType: 'tournament',
    targetId: resCreate.tournament.tournamentId,
    after: { title: resCreate.tournament.title, format: resCreate.tournament.format },
    ip: req.ip,
  });
  return res.status(201).json({ success: true, data: resCreate.tournament });
});

router.post('/tournaments/:id/open', requireAdminPermission('tournaments:write'), async (req, res) => {
  const r = await openTournamentRegistration(req.params.id);
  if (!r.ok) return res.status(400).json({ success: false, message: r.message });
  await recordAudit({
    actor: req.admin,
    action: 'tournament:open',
    targetType: 'tournament',
    targetId: req.params.id,
    ip: req.ip,
  });
  return res.status(200).json({ success: true, data: r.tournament });
});

router.post('/tournaments/:id/cancel', requireAdminPermission('tournaments:write'), async (req, res) => {
  const r = await cancelTournament(req.params.id, req.body?.reason || 'Cancelled by admin');
  if (!r.ok) return res.status(400).json({ success: false, message: r.message });
  await recordAudit({
    actor: req.admin,
    action: 'tournament:cancel',
    targetType: 'tournament',
    targetId: req.params.id,
    reason: req.body?.reason || 'Cancelled by admin',
    ip: req.ip,
  });
  return res.status(200).json({ success: true, data: r.tournament });
});

// --- Match Replay ---
router.get('/matches/:matchId/replay', requireAdminPermission('matches:read'), async (req, res) => {
  const seq = req.query.seq !== undefined ? Number(req.query.seq) : null;
  const r = await replayMatchById(req.params.matchId, seq);
  if (!r.ok) return res.status(r.status || 404).json({ success: false, message: r.message });
  return res.status(200).json({ success: true, data: r });
});

// --- Announcements ---
router.get('/announcements', requireAdminPermission('dashboard:read'), async (_req, res) => {
  const items = await Announcement.find({}).sort({ createdAt: -1 }).limit(30).lean();
  return res.status(200).json({ success: true, data: { announcements: items } });
});

router.post('/announcements', requireAdminPermission('announcements:write'), async (req, res) => {
  const { title, body, language = 'all', active = true } = req.body || {};
  if (!title || !body) {
    return res.status(400).json({ success: false, message: 'title and body required' });
  }
  const created = await Announcement.create({
    title,
    body,
    language,
    active: Boolean(active),
    createdBy: req.admin.email,
  });
  await recordAudit({
    actor: req.admin,
    action: 'announcement:create',
    targetType: 'announcement',
    targetId: created._id,
    after: { title, language },
    ip: req.ip,
  });
  return res.status(201).json({ success: true, data: created });
});

router.delete('/announcements/:id', requireAdminPermission('announcements:write'), async (req, res) => {
  await Announcement.deleteOne({ _id: req.params.id });
  await recordAudit({
    actor: req.admin,
    action: 'announcement:delete',
    targetType: 'announcement',
    targetId: req.params.id,
    ip: req.ip,
  });
  return res.status(200).json({ success: true });
});

// --- Fair Play & Reward Holds ---
router.get('/fairplay/flags', requireAdminPermission('reports:read'), async (req, res) => {
  const severity = req.query.severity ? String(req.query.severity) : null;
  const filter = severity ? { severity } : {};
  const flags = await FairPlayFlag.find(filter).sort({ createdAt: -1 }).limit(100).lean();
  return res.status(200).json({ success: true, data: { flags } });
});

router.patch('/fairplay/flags/:id', requireAdminPermission('reports:write'), async (req, res) => {
  const { status, note } = req.body || {};
  if (!['OPEN', 'DISMISSED', 'CONFIRMED', 'ESCALATED'].includes(status)) {
    return res.status(400).json({ success: false, message: 'Invalid flag status' });
  }
  const updated = await FairPlayFlag.findOneAndUpdate(
    { flagId: req.params.id },
    { $set: { status, reviewNote: String(note || ''), reviewedBy: req.admin.email, reviewedAt: new Date() } },
    { returnDocument: 'after' },
  ).lean();
  if (!updated) return res.status(404).json({ success: false, message: 'Flag not found' });
  await recordAudit({
    actor: req.admin,
    action: 'fairplay:review_flag',
    targetType: 'fairplay_flag',
    targetId: req.params.id,
    after: { status },
    reason: note || 'Flag reviewed',
    ip: req.ip,
  });
  return res.status(200).json({ success: true, data: updated });
});

router.get('/fairplay/holds', requireAdminPermission('reports:read'), async (_req, res) => {
  const holds = await RewardHold.find({}).sort({ createdAt: -1 }).limit(100).lean();
  return res.status(200).json({ success: true, data: { holds } });
});

router.post('/fairplay/holds/:id/release', requireAdminPermission('wallet:adjust'), async (req, res) => {
  const { reason } = req.body || {};
  const r = await releaseRewardHold({
    holdId: req.params.id,
    actorEmail: req.admin.email,
    reason,
  });
  if (!r.ok) return res.status(r.status || 400).json({ success: false, message: r.message });
  await recordAudit({
    actor: req.admin,
    action: 'fairplay:release_hold',
    targetType: 'reward_hold',
    targetId: req.params.id,
    after: { status: 'RELEASED' },
    reason,
    ip: req.ip,
  });
  return res.status(200).json({ success: true, data: r.hold });
});

router.post('/fairplay/holds/:id/reject', requireAdminPermission('reports:write'), async (req, res) => {
  const { reason } = req.body || {};
  const r = await rejectRewardHold({
    holdId: req.params.id,
    actorEmail: req.admin.email,
    reason,
  });
  if (!r.ok) return res.status(r.status || 400).json({ success: false, message: r.message });
  await recordAudit({
    actor: req.admin,
    action: 'fairplay:reject_hold',
    targetType: 'reward_hold',
    targetId: req.params.id,
    after: { status: 'REJECTED' },
    reason,
    ip: req.ip,
  });
  return res.status(200).json({ success: true, data: r.hold });
});

// --- Audit Logs ---
router.get('/audit-logs', requireAdminPermission('audit:read'), async (req, res) => {
  const action = req.query.action ? String(req.query.action) : null;
  const filter = action ? { action } : {};
  const logs = await AuditLog.find(filter).sort({ createdAt: -1 }).limit(100).lean();
  return res.status(200).json({ success: true, data: { logs } });
});

// --- Admins management (admin role only) ---
router.get('/admins', requireAdminPermission('admins:manage'), async (_req, res) => {
  const admins = await AdminUser.find({}).select('-passwordHash -totpSecret').lean();
  return res.status(200).json({ success: true, data: { admins } });
});

router.post('/admins', requireAdminPermission('admins:manage'), async (req, res) => {
  const { email, name, role = 'support', password } = req.body || {};
  if (!email || !name || !password || String(password).length < 10 || !ADMIN_ROLES.includes(role)) {
    return res.status(400).json({ success: false, message: 'Valid email, name, role, and >=10 char password required.' });
  }
  const created = await AdminUser.create({
    email: String(email).trim().toLowerCase(),
    name: String(name).trim(),
    role,
    passwordHash: hashAdminPassword(String(password)),
    mustChangePassword: true,
  });
  await recordAudit({
    actor: req.admin,
    action: 'admin:create_user',
    targetType: 'admin_user',
    targetId: created._id,
    after: { email: created.email, role: created.role },
    ip: req.ip,
  });
  return res.status(201).json({
    success: true,
    data: { id: created._id, email: created.email, name: created.name, role: created.role },
  });
});

export default router;
