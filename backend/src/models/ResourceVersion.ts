import { Schema, model, models, type HydratedDocument, type Model, type Types } from 'mongoose';

export type ResourceVersionSource = 'web' | 'web_batch' | 'qq' | 'api_key';

export interface IResourceVersion {
  resourceId: Types.ObjectId;
  version: number;
  fileId: Types.ObjectId;
  previewPath: string | null;
  note: string;
  sha256?: string;
  width?: number | null;
  height?: number | null;
  source?: ResourceVersionSource;
  createdBy: Types.ObjectId;
  createdAt?: Date;
  updatedAt?: Date;
}

export type ResourceVersionDoc = HydratedDocument<IResourceVersion>;

const schema = new Schema<IResourceVersion>(
  {
    resourceId: { type: Schema.Types.ObjectId, ref: 'Resource', required: true },
    version: { type: Number, required: true },
    fileId: { type: Schema.Types.ObjectId, ref: 'File', required: true },
    previewPath: { type: String, default: null },
    note: { type: String, default: '' },
    sha256: { type: String, default: '' },
    width: { type: Number, default: null },
    height: { type: Number, default: null },
    source: { type: String, enum: ['web', 'web_batch', 'qq', 'api_key'], default: 'web' },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  },
  { timestamps: true },
);
schema.index({ resourceId: 1, version: -1 }, { unique: true });

// vitest 在同一 fork 中跨测试文件复用外部化的 mongoose 实例，模型需幂等注册
export const ResourceVersion: Model<IResourceVersion> =
  models.ResourceVersion ?? model<IResourceVersion>('ResourceVersion', schema);
