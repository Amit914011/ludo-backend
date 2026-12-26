import crypto from 'crypto';
import fs from 'fs/promises';
import path from 'path';

export const MAX_AVATAR_BYTES = 2 * 1024 * 1024; // 2 MB

const ALLOWED_MIME_EXT = {
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
};

export function getAvatarStorageDir() {
  return (
    process.env.MEDIA_STORAGE_DIR ||
    path.resolve(process.cwd(), 'uploads', 'avatars')
  );
}

function matchesMagicBytes(buf, ext) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return false;
  if (ext === 'jpg') {
    return buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  }
  if (ext === 'png') {
    return (
      buf[0] === 0x89 &&
      buf[1] === 0x50 &&
      buf[2] === 0x4e &&
      buf[3] === 0x47 &&
      buf[4] === 0x0d &&
      buf[5] === 0x0a &&
      buf[6] === 0x1a &&
      buf[7] === 0x0a
    );
  }
  if (ext === 'webp') {
    return (
      buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
      buf.subarray(8, 12).toString('ascii') === 'WEBP'
    );
  }
  return false;
}

export function validateAndDecodeAvatarImage({ mimeType, dataBase64 }) {
  const normalizedMime = String(mimeType || '')
    .trim()
    .toLowerCase();
  const ext = ALLOWED_MIME_EXT[normalizedMime];
  if (!ext) {
    return {
      ok: false,
      status: 400,
      code: 'UNSUPPORTED_IMAGE_FORMAT',
      message: 'Unsupported image format. Please use JPG, PNG, or WEBP.',
    };
  }

  if (typeof dataBase64 !== 'string' || !dataBase64.trim()) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_IMAGE_DATA',
      message: 'Image data is required.',
    };
  }

  const stripped = dataBase64.replace(/^data:image\/[a-z0-9+.-]+;base64,/i, '').trim();
  const estimatedBytes = Math.floor((stripped.length * 3) / 4);
  if (estimatedBytes > MAX_AVATAR_BYTES + 64) {
    return {
      ok: false,
      status: 413,
      code: 'IMAGE_TOO_LARGE',
      message: 'Image exceeds the 2 MB maximum file size.',
    };
  }

  const buffer = Buffer.from(stripped, 'base64');
  if (buffer.length === 0 || buffer.length > MAX_AVATAR_BYTES) {
    return {
      ok: false,
      status: buffer.length > MAX_AVATAR_BYTES ? 413 : 400,
      code: buffer.length > MAX_AVATAR_BYTES ? 'IMAGE_TOO_LARGE' : 'INVALID_IMAGE_DATA',
      message:
        buffer.length > MAX_AVATAR_BYTES
          ? 'Image exceeds the 2 MB maximum file size.'
          : 'Invalid image payload.',
    };
  }

  if (!matchesMagicBytes(buffer, ext)) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_IMAGE_DATA',
      message: 'File content does not match the declared image format.',
    };
  }

  return { ok: true, ext, buffer };
}

export async function saveAvatarImage({ userId, ext, buffer }) {
  const safeUser = String(userId).replace(/[^a-zA-Z0-9_-]/g, '');
  const filename = `${safeUser}_${crypto.randomBytes(10).toString('hex')}.${ext}`;
  const dir = getAvatarStorageDir();
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, filename), buffer);

  const publicBase = (process.env.MEDIA_PUBLIC_BASE_URL || '').replace(/\/+$/, '');
  const url = publicBase
    ? `${publicBase}/uploads/avatars/${filename}`
    : `/uploads/avatars/${filename}`;
  return { filename, url };
}

export async function deleteAvatarImageByUrl(profileImageUrl) {
  if (!profileImageUrl || typeof profileImageUrl !== 'string') return;
  const marker = '/uploads/avatars/';
  const idx = profileImageUrl.indexOf(marker);
  if (idx === -1) return;
  const rawName = profileImageUrl.slice(idx + marker.length).split('?')[0];
  const safeName = path.basename(rawName);
  if (!safeName || safeName !== rawName) return;
  try {
    await fs.unlink(path.join(getAvatarStorageDir(), safeName));
  } catch {
    // Ignore missing file on disk
  }
}
