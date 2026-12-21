import crypto from 'node:crypto';
import AdminSession from '../models/AdminSession.js';
import AdminUser from '../models/AdminUser.js';
import AuditLog from '../models/AuditLog.js';

const IDLE_TIMEOUT_MS = 30 * 60_000;
const LOCKOUT_MAX_ATTEMPTS = 5;
const LOCKOUT_DURATION_MS = 15 * 60_000;
const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export const ADMIN_ROLES = ['admin', 'support', 'moderator', 'analyst'];

export const ROLE_PERMISSIONS = {
  admin: new Set([
    'dashboard:read',
    'users:read',
    'users:ban',
    'users:tags',
    'wallet:adjust',
    'approvals:decide',
    'reports:read',
    'reports:write',
    'disputes:read',
    'disputes:write',
    'config:read',
    'config:write',
    'tournaments:read',
    'tournaments:write',
    'matches:read',
    'announcements:write',
    'audit:read',
    'admins:manage',
  ]),
  support: new Set([
    'dashboard:read',
    'users:read',
    'wallet:adjust',
    'reports:read',
    'disputes:read',
    'disputes:write',
    'matches:read',
    'tournaments:read',
    'config:read',
  ]),
  moderator: new Set([
    'dashboard:read',
    'users:read',
    'users:ban',
    'users:tags',
    'reports:read',
    'reports:write',
    'disputes:read',
    'disputes:write',
    'matches:read',
    'announcements:write',
  ]),
  analyst: new Set([
    'dashboard:read',
    'users:read',
    'matches:read',
    'tournaments:read',
    'config:read',
    'audit:read',
  ]),
};

export function hasPermission(role, permission) {
  return Boolean(ROLE_PERMISSIONS[role]?.has(permission));
}

export function hashAdminPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

export function verifyAdminPassword(password, storedHash) {
  if (!storedHash || typeof storedHash !== 'string') return false;
  const parts = storedHash.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, hexHash] = parts;
  const derived = crypto.scryptSync(password, salt, 64);
  const expected = Buffer.from(hexHash, 'hex');
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

export function generateTotpSecret() {
  const bytes = crypto.randomBytes(20);
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return out;
}

function base32ToBuffer(base32) {
  const clean = String(base32 || '').toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = 0;
  let value = 0;
  const bytes = [];
  for (const ch of clean) {
    const idx = BASE32_ALPHABET.indexOf(ch);
    if (idx === -1) continue;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

export function generateTotpCode(secret, timeMs = Date.now()) {
  const key = base32ToBuffer(secret);
  const counter = Math.floor(timeMs / 1000 / 30);
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(counter));
  const hmac = crypto.createHmac('sha1', key).update(buf).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const code =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);
  return String(code % 1_000_000).padStart(6, '0');
}

export function verifyTotpCode(secret, code, timeMs = Date.now()) {
  const clean = String(code || '').trim();
  if (!/^\d{6}$/.test(clean)) return false;
  for (const step of [-1, 0, 1]) {
    if (generateTotpCode(secret, timeMs + step * 30_000) === clean) {
      return true;
    }
  }
  return false;
}

function redactSecrets(obj) {
  if (!obj || typeof obj !== 'object') return obj;
  const sensitive = new Set([
    'password',
    'passwordHash',
    'totpSecret',
    'csrfToken',
    'token',
    'secret',
  ]);
  const clone = Array.isArray(obj) ? [...obj] : { ...obj };
  if (!Array.isArray(clone)) {
    for (const k of Object.keys(clone)) {
      if (sensitive.has(k)) {
        clone[k] = '[REDACTED]';
      } else if (clone[k] && typeof clone[k] === 'object') {
        clone[k] = redactSecrets(clone[k]);
      }
    }
  }
  return clone;
}

export async function recordAudit({
  actor,
  action,
  targetType,
  targetId = null,
  before = null,
  after = null,
  reason = '',
  ip = '',
}) {
  return AuditLog.create({
    actorId: String(actor.adminId || actor._id),
    actorEmail: actor.email,
    actorRole: actor.role,
    action,
    targetType,
    targetId: targetId ? String(targetId) : null,
    before: redactSecrets(before),
    after: redactSecrets(after),
    reason: String(reason || '').slice(0, 300),
    ip: String(ip || ''),
  });
}

