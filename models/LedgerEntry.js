import mongoose from 'mongoose';

const ledgerEntrySchema = new mongoose.Schema(
  {
    userId: {
      type: String,
      required: true,
      index: true,
    },
    currency: {
      type: String,
      required: true,
      enum: ['coins', 'gems'],
      default: 'coins',
    },
    amount: {
      type: Number,
      required: true,
    },
    balanceAfter: {
      type: Number,
      required: true,
      min: 0,
    },
    reason: {
      type: String,
      required: true,
      enum: [
        'welcome_bonus',
        'opening_balance',
        'earn',
        'spend',
        'refund',
        'match_reserve',
        'match_commit',
        'match_release',
        'tournament_entry',
        'tournament_prize',
        'tournament_refund',
        'vip_perk',
        'admin_adjustment',
        'purchase',
      ],
    },
    refType: {
      type: String,
      default: null,
    },
    refId: {
      type: String,
      default: null,
    },
    idempotencyKey: {
      type: String,
      required: true,
      unique: true,
    },
    meta: {
      type: mongoose.Schema.Types.Mixed,
      default: {},
    },
  },
  {
    timestamps: { createdAt: true, updatedAt: false },
    collection: 'ledger_entries',
  },
);

ledgerEntrySchema.index({ userId: 1, createdAt: -1 });

export default mongoose.model('LedgerEntry', ledgerEntrySchema);
