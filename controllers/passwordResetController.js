import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import User from '../models/User.js';
import PasswordResetOtp from '../models/PasswordResetOtp.js';
import {
  isEmailDeliveryConfigured,
  sendPasswordResetOtpEmail,
} from '../services/emailService.js';

const OTP_TTL_MS = 10 * 60 * 1000;
const RESEND_COOLDOWN_MS = 60 * 1000;
const MAX_VERIFY_ATTEMPTS = 5;
const IP_WINDOW_MS = 15 * 60 * 1000;
const IP_MAX_REQUESTS = 15;

const ipHits = new Map();

function isRateLimited(ip) {
  const now = Date.now();
  const key = ip || 'unknown';
  const entry = ipHits.get(key);
  if (!entry || entry.resetAt <= now) {
    ipHits.set(key, { count: 1, resetAt: now + IP_WINDOW_MS });
    return false;
  }
  entry.count += 1;
  return entry.count > IP_MAX_REQUESTS;
}

function getSecret() {
  return process.env.JWT_SECRET || 'ludo_arena_otp_fallback_secret';
}

function hashValue(raw) {
  return crypto.createHmac('sha256', getSecret()).update(String(raw)).digest('hex');
}

function safeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) {
    return false;
  }
  return crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
}

function normalizeEmail(raw) {
  if (typeof raw !== 'string') return '';
  return raw.trim().toLowerCase();
}

