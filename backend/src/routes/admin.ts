import crypto from 'crypto';
import { Router } from 'express';
import { authRequired, rejectApiKey, requireSuperAdmin } from '../middleware/auth';
import { InviteCode } from '../models/InviteCode';
import { TrialSession } from '../models/TrialSession';
import { Project } from '../models/Project';
import { ACTIVE_USER_FILTER, User } from '../models/User';
import { isTrialProject, isTrialUser } from '../services/trialIdentity';
import { ah } from '../utils/async';
import { AppError } from '../utils/errors';

export const adminRouter = Router();
adminRouter.use(authRequired, rejectApiKey, requireSuperAdmin);

adminRouter.post(
  '/invite-codes',
  ah(async (req, res) => {
    const code = req.body?.code
      ? String(req.body.code).trim()
      : `ANON-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
    if (code.length < 6) throw new AppError(400, 'bad_request', '邀请码至少 6 位');
    const doc = await InviteCode.create({ code, createdBy: req.userId });
    res.status(201).json({ code: doc.code, id: doc._id.toString() });
  }),
);

adminRouter.get(
  '/invite-codes',
  ah(async (_req, res) => {
    const docs = await InviteCode.find().sort({ createdAt: -1 }).lean();
    res.json({
      inviteCodes: docs.map((d) => ({
        id: d._id.toString(),
        code: d.code,
        used: !!d.usedBy,
        usedAt: d.usedAt ?? null,
        createdAt: (d as { createdAt?: Date }).createdAt ?? null,
      })),
    });
  }),
);

adminRouter.get('/direct-invites', ah(async (_req, res) => {
  const [users, projects, trials] = await Promise.all([
    User.find({ ...ACTIVE_USER_FILTER, isTrial: { $ne: true } }).select('name email canIssueDirectRegisterInvite isSuperAdmin').lean(),
    Project.find({ isTrial: { $ne: true } }).select('name createdBy allowDirectRegisterInvite').lean(),
    TrialSession.find().select('userIds').lean(),
  ]);
  const trialUsers = new Set(trials.flatMap((t) => t.userIds.map(String)));
  res.json({
    users: users.filter((u) => !trialUsers.has(String(u._id))).map((u) => ({
      id: String(u._id), name: u.name, email: u.email, isSuperAdmin: u.isSuperAdmin,
      allowed: u.isSuperAdmin || u.canIssueDirectRegisterInvite === true,
    })),
    projects: projects.filter((p) => !trialUsers.has(String(p.createdBy))).map((p) => ({
      id: String(p._id), name: p.name, allowed: p.allowDirectRegisterInvite === true,
    })),
  });
}));

adminRouter.patch('/users/:userId/direct-invite', ah(async (req, res) => {
  const allowed = req.body?.canIssueDirectRegisterInvite;
  if (typeof allowed !== 'boolean') throw new AppError(400, 'bad_request', '免码授权须为布尔值');
  const user = await User.findOne({ _id: req.params.userId, ...ACTIVE_USER_FILTER });
  if (!user || await isTrialUser(user)) throw new AppError(404, 'not_found', '正式账号不存在');
  user.canIssueDirectRegisterInvite = allowed;
  await user.save();
  res.json({ canIssueDirectRegisterInvite: user.isSuperAdmin || allowed });
}));

adminRouter.patch('/projects/:projectId/direct-invite', ah(async (req, res) => {
  const allowed = req.body?.allowDirectRegisterInvite;
  if (typeof allowed !== 'boolean') throw new AppError(400, 'bad_request', '免码授权须为布尔值');
  const project = await Project.findById(req.params.projectId);
  if (!project || await isTrialProject(project)) throw new AppError(404, 'not_found', '正式活动不存在');
  project.allowDirectRegisterInvite = allowed;
  await project.save();
  res.json({ allowDirectRegisterInvite: allowed });
}));
