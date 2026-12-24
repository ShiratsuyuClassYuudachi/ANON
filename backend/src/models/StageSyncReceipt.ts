import { Schema, model, models, type HydratedDocument, type Model, type Types } from 'mongoose';

export interface IStageSyncResultSummary {
  createdCount: number;
  updatedCount: number;
  removedCount: number;
  unlinkedCount: number;
  skippedCount: number;
  rundownRev: number;
}

export interface IStageSyncReceipt {
  projectId: Types.ObjectId;
  signupId: Types.ObjectId;
  rundownId: Types.ObjectId;
  clientOpId: string;
  resultSummary: IStageSyncResultSummary;
  createdBy: Types.ObjectId;
  expiresAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

export type StageSyncReceiptDoc = HydratedDocument<IStageSyncReceipt>;

const summarySchema = new Schema<IStageSyncResultSummary>(
  {
    createdCount: { type: Number, required: true, default: 0 },
    updatedCount: { type: Number, required: true, default: 0 },
    removedCount: { type: Number, required: true, default: 0 },
    unlinkedCount: { type: Number, required: true, default: 0 },
    skippedCount: { type: Number, required: true, default: 0 },
    rundownRev: { type: Number, required: true, default: 1 },
  },
  { _id: false },
);

const schema = new Schema<IStageSyncReceipt>(
  {
    projectId: { type: Schema.Types.ObjectId, ref: 'Project', required: true },
    signupId: { type: Schema.Types.ObjectId, ref: 'StageSignup', required: true },
    rundownId: { type: Schema.Types.ObjectId, ref: 'StageRundown', required: true },
    clientOpId: { type: String, required: true },
    resultSummary: { type: summarySchema, required: true },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true },
);

// 全非空字段唯一索引，兼容 FerretDB v2
schema.index({ projectId: 1, signupId: 1, clientOpId: 1 }, { unique: true });
schema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const StageSyncReceipt: Model<IStageSyncReceipt> =
  models.StageSyncReceipt ?? model<IStageSyncReceipt>('StageSyncReceipt', schema);
