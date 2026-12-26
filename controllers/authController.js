
import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import User from '../models/User.js';
import {
  deleteAvatarImageByUrl,
  saveAvatarImage,
  validateAndDecodeAvatarImage,
} from '../services/mediaStorageService.js';
import {
  ensureWalletForUser,
  getWelcomeBonusCoins,
} from '../services/walletService.js';

const PLAYER_ID_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

const generatePlayerId = () => {
  const bytes = crypto.randomBytes(6);
  let code = 'LA-';
  for (let i = 0; i < 6; i++) {
    code += PLAYER_ID_ALPHABET[bytes[i] % PLAYER_ID_ALPHABET.length];
  }
  return code;
};

const ensurePlayerId = async (user) => {
  if (user.playerId) return user.playerId;
  for (let attempt = 0; attempt < 5; attempt++) {
    user.playerId = generatePlayerId();
    try {
      await user.save();
      return user.playerId;
    } catch (err) {
      if (err?.code !== 11000) throw err;
    }
  }
  throw new Error('Unable to assign unique Player ID');
};

const createToken = (user) => {
  if (!process.env.JWT_SECRET) {
    throw new Error('JWT_SECRET is not configured');
  }

  return jwt.sign(
    {
      sub: user._id.toString(),
      role: user.role,
    },
    process.env.JWT_SECRET,
    {
      expiresIn: '15m',
      algorithm: 'HS256',
    }
  );
};

const createRefreshToken = (user) => {
  if (!process.env.JWT_SECRET) {
    throw new Error('JWT_SECRET is not configured');
  }

  return jwt.sign(
    {
      sub: user._id.toString(),
      type: 'refresh',
      tokenVersion: typeof user.tokenVersion === 'number' ? user.tokenVersion : 0,
    },
    process.env.JWT_SECRET,
    {
      expiresIn: '30d',
      algorithm: 'HS256',
    }
  );
};

const publicUser = (user) => ({
  id: user._id.toString(),
  playerId: user.playerId || null,
  username: user.username,
  displayName: user.displayName,
  email: user.email,
  role: user.role,
  accountStatus: user.accountStatus,
  emailVerified: user.emailVerified,
  onboardingCompleted: Boolean(user.onboardingCompleted),
  termsAcceptedAt: user.termsAcceptedAt || null,
  avatar: user.avatar,
  profileImageUrl: user.profileImageUrl || null,
  countryCode: user.countryCode,
  preferredLanguage: user.preferredLanguage,
  level: user.level,
  experience: user.experience,
  wallet: user.wallet,
  stats: user.stats,
  competitive: user.competitive,
  social: user.social,
  lastLoginAt: user.lastLoginAt,
  createdAt: user.createdAt,
  updatedAt: user.updatedAt,
});

// CREATE ACCOUNT
export const register = async (req, res) => {
  try {
    const { username, email, password, displayName } = req.body;

    if (
      typeof username !== 'string' ||
      typeof email !== 'string' ||
      typeof password !== 'string'
    ) {
      return res.status(400).json({
        success: false,
        message: 'Username, email and password are required',
      });
    }

    const cleanUsername = username.trim().toLowerCase();
    const cleanEmail = email.trim().toLowerCase();

    if (!/^[a-z0-9_]{3,24}$/.test(cleanUsername)) {
      return res.status(400).json({
        success: false,
        message:
          'Username must be 3-24 characters using letters, numbers or underscores',
      });
    }

    if (
      cleanEmail.length > 254 ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)
    ) {
      return res.status(400).json({
        success: false,
        message: 'Please enter a valid email address',
      });
    }

    const passwordBytes = Buffer.byteLength(password, 'utf8');

    if (passwordBytes < 8 || passwordBytes > 72) {
      return res.status(400).json({
        success: false,
        message: 'Password must be 8-72 bytes long',
      });
    }

    if (
      displayName !== undefined &&
      (typeof displayName !== 'string' ||
        displayName.trim().length > 40)
    ) {
      return res.status(400).json({
        success: false,
        message: 'Display name must be 40 characters or fewer',
      });
    }

    const existingUser = await User.findOne({
      $or: [
        { username: cleanUsername },
        { email: cleanEmail },
      ],
    });

    if (existingUser) {
      return res.status(409).json({
        success: false,
        message:
          existingUser.email === cleanEmail
            ? 'Email is already registered'
            : 'Username is already taken',
      });
    }

    const passwordHash = await bcrypt.hash(password, 12);

    const user = await User.create({
      username: cleanUsername,
      email: cleanEmail,
      passwordHash,
      playerId: generatePlayerId(),
      onboardingCompleted: false,
      wallet: {
        coins: getWelcomeBonusCoins(),
        gems: 0,
      },
      ...(displayName !== undefined && {
        displayName: displayName.trim() || cleanUsername,
      }),
    });

    await ensureWalletForUser(user._id, { isNewRegistration: true });

    const token = createToken(user);
    const refreshTokenValue = createRefreshToken(user);

    return res.status(201).json({
      success: true,
      message: 'Account created successfully',
      data: {
        user: publicUser(user),
        accessToken: token,
        refreshToken: refreshTokenValue,
        tokenType: 'Bearer',
        expiresIn: 900,
      },
    });
  } catch (error) {
    if (error.code === 11000) {
      return res.status(409).json({
        success: false,
        message: 'Username or email is already registered',
      });
    }

    if (error.name === 'ValidationError') {
      return res.status(400).json({
        success: false,
        message: 'Invalid account information',
      });
    }

    console.error('Register error:', error.message);

    return res.status(500).json({
      success: false,
      message: 'Unable to create account',
    });
  }
};