function isValidEmail(email) {
  return email.length > 0 && email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

export async function forgotPassword(req, res, deps = {}) {
  try {
    if (isRateLimited(req.ip)) {
      return res.status(429).json({
        success: false,
        code: 'RATE_LIMITED',
        message: 'Too many recovery requests. Please wait and try again.',
      });
    }

    const email = normalizeEmail(req.body?.email);
    if (!isValidEmail(email)) {
      return res.status(400).json({
        success: false,
        message: 'Please enter a valid email address.',
      });
    }

    const sendEmailFn = deps.sendEmail ?? sendPasswordResetOtpEmail;
    const isConfiguredFn = deps.isConfigured ?? isEmailDeliveryConfigured;

    if (!isConfiguredFn()) {
      return res.status(503).json({
        success: false,
        code: 'EMAIL_SERVICE_NOT_CONFIGURED',
        message:
          'Email delivery is not configured on the server. Please configure an email provider to receive recovery codes.',
      });
    }

    const user = await User.findOne({ email, accountStatus: 'active' });
    if (user) {
      const latest = await PasswordResetOtp.findOne({
        email,
        consumedAt: null,
      }).sort({ createdAt: -1 });

      const now = Date.now();
      if (latest && latest.resendAvailableAt && latest.resendAvailableAt.getTime() > now) {
        const waitSec = Math.ceil((latest.resendAvailableAt.getTime() - now) / 1000);
        return res.status(429).json({
          success: false,
          code: 'RESEND_COOLDOWN',
          message: `Please wait ${waitSec}s before requesting another code.`,
          data: { cooldownSeconds: waitSec },
        });
      }

      // Invalidate any previous unconsumed OTPs for this email
      await PasswordResetOtp.updateMany(
        { email, consumedAt: null },
        { $set: { consumedAt: new Date() } },
      );

      const code = String(crypto.randomInt(100000, 1000000));
      const expiresAt = new Date(now + OTP_TTL_MS);
      const resendAvailableAt = new Date(now + RESEND_COOLDOWN_MS);

      const otpDoc = await PasswordResetOtp.create({
        userId: user._id,
        email,
        otpHash: hashValue(`${email}:${code}`),
        attempts: 0,
        maxAttempts: MAX_VERIFY_ATTEMPTS,
        resendAvailableAt,
        expiresAt,
      });

      try {
        await sendEmailFn({
          to: email,
          code,
          expiresMinutes: Math.round(OTP_TTL_MS / 60000),
        });
      } catch (deliveryErr) {
        await PasswordResetOtp.deleteOne({ _id: otpDoc._id }).catch(() => {});
        console.error('Password reset email delivery failed:', deliveryErr?.message);
        return res.status(502).json({
          success: false,
          code: 'EMAIL_DELIVERY_FAILED',
          message: 'Unable to send recovery email right now. Please try again shortly.',
        });
      }
    }

    return res.status(200).json({
      success: true,
      message: 'If an account matches that email, a verification code has been sent.',
      data: {
        cooldownSeconds: Math.round(RESEND_COOLDOWN_MS / 1000),
        expiresInSeconds: Math.round(OTP_TTL_MS / 1000),
      },
    });
  } catch (err) {
    console.error('Forgot password error:', err.message);
    return res.status(500).json({
      success: false,
      message: 'Unable to initiate password recovery right now.',
    });
  }
}

export async function verifyResetOtp(req, res) {
  try {
    if (isRateLimited(req.ip)) {
      return res.status(429).json({
        success: false,
        code: 'RATE_LIMITED',
        message: 'Too many verification attempts. Please try again later.',
      });
    }

    const email = normalizeEmail(req.body?.email);
    const code = typeof req.body?.code === 'string' ? req.body.code.trim() : '';

    if (!isValidEmail(email) || !/^\d{6}$/.test(code)) {
      return res.status(400).json({
        success: false,
        message: 'Enter a valid email and 6-digit verification code.',
      });
    }

    const record = await PasswordResetOtp.findOne({
      email,
      consumedAt: null,
    }).sort({ createdAt: -1 });

    if (!record || record.expiresAt.getTime() <= Date.now()) {
      return res.status(400).json({
        success: false,
        code: 'INVALID_OR_EXPIRED_OTP',
        message: 'Verification code is invalid or expired. Request a new code.',
      });
    }

    if (record.attempts >= record.maxAttempts) {
      return res.status(429).json({
        success: false,
        code: 'MAX_ATTEMPTS_EXCEEDED',
        message: 'Too many incorrect attempts. Please request a new code.',
      });
    }

    const expectedHash = hashValue(`${email}:${code}`);
    if (!safeEqualHex(record.otpHash, expectedHash)) {
      record.attempts += 1;
      await record.save();
      return res.status(400).json({
        success: false,
        code: 'INVALID_OR_EXPIRED_OTP',
        message: 'Verification code is invalid or expired. Request a new code.',
      });
    }

    const resetToken = crypto.randomBytes(32).toString('hex');
    record.resetTokenHash = hashValue(resetToken);
    record.verifiedAt = new Date();
    await record.save();

    return res.status(200).json({
      success: true,
      message: 'Verified successfully. You can now set your new password.',
      data: { resetToken },
    });
  } catch (err) {
    console.error('Verify reset OTP error:', err.message);
    return res.status(500).json({
      success: false,
      message: 'Unable to verify code right now.',
    });
  }
}

export async function resetPassword(req, res) {
  try {
    const email = normalizeEmail(req.body?.email);
    const resetToken =
      typeof req.body?.resetToken === 'string' ? req.body.resetToken.trim() : '';
    const newPassword = req.body?.newPassword;
    const confirmPassword = req.body?.confirmPassword;

    if (!isValidEmail(email) || !resetToken) {
      return res.status(400).json({
        success: false,
        message: 'Valid email and verification token are required.',
      });
    }

    if (typeof newPassword !== 'string' || typeof confirmPassword !== 'string') {
      return res.status(400).json({
        success: false,
        message: 'New password and confirmation are required.',
      });
    }

    if (newPassword !== confirmPassword) {
      return res.status(400).json({
        success: false,
        message: 'Passwords do not match.',
      });
    }

    const passwordBytes = Buffer.byteLength(newPassword, 'utf8');
    if (passwordBytes < 8 || passwordBytes > 72) {
      return res.status(400).json({
        success: false,
        message: 'Password must be 8-72 bytes long.',
      });
    }

    const record = await PasswordResetOtp.findOne({
      email,
      consumedAt: null,
      verifiedAt: { $ne: null },
    }).sort({ createdAt: -1 });

    if (
      !record ||
      !record.resetTokenHash ||
      record.expiresAt.getTime() <= Date.now()
    ) {
      return res.status(400).json({
        success: false,
        code: 'RESET_TOKEN_INVALID',
        message: 'Reset session expired or invalid. Please verify again.',
      });
    }

    const tokenHash = hashValue(resetToken);
    if (!safeEqualHex(record.resetTokenHash, tokenHash)) {
      return res.status(400).json({
        success: false,
        code: 'RESET_TOKEN_INVALID',
        message: 'Reset session expired or invalid. Please verify again.',
      });
    }

    const user = await User.findById(record.userId);
    if (!user || user.accountStatus !== 'active') {
      return res.status(400).json({
        success: false,
        message: 'Unable to update password for this account.',
      });
    }

    // Consume the reset credential atomically before updating password
    record.consumedAt = new Date();
    record.resetTokenHash = null;
    await record.save();

    user.passwordHash = await bcrypt.hash(newPassword, 12);
    user.passwordChangedAt = new Date();
    await user.save();

    return res.status(200).json({
      success: true,
      message: 'Password updated! You can now log in with your new password.',
    });
  } catch (err) {
    console.error('Reset password error:', err.message);
    return res.status(500).json({
      success: false,
      message: 'Unable to reset password right now.',
    });
  }
}
