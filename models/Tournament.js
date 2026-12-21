import mongoose from 'mongoose';

const bracketMatchSchema = new mongoose.Schema(
  {
    matchId: { type: String, required: true },
    slotIndex: { type: Number, required: true },
    p1UserId: { type: String, default: null },
    p2UserId: { type: String, default: null },
    winnerUserId: { type: String, default: null },
    loserUserId: { type: String, default: null },
    bye: { type: Boolean, default: false },
    isThirdPlace: { type: Boolean, default: false },
    status: {
      type: String,
      enum: ['pending', 'ready', 'running', 'completed', 'bye'],
      default: 'pending',
    },
    deadlineAt: { type: Date, default: null },
    noShowResolvedAt: { type: Date, default: null },
  },
  { _id: false },
);

const roundSchema = new mongoose.Schema(
  {
    roundNumber: { type: Number, required: true },
    label: { type: String, required: true },
    matches: { type: [bracketMatchSchema], default: [] },
  },
  { _id: false },
);

const tournamentSchema = new mongoose.Schema(
  {
    tournamentId: { type: String, required: true, unique: true, index: true },
    title: { type: String, required: true, trim: true, maxlength: 80 },
    description: { type: String, trim: true, maxlength: 240, default: '' },
    format: {
      type: String,
      required: true,
      enum: ['SIT_AND_GO', 'SCHEDULED_KNOCKOUT', 'TABLE_KNOCKOUT', 'LEAGUE'],
      default: 'SIT_AND_GO',
    },
    rulesetId: { type: String, default: 'classic@1' },
    entryType: {
      type: String,
      enum: ['free', 'coins'],
      default: 'free',
    },
    entryFee: { type: Number, default: 0, min: 0 },
    feePercent: { type: Number, default: 10, min: 0, max: 50 },
    promoPoolCoins: { type: Number, default: 0, min: 0 },
    capacity: { type: Number, required: true, min: 2, max: 64 },
    minPlayers: { type: Number, default: 2, min: 2 },
    registeredCount: { type: Number, default: 0, min: 0 },
    thirdPlaceMatch: { type: Boolean, default: true },
    prizeSplit: { type: [Number], default: [50, 30, 20] },
    xpParticipation: { type: Number, default: 25, min: 0 },
    schedule: {
      registrationOpensAt: { type: Date, default: null },
      startsAt: { type: Date, default: null },
      checkInWindowSec: { type: Number, default: 300 },
      noShowGraceSec: { type: Number, default: 60 },
    },
    state: {
      type: String,
      required: true,
      enum: [
        'DRAFT',
        'SCHEDULED',
        'REGISTRATION_OPEN',
        'LOCKED',
        'RUNNING',
        'SETTLING',
        'COMPLETED',
        'CANCELLED',
      ],
      default: 'DRAFT',
      index: true,
    },
    rounds: { type: [roundSchema], default: [] },
    winners: {
      first: { type: String, default: null },
      second: { type: String, default: null },
      third: { type: String, default: null },
    },
    settlementKey: { type: String, unique: true, sparse: true },
    settledAt: { type: Date, default: null },
    cancelledReason: { type: String, default: null },
    createdBy: { type: String, default: 'system' },
  },
  {
    timestamps: true,
    collection: 'tournaments',
  },
);

tournamentSchema.index({ state: 1, 'schedule.startsAt': 1 });

export default mongoose.model('Tournament', tournamentSchema);