// LOGIN
export const login = async (req, res) => {
  try {
    const { email, password } = req.body;

    if (
      typeof email !== 'string' ||
      typeof password !== 'string' ||
      !email.trim() ||
      !password
    ) {
      return res.status(400).json({
        success: false,
        message: 'Email and password are required',
      });
    }

    const user = await User.findOne({
      email: email.trim().toLowerCase(),
    }).select('+passwordHash');

    if (!user) {
      return res.status(401).json({
        success: false,
        message: 'Invalid email or password',
      });
    }

    if (user.accountStatus !== 'active') {
      return res.status(403).json({
        success: false,
        message: 'This account is not active',
      });
    }

    const passwordMatches = await bcrypt.compare(
      password,
      user.passwordHash
    );

    if (!passwordMatches) {
      return res.status(401).json({
        success: false,
        message: 'Invalid email or password',
      });
    }

    user.lastLoginAt = new Date();
    if (!user.playerId) {
      await ensurePlayerId(user);
    } else {
      await user.save();
    }

    const token = createToken(user);
    const refreshTokenValue = createRefreshToken(user);

    return res.status(200).json({
      success: true,
      message: 'Login successful',
      data: {
        user: publicUser(user),
        accessToken: token,
        refreshToken: refreshTokenValue,
        tokenType: 'Bearer',
        expiresIn: 900,
      },
    });
  } catch (error) {
    console.error('Login error:', error.message);

    return res.status(500).json({
      success: false,
      message: 'Unable to log in',
    });
  }
};

// READ: CURRENT USER PROFILE
export const getMe = async (req, res) => {
  try {
    const user = await User.findById(req.user.userId);

    if (!user || user.accountStatus !== 'active') {
      return res.status(404).json({
        success: false,
        message: 'User not found or account inactive',
      });
    }

    if (!user.playerId) {
      await ensurePlayerId(user);
    }

    const syncedWallet = await ensureWalletForUser(user._id, {
      isNewRegistration: false,
    });
    if (syncedWallet) {
      user.wallet.coins = syncedWallet.coins;
      user.wallet.gems = syncedWallet.gems;
    }

    return res.status(200).json({
      success: true,
      data: {
        user: publicUser(user),
      },
    });
  } catch (error) {
    console.error('Get profile error:', error.message);

    return res.status(500).json({
      success: false,
      message: 'Unable to fetch profile',
    });
  }
};

