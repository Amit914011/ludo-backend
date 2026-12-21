import mongoose from 'mongoose';

const tournamentEntrySchema = new mongoose.Schema(
  {
    tournamentId: { type: String, required: true, index: true },
    userId: { type: String, required: true, index: true },
    displayName: { type: String, required: true },
    playerId: { type: String, default: null },
    status: {
      type: String,
      enum: [
        'registered',
        'checked_in',
        'eliminated',
        'winner',
        'withdrawn',
        'refunded',
      ],
      default: 'registered',
    },
    seed: { type: Number, required: true },
    placement: { type: Number, default: null },
    entryIdempotencyKey: { type: String, default: null },
    entryRefunded: { type: Boolean, default: false },
    prizePaid: { type: Boolean, default: false },
    registeredAt: { type: Date, default: Date.now },
    checkedInAt: { type: Date, default: null },
  },
  {
    timestamps: true,
    collection: 'tournament_entries',
  },
);

tournamentEntrySchema.index({ tournamentId: 1, userId: 1 }, { unique: true });

export default mongoose.model('TournamentEntry', tournamentEntrySchema);
