import assert from 'node:assert/strict';
import test from 'node:test';
import bcrypt from 'bcryptjs';
import mongoose from 'mongoose';
import User from '../models/User.js';
import PasswordResetOtp from '../models/PasswordResetOtp.js';
import {
  forgotPassword,
  verifyResetOtp,
  resetPassword,
} from '../controllers/passwordResetController.js';
import { isEmailDeliveryConfigured } from '../services/emailService.js';

const MONGO_URI =
  process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/ludo_arena_pw_reset_test';

function makeRes() {
  const out = { statusCode: 200, body: null };
  return {
    out,
    status(code) {
      out.statusCode = code;
      return this;
    },
    json(payload) {
      out.body = payload;
      return this;
    },
  };
}

test('Password Reset OTP full lifecycle', async (t) => {
  await mongoose.connect(MONGO_URI);
  await User.deleteMany({ email: /^pwtest_/ });
  await PasswordResetOtp.deleteMany({ email: /^pwtest_/ });

  const oldHash = await bcrypt.hash('OldPass123!', 10);
  const user = await User.create({
    username: 'pwtest_user1',
    email: 'pwtest_user1@example.com',
    passwordHash: oldHash,
    accountStatus: 'active',
  });

  t.after(async () => {
    await User.deleteMany({ email: /^pwtest_/ });
    await PasswordResetOtp.deleteMany({ email: /^pwtest_/ });
    await mongoose.disconnect();
  });

  await t.test('isEmailDeliveryConfigured detects SMTP, Resend, and Webhook env vars', () => {
    const prev = {
      SMTP_HOST: process.env.SMTP_HOST,
      SMTP_USER: process.env.SMTP_USER,
      SMTP_PASS: process.env.SMTP_PASS,
      RESEND_API_KEY: process.env.RESEND_API_KEY,
      MAIL_FROM: process.env.MAIL_FROM,
      EMAIL_WEBHOOK_URL: process.env.EMAIL_WEBHOOK_URL,
    };
    try {
      delete process.env.SMTP_HOST;
      delete process.env.SMTP_USER;
      delete process.env.SMTP_PASS;
      delete process.env.RESEND_API_KEY;
      delete process.env.MAIL_FROM;
      delete process.env.EMAIL_WEBHOOK_URL;
      assert.equal(isEmailDeliveryConfigured(), false);

      process.env.SMTP_HOST = 'smtp.example.com';
      process.env.SMTP_USER = 'user@example.com';
      process.env.SMTP_PASS = 'secret';
      assert.equal(isEmailDeliveryConfigured(), true);
    } finally {
      Object.entries(prev).forEach(([k, v]) => {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      });
    }
  });

  await t.test('returns 503 when email provider is not configured', async () => {
    const res = makeRes();
    await forgotPassword(
      { ip: '10.0.0.1', body: { email: 'pwtest_user1@example.com' } },
      res,
      { isConfigured: () => false },
    );
    assert.equal(res.out.statusCode, 503);
    assert.equal(res.out.body.code, 'EMAIL_SERVICE_NOT_CONFIGURED');
  });

  await t.test('unknown account returns safe 200 without enumeration', async () => {
    let sent = 0;
    const res = makeRes();
    await forgotPassword(
      { ip: '10.0.0.2', body: { email: 'pwtest_missing@example.com' } },
      res,
      {
        isConfigured: () => true,
        sendEmail: async () => {
          sent += 1;
        },
      },
    );
    assert.equal(res.out.statusCode, 200);
    assert.equal(res.out.body.success, true);
    assert.equal(sent, 0);
  });

  await t.test('email provider failure rolls back unsent OTP and returns 502', async () => {
    const res = makeRes();
    await forgotPassword(
      { ip: '10.0.0.99', body: { email: 'pwtest_user1@example.com' } },
      res,
      {
        isConfigured: () => true,
        sendEmail: async () => {
          throw new Error('SMTP connection refused');
        },
      },
    );
    assert.equal(res.out.statusCode, 502);
    assert.equal(res.out.body.code, 'EMAIL_DELIVERY_FAILED');
    const dangling = await PasswordResetOtp.findOne({
      email: 'pwtest_user1@example.com',
      consumedAt: null,
    });
    assert.equal(dangling, null);
  });

  let capturedCode = '';

  await t.test('known account creates hashed OTP, enforces cooldown, verifies & resets password once', async () => {
    const res = makeRes();
    await forgotPassword(
      { ip: '10.0.0.3', body: { email: '  PWTEST_USER1@example.com  ' } },
      res,
      {
        isConfigured: () => true,
        sendEmail: async ({ code }) => {
          capturedCode = code;
        },
      },
    );
    assert.equal(res.out.statusCode, 200);
    assert.match(capturedCode, /^\d{6}$/);

    const stored = await PasswordResetOtp.findOne({
      email: 'pwtest_user1@example.com',
      consumedAt: null,
    });
    assert.ok(stored);
    assert.notEqual(stored.otpHash, capturedCode);

    // Resend cooldown enforced
    const resendRes = makeRes();
    await forgotPassword(
      { ip: '10.0.0.3', body: { email: 'pwtest_user1@example.com' } },
      resendRes,
      { isConfigured: () => true, sendEmail: async () => {} },
    );
    assert.equal(resendRes.out.statusCode, 429);
    assert.equal(resendRes.out.body.code, 'RESEND_COOLDOWN');

    // Wrong OTP increments attempts
    const badVerify = makeRes();
    await verifyResetOtp(
      { ip: '10.0.0.4', body: { email: 'pwtest_user1@example.com', code: '000000' } },
      badVerify,
    );
    assert.equal(badVerify.out.statusCode, 400);

    // Correct OTP returns single-use resetToken
    const goodVerify = makeRes();
    await verifyResetOtp(
      { ip: '10.0.0.4', body: { email: 'pwtest_user1@example.com', code: capturedCode } },
      goodVerify,
    );
    assert.equal(goodVerify.out.statusCode, 200);
    const resetToken = goodVerify.out.body.data.resetToken;
    assert.ok(resetToken && resetToken.length === 64);

    // Mismatched passwords rejected
    const mismatchRes = makeRes();
    await resetPassword(
      {
        body: {
          email: 'pwtest_user1@example.com',
          resetToken,
          newPassword: 'NewPassword123!',
          confirmPassword: 'DifferentPassword123!',
        },
      },
      mismatchRes,
    );
    assert.equal(mismatchRes.out.statusCode, 400);

    // Valid reset updates password hash & consumes token
    const okReset = makeRes();
    await resetPassword(
      {
        body: {
          email: 'pwtest_user1@example.com',
          resetToken,
          newPassword: 'NewPassword123!',
          confirmPassword: 'NewPassword123!',
        },
      },
      okReset,
    );
    assert.equal(okReset.out.statusCode, 200);

    const updatedUser = await User.findById(user._id).select('+passwordHash');
    assert.ok(await bcrypt.compare('NewPassword123!', updatedUser.passwordHash));
    assert.ok(updatedUser.passwordChangedAt);

    // Reusing consumed token fails
    const reuseRes = makeRes();
    await resetPassword(
      {
        body: {
          email: 'pwtest_user1@example.com',
          resetToken,
          newPassword: 'AnotherPassword123!',
          confirmPassword: 'AnotherPassword123!',
        },
      },
      reuseRes,
    );
    assert.equal(reuseRes.out.statusCode, 400);
  });
});