// UPDATE: CURRENT USER PROFILE
export const updateMe = async (req, res) => {
  try {
    const allowedFields = [
      'username',
      'displayName',
      'avatar',
      'preferredLanguage',
      'countryCode',
      'acceptTerms',
      'completeOnboarding',
    ];

    const suppliedFields = Object.keys(req.body || {});

    if (
      suppliedFields.length === 0 ||
      suppliedFields.some((key) => !allowedFields.includes(key))
    ) {
      return res.status(400).json({
        success: false,
        message:
          'Only username, displayName, avatar, preferredLanguage, countryCode, acceptTerms and completeOnboarding can be updated',
      });
    }

    const user = await User.findById(req.user.userId);

    if (!user || user.accountStatus !== 'active') {
      return res.status(404).json({
        success: false,
        message: 'User not found or account inactive',
      });
    }

    for (const key of suppliedFields) {
      const value = req.body[key];

      if (key === 'acceptTerms') {
        if (typeof value !== 'boolean') {
          return res.status(400).json({
            success: false,
            message: 'Invalid value for acceptTerms',
          });
        }
        if (value && !user.termsAcceptedAt) {
          user.termsAcceptedAt = new Date();
        }
        continue;
      }

      if (key === 'completeOnboarding') {
        if (typeof value !== 'boolean') {
          return res.status(400).json({
            success: false,
            message: 'Invalid value for completeOnboarding',
          });
        }
        if (value) {
          const hasTerms =
            Boolean(user.termsAcceptedAt) || req.body.acceptTerms === true;
          if (!hasTerms) {
            return res.status(400).json({
              success: false,
              message: 'Terms and privacy policy must be accepted',
            });
          }
          user.onboardingCompleted = true;
        }
        continue;
      }

      if (key === 'countryCode' && (value === null || value === '')) {
        user.countryCode = undefined;
        continue;
      }

      if (typeof value !== 'string') {
        return res.status(400).json({
          success: false,
          message: `Invalid value for ${key}`,
        });
      }

      if (key === 'username') {
        const cleanUsername = value.trim().toLowerCase();
        if (!/^[a-z0-9_]{3,24}$/.test(cleanUsername)) {
          return res.status(400).json({
            success: false,
            message:
              'Username must be 3-24 characters using lowercase letters, numbers, or underscores',
          });
        }
        if (cleanUsername !== user.username) {
          const taken = await User.findOne({
            username: cleanUsername,
            _id: { $ne: user._id },
          }).select('_id');
          if (taken) {
            return res.status(409).json({
              success: false,
              message: 'Username is already taken',
            });
          }
          user.username = cleanUsername;
        }
        continue;
      }

      user[key] = value.trim();
    }

    if (!user.displayName || !user.displayName.trim()) {
      return res.status(400).json({
        success: false,
        message: 'Display name cannot be empty',
      });
    }

    await user.save();

    return res.status(200).json({
      success: true,
      message: 'Profile updated successfully',
      data: {
        user: publicUser(user),
      },
    });
  } catch (error) {
    if (error.code === 11000) {
      return res.status(409).json({
        success: false,
        message: 'Username is already taken',
      });
    }

    if (error.name === 'ValidationError') {
      return res.status(400).json({
        success: false,
        message: 'Invalid profile information',
      });
    }

    console.error('Update profile error:', error.message);

    return res.status(500).json({
      success: false,
      message: 'Unable to update profile',
    });
  }
};

// DELETE: SOFT-DELETE CURRENT ACCOUNT
export const deleteMe = async (req, res) => {
  try {
    const { password } = req.body || {};

    if (typeof password !== 'string' || !password) {
      return res.status(400).json({
        success: false,
        message: 'Password is required to delete your account',
      });
    }

    const user = await User.findById(req.user.userId)
      .select('+passwordHash');

    if (!user || user.accountStatus !== 'active') {
      return res.status(404).json({
        success: false,
        message: 'User not found or account inactive',
      });
    }

    const passwordMatches = await bcrypt.compare(
      password,
      user.passwordHash
    );

    if (!passwordMatches) {
      return res.status(401).json({
        success: false,
        message: 'Incorrect password',
      });
    }

    user.accountStatus = 'deleted';
    await user.save();

    return res.status(200).json({
      success: true,
      message: 'Account deactivated successfully',
    });
  } catch (error) {
    console.error('Delete account error:', error.message);

    return res.status(500).json({
      success: false,
      message: 'Unable to deactivate account',
    });
  }
};

export const refreshSession = async (req, res) => {
  try {
    const { refreshToken } = req.body || {};
    if (typeof refreshToken !== 'string' || !refreshToken.trim()) {
      return res.status(400).json({
        success: false,
        message: 'Refresh token is required',
      });
    }
    if (!process.env.JWT_SECRET) {
      return res.status(500).json({
        success: false,
        message: 'Authentication service is not configured.',
      });
    }

    let decoded;
    try {
      decoded = jwt.verify(refreshToken.trim(), process.env.JWT_SECRET, {
        algorithms: ['HS256'],
      });
    } catch {
      return res.status(401).json({
        success: false,
        message: 'Refresh token is invalid or expired.',
      });
    }

    if (!decoded?.sub || decoded.type !== 'refresh') {
      return res.status(401).json({
        success: false,
        message: 'Invalid refresh token.',
      });
    }

    const user = await User.findById(decoded.sub);
    if (!user || user.accountStatus !== 'active') {
      return res.status(401).json({
        success: false,
        message: 'Account is not active.',
      });
    }

    const userTokenVersion =
      typeof user.tokenVersion === 'number' ? user.tokenVersion : 0;
    const tokenVersion =
      typeof decoded.tokenVersion === 'number' ? decoded.tokenVersion : 0;
    if (userTokenVersion !== tokenVersion) {
      return res.status(401).json({
        success: false,
        message: 'Session has been revoked. Please log in again.',
      });
    }

    return res.status(200).json({
      success: true,
      message: 'Session refreshed',
      data: {
        user: publicUser(user),
        accessToken: createToken(user),
        refreshToken: createRefreshToken(user),
        tokenType: 'Bearer',
        expiresIn: 900,
      },
    });
  } catch (error) {
    console.error('Refresh session error:', error.message);
    return res.status(500).json({
      success: false,
      message: 'Unable to refresh session',
    });
  }
};

