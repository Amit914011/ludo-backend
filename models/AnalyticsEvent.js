import mongoose from 'mongoose';

const analyticsEventSchema = new mongoose.Schema(
  {
    userId: { type: String, required: true, index: true },
    eventName: {
      type: String,
      required: true,
      enum: ['app_open', 'queue_join', 'match_start', 'match_finish', 'return'],
    },
    props: { type: mongoose.Schema.Types.Mixed, default: {} },
    createdAt: { type: Date, default: Date.now, expires: 30 * 86400 },
  },
  { collection: 'analytics_events' },
);

export default mongoose.model('AnalyticsEvent', analyticsEventSchema);
