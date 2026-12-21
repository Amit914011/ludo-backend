import mongoose from 'mongoose';

const announcementSchema = new mongoose.Schema(
  {
    title: { type: String, required: true, trim: true, maxlength: 100 },
    body: { type: String, required: true, trim: true, maxlength: 500 },
    language: { type: String, enum: ['all', 'en', 'hi'], default: 'all' },
    active: { type: Boolean, default: true, index: true },
    startsAt: { type: Date, default: null },
    endsAt: { type: Date, default: null },
    createdBy: { type: String, default: 'admin' },
  },
  { timestamps: true, collection: 'announcements' },
);

export default mongoose.model('Announcement', announcementSchema);
