import { Schema, model, models, type Model, type Types } from 'mongoose';

export interface IStageSignupImportPreview {
  projectId: Types.ObjectId;
  signupId: Types.ObjectId;
  createdBy: Types.ObjectId;
  hasHeader: boolean;
  columnMap: Record<string, string>;
  rows: Record<string, unknown>[];
  expiresAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

const schema = new Schema<IStageSignupImportPreview>(
  {
    projectId: { type: Schema.Types.ObjectId, ref: 'Project', required: true },
    signupId: { type: Schema.Types.ObjectId, ref: 'StageSignup', required: true },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    hasHeader: { type: Boolean, default: true },
    columnMap: { type: Schema.Types.Mixed, default: {} },
    rows: { type: Schema.Types.Mixed, default: [] },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true },
);

schema.index({ projectId: 1, signupId: 1, createdBy: 1 });
schema.index({ expiresAt: 1 });

export const StageSignupImportPreview: Model<IStageSignupImportPreview> =
  models.StageSignupImportPreview ?? model<IStageSignupImportPreview>('StageSignupImportPreview', schema);
