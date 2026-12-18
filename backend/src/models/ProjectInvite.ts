import { Schema, model, models, type HydratedDocument, type Model, type Types } from 'mongoose';

export interface IProjectInvite {
  projectId: Types.ObjectId;
  token: string;
  targetUserId?: Types.ObjectId;
  roleName: string;
  expiresAt: Date;
  rolePermissionsSnapshot?: string[];
  acceptedBy?: Types.ObjectId;
  acceptedAt?: Date;
}

export type ProjectInviteDoc = HydratedDocument<IProjectInvite>;

const schema = new Schema<IProjectInvite>(
  {
    projectId: { type: Schema.Types.ObjectId, ref: 'Project', required: true },
    token: { type: String, required: true, unique: true },
    targetUserId: { type: Schema.Types.ObjectId, ref: 'User' },
    roleName: { type: String, required: true },
    rolePermissionsSnapshot: { type: [String], default: undefined },
    expiresAt: { type: Date, required: true },
    acceptedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    acceptedAt: Date,
  },
  { timestamps: true },
);

schema.index({ projectId: 1, expiresAt: 1 });

// vitest 在同一 fork 中跨测试文件复用外部化的 mongoose 实例，模型需幂等注册
export const ProjectInvite: Model<IProjectInvite> =
  models.ProjectInvite ?? model<IProjectInvite>('ProjectInvite', schema);
