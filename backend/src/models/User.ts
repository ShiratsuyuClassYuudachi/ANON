import { Schema, model, models, type HydratedDocument, type Model, type Types } from 'mongoose';

export const ACTIVE_USER_FILTER = { accountStatus: { $in: ['active' as const, null] } };
export type RegisteredVia = 'invite_code' | 'bootstrap' | 'personal_invite' | 'trial';

export interface IUser {
  accountStatus: 'active' | 'pending_invite';
  pendingInviteExternalId: Types.ObjectId | null;
  pendingBindingOpId: string | null;
  isTrial: boolean;
  canIssueDirectRegisterInvite: boolean;
  registeredVia?: RegisteredVia;
  invitedByUserId?: Types.ObjectId | null;
  invitedProjectId?: Types.ObjectId | null;
  email: string;
  name: string;
  passwordHash: string;
  isSuperAdmin: boolean;
  contacts: { platform: string; value: string }[];
  inviteCodeId?: Types.ObjectId;
  onboardedAt: Date | null;
  /** QQ 开放平台 C2C user_openid（QQ 通知渠道投递目标；publicUser 不导出） */
  qqOpenId?: string;
  /** QQ 开放平台跨场景统一 openid（C2C 绑定时若事件携带则记录；可能为空） */
  qqUnionOpenId?: string;
  /** QQ 群成员 openid 对照表：群内「绑定 XXXXXX」个人绑定写入，@用户 指派解析用 */
  qqMemberIds: { groupOpenId: string; memberOpenId: string }[];
}

export type UserDoc = HydratedDocument<IUser>;

const userSchema = new Schema<IUser>(
  {
    accountStatus: { type: String, enum: ['active', 'pending_invite'], default: 'active', required: true },
    pendingInviteExternalId: { type: Schema.Types.ObjectId, default: null },
    pendingBindingOpId: { type: String, default: null },
    isTrial: { type: Boolean, default: false, required: true },
    canIssueDirectRegisterInvite: { type: Boolean, default: false, required: true },
    registeredVia: { type: String, enum: ['invite_code', 'bootstrap', 'personal_invite', 'trial'] },
    invitedByUserId: { type: Schema.Types.ObjectId, default: null },
    invitedProjectId: { type: Schema.Types.ObjectId, default: null },
    email: { type: String, required: true, unique: true, lowercase: true, trim: true },
    name: { type: String, required: true },
    passwordHash: { type: String, required: true },
    isSuperAdmin: { type: Boolean, default: false },
    contacts: [{ platform: String, value: String, _id: false }],
    inviteCodeId: { type: Schema.Types.ObjectId, ref: 'InviteCode' },
    onboardedAt: { type: Date, default: null },
    qqOpenId: String,
    qqUnionOpenId: String,
    qqMemberIds: { type: [{ groupOpenId: String, memberOpenId: String, _id: false }], default: [] },
  },
  { timestamps: true },
);

userSchema.index({ accountStatus: 1, createdAt: 1 });
userSchema.index({ isTrial: 1 });

// vitest 在同一 fork 中跨测试文件复用外部化的 mongoose 实例，模型需幂等注册
export const User: Model<IUser> = models.User ?? model<IUser>('User', userSchema);

export interface PublicUser {
  isTrial: boolean;
  canIssueDirectRegisterInvite: boolean;
  id: string;
  email: string;
  name: string;
  isSuperAdmin: boolean;
  contacts: { platform: string; value: string }[];
  onboardedAt: Date | null;
}

export function publicUser(u: UserDoc): PublicUser {
  return {
    isTrial: u.isTrial === true,
    canIssueDirectRegisterInvite: u.isSuperAdmin || u.canIssueDirectRegisterInvite === true,
    id: u._id.toString(),
    email: u.email,
    name: u.name,
    isSuperAdmin: u.isSuperAdmin,
    contacts: u.contacts,
    onboardedAt: u.onboardedAt ?? null,
  };
}