export async function loginAdmin({ email, password, totpCode }) {
  const cleanEmail = String(email || '').trim().toLowerCase();
  const admin = await AdminUser.findOne({ email: cleanEmail }).select(
    '+passwordHash +totpSecret',
  );

  if (!admin || !admin.active) {
    return {
      ok: false,
      status: 401,
      code: 'INVALID_CREDENTIALS',
      message: 'Invalid admin credentials.',
    };
  }

  if (admin.lockedUntil && admin.lockedUntil.getTime() > Date.now()) {
    return {
      ok: false,
      status: 429,
      code: 'ACCOUNT_LOCKED',
      message: 'Too many failed attempts. Account temporarily locked.',
    };
  }

  const validPw = verifyAdminPassword(String(password || ''), admin.passwordHash);
  if (!validPw) {
    const nextFails = (admin.failedAttempts || 0) + 1;
    const lockUntil =
      nextFails >= LOCKOUT_MAX_ATTEMPTS
        ? new Date(Date.now() + LOCKOUT_DURATION_MS)
        : null;
    await AdminUser.updateOne(
      { _id: admin._id },
      { $set: { failedAttempts: nextFails, lockedUntil: lockUntil } },
    );
    return {
      ok: false,
      status: lockUntil ? 429 : 401,
      code: lockUntil ? 'ACCOUNT_LOCKED' : 'INVALID_CREDENTIALS',
      message: lockUntil
        ? 'Too many failed attempts. Account temporarily locked.'
        : 'Invalid admin credentials.',
    };
  }

  if (admin.totpEnabled) {
    if (!verifyTotpCode(admin.totpSecret, totpCode)) {
      return {
        ok: false,
        status: 401,
        code: 'TOTP_REQUIRED',
        message: 'Valid 2FA authenticator code is required.',
      };
    }
  }

  await AdminUser.updateOne(
    { _id: admin._id },
    { $set: { failedAttempts: 0, lockedUntil: null } },
  );

  const sessionId = crypto.randomBytes(32).toString('hex');
  const csrfToken = crypto.randomBytes(24).toString('hex');
  const now = new Date();
  const expiresAt = new Date(now.getTime() + IDLE_TIMEOUT_MS);

  await AdminSession.create({
    sessionId,
    adminId: admin._id.toString(),
    email: admin.email,
    role: admin.role,
    csrfToken,
    lastActivityAt: now,
    expiresAt,
  });

  return {
    ok: true,
    sessionId,
    csrfToken,
    admin: {
      adminId: admin._id.toString(),
      email: admin.email,
      name: admin.name,
      role: admin.role,
      mustChangePassword: admin.mustChangePassword,
      totpEnabled: admin.totpEnabled,
    },
  };
}

export async function validateAdminSession(sessionId, idleTimeoutMs = IDLE_TIMEOUT_MS) {
  if (!sessionId) return null;
  const session = await AdminSession.findOne({ sessionId }).lean();
  if (!session) return null;

  const now = Date.now();
  if (
    new Date(session.expiresAt).getTime() <= now ||
    now - new Date(session.lastActivityAt).getTime() > idleTimeoutMs
  ) {
    await AdminSession.deleteOne({ sessionId }).catch(() => {});
    return null;
  }

  const admin = await AdminUser.findById(session.adminId).lean();
  if (!admin || !admin.active) {
    return null;
  }

  await AdminSession.updateOne(
    { sessionId },
    {
      $set: {
        lastActivityAt: new Date(now),
        expiresAt: new Date(now + idleTimeoutMs),
      },
    },
  );

  return {
    sessionId: session.sessionId,
    csrfToken: session.csrfToken,
    adminId: admin._id.toString(),
    email: admin.email,
    name: admin.name,
    role: admin.role,
    mustChangePassword: admin.mustChangePassword,
    totpEnabled: admin.totpEnabled,
  };
}
