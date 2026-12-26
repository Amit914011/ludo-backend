
const mongoose = require('mongoose');

const userSchema = new mongoose.Schema(
  {
    // Basic account information
    username: {
      type: String,
      required: [true, 'Username is required'],
      trim: true,
      minlength: 3,
      maxlength: 24,
      lowercase: true,
      match: [
        /^[a-z0-9_]+$/,
        'Username can contain lowercase letters, numbers and underscores only',
      ],
    },

    displayName: {
      type: String,
      trim: true,
      maxlength: 40,
      default: function () {
        return this.username;
      },
    },

    email: {
      type: String,
      required: [true, 'Email is required'],
      trim: true,
      lowercase: true,
      maxlength: 254,
      match: [
        /^[^\s@]+@[^\s@]+\.[^\s@]+$/,
        'Please enter a valid email address',
      ],
    },

    // Store only a password hash, never the plain password
    passwordHash: {
      type: String,
      required: [true, 'Password hash is required'],
      select: false,
    },

    // Account status and verification
    role: {
      type: String,
      enum: ['player', 'admin'],
      default: 'player',
    },

    accountStatus: {
      type: String,
      enum: ['active', 'suspended', 'deleted'],
      default: 'active',
    },

    emailVerified: {
      type: Boolean,
      default: false,
    },

    // Player identity and customization
    playerId: {
      type: String,
      trim: true,
      uppercase: true,
      maxlength: 16,
      default: undefined,
    },

    onboardingCompleted: {
      type: Boolean,
      default: false,
    },

    termsAcceptedAt: {
      type: Date,
      default: null,
    },

    avatar: {
      type: String,
      default: 'default',
      maxlength: 100,
    },

    profileImageUrl: {
      type: String,
      default: null,
      maxlength: 512,
    },

    countryCode: {
      type: String,
      uppercase: true,
      trim: true,
      match: /^[A-Z]{2}$/,
      default: undefined,
    },

    preferredLanguage: {
      type: String,
      enum: ['en', 'hi'],
      default: 'en',
    },

    tokenVersion: {
      type: Number,
      default: 0,
    },

    // Game progression
    level: {
      type: Number,
      default: 1,
      min: 1,
      max: 10000,
    },

    experience: {
      type: Number,
      default: 0,
      min: 0,
    },

    // Virtual currency; balance changes must be validated server-side
    wallet: {
      coins: {
        type: Number,
        default: 1000,
        min: 0,
      },

      gems: {
        type: Number,
        default: 0,
        min: 0,
      },
    },

    // Overall game statistics
    stats: {
      gamesPlayed: {
        type: Number,
        default: 0,
        min: 0,
      },

      gamesWon: {
        type: Number,
        default: 0,
        min: 0,
      },

      gamesLost: {
        type: Number,
        default: 0,
        min: 0,
      },

      gamesDrawn: {
        type: Number,
        default: 0,
        min: 0,
      },

      totalKills: {
        type: Number,
        default: 0,
        min: 0,
      },

      totalMoves: {
        type: Number,
        default: 0,
        min: 0,
      },

      totalPlayTimeSeconds: {
        type: Number,
        default: 0,
        min: 0,
      },

      currentWinStreak: {
        type: Number,
        default: 0,
        min: 0,
      },

      bestWinStreak: {
        type: Number,
        default: 0,
        min: 0,
      },
    },

    // Competitive multiplayer progression
    competitive: {
      rating: {
        type: Number,
        default: 1000,
        min: 0,
      },

      rankedGamesPlayed: {
        type: Number,
        default: 0,
        min: 0,
      },

      tier: {
        type: String,
        enum: [
          'bronze',
          'silver',
          'gold',
          'platinum',
          'diamond',
          'master',
        ],
        default: 'bronze',
      },
    },

    // Social features
    social: {
      friendsCount: {
        type: Number,
        default: 0,
        min: 0,
      },
    },

    // Account security
    lastLoginAt: {
      type: Date,
      default: null,
    },

    passwordChangedAt: {
      type: Date,
      default: null,
    },
  },
  {
    timestamps: true,
    versionKey: false,
    strict: 'throw',
  }
);

// Unique indexes prevent duplicate usernames and email addresses.
userSchema.index({ username: 1 }, { unique: true });
userSchema.index({ email: 1 }, { unique: true });
userSchema.index({ playerId: 1 }, { unique: true, sparse: true });

// Useful for future leaderboards and player searches.
userSchema.index({ 'competitive.rating': -1 });
userSchema.index({ level: -1, experience: -1 });

const User = mongoose.model('User', userSchema);

module.exports = User;
