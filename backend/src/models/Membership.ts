import { Schema, model, models, type HydratedDocument, type Model, type Types } from 'mongoose';

export const ACTIVE_MEMBERSHIP_FILTER = { status: { $ne: 'pending_bind' as const } };

export interface IMembership {
  duty: string;
  dutyMergedFromIds: Types.ObjectId[];
  defaultPoolParticipant: boolean;
  status?: 'active' | 'pending_bind';
  bindingOpId?: string | null;
  projectId: Types.ObjectId;
  userId: Types.ObjectId;
  roleName: string;
}

export type MembershipDoc = HydratedDocument<IMembership>;

const schema = new Schema<IMembership>(
  {
    projectId: { type: Schema.Types.ObjectId, ref: 'Project', required: true },
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    duty: { type: String, default: '' },
    dutyMergedFromIds: { type: [Schema.Types.ObjectId], default: [] },
    defaultPoolParticipant: { type: Boolean, default: true },
    status: { type: String, enum: ['active', 'pending_bind'], default: 'active' },
    bindingOpId: { type: String, default: null },
    roleName: { type: String, required: true },
  },
  { timestamps: true },
);
schema.index({ projectId: 1, userId: 1 }, { unique: true });

// vitest 在同一 fork 中跨测试文件复用外部化的 mongoose 实例，模型需幂等注册
export const Membership: Model<IMembership> =
  models.Membership ?? model<IMembership>('Membership', schema);
