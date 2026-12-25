import bcrypt from 'bcryptjs';
import { Router } from 'express';
import { Types } from 'mongoose';
import { config } from '../config';
import { ACTIVE_MEMBERSHIP_FILTER, Membership } from '../models/Membership';
import { User, publicUser } from '../models/User';
import { bindPerson } from '../services/personBinding';
import { loadPersonalInvite, tokenHash, useInviteQuota } from '../services/personalInvites';
import { issueRefreshToken } from '../services/session';
import { assertSameTrialEnvironment } from '../services/trialIdentity';
import { ah } from '../utils/async';
import { AppError } from '../utils/errors';
import { signToken } from '../utils/jwt';

export const publicInvitesRouter = Router();

publicInvitesRouter.post('/preview', ah(async (req, res) => {
  await useInviteQuota('preview:ip:' + req.ip, 30, 60_000);
  const hash = tokenHash(req.body?.token);
  await useInviteQuota('preview:token:' + hash, 20, 60_000);
  const { preview } = await loadPersonalInvite(req.body?.token);
  res.json({ invite: preview });
}));

export const registerPersonalInvite = ah(async (req, res) => {
  const { token, name, password, inviteCode } = req.body ?? {};
  const hash = tokenHash(token);
  await useInviteQuota('register:' + hash, 10, 900_000);
  const { profile, project, preview } = await loadPersonalInvite(token);
  const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254 ||
      typeof name !== 'string' || !name.trim() || name.trim().length > 120 ||
      typeof password !== 'string' || password.length < 8 || Buffer.byteLength(password) > 72) {
    throw new AppError(400, 'bad_request', '请填写有效邮箱、姓名与 8 位以上密码');
  }
  if (email === config.trialEmail || email.endsWith('@trial.anon.local')) {
    throw new AppError(409, 'email_reserved', '该邮箱为试用账号保留');
  }
  if (!preview.allowDirectRegister && typeof inviteCode !== 'string') {
    throw new AppError(400, 'invalid_invite', '请输入系统邀请码');
  }
  if (await User.exists({ email })) throw new AppError(409, 'email_taken', '该邮箱已注册');
  const target = new Types.ObjectId();
  await bindPerson({
    profile, target, actor: target, kind: 'register', invite: { hash },
    registration: { name: name.trim(), email, passwordHash: await bcrypt.hash(password, config.bcryptRounds), inviteCode, direct: preview.allowDirectRegister },
  });
  const user = await User.findById(target);
  if (!user || user.accountStatus !== 'active') throw new AppError(409, 'invite_in_progress', '账号正在激活，请稍后登录');
  res.status(201).json({ user: publicUser(user), token: signToken(String(target)), refreshToken: await issueRefreshToken(target), projectId: String(project._id) });
});

export const previewAuthenticatedPersonalInvite = ah(async (req, res) => {
  await useInviteQuota('preview:user:' + req.userId, 30, 60_000);
  const { profile, project, preview } = await loadPersonalInvite(req.body?.token);
  await assertSameTrialEnvironment(req.user!, project);
  const member = await Membership.findOne({ projectId: project._id, userId: req.userId, ...ACTIVE_MEMBERSHIP_FILTER }).lean();
  res.json({ invite: { ...preview, contacts: profile.contacts, alreadyMember: !!member, currentRoleName: member?.roleName ?? null } });
});

export const acceptPersonalInvite = ah(async (req, res) => {
  await useInviteQuota('accept:personal:' + req.userId, 20, 900_000);
  const { token, mergeContacts, expectedProfileVersion } = req.body ?? {};
  const { hash, profile, project } = await loadPersonalInvite(token);
  await assertSameTrialEnvironment(req.user!, project);
  if (mergeContacts !== undefined && typeof mergeContacts !== 'boolean') {
    throw new AppError(400, 'bad_request', '是否导入联系方式须为布尔值');
  }
  if (mergeContacts && expectedProfileVersion !== (profile.profileVersion ?? 0)) {
    throw new AppError(409, 'profile_changed', '档案资料已更新，请重新确认');
  }
  const userId = req.user!._id;
  const bound = await bindPerson({
    profile, target: userId, actor: userId, kind: 'accept_existing',
    invite: { hash, expectedProfileVersion: mergeContacts ? expectedProfileVersion : undefined },
  });
  let contactsSyncWarning = false;
  if (mergeContacts && bound.contacts.length) {
    try {
      await User.updateOne({ _id: userId }, { $addToSet: { contacts: { $each: bound.contacts } } });
    } catch {
      contactsSyncWarning = true;
    }
  }
  res.json({ ok: true, projectId: String(project._id), contactsSyncWarning });
});
