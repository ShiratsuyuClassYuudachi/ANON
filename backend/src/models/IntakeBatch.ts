import { Schema, model, models, type HydratedDocument, type Model, type Types } from 'mongoose';

export type IntakeBatchStatus =
  | 'awaiting_project'
  | 'extracting'
  | 'ready'
  | 'completed'
  | 'cancelled'
  | 'expired';

export type IntakeItemKind = 'todo' | 'finance' | 'attachment_pending' | 'note_only';
export type IntakeItemStatus = 'pending' | 'confirming' | 'confirmed' | 'skipped' | 'failed';

export interface IIntakeAttachmentMeta {
  kind: 'image' | 'video' | 'file' | 'audio';
  name: string;
  sizeText?: string;
  hasDownloadUrl: boolean;
}

export interface IIntakeSourceMessage {
  index: number;
  author: string;
  authorReliable: boolean;
  timestamp: string | null;
  text: string;
  attachmentMetas: IIntakeAttachmentMeta[];
}

export interface IIntakeTargetRef {
  kind: string;
  id: string;
}

export interface IIntakeBatchItem {
  seq: number;
  kind: IntakeItemKind;
  sourceIndices: number[];
  excerpt: string;
  uncertainties: string[];
  draftPayload: Record<string, unknown>;
  confirmVersion: number;
  status: IntakeItemStatus;
  targetRef: IIntakeTargetRef | null;
  lastError: string | null;
}

export interface IIntakeBatch {
  batchNo: number;
  ownerUserId: Types.ObjectId;
  projectId: Types.ObjectId | null;
  sourceExportFileId: Types.ObjectId | null;
  sourceDigest: string;
  status: IntakeBatchStatus;
  truncated: boolean;
  truncateReason: string;
  rev: number;
  sourceMessages: IIntakeSourceMessage[];
  items: IIntakeBatchItem[];
  expiresAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

export type IntakeBatchDoc = HydratedDocument<IIntakeBatch>;

const attachmentMetaSchema = new Schema<IIntakeAttachmentMeta>(
  {
    kind: { type: String, enum: ['image', 'video', 'file', 'audio'], required: true },
    name: { type: String, required: true },
    sizeText: { type: String, default: '' },
    hasDownloadUrl: { type: Boolean, default: false },
  },
  { _id: false },
);

const sourceMessageSchema = new Schema<IIntakeSourceMessage>(
  {
    index: { type: Number, required: true },
    author: { type: String, required: true },
    authorReliable: { type: Boolean, default: false },
    timestamp: { type: String, default: null },
    text: { type: String, default: '' },
    attachmentMetas: { type: [attachmentMetaSchema], default: [] },
  },
  { _id: false },
);

const targetRefSchema = new Schema<IIntakeTargetRef>(
  {
    kind: { type: String, required: true },
    id: { type: String, required: true },
  },
  { _id: false },
);

const itemSchema = new Schema<IIntakeBatchItem>(
  {
    seq: { type: Number, required: true },
    kind: { type: String, enum: ['todo', 'finance', 'attachment_pending', 'note_only'], required: true },
    sourceIndices: { type: [Number], default: [] },
    excerpt: { type: String, default: '' },
    uncertainties: { type: [String], default: [] },
    draftPayload: { type: Schema.Types.Mixed, default: () => ({}) },
    confirmVersion: { type: Number, default: 1 },
    status: { type: String, enum: ['pending', 'confirming', 'confirmed', 'skipped', 'failed'], default: 'pending' },
    targetRef: { type: targetRefSchema, default: null },
    lastError: { type: String, default: null },
  },
  { _id: false },
);

const schema = new Schema<IIntakeBatch>(
  {
    batchNo: { type: Number, required: true },
    ownerUserId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    projectId: { type: Schema.Types.ObjectId, ref: 'Project', default: null },
    sourceExportFileId: { type: Schema.Types.ObjectId, ref: 'File', default: null },
    sourceDigest: { type: String, required: true },
    status: {
      type: String,
      enum: ['awaiting_project', 'extracting', 'ready', 'completed', 'cancelled', 'expired'],
      default: 'awaiting_project',
    },
    truncated: { type: Boolean, default: false },
    truncateReason: { type: String, default: '' },
    rev: { type: Number, default: 1 },
    sourceMessages: { type: [sourceMessageSchema], default: [] },
    items: { type: [itemSchema], default: [] },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true },
);

// 兼容 FerretDB v2：唯一索引仅覆盖非空字段，禁止使用 sparse 唯一索引
schema.index({ ownerUserId: 1, batchNo: 1 }, { unique: true });
schema.index({ ownerUserId: 1, projectId: 1, createdAt: -1 });
schema.index({ ownerUserId: 1, sourceDigest: 1 });
schema.index({ expiresAt: 1 });

export const IntakeBatch: Model<IIntakeBatch> =
  models.IntakeBatch ?? model<IIntakeBatch>('IntakeBatch', schema);
