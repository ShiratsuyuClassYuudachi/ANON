import { Schema, model, models, type HydratedDocument, type Model, type Types } from 'mongoose';

export type StageAuditionKind = 'file' | 'external_link';
export type StageAuditionStatus = 'active' | 'broken' | 'superseded';
export type StageAuditionSource = 'public_form' | 'public_receipt' | 'manual' | 'table_import' | 'qq';

export interface IStageAuditionMedia {
  projectId: Types.ObjectId;
  signupId: Types.ObjectId;
  itemId: Types.ObjectId;
  version: number;
  kind: StageAuditionKind;
  fileId: Types.ObjectId | null;
  externalUrl: string;
  externalNote: string;
  status: StageAuditionStatus;
  brokenReason: string;
  reportedBy: Types.ObjectId | null;
  reportedAt: Date | null;
  submittedSource: StageAuditionSource;
  createdAt: Date;
}

export type StageAuditionMediaDoc = HydratedDocument<IStageAuditionMedia>;

const schema = new Schema<IStageAuditionMedia>({
  projectId: { type: Schema.Types.ObjectId, ref: 'Project', required: true },
  signupId: { type: Schema.Types.ObjectId, ref: 'StageSignup', required: true },
  itemId: { type: Schema.Types.ObjectId, required: true },
  version: { type: Number, required: true },
  kind: { type: String, enum: ['file', 'external_link'], required: true },
  fileId: { type: Schema.Types.ObjectId, ref: 'File', default: null },
  externalUrl: { type: String, default: '' },
  externalNote: { type: String, default: '' },
  status: { type: String, enum: ['active', 'broken', 'superseded'], default: 'active' },
  brokenReason: { type: String, default: '' },
  reportedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
  reportedAt: { type: Date, default: null },
  submittedSource: {
    type: String,
    enum: ['public_form', 'public_receipt', 'manual', 'table_import', 'qq'],
    default: 'public_form',
  },
  createdAt: { type: Date, default: Date.now },
});

// 三个必填非空字段联合唯一（兼容 FerretDB v2）
schema.index({ signupId: 1, itemId: 1, version: -1 }, { unique: true });
schema.index({ fileId: 1 });
schema.index({ projectId: 1 });

export const StageAuditionMedia: Model<IStageAuditionMedia> =
  models.StageAuditionMedia ?? model<IStageAuditionMedia>('StageAuditionMedia', schema);
