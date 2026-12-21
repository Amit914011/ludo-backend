import readline from 'node:readline';
import dotenv from 'dotenv';
import mongoose from 'mongoose';
import { validateEnv } from '../config/env.js';
import AdminUser from '../models/AdminUser.js';
import { ADMIN_ROLES, hashAdminPassword } from '../services/adminAuthService.js';

dotenv.config();

function ask(rl, question, hidden = false) {
  return new Promise((resolve) => {
    if (!hidden) {
      rl.question(question, (ans) => resolve(ans));
      return;
    }
    process.stdout.write(question);
    const stdin = process.stdin;
    const onData = (char) => {
      const s = String(char);
      if (s === '\n' || s === '\r' || s === '\u0004') {
        stdin.setRawMode?.(false);
        stdin.removeListener('data', onData);
        process.stdout.write('\n');
      }
    };
    stdin.setRawMode?.(true);
    stdin.on('data', onData);
    rl.question('', (ans) => resolve(ans));
  });
}

async function main() {
  const cfg = validateEnv(process.env);
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });

  try {
    const email = (await ask(rl, 'Admin email: ')).trim().toLowerCase();
    const name = (await ask(rl, 'Admin display name: ')).trim() || 'Admin';
    const roleInput = (await ask(rl, `Role (${ADMIN_ROLES.join('/')}): `)).trim().toLowerCase();
    const role = ADMIN_ROLES.includes(roleInput) ? roleInput : 'admin';
    const password = await ask(rl, 'Password (min 10 chars, hidden): ', true);

    if (!email || password.length < 10) {
      throw new Error('Valid email and password >= 10 chars required.');
    }

    await mongoose.connect(cfg.mongoUri);
    const existing = await AdminUser.findOne({ email });
    if (existing) {
      throw new Error('Admin user with this email already exists.');
    }

    await AdminUser.create({
      email,
      name,
      role,
      passwordHash: hashAdminPassword(password),
      mustChangePassword: false,
      active: true,
    });
    console.log(`Created ${role} admin account for ${email}`);
  } finally {
    rl.close();
    if (mongoose.connection.readyState === 1) {
      await mongoose.disconnect();
    }
  }
}

main().catch((err) => {
  console.error('createAdmin failed:', err.message);
  process.exit(1);
});
