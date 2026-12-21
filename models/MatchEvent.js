import mongoose from 'mongoose';

const matchEventSchema = new mongoose.Schema(
  {
    matchId: { type: String, required: true, index: true },
    seq: { type: Number, required: true },
    type: {
      type: String,
      required: true,
      enum: ['start', 'roll', 'move', 'forfeit', 'finish'],
    },
    userId: { type: String, default: null },
    turnId: { type: String, default: null },
    actionId: { type: String, default: null },
    payload: { type: mongoose.Schema.Types.Mixed, default: {} },
  },
  {
    timestamps: { createdAt: true, updatedAt: false },
    collection: 'match_events',
  },
);

matchEventSchema.index({ matchId: 1, seq: 1 }, { unique: true });

export default mongoose.model('MatchEvent', matchEventSchema);
