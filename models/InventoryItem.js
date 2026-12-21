import mongoose from 'mongoose';

const inventoryItemSchema = new mongoose.Schema(
  {
    userId: { type: String, required: true, index: true },
    itemId: { type: String, required: true },
    category: { type: String, required: true },
    equipped: { type: Boolean, default: false },
    idempotencyKey: { type: String, required: true },
    purchasedAt: { type: Date, default: Date.now },
  },
  {
    timestamps: true,
    collection: 'inventory',
  },
);

inventoryItemSchema.index({ userId: 1, itemId: 1 }, { unique: true });

export default mongoose.model('InventoryItem', inventoryItemSchema);
