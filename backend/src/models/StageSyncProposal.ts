import { Schema, model, models, type HydratedDocument, type Model, type Types } from 'mongoose';

export type StageSyncProposalStatus = 'pending' | 'applied' | 'dismissed';

export interface IStageSyncProposal {
  projectId: Types.ObjectId;
  signupId: Types.ObjectId;
  signupName: string;
  targetRundownId: Types.ObjectId | null;
  suggestedRundownName: string;
  itemIds: Types.ObjectId[];
  note: string;
  status: StageSyncProposalStatus;
  createdBy: Types.ObjectId;
  resolvedBy: Types.ObjectId | null;
  resolvedAt: Date | null;
  appliedRundownId: Types.ObjectId | null;
  createdAt: Date;
  updatedAt: Date;
}

export type StageSyncProposalDoc = HydratedDocument<IStageSyncProposal>;

const schema = new Schema<IStageSyncProposal>(
  {
    projectId: { type: Schema.Types.ObjectId, ref: 'Project', required: true },
    signupId: { type: Schema.Types.ObjectId, ref: 'StageSignup', required: true },
    signupName: { type: String, required: true },
    targetRundownId: { type: Schema.Types.ObjectId, ref: 'StageRundown', default: null },
    suggestedRundownName: { type: String, default: '' },
    itemIds: { type: [Schema.Types.ObjectId], default: [] },
    note: { type: String, default: '' },
    status: { type: String, enum: ['pending', 'applied', 'dismissed'], default: 'pending' },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    resolvedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    resolvedAt: { type: Date, default: null },
    appliedRundownId: { type: Schema.Types.ObjectId, ref: 'StageRundown', default: null },
  },
  { timestamps: true },
);

schema.index({ projectId: 1, status: 1, createdAt: -1 });
schema.index({ projectId: 1, targetRundownId: 1, status: 1 });

export const StageSyncProposal: Model<IStageSyncProposal> =
  models.StageSyncProposal ?? model<IStageSyncProposal>('StageSyncProposal', schema);
