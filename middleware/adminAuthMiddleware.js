import { hasPermission, validateAdminSession } from '../services/adminAuthService.js';

export const ADMIN_COOKIE_NAME = 'ludo_admin_sid';

export function parseCookies(cookieHeader) {
  const out = {};
  if (!cookieHeader || typeof cookieHeader !== 'string') return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    out[k] = decodeURIComponent(v);
  }
  return out;
}

export async function adminAuthMiddleware(req, res, next) {
  try {
    const cookies = parseCookies(req.headers.cookie);
    const sid = cookies[ADMIN_COOKIE_NAME];
    if (!sid) {
      return res.status(401).json({
        success: false,
        code: 'ADMIN_AUTH_REQUIRED',
        message: 'Admin authentication required.',
      });
    }

    const session = await validateAdminSession(sid);
    if (!session) {
      return res.status(401).json({
        success: false,
        code: 'ADMIN_SESSION_EXPIRED',
        message: 'Admin session expired.',
      });
    }

    const mutating = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method);
    if (mutating) {
      const csrfHeader = req.headers['x-csrf-token'];
      if (!csrfHeader || csrfHeader !== session.csrfToken) {
        return res.status(403).json({
          success: false,
          code: 'CSRF_INVALID',
          message: 'Invalid or missing CSRF token.',
        });
      }
    }

    req.admin = session;
    return next();
  } catch (err) {
    console.error('Admin auth error:', err.message);
    return res.status(500).json({ success: false, message: 'Admin auth error' });
  }
}

export function requireAdminPermission(permission) {
  return (req, res, next) => {
    if (!req.admin || !hasPermission(req.admin.role, permission)) {
      return res.status(403).json({
        success: false,
        code: 'FORBIDDEN',
        message: `Permission ${permission} required.`,
      });
    }
    return next();
  };
}
