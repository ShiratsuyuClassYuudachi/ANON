import { Schema, model, models, type HydratedDocument, type Model, type Types } from 'mongoose';

export type StagePublicTokenKind = 'batch_form' | 'item_receipt' | 'deliverable_upload';

export interface IStagePublicToken {
  projectId: Types.ObjectId;
  signupId: Types.ObjectId;
  /** batch_form 为 null；item_receipt / deliverable_upload 绑定单个节目 */
  itemId: Types.ObjectId | null;
  kind: StagePublicTokenKind;
  /** 仅存 sha256 hex，原文仅在签发或重置时返回一次 */
  tokenHash: string;
  deliverableId: Types.ObjectId | null;
  maxUploads: number;
  usedUploads: number;
  expiresAt: Date | null;
  revokedAt: Date | null;
  createdBy: Types.ObjectId | null;
  createdAt: Date;
  updatedAt: Date;
}

export type StagePublicTokenDoc = HydratedDocument<IStagePublicToken>;

const schema = new Schema<IStagePublicToken>(
  {
    projectId: { type: Schema.Types.ObjectId, ref: 'Project', required: true },
    signupId: { type: Schema.Types.ObjectId, ref: 'StageSignup', required: true },
    itemId: { type: Schema.Types.ObjectId, default: null },
    kind: { type: String, enum: ['batch_form', 'item_receipt', 'deliverable_upload'], required: true },
    tokenHash: { type: String, required: true },
    deliverableId: { type: Schema.Types.ObjectId, default: null },
    maxUploads: { type: Number, default: 20 },
    usedUploads: { type: Number, default: 0 },
    expiresAt: { type: Date, default: null },
    revokedAt: { type: Date, default: null },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
  },
  { timestamps: true },
);

// 仅在必填非空 tokenHash 上建唯一索引（兼容 FerretDB v2）
schema.index({ tokenHash: 1 }, { unique: true });
schema.index({ signupId: 1, kind: 1, itemId: 1 });
schema.index({ projectId: 1 });

export const StagePublicToken: Model<IStagePublicToken> =
  models.StagePublicToken ?? model<IStagePublicToken>('StagePublicToken', schema);
