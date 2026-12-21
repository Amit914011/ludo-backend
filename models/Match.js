import mongoose from 'mongoose';

const matchPlayerSchema = new mongoose.Schema(
  {
    userId: { type: String, required: true },
    username: { type: String, default: '' },
    displayName: { type: String, required: true },
    playerId: { type: String, default: null },
    seat: { type: Number, required: true },
    color: {
      type: String,
      required: true,
      enum: ['red', 'green', 'yellow', 'blue'],
    },
    connected: { type: Boolean, default: true },
    left: { type: Boolean, default: false },
    consecutiveTimeouts: { type: Number, default: 0 },
    autoplay: { type: Boolean, default: false },
  },
  { _id: false },
);

const matchSchema = new mongoose.Schema(
  {
    matchId: { type: String, required: true, unique: true, index: true },
    roomCode: { type: String, required: true },
    rulesetId: { type: String, default: 'classic@1' },
    status: {
      type: String,
      required: true,
      enum: ['active', 'finished', 'abandoned'],
      default: 'active',
      index: true,
    },
    seq: { type: Number, required: true, default: 1 },
    turnCounter: { type: Number, required: true, default: 1 },
    turnId: { type: String, required: true, default: 'turn-1' },
    turnDeadline: { type: Number, required: true },
    state: { type: mongoose.Schema.Types.Mixed, required: true },
    players: { type: [matchPlayerSchema], default: [] },
    ranking: { type: mongoose.Schema.Types.Mixed, default: null },
    settlementKey: {
      type: String,
      unique: true,
      sparse: true,
    },
    settledAt: { type: Date, default: null },
    endedReason: { type: String, default: null },
  },
  {
    timestamps: true,
    collection: 'matches',
  },
);

export default mongoose.model('Match', matchSchema);
