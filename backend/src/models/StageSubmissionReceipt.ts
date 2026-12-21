import { Schema, model, models, type HydratedDocument, type Model, type Types } from 'mongoose';

/** 公开报名提交幂等回执（独立集合 + 双非空唯一索引，兼容 FerretDB v2 无 sparse 唯一索引限制） */
export interface IStageSubmissionReceipt {
  projectId: Types.ObjectId;
  signupId: Types.ObjectId;
  clientSubmissionId: string;
  itemId: Types.ObjectId | null;
  code: string;
  createdAt: Date;
}

export type StageSubmissionReceiptDoc = HydratedDocument<IStageSubmissionReceipt>;

const schema = new Schema<IStageSubmissionReceipt>({
  projectId: { type: Schema.Types.ObjectId, ref: 'Project', required: true },
  signupId: { type: Schema.Types.ObjectId, ref: 'StageSignup', required: true },
  clientSubmissionId: { type: String, required: true },
  itemId: { type: Schema.Types.ObjectId, default: null },
  code: { type: String, default: '' },
  createdAt: { type: Date, default: Date.now },
});

schema.index({ signupId: 1, clientSubmissionId: 1 }, { unique: true });
schema.index({ projectId: 1 });

export const StageSubmissionReceipt: Model<IStageSubmissionReceipt> =
  models.StageSubmissionReceipt ?? model<IStageSubmissionReceipt>('StageSubmissionReceipt', schema);
