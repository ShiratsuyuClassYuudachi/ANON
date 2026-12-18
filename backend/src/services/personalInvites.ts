import { createHash, randomBytes } from 'crypto';
import type { Request } from 'express';
import { ExternalMember, type IExternalMember } from '../models/ExternalMember';
import { InviteQuota } from '../models/InviteQuota';
import { Project } from '../models/Project';
import { ACTIVE_USER_FILTER, User } from '../models/User';
import { AppError } from '../utils/errors';
import { assertGrantableRole } from './roleDelegation';
import { isTrialProject, isTrialUser } from './trialIdentity';

export const inviteGone = () => new AppError(410, 'invite_gone', '邀请链接已失效，请联系活动主办');
export const bindingBusy = () => new AppError(409, 'invite_in_progress', '档案正在处理，请稍后重试');

export function tokenHash(token: unknown) {
  if (typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)) throw inviteGone();
  return createHash('sha256').update(token).digest('hex');
}

export async function useInviteQuota(key: string, limit: number, duration: number) {
  const bucket = Math.floor(Date.now() / duration);
  const _id = key + ':' + bucket;
  try {
    await InviteQuota.updateOne({ _id, count: { $lt: limit } },
      { $inc: { count: 1 }, $setOnInsert: { expiresAt: new Date((bucket + 1) * duration) } }, { upsert: true });
  } catch (error) {
    if ((error as { code?: number }).code !== 11000) throw error;
    const retry = await InviteQuota.updateOne({ _id, count: { $lt: limit } }, { $inc: { count: 1 } });
    if (!retry.matchedCount) throw new AppError(429, 'invite_rate_limit', '邀请操作过于频繁，请稍后重试');
  }
}

export function invitationView(profile: IExternalMember) {
  if (profile.linkedUserId || profile.archivedAt || !profile.inviteTokenHash ||
      !profile.inviteIssuedAt || !profile.inviteExpiresAt || profile.inviteExpiresAt <= new Date()) return null;
  return {
    generation: profile.inviteGeneration, issuedAt: profile.inviteIssuedAt,
    expiresAt: profile.inviteExpiresAt, allowDirectRegister: profile.inviteAllowDirectRegister,
  };
}

export async function canDirectRegister(profile: IExternalMember, project: { allowDirectRegisterInvite?: boolean }) {
  if (!profile.inviteAllowDirectRegister) return false;
  if (project.allowDirectRegisterInvite) return true;
  const issuer = await User.findOne({ _id: profile.inviteIssuedBy, ...ACTIVE_USER_FILTER });
  return !!(issuer && (issuer.isSuperAdmin || issuer.canIssueDirectRegisterInvite));
}

export async function loadPersonalInvite(token: unknown) {
  const hash = tokenHash(token);
  const profile = await ExternalMember.findOne({ inviteTokenHash: hash }).lean();
  if (!profile || !invitationView(profile)) throw inviteGone();
  const project = await Project.findById(profile.projectId);
  const role = project?.roles.find((r) => r.name === profile.roleName);
  if (!project || !role || await isTrialProject(project) ||
      role.permissions.some((p) => !profile.inviteRolePermissionsSnapshot.includes(p))) throw inviteGone();
  const allowDirectRegister = await canDirectRegister(profile, project);
  const preview = {
    projectName: project.name, roleName: role.name, name: profile.name, duty: profile.duty,
    expiresAt: profile.inviteExpiresAt, allowDirectRegister, profileVersion: profile.profileVersion ?? 0,
  };
  return { profile, project, hash, preview };
}

export async function issuePersonalInvite(req: Request, memberId: string) {
  const project = req.project!;
  const actor = req.user!;
  if (await isTrialUser(actor) || await isTrialProject(project)) {
    throw new AppError(403, 'trial_isolated', '试用活动不能签发专属邀请');
  }
  const profile = await ExternalMember.findOne({ _id: memberId, projectId: project._id, linkedUserId: null, archivedAt: null }).lean();
  if (!profile) throw inviteGone();
  const role = await assertGrantableRole(req, profile.roleName);
  const highPrivilegeWarning = role.permissions.some((p) => p.endsWith(':manage'));
  const hours = Number(req.body?.expiresInHours ?? (highPrivilegeWarning ? 24 : 72));
  if (!Number.isInteger(hours) || hours < 1 || hours > 720) {
    throw new AppError(400, 'bad_request', '有效期需为 1~720 小时');
  }
  const allowDirectRegister = actor.isSuperAdmin || actor.canIssueDirectRegisterInvite || project.allowDirectRegisterInvite;
  await useInviteQuota('issue:user:' + actor._id, 30, 86_400_000);
  await useInviteQuota('issue:project:' + project._id, 100, 86_400_000);
  await useInviteQuota('issue:profile:' + memberId, 10, 900_000);
  if (allowDirectRegister) await useInviteQuota('issue:direct:global', 500, 86_400_000);

  const token = randomBytes(32).toString('hex');
  const expiresAt = new Date(Date.now() + hours * 3_600_000);
  const issued = await ExternalMember.findOneAndUpdate({
    _id: profile._id, projectId: project._id, roleName: profile.roleName,
    bindingState: { $in: ['idle', null] }, linkedUserId: null, archivedAt: null,
  }, {
    $inc: { inviteGeneration: 1 },
    $set: {
      inviteTokenHash: tokenHash(token), inviteAllowDirectRegister: allowDirectRegister,
      inviteRolePermissionsSnapshot: role.permissions, inviteExpiresAt: expiresAt,
      inviteIssuedBy: actor._id, inviteIssuedAt: new Date(), inviteRevokedAt: null, inviteConsumedAt: null,
    },
  }, { returnDocument: 'after' });
  if (!issued) throw bindingBusy();
  return { url: '/invite/person#' + token, token, expiresAt, generation: issued.inviteGeneration, allowDirectRegister, highPrivilegeWarning };
}
