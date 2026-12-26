import mongoose from 'mongoose';

const disputeSchema = new mongoose.Schema(
  {
    userId: { type: String, required: true, index: true },
    type: {
      type: String,
      enum: ['wallet_discrepancy', 'missing_reward', 'match_result', 'tournament_result', 'APPEAL'],
      required: true,
    },
    matchId: { type: String, default: null },
    tournamentId: { type: String, default: null },
    description: { type: String, required: true, maxlength: 600 },
    status: {
      type: String,
      enum: ['OPEN', 'IN_REVIEW', 'RESOLVED', 'ESCALATED'],
      default: 'OPEN',
      index: true,
    },
    notes: {
      type: [
        {
          authorId: String,
          text: String,
          createdAt: { type: Date, default: Date.now },
        },
      ],
      default: [],
    },
    resolutionLedgerKey: { type: String, default: null },
  },
  { timestamps: true, collection: 'disputes' },
);

export default mongoose.model('Dispute', disputeSchema);
