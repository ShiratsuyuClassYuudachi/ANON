import { Schema, model, models, type HydratedDocument, type Model, type Types } from 'mongoose';

export type MaterialBatchSource = 'web_batch' | 'qq' | 'api_key';
export type MaterialBatchStatus = 'previewing' | 'committed' | 'partial' | 'cancelled';
export type MaterialBatchClassification = 'create' | 'append_version' | 'skip_duplicate' | 'ambiguous';
export type MaterialBatchRowStatus = 'pending' | 'committed' | 'skipped' | 'version_conflict' | 'failed';

export interface IMaterialBatchCandidate {
  resourceId: string;
  name: string;
  typeId: string;
  latestVersion: number;
  hasPreview: boolean;
  width: number | null;
  height: number | null;
  specGroup: string;
  specTag: string;
  score: number;
}

export interface IMaterialBatchRowResult {
  resourceId?: string;
  versionId?: string;
  version?: number;
  sha256?: string;
  latestVersion?: number;
  error?: string;
}

export interface IMaterialBatchItem {
  rowId: string;
  uploadId: string;
  filename: string;
  mime: string;
  size: number;
  sha256: string;
  width: number | null;
  height: number | null;
  tempPreviewPath: string | null;
  externalSourceKey: string;
  specGroup: string;
  specTag: string;
  classification: MaterialBatchClassification;
  duplicateOfResourceId: Types.ObjectId | null;
  duplicateOfVersion: number | null;
  matchedResourceId: Types.ObjectId | null;
  expectedCurrentVersion: number | null;
  candidates: IMaterialBatchCandidate[];
  suggestedTypeId: Types.ObjectId | null;
  suggestedName: string;
  status: MaterialBatchRowStatus;
  result: IMaterialBatchRowResult | null;
}

export interface IMaterialBatch {
  projectId: Types.ObjectId;
  createdBy: Types.ObjectId;
  source: MaterialBatchSource;
  status: MaterialBatchStatus;
  defaultNote: string;
  defaultTypeId: Types.ObjectId | null;
  committedOpIds: string[];
  items: IMaterialBatchItem[];
  expiresAt: Date;
  createdAt?: Date;
  updatedAt?: Date;
}

export type MaterialBatchDoc = HydratedDocument<IMaterialBatch>;

const candidateSchema = new Schema<IMaterialBatchCandidate>(
  {
    resourceId: { type: String, required: true },
    name: { type: String, required: true },
    typeId: { type: String, required: true },
    latestVersion: { type: Number, default: 0 },
    hasPreview: { type: Boolean, default: false },
    width: { type: Number, default: null },
    height: { type: Number, default: null },
    specGroup: { type: String, default: '' },
    specTag: { type: String, default: '' },
    score: { type: Number, default: 0 },
  },
  { _id: false },
);

const itemSchema = new Schema<IMaterialBatchItem>(
  {
    rowId: { type: String, required: true },
    uploadId: { type: String, required: true },
    filename: { type: String, required: true },
    mime: { type: String, default: 'application/octet-stream' },
    size: { type: Number, required: true },
    sha256: { type: String, default: '' },
    width: { type: Number, default: null },
    height: { type: Number, default: null },
    tempPreviewPath: { type: String, default: null },
    externalSourceKey: { type: String, default: '' },
    specGroup: { type: String, default: '' },
    specTag: { type: String, default: '' },
    classification: {
      type: String,
      enum: ['create', 'append_version', 'skip_duplicate', 'ambiguous'],
      required: true,
    },
    duplicateOfResourceId: { type: Schema.Types.ObjectId, ref: 'Resource', default: null },
    duplicateOfVersion: { type: Number, default: null },
    matchedResourceId: { type: Schema.Types.ObjectId, ref: 'Resource', default: null },
    expectedCurrentVersion: { type: Number, default: null },
    candidates: { type: [candidateSchema], default: [] },
    suggestedTypeId: { type: Schema.Types.ObjectId, ref: 'ResourceType', default: null },
    suggestedName: { type: String, default: '' },
    status: {
      type: String,
      enum: ['pending', 'committed', 'skipped', 'version_conflict', 'failed'],
      default: 'pending',
    },
    result: { type: Schema.Types.Mixed, default: null },
  },
  { _id: false },
);

const schema = new Schema<IMaterialBatch>(
  {
    projectId: { type: Schema.Types.ObjectId, ref: 'Project', required: true },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    source: { type: String, enum: ['web_batch', 'qq', 'api_key'], default: 'web_batch' },
    status: {
      type: String,
      enum: ['previewing', 'committed', 'partial', 'cancelled'],
      default: 'previewing',
    },
    defaultNote: { type: String, default: '' },
    defaultTypeId: { type: Schema.Types.ObjectId, ref: 'ResourceType', default: null },
    committedOpIds: { type: [String], default: [] },
    items: { type: [itemSchema], default: [] },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true },
);

schema.index({ projectId: 1, createdBy: 1, createdAt: -1 });
schema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const MaterialBatch: Model<IMaterialBatch> =
  models.MaterialBatch ?? model<IMaterialBatch>('MaterialBatch', schema);
