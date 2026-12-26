import nodemailer from 'nodemailer';

/**
 * Email delivery adapter for password recovery OTPs.
 * Supports:
 *   1. SMTP via Nodemailer (`SMTP_HOST`, `SMTP_USER`, `SMTP_PASS`, optional `SMTP_PORT`, `SMTP_SECURE`, `MAIL_FROM`)
 *   2. Resend HTTP API (`RESEND_API_KEY`, `MAIL_FROM`)
 *   3. Custom Webhook (`EMAIL_WEBHOOK_URL`)
 * Never logs secrets or OTPs and never fakes delivery when unconfigured.
 */

function hasSmtpConfig() {
  return Boolean(
    process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS,
  );
}

function hasResendConfig() {
  return Boolean(process.env.RESEND_API_KEY && process.env.MAIL_FROM);
}

function hasWebhookConfig() {
  return Boolean(process.env.EMAIL_WEBHOOK_URL);
}

export function isEmailDeliveryConfigured() {
  return hasSmtpConfig() || hasResendConfig() || hasWebhookConfig();
}

function createSmtpTransporter() {
  const port = Number(process.env.SMTP_PORT || 587);
  const secure =
    process.env.SMTP_SECURE !== undefined
      ? process.env.SMTP_SECURE === 'true'
      : port === 465;

  return nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port,
    secure,
    auth: {
      user: process.env.SMTP_USER,
      pass: process.env.SMTP_PASS,
    },
  });
}

export async function verifyEmailTransport() {
  if (!isEmailDeliveryConfigured()) {
    return { configured: false, verified: false, provider: null };
  }
  if (hasSmtpConfig()) {
    const transporter = createSmtpTransporter();
    await transporter.verify();
    return { configured: true, verified: true, provider: 'smtp' };
  }
  if (hasResendConfig()) {
    return { configured: true, verified: true, provider: 'resend' };
  }
  return { configured: true, verified: true, provider: 'webhook' };
}

export async function sendPasswordResetOtpEmail({ to, code, expiresMinutes }) {
  if (!isEmailDeliveryConfigured()) {
    return { configured: false, delivered: false };
  }

  const subject = 'Ludo Arena — Password Reset Verification Code';
  const text = `Your Ludo Arena verification code is ${code}. It expires in ${expiresMinutes} minutes. If you did not request this, you can safely ignore this email.`;

  if (hasSmtpConfig()) {
    const transporter = createSmtpTransporter();
    await transporter.sendMail({
      from: process.env.MAIL_FROM || process.env.SMTP_USER,
      to,
      subject,
      text,
    });
    return { configured: true, delivered: true, provider: 'smtp' };
  }

  if (hasResendConfig()) {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
      },
      body: JSON.stringify({
        from: process.env.MAIL_FROM,
        to: [to],
        subject,
        text,
      }),
    });

    if (!res.ok) {
      throw new Error(`Email provider responded with status ${res.status}`);
    }
    return { configured: true, delivered: true, provider: 'resend' };
  }

  const webhookRes = await fetch(process.env.EMAIL_WEBHOOK_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ to, subject, text, code, expiresMinutes }),
  });

  if (!webhookRes.ok) {
    throw new Error(`Email webhook responded with status ${webhookRes.status}`);
  }
  return { configured: true, delivered: true, provider: 'webhook' };
}
