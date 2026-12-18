import { Schema, model, models, type Model, type Types } from 'mongoose';

interface BatchReceipt {
  projectId: Types.ObjectId;
  actorId: Types.ObjectId;
  idempotencyKey: string;
  requestHash: string;
  status: 'processing' | 'completed';
  rowIds: Types.ObjectId[];
  responseBody: Record<string, unknown> | null;
  expiresAt: Date;
}

const schema = new Schema<BatchReceipt>({
  projectId: { type: Schema.Types.ObjectId, required: true },
  actorId: { type: Schema.Types.ObjectId, required: true },
  idempotencyKey: { type: String, required: true },
  requestHash: { type: String, required: true },
  status: { type: String, enum: ['processing', 'completed'], default: 'processing' },
  rowIds: { type: [Schema.Types.ObjectId], required: true },
  responseBody: { type: Schema.Types.Mixed, default: null },
  expiresAt: { type: Date, required: true },
}, { timestamps: true });

schema.index({ projectId: 1, actorId: 1, idempotencyKey: 1 }, { unique: true });
schema.index({ expiresAt: 1 });

export const ExternalMemberBatchReceipt: Model<BatchReceipt> =
  models.ExternalMemberBatchReceipt ?? model<BatchReceipt>('ExternalMemberBatchReceipt', schema);
