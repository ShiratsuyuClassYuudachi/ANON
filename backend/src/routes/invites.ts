import { Router } from 'express';
import { authRequired, rejectApiKey } from '../middleware/auth';
import { acceptPersonalInvite, previewAuthenticatedPersonalInvite } from './personalInvites';
import { assertSameTrialEnvironment } from '../services/trialIdentity';
import { useInviteQuota } from '../services/personalInvites';
import { ACTIVE_MEMBERSHIP_FILTER, Membership } from '../models/Membership';
import { Project } from '../models/Project';
import { ProjectInvite } from '../models/ProjectInvite';
import { ah } from '../utils/async';
import { AppError } from '../utils/errors';

export const invitesRouter = Router();
invitesRouter.use(authRequired, rejectApiKey);
invitesRouter.post('/preview-personal-authenticated', previewAuthenticatedPersonalInvite);
invitesRouter.post('/accept-personal', acceptPersonalInvite);

async function loadValidInvite(token: string) {
  const invite = await ProjectInvite.findOne({ token });
  if (!invite) throw new AppError(404, 'not_found', '邀请不存在');
  if (invite.acceptedBy || invite.expiresAt < new Date()) {
    throw new AppError(410, 'invite_gone', '邀请已使用或已过期');
  }
  return invite;
}

invitesRouter.get(
  '/:token',
  ah(async (req, res) => {
    const invite = await loadValidInvite(req.params.token);
    if (invite.targetUserId && invite.targetUserId.toString() !== req.userId) {
      throw new AppError(403, 'forbidden', '该邀请链接指定了其他用户');
    }
    const project = await Project.findById(invite.projectId);
    res.json({
      invite: {
        projectName: project?.name ?? '未知活动',
        roleName: invite.roleName,
        expiresAt: invite.expiresAt,
        targeted: !!invite.targetUserId,
      },
    });
  }),
);

invitesRouter.post(
  '/:token/accept',
  ah(async (req, res) => {
    const invite = await loadValidInvite(req.params.token);
    if (invite.targetUserId && invite.targetUserId.toString() !== req.userId) {
      throw new AppError(403, 'forbidden', '该邀请链接指定了其他用户');
    }
    await useInviteQuota('accept:project:' + req.userId, 20, 900_000);
    const project = await Project.findById(invite.projectId);
    const role = project?.roles.find((r) => r.name === invite.roleName);
    if (!project || !role || (invite.rolePermissionsSnapshot && role.permissions.some((p) => !invite.rolePermissionsSnapshot!.includes(p)))) {
      throw new AppError(410, 'invite_gone', '邀请角色已失效');
    }
    await assertSameTrialEnvironment(req.user!, project);
    const actor = req.user!._id;
    const accepted = await ProjectInvite.findOneAndUpdate(
      { _id: invite._id, expiresAt: { $gt: new Date() }, acceptedBy: null },
      { $set: { acceptedBy: actor, acceptedAt: new Date() } }, { returnDocument: 'after' },
    );
    if (!accepted) throw new AppError(410, 'invite_gone', '邀请已使用或已失效');
    const memberFilter = { projectId: invite.projectId, userId: actor };
    try {
      await Membership.updateOne({ ...memberFilter, ...ACTIVE_MEMBERSHIP_FILTER },
        { $setOnInsert: { ...memberFilter, roleName: invite.roleName, status: 'active' } }, { upsert: true });
    } catch (error) {
      if (!await Membership.exists({ ...memberFilter, ...ACTIVE_MEMBERSHIP_FILTER })) {
        await ProjectInvite.updateOne({ _id: invite._id, acceptedBy: actor }, { $unset: { acceptedBy: 1, acceptedAt: 1 } });
        throw error;
      }
    }
    res.json({ ok: true, projectId: invite.projectId.toString() });
  }),
);
