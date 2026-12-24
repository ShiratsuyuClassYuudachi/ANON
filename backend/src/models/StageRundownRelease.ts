import { Schema, model, models, type HydratedDocument, type Model, type Types } from 'mongoose';
import type { StageDeliverableKind } from './StageDeliverable';

export type StageReleaseStatus = 'staging' | 'published' | 'archived';
export type StageReleasePost = 'console' | 'stagehand';
export type StageReleaseChangeKind =
  | 'added'
  | 'removed'
  | 'reordered'
  | 'media_replaced'
  | 'duration_changed'
  | 'cue_changed';

export interface IStageReleaseProductionSpec {
  cueStart: string;
  fadeOut: string;
  micCount: number | null;
  entryDirection: string;
  changeoverNote: string;
}

export interface IStageReleaseDeliverableFile {
  deliverableId: Types.ObjectId;
  kind: StageDeliverableKind;
  title: string;
  version: number;
  fileId: Types.ObjectId;
  filename: string;
  mime: string;
  size: number;
  sha256: string;
  packFilename: string;
}

export interface IStageReleaseAttachmentFile {
  fileId: Types.ObjectId;
  filename: string;
  mime: string;
  size: number;
  sha256: string;
  packFilename: string;
}

export interface IStageReleaseItem {
  order: number;
  rundownItemId: Types.ObjectId;
  signupId: Types.ObjectId | null;
  signupItemId: Types.ObjectId | null;
  signupCode: string;
  name: string;
  programType: string;
  durationMin: number;
  changeoverMin: number;
  plannedStartAt: Date;
  plannedEndAt: Date;
  participantCns: string[];
  cueNote: string;
  productionSpec: IStageReleaseProductionSpec;
  deliverables: IStageReleaseDeliverableFile[];
  manualAttachments: IStageReleaseAttachmentFile[];
  deliverableReadyCount: number;
  deliverableRequiredCount: number;
}

export interface IStageReleaseChange {
  kind: StageReleaseChangeKind;
  rundownItemId: string;
  signupCode: string;
  itemName: string;
  summary: string;
  affectedPosts: StageReleasePost[];
  oldOrder: number | null;
  newOrder: number | null;
  detail: string;
}

export interface IStageRundownRelease {
  projectId: Types.ObjectId;
  rundownId: Types.ObjectId;
  releaseVersion: number;
  status: StageReleaseStatus;
  clientOpId: string;
  sourceRundownRev: number;
  rundownName: string;
  startAt: Date;
  note: string;
  releaseNote: string;
  warningAck: string;
  notifyPosts: StageReleasePost[];
  basedOnReleaseVersion: number | null;
  items: IStageReleaseItem[];
  changes: IStageReleaseChange[];
  affectedFollowingCount: number;
  publishedBy: Types.ObjectId;
  publishedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export type StageRundownReleaseDoc = HydratedDocument<IStageRundownRelease>;

const productionSpecSchema = new Schema<IStageReleaseProductionSpec>(
  {
    cueStart: { type: String, default: '' },
    fadeOut: { type: String, default: '' },
    micCount: { type: Number, default: null },
    entryDirection: { type: String, default: '' },
    changeoverNote: { type: String, default: '' },
  },
  { _id: false },
);

const deliverableFileSchema = new Schema<IStageReleaseDeliverableFile>(
  {
    deliverableId: { type: Schema.Types.ObjectId, required: true },
    kind: {
      type: String,
      enum: ['audio_track', 'bg_video', 'lighting_cue', 'stage_plot', 'other'],
      required: true,
    },
    title: { type: String, required: true },
    version: { type: Number, required: true },
    fileId: { type: Schema.Types.ObjectId, ref: 'File', required: true },
    filename: { type: String, required: true },
    mime: { type: String, default: 'application/octet-stream' },
    size: { type: Number, default: 0 },
    sha256: { type: String, default: '' },
    packFilename: { type: String, required: true },
  },
  { _id: false },
);

const attachmentFileSchema = new Schema<IStageReleaseAttachmentFile>(
  {
    fileId: { type: Schema.Types.ObjectId, ref: 'File', required: true },
    filename: { type: String, required: true },
    mime: { type: String, default: 'application/octet-stream' },
    size: { type: Number, default: 0 },
    sha256: { type: String, default: '' },
    packFilename: { type: String, required: true },
  },
  { _id: false },
);

const releaseItemSchema = new Schema<IStageReleaseItem>(
  {
    order: { type: Number, required: true },
    rundownItemId: { type: Schema.Types.ObjectId, required: true },
    signupId: { type: Schema.Types.ObjectId, default: null },
    signupItemId: { type: Schema.Types.ObjectId, default: null },
    signupCode: { type: String, default: '' },
    name: { type: String, required: true },
    programType: { type: String, default: '' },
    durationMin: { type: Number, required: true },
    changeoverMin: { type: Number, default: 0 },
    plannedStartAt: { type: Date, required: true },
    plannedEndAt: { type: Date, required: true },
    participantCns: { type: [String], default: [] },
    cueNote: { type: String, default: '' },
    productionSpec: { type: productionSpecSchema, default: () => ({}) },
    deliverables: { type: [deliverableFileSchema], default: [] },
    manualAttachments: { type: [attachmentFileSchema], default: [] },
    deliverableReadyCount: { type: Number, default: 0 },
    deliverableRequiredCount: { type: Number, default: 0 },
  },
  { _id: false },
);

const releaseChangeSchema = new Schema<IStageReleaseChange>(
  {
    kind: {
      type: String,
      enum: ['added', 'removed', 'reordered', 'media_replaced', 'duration_changed', 'cue_changed'],
      required: true,
    },
    rundownItemId: { type: String, required: true },
    signupCode: { type: String, default: '' },
    itemName: { type: String, required: true },
    summary: { type: String, required: true },
    affectedPosts: { type: [String], default: [] },
    oldOrder: { type: Number, default: null },
    newOrder: { type: Number, default: null },
    detail: { type: String, default: '' },
  },
  { _id: false },
);

const schema = new Schema<IStageRundownRelease>(
  {
    projectId: { type: Schema.Types.ObjectId, ref: 'Project', required: true },
    rundownId: { type: Schema.Types.ObjectId, ref: 'StageRundown', required: true },
    releaseVersion: { type: Number, required: true },
    status: { type: String, enum: ['staging', 'published', 'archived'], default: 'staging' },
    clientOpId: { type: String, required: true },
    sourceRundownRev: { type: Number, required: true },
    rundownName: { type: String, required: true },
    startAt: { type: Date, required: true },
    note: { type: String, default: '' },
    releaseNote: { type: String, default: '' },
    warningAck: { type: String, default: '' },
    notifyPosts: { type: [String], default: [] },
    basedOnReleaseVersion: { type: Number, default: null },
    items: { type: [releaseItemSchema], default: [] },
    changes: { type: [releaseChangeSchema], default: [] },
    affectedFollowingCount: { type: Number, default: 0 },
    publishedBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    publishedAt: { type: Date, default: null },
  },
  { timestamps: true },
);

// 兼容 FerretDB v2：全部唯一索引仅覆盖非空字段
schema.index({ projectId: 1, rundownId: 1, releaseVersion: 1 }, { unique: true });
schema.index({ projectId: 1, rundownId: 1, clientOpId: 1 }, { unique: true });
schema.index({ projectId: 1, status: 1 });
schema.index({ 'items.deliverables.fileId': 1 });

export const StageRundownRelease: Model<IStageRundownRelease> =
  models.StageRundownRelease ?? model<IStageRundownRelease>('StageRundownRelease', schema);
