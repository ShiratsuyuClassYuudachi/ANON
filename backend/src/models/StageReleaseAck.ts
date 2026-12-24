import { Schema, model, models, type HydratedDocument, type Model, type Types } from 'mongoose';
import type { StageReleasePost } from './StageRundownRelease';

export type StageReleaseAckMode = 'self' | 'proxy';
export type StageReleaseProxyChannel = 'qq' | 'intercom' | 'onsite';

export interface IStageReleaseAck {
  projectId: Types.ObjectId;
  rundownId: Types.ObjectId;
  releaseId: Types.ObjectId;
  releaseVersion: number;
  post: StageReleasePost;
  clientOpId: string;
  confirmedBy: Types.ObjectId;
  confirmedAt: Date;
  mode: StageReleaseAckMode;
  proxyChannel: string;
  actualResponderLabel: string;
  note: string;
  createdAt: Date;
  updatedAt: Date;
}

export type StageReleaseAckDoc = HydratedDocument<IStageReleaseAck>;

const schema = new Schema<IStageReleaseAck>(
  {
    projectId: { type: Schema.Types.ObjectId, ref: 'Project', required: true },
    rundownId: { type: Schema.Types.ObjectId, ref: 'StageRundown', required: true },
    releaseId: { type: Schema.Types.ObjectId, ref: 'StageRundownRelease', required: true },
    releaseVersion: { type: Number, required: true },
    post: { type: String, enum: ['console', 'stagehand'], required: true },
    clientOpId: { type: String, required: true },
    confirmedBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    confirmedAt: { type: Date, required: true },
    mode: { type: String, enum: ['self', 'proxy'], default: 'self' },
    proxyChannel: { type: String, default: '' },
    actualResponderLabel: { type: String, default: '' },
    note: { type: String, default: '' },
  },
  { timestamps: true },
);

// 兼容 FerretDB v2：唯一索引仅覆盖非空字段，禁止使用 sparse 唯一索引
schema.index({ releaseId: 1, post: 1 }, { unique: true });
schema.index({ projectId: 1, rundownId: 1, releaseVersion: -1 });

export const StageReleaseAck: Model<IStageReleaseAck> =
  models.StageReleaseAck ?? model<IStageReleaseAck>('StageReleaseAck', schema);
