import { Schema, model, models, type Model, type Types } from 'mongoose';

export interface IStageSignupImportReceipt {
  projectId: Types.ObjectId;
  signupId: Types.ObjectId;
  actorId: Types.ObjectId;
  clientOpId: string;
  previewId: Types.ObjectId;
  requestHash: string;
  status: 'processing' | 'completed';
  responseBody: Record<string, unknown> | null;
  expiresAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

const schema = new Schema<IStageSignupImportReceipt>(
  {
    projectId: { type: Schema.Types.ObjectId, ref: 'Project', required: true },
    signupId: { type: Schema.Types.ObjectId, ref: 'StageSignup', required: true },
    actorId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    clientOpId: { type: String, required: true },
    previewId: { type: Schema.Types.ObjectId, ref: 'StageSignupImportPreview', required: true },
    requestHash: { type: String, required: true },
    status: { type: String, enum: ['processing', 'completed'], default: 'processing' },
    responseBody: { type: Schema.Types.Mixed, default: null },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true },
);

// 三字段均非空必填，避开 FerretDB 对 sparse unique 索引的兼容陷阱
schema.index({ projectId: 1, signupId: 1, clientOpId: 1 }, { unique: true });
schema.index({ expiresAt: 1 });

export const StageSignupImportReceipt: Model<IStageSignupImportReceipt> =
  models.StageSignupImportReceipt ?? model<IStageSignupImportReceipt>('StageSignupImportReceipt', schema);