export const logout = async (req, res) => {
  try {
    if (req.user?.userId) {
      await User.updateOne(
        { _id: req.user.userId },
        { $inc: { tokenVersion: 1 } },
      );
    }
    return res.status(200).json({
      success: true,
      message: 'Logout successful. Please clear the saved session.',
    });
  } catch (error) {
    console.error('Logout error:', error.message);

    return res.status(500).json({
      success: false,
      message: 'Unable to log out',
    });
  }
};

// UPLOAD / REPLACE CUSTOM PROFILE PHOTO
export const uploadAvatarPhoto = async (req, res) => {
  try {
    const user = await User.findById(req.user.userId);
    if (!user || user.accountStatus !== 'active') {
      return res.status(404).json({
        success: false,
        message: 'User not found or account inactive',
      });
    }

    const validated = validateAndDecodeAvatarImage(req.body || {});
    if (!validated.ok) {
      return res.status(validated.status).json({
        success: false,
        code: validated.code,
        message: validated.message,
      });
    }

    const prevUrl = user.profileImageUrl;
    const saved = await saveAvatarImage({
      userId: user._id.toString(),
      ext: validated.ext,
      buffer: validated.buffer,
    });

    user.profileImageUrl = saved.url;
    await user.save();

    if (prevUrl && prevUrl !== saved.url) {
      await deleteAvatarImageByUrl(prevUrl);
    }

    return res.status(200).json({
      success: true,
      message: 'Profile photo updated successfully',
      data: {
        user: publicUser(user),
      },
    });
  } catch (error) {
    console.error('Upload avatar photo error:', error.message);
    return res.status(500).json({
      success: false,
      message: 'Unable to upload profile photo',
    });
  }
};

// REMOVE CUSTOM PROFILE PHOTO (REVERT TO SELECTED AVATAR)
export const removeAvatarPhoto = async (req, res) => {
  try {
    const user = await User.findById(req.user.userId);
    if (!user || user.accountStatus !== 'active') {
      return res.status(404).json({
        success: false,
        message: 'User not found or account inactive',
      });
    }

    const prevUrl = user.profileImageUrl;
    user.profileImageUrl = null;
    await user.save();

    if (prevUrl) {
      await deleteAvatarImageByUrl(prevUrl);
    }

    return res.status(200).json({
      success: true,
      message: 'Custom profile photo removed',
      data: {
        user: publicUser(user),
      },
    });
  } catch (error) {
    console.error('Remove avatar photo error:', error.message);
    return res.status(500).json({
      success: false,
      message: 'Unable to remove profile photo',
    });
  }
};

// CHANGE PASSWORD (AUTHENTICATED)
export const changePassword = async (req, res) => {
  try {
    const { currentPassword, newPassword } = req.body || {};
    if (
      typeof currentPassword !== 'string' ||
      typeof newPassword !== 'string' ||
      !currentPassword ||
      newPassword.length < 8 ||
      newPassword.length > 128
    ) {
      return res.status(400).json({
        success: false,
        message:
          'Current password and a new password (8-128 characters) are required',
      });
    }

    const user = await User.findById(req.user.userId).select('+passwordHash');
    if (!user || user.accountStatus !== 'active') {
      return res.status(404).json({
        success: false,
        message: 'User not found or account inactive',
      });
    }

    const matches = await bcrypt.compare(currentPassword, user.passwordHash);
    if (!matches) {
      return res.status(401).json({
        success: false,
        message: 'Current password is incorrect',
      });
    }

    user.passwordHash = await bcrypt.hash(newPassword, 12);
    user.passwordChangedAt = new Date();
    await user.save();

    return res.status(200).json({
      success: true,
      message: 'Password updated successfully',
    });
  } catch (error) {
    console.error('Change password error:', error.message);
    return res.status(500).json({
      success: false,
      message: 'Unable to update password',
    });
  }
};