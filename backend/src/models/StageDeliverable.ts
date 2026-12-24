import { Schema, model, models, type HydratedDocument, type Model, type Types } from 'mongoose';

export type StageDeliverableKind = 'audio_track' | 'bg_video' | 'lighting_cue' | 'stage_plot' | 'other';
export type StageDeliverableStatus =
  | 'pending'
  | 'uploaded_pending_check'
  | 'check_failed'
  | 'checked_ok'
  | 'adopted'
  | 'waived'
  | 'closed';
export type StageDeliverableCheckStatus = 'pending' | 'passed' | 'failed';
export type StageDeliverableVersionSource = 'member' | 'qq' | 'public_deliverable';

export interface IStageDeliverableVersion {
  version: number;
  fileId: Types.ObjectId;
  filename: string;
  mime: string;
  size: number;
  sha256: string;
  durationSec: number | null;
  source: StageDeliverableVersionSource;
  submittedByUserId: Types.ObjectId | null;
  submittedByLabel: string;
  submittedAt: Date;
  checkStatus: StageDeliverableCheckStatus;
  checkNote: string;
  checkedBy: Types.ObjectId | null;
  checkedAt: Date | null;
}

export interface IStageDeliverable {
  projectId: Types.ObjectId;
  signupId: Types.ObjectId;
  signupItemId: Types.ObjectId;
  kind: StageDeliverableKind;
  title: string;
  required: boolean;
  assigneeUserId: Types.ObjectId | null;
  dueAt: Date | null;
  specNote: string;
  status: StageDeliverableStatus;
  adoptedVersion: number | null;
  adoptedBy: Types.ObjectId | null;
  adoptedAt: Date | null;
  waivedReason: string;
  waivedBy: Types.ObjectId | null;
  waivedAt: Date | null;
  versions: IStageDeliverableVersion[];
  rev: number;
  createdAt: Date;
  updatedAt: Date;
}

export type StageDeliverableDoc = HydratedDocument<IStageDeliverable>;

const versionSchema = new Schema<IStageDeliverableVersion>(
  {
    version: { type: Number, required: true },
    fileId: { type: Schema.Types.ObjectId, ref: 'File', required: true },
    filename: { type: String, required: true },
    mime: { type: String, default: 'application/octet-stream' },
    size: { type: Number, required: true },
    sha256: { type: String, default: '' },
    durationSec: { type: Number, default: null },
    source: { type: String, enum: ['member', 'qq', 'public_deliverable'], default: 'member' },
    submittedByUserId: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    submittedByLabel: { type: String, default: '' },
    submittedAt: { type: Date, required: true },
    checkStatus: { type: String, enum: ['pending', 'passed', 'failed'], default: 'pending' },
    checkNote: { type: String, default: '' },
    checkedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    checkedAt: { type: Date, default: null },
  },
  { _id: false },
);

const schema = new Schema<IStageDeliverable>(
  {
    projectId: { type: Schema.Types.ObjectId, ref: 'Project', required: true },
    signupId: { type: Schema.Types.ObjectId, ref: 'StageSignup', required: true },
    signupItemId: { type: Schema.Types.ObjectId, required: true },
    kind: {
      type: String,
      enum: ['audio_track', 'bg_video', 'lighting_cue', 'stage_plot', 'other'],
      default: 'audio_track',
    },
    title: { type: String, required: true },
    required: { type: Boolean, default: true },
    assigneeUserId: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    dueAt: { type: Date, default: null },
    specNote: { type: String, default: '' },
    status: {
      type: String,
      enum: ['pending', 'uploaded_pending_check', 'check_failed', 'checked_ok', 'adopted', 'waived', 'closed'],
      default: 'pending',
    },
    adoptedVersion: { type: Number, default: null },
    adoptedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    adoptedAt: { type: Date, default: null },
    waivedReason: { type: String, default: '' },
    waivedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    waivedAt: { type: Date, default: null },
    versions: { type: [versionSchema], default: [] },
    rev: { type: Number, default: 1 },
  },
  { timestamps: true },
);

// 兼容 FerretDB v2：不使用 sparse 唯一索引
schema.index({ projectId: 1, signupItemId: 1 });
schema.index({ projectId: 1, signupId: 1 });

export const StageDeliverable: Model<IStageDeliverable> =
  models.StageDeliverable ?? model<IStageDeliverable>('StageDeliverable', schema);
