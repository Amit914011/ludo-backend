import mongoose from 'mongoose';

const pendingOpSchema = new mongoose.Schema(
  {
    idempotencyKey: { type: String, required: true },
    currency: { type: String, enum: ['coins', 'gems'], default: 'coins' },
    amount: { type: Number, required: true },
    balanceAfter: { type: Number, required: true },
    reason: { type: String, required: true },
    refType: { type: String, default: null },
    refId: { type: String, default: null },
    meta: { type: mongoose.Schema.Types.Mixed, default: {} },
    createdAt: { type: Date, default: Date.now },
  },
  { _id: false },
);

const reservationSchema = new mongoose.Schema(
  {
    reservationId: { type: String, required: true },
    amount: { type: Number, required: true, min: 1 },
    refType: { type: String, default: 'match_queue' },
    refId: { type: String, default: null },
    status: {
      type: String,
      enum: ['reserved', 'committed', 'released'],
      default: 'reserved',
    },
    createdAt: { type: Date, default: Date.now },
    updatedAt: { type: Date, default: Date.now },
  },
  { _id: false },
);

const walletSchema = new mongoose.Schema(
  {
    userId: {
      type: String,
      required: true,
      unique: true,
      index: true,
    },
    coins: {
      type: Number,
      required: true,
      default: 0,
      min: 0,
    },
    reservedCoins: {
      type: Number,
      required: true,
      default: 0,
      min: 0,
    },
    gems: {
      type: Number,
      required: true,
      default: 0,
      min: 0,
    },
    version: {
      type: Number,
      required: true,
      default: 1,
    },
    pendingOps: {
      type: [pendingOpSchema],
      default: [],
    },
    reservations: {
      type: [reservationSchema],
      default: [],
    },
  },
  {
    timestamps: true,
    collection: 'wallets',
  },
);

export default mongoose.model('Wallet', walletSchema);
