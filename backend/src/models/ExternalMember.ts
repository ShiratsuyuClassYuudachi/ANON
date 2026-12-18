import { Schema, model, models, type Model, type Types } from 'mongoose';

export type BindingKind = 'register' | 'accept_existing' | 'manual_link';

export interface IExternalMember {
  roleName: string;
  profileVersion: number;
  inviteTokenHash: string | null;
  inviteGeneration: number;
  inviteAllowDirectRegister: boolean;
  inviteRolePermissionsSnapshot: string[];
  inviteExpiresAt: Date | null;
  inviteIssuedAt: Date | null;
  inviteIssuedBy: Types.ObjectId | null;
  inviteRevokedAt: Date | null;
  inviteConsumedAt: Date | null;
  bindingState: 'idle' | 'processing' | 'completed';
  bindingOpId: string | null;
  bindingKind: BindingKind | null;
  bindingStartedAt: Date | null;
  bindingPendingEmail: string | null;
  bindingTargetUserId: Types.ObjectId | null;
  projectId: Types.ObjectId;
  name: string;
  duty: string;
  contacts: { platform: string; value: string }[];
  archivedAt: Date | null;
  linkedUserId: Types.ObjectId | null;
  linkedAt: Date | null;
  linkedBy: Types.ObjectId | null;
  createdBy: Types.ObjectId;
}

const schema = new Schema<IExternalMember>({
  projectId: { type: Schema.Types.ObjectId, ref: 'Project', required: true },
  name: { type: String, required: true, trim: true },
  roleName: { type: String, default: '' },
  profileVersion: { type: Number, default: 0 },
  inviteTokenHash: { type: String, default: null },
  inviteGeneration: { type: Number, default: 0 },
  inviteAllowDirectRegister: { type: Boolean, default: false },
  inviteRolePermissionsSnapshot: { type: [String], default: [] },
  inviteExpiresAt: { type: Date, default: null },
  inviteIssuedAt: { type: Date, default: null },
  inviteIssuedBy: { type: Schema.Types.ObjectId, default: null },
  inviteRevokedAt: { type: Date, default: null },
  inviteConsumedAt: { type: Date, default: null },
  bindingState: { type: String, enum: ['idle', 'processing', 'completed'], default: 'idle' },
  bindingOpId: { type: String, default: null },
  bindingKind: { type: String, enum: ['register', 'accept_existing', 'manual_link'], default: null },
  bindingStartedAt: { type: Date, default: null },
  bindingPendingEmail: { type: String, default: null },
  bindingTargetUserId: { type: Schema.Types.ObjectId, default: null },
  duty: { type: String, default: '' },
  contacts: { type: [{ platform: String, value: String, _id: false }], default: [] },
  archivedAt: { type: Date, default: null },
  linkedUserId: { type: Schema.Types.ObjectId, ref: 'User', default: null },
  linkedAt: { type: Date, default: null },
  linkedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
  createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
}, { timestamps: true });
schema.index({ projectId: 1, createdAt: 1 });
schema.index({ projectId: 1, linkedUserId: 1 });
schema.index({ inviteTokenHash: 1 });
schema.index({ bindingState: 1, bindingStartedAt: 1 });

export const ExternalMember: Model<IExternalMember> = models.ExternalMember ?? model<IExternalMember>('ExternalMember', schema);
