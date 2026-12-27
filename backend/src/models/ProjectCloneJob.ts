import { Schema, model, models, type HydratedDocument, type Model, type Types } from 'mongoose';

export type CloneModuleStatus = 'completed' | 'failed' | 'skipped';

export interface CloneModuleResult {
  status: CloneModuleStatus;
  count: number;
  error?: string;
}

export interface IProjectCloneJob {
  createdBy: Types.ObjectId;
  clientOpId: string;
  sourceProjectId: Types.ObjectId;
  targetProjectId: Types.ObjectId | null;
  status: 'running' | 'completed' | 'partial';
  modules: Record<string, CloneModuleResult>;
  createdAt?: Date;
  updatedAt?: Date;
}

export type ProjectCloneJobDoc = HydratedDocument<IProjectCloneJob>;

const schema = new Schema<IProjectCloneJob>(
  {
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    clientOpId: { type: String, required: true },
    sourceProjectId: { type: Schema.Types.ObjectId, ref: 'Project', required: true },
    targetProjectId: { type: Schema.Types.ObjectId, ref: 'Project', default: null },
    status: { type: String, enum: ['running', 'completed', 'partial'], default: 'running' },
    modules: { type: Schema.Types.Mixed, default: {} },
  },
  { timestamps: true },
);

schema.index({ createdBy: 1, clientOpId: 1 }, { unique: true });

export const ProjectCloneJob: Model<IProjectCloneJob> =
  models.ProjectCloneJob ?? model<IProjectCloneJob>('ProjectCloneJob', schema);
