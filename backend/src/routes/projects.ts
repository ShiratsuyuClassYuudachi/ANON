import crypto from 'crypto';
import { Router } from 'express';
import { Types } from 'mongoose';
import { authRequired, rejectApiKey } from '../middleware/auth';
import { loadMembership, requirePermission } from '../middleware/projectAccess';
import { ExternalMember } from '../models/ExternalMember';
import { Transaction } from '../models/Transaction';
import { ACTIVE_MEMBERSHIP_FILTER, Membership } from '../models/Membership';
import { Project, defaultStages } from '../models/Project';
import { ProjectInvite } from '../models/ProjectInvite';
import { RiskInstance } from '../models/RiskInstance';
import { Todo } from '../models/Todo';
import { ACTIVE_USER_FILTER, User } from '../models/User';
import { logActivity } from '../services/activity';
import { ALL_PERMISSIONS, PRESET_ROLES } from '../services/permissions';
import { createBindCode, QQ_GROUP_TYPE_KEYS } from '../services/qqbot';
import { qqConfigured } from '../services/qqApi';
import { computeHealth } from '../services/risk';
import { loadProjectPeople, externalMemberJson } from '../services/projectPeople';
import { assertGrantableRole, assertPermissionsSubset, grantableRoles } from '../services/roleDelegation';
import { isTrialUser, assertSameTrialEnvironment } from '../services/trialIdentity';
import { loadRuleState } from '../services/financeRules';
import { financeHistoryFilter } from '../services/personRefs';
import {
  applyProjectClone,
  parseCloneModules,
  previewProjectClone,
} from '../services/projectClone';
import { ah } from '../utils/async';
import { AppError } from '../utils/errors';

export const projectsRouter = Router();
projectsRouter.use(authRequired);

function projectJson(p: InstanceType<typeof Project>) {
  const stages = [...(p.stages ?? [])].sort((a, b) => a.order - b.order);
  const currentStage = stages.find((s) => !s.completedAt)?.name ?? p.currentStage ?? '';
  return {
    id: p._id.toString(),
    name: p.name,
    isTrial: p.isTrial === true,
    allowDirectRegisterInvite: p.allowDirectRegisterInvite === true,
    description: p.description,
    status: p.status,
    startDate: p.startDate ?? null,
    endDate: p.endDate ?? null,
    location: p.location,
    timezone: p.timezone,
    currentStage,
    stages: stages.map((s) => ({ id: s._id.toString(), name: s.name, order: s.order, completedAt: s.completedAt?.toISOString() ?? null, note: s.note ?? '' })),
    roles: p.roles,
    createdBy: p.createdBy.toString(),
    qqGroups: (p.qqGroups ?? []).map((g) => ({ groupOpenId: g.groupOpenId, types: g.types, allowStageSignup: g.allowStageSignup === true })),
    qqEnabled: qqConfigured(),
  };
}

async function membersJson(projectId: Types.ObjectId) {
  return (await loadProjectPeople(projectId)).membersJson();
}

function rosterVisibility(perms: Set<string>) {
  const canManage = perms.has('member:manage') || perms.has('project:manage');
  return { canManage, canSeeHistory: canManage || perms.has('finance:manage') };
}

projectsRouter.get('/:id/people', loadMembership, ah(async (req, res) => {
  const directory = await loadProjectPeople(req.project!._id, true,
      req.myPermissions!.has('finance:manage') || req.myPermissions!.has('member:manage')
        ? await loadRuleState(req.project!._id) : undefined);
  const { canManage, canSeeHistory } = rosterVisibility(req.myPermissions!);
  res.json({ ...directory.roster(canSeeHistory, canManage), grantableRoles: canManage ? await grantableRoles(req) : [] });
}));

projectsRouter.post(
  '/',
  rejectApiKey,
  ah(async (req, res) => {
    const { name, description, startDate, endDate } = req.body ?? {};
    if (!name || !String(name).trim()) throw new AppError(400, 'bad_request', '活动名称必填');
    const project = await Project.create({
      name: String(name).trim(),
      description: String(description ?? ''),
      startDate: startDate ? new Date(startDate) : undefined,
      endDate: endDate ? new Date(endDate) : undefined,
      createdBy: req.userId,
      isTrial: await isTrialUser(req.user!),
      roles: PRESET_ROLES.map((r) => ({ ...r, permissions: [...r.permissions] })),
      stages: defaultStages(),
    });
    await Membership.create({ projectId: project._id, userId: req.userId, roleName: '主办' });
    res.status(201).json({ project: projectJson(project) });
  }),
);

// --- R2: 从往届活动选择性复制结构（只读预览 + 幂等应用） ---

function parseOptionalIsoDate(raw: unknown, fieldName: string): Date | null {
  if (raw === undefined || raw === null || raw === '') return null;
  const d = new Date(String(raw));
  if (Number.isNaN(d.getTime())) throw new AppError(400, 'bad_request', `${fieldName} 格式无效`);
  return d;
}

projectsRouter.post(
  '/:id/clone/preview',
  rejectApiKey,
  loadMembership,
  ah(async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const name = typeof body.name === 'string' && body.name.trim()
      ? body.name.trim().slice(0, 100)
      : `${req.project!.name}（下一届）`;
    const targetStartDate = parseOptionalIsoDate(body.targetStartDate, '开始日期');
    const targetEndDate = parseOptionalIsoDate(body.targetEndDate, '结束日期');
    const timezone = typeof body.timezone === 'string' && body.timezone.trim()
      ? body.timezone.trim()
      : req.project!.timezone;
    const modules = parseCloneModules(body.modules);
    const preview = await previewProjectClone(req.project!, {
      name,
      description: typeof body.description === 'string' ? body.description : undefined,
      targetStartDate,
      targetEndDate,
      timezone,
      modules,
    });
    res.json({ preview });
  }),
);

projectsRouter.post(
  '/:id/clone/apply',
  rejectApiKey,
  loadMembership,
  ah(async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const name = typeof body.name === 'string' ? body.name.trim().slice(0, 100) : '';
    if (!name) throw new AppError(400, 'bad_request', '新活动名称必填');
    const clientOpId = typeof body.clientOpId === 'string' && body.clientOpId.trim()
      ? body.clientOpId.trim().slice(0, 100)
      : `clone-${new Types.ObjectId().toString()}`;
    const targetStartDate = parseOptionalIsoDate(body.targetStartDate, '开始日期');
    const targetEndDate = parseOptionalIsoDate(body.targetEndDate, '结束日期');
    const timezone = typeof body.timezone === 'string' && body.timezone.trim()
      ? body.timezone.trim()
      : req.project!.timezone;
    const modules = parseCloneModules(body.modules);

    const { deduplicated, job, project } = await applyProjectClone({
      sourceProject: req.project!,
      userId: req.user!._id,
      isTrial: await isTrialUser(req.user!),
      clientOpId,
      clone: {
        name,
        description: typeof body.description === 'string' ? body.description : undefined,
        targetStartDate,
        targetEndDate,
        timezone,
        modules,
      },
    });

    res.status(deduplicated ? 200 : 201).json({
      deduplicated,
      job: {
        id: String(job._id),
        clientOpId: job.clientOpId,
        status: job.status,
        modules: job.modules,
      },
      project: projectJson(project),
    });
  }),
);

projectsRouter.get(
  '/',
  rejectApiKey,
  ah(async (req, res) => {
    const ms = await Membership.find({ userId: req.userId, ...ACTIVE_MEMBERSHIP_FILTER }).lean();
    const projectIds = ms.map((m) => m.projectId);
    const projects = await Project.find({ _id: { $in: projectIds } }).lean();
    const roleByPid = new Map(ms.map((m) => [m.projectId.toString(), m.roleName]));

    const [todoStats, riskCounts] = await Promise.all([
      Todo.aggregate([
        { $match: { projectId: { $in: projectIds } } },
        { $group: { _id: '$projectId', total: { $sum: 1 }, done: { $sum: { $cond: [{ $eq: ['$status', 'done'] }, 1, 0] } } } },
      ]),
      RiskInstance.aggregate([
        { $match: { projectId: { $in: projectIds }, status: 'active' } },
        { $group: { _id: '$projectId', count: { $sum: 1 }, levels: { $push: '$level' } } },
      ]),
    ]);

    const todoByPid = new Map(todoStats.map((t) => [t._id.toString(), t]));
    const riskByPid = new Map(riskCounts.map((r) => [r._id.toString(), r]));

    res.json({
      projects: projects.map((p) => {
        const pid = p._id.toString();
        const todo = todoByPid.get(pid);
        const risk = riskByPid.get(pid);
        const completionRate = todo && todo.total > 0 ? Math.round((todo.done / todo.total) * 100) : 0;
        const activeRiskLevels = (risk?.levels ?? []) as string[];
        const health = computeHealth(activeRiskLevels.map((level) => ({ level } as any)));
        const stages = [...(p.stages ?? [])].sort((a, b) => a.order - b.order);
        const currentStage = stages.find((s) => !s.completedAt)?.name ?? p.currentStage ?? '';
        return {
          id: pid,
          name: p.name,
          description: p.description,
          status: p.status,
          startDate: p.startDate ?? null,
          endDate: p.endDate ?? null,
          myRole: roleByPid.get(pid) ?? null,
          currentStage,
          stageProgress: { completed: stages.filter((s) => s.completedAt).length, total: stages.length },
          health,
          todoCompletionRate: completionRate,
          activeRiskCount: activeRiskLevels.length,
        };
      }),
    });
  }),
);

projectsRouter.get(
  '/:id',
  ah(async (req, res) => {
    await new Promise<void>((resolve, reject) =>
      loadMembership(req, res, (err?: unknown) => (err ? reject(err) : resolve())),
    );
    const directory = await loadProjectPeople(req.project!._id, true,
      req.myPermissions!.has('finance:manage') || req.myPermissions!.has('member:manage')
        ? await loadRuleState(req.project!._id) : undefined);
    const { canManage, canSeeHistory } = rosterVisibility(req.myPermissions!);
    res.json({
      project: projectJson(req.project!),
      members: directory.membersJson(),
      externalMembers: [...directory.externals.values()].map((p) => externalMemberJson(
        p.linkedUserId && !directory.has(String(p.linkedUserId)) && !canSeeHistory ? { ...p, contacts: [] } : p,
      )),
      ...directory.roster(canSeeHistory, canManage),
      grantableRoles: canManage ? await grantableRoles(req) : [],
      myRole: req.user!.isSuperAdmin ? '超级管理员' : req.membership!.roleName,
      myPermissions: [...req.myPermissions!],
    });
  }),
);

projectsRouter.patch(
  '/:id',
  ...requirePermission('project:manage'),
  ah(async (req, res) => {
    const p = req.project!;
    const { name, description, startDate, endDate, status, location, timezone, currentStage } = req.body ?? {};
    const oldStatus = p.status;
    if (name !== undefined) p.name = String(name).trim();
    if (description !== undefined) p.description = String(description);
    if (startDate !== undefined) p.startDate = startDate ? new Date(startDate) : undefined;
    if (endDate !== undefined) p.endDate = endDate ? new Date(endDate) : undefined;
    if (status !== undefined) p.status = status;
    if (location !== undefined) p.location = String(location);
    if (timezone !== undefined) p.timezone = String(timezone);
    if (currentStage !== undefined) p.currentStage = String(currentStage);
    await p.save();
    if (status !== undefined && status !== oldStatus) {
      logActivity({ projectId: req.project!._id, actorId: req.userId!, type: 'project:status_change', message: `${req.user!.name}将活动状态变更为「${status}」`, sourceType: 'project', sourceId: p._id });
    }
    res.json({ project: projectJson(p) });
  }),
);

// ---- 角色 ----
projectsRouter.post(
  '/:id/roles',
  ...requirePermission('role:manage'),
  ah(async (req, res) => {
    const p = req.project!;
    const { name, permissions } = req.body ?? {};
    if (!name || !Array.isArray(permissions)) throw new AppError(400, 'bad_request', '角色名与权限数组必填');
    const invalid = permissions.filter((x: string) => !(ALL_PERMISSIONS as readonly string[]).includes(x));
    if (invalid.length) throw new AppError(400, 'bad_request', `未知权限点: ${invalid.join(',')}`);
    if (p.roles.some((r) => r.name === name)) throw new AppError(409, 'role_exists', '角色已存在');
    assertPermissionsSubset(req, permissions);
    p.roles.push({ name: String(name), permissions });
    await p.save();
    res.status(201).json({ roles: p.roles });
  }),
);

projectsRouter.patch(
  '/:id/roles/:roleName',
  ...requirePermission('role:manage'),
  ah(async (req, res) => {
    const p = req.project!;
    const role = p.roles.find((r) => r.name === req.params.roleName);
    if (!role) throw new AppError(404, 'not_found', '角色不存在');
    const { permissions } = req.body ?? {};
    if (!Array.isArray(permissions)) throw new AppError(400, 'bad_request', '权限数组必填');
    const invalid = permissions.filter((x: string) => !(ALL_PERMISSIONS as readonly string[]).includes(x));
    if (invalid.length) throw new AppError(400, 'bad_request', `未知权限点: ${invalid.join(',')}`);
    await assertGrantableRole(req, role.name);
    assertPermissionsSubset(req, permissions);
    role.permissions = permissions;
    await p.save();
    res.json({ roles: p.roles });
  }),
);

projectsRouter.delete(
  '/:id/roles/:roleName',
  ...requirePermission('role:manage'),
  ah(async (req, res) => {
    const p = req.project!;
    const roleName = req.params.roleName;
    if (!p.roles.some((r) => r.name === roleName)) throw new AppError(404, 'not_found', '角色不存在');
    await assertGrantableRole(req, roleName);
    const inUse = (await Promise.all([
      Membership.exists({ projectId: p._id, roleName }),
      ExternalMember.exists({ projectId: p._id, roleName, linkedUserId: null, archivedAt: null }),
      ProjectInvite.exists({ projectId: p._id, roleName, acceptedBy: null, expiresAt: { $gt: new Date() } }),
    ])).some(Boolean);
    if (inUse) throw new AppError(409, 'role_in_use', '仍有成员使用该角色');
    const before = p.roles.length;
    p.roles = p.roles.filter((r) => r.name !== req.params.roleName);
    if (p.roles.length === before) throw new AppError(404, 'not_found', '角色不存在');
    await p.save();
    res.json({ roles: p.roles });
  }),
);

// ---- 成员 ----
projectsRouter.patch(
  '/:id/members/:userId',
  ...requirePermission('member:manage'),
  ah(async (req, res) => {
    const { roleName, duty } = req.body ?? {};
    const m = await Membership.findOne({ projectId: req.project!._id, userId: req.params.userId, ...ACTIVE_MEMBERSHIP_FILTER });
    if (!m) throw new AppError(404, 'not_found', '成员不存在');
    await assertGrantableRole(req, m.roleName);
    const updates: { roleName?: string; duty?: string } = {};
    if (roleName !== undefined) updates.roleName = (await assertGrantableRole(req, roleName)).name;
    if (duty !== undefined) {
      if (typeof duty !== 'string' || duty.length > 500) throw new AppError(400, 'bad_request', '岗位须为 500 字以内的文字');
      updates.duty = duty.trim();
    }
    const changed = await Membership.updateOne({ _id: m._id, roleName: m.roleName, ...ACTIVE_MEMBERSHIP_FILTER }, { $set: updates });
    if (changed.matchedCount !== 1) throw new AppError(409, 'conflict', '成员资料已更新，请重试');
    res.json({ members: await membersJson(req.project!._id) });
  }),
);

projectsRouter.delete(
  '/:id/members/:userId',
  ...requirePermission('member:manage'),
  ah(async (req, res) => {
    if (req.params.userId === req.userId) throw new AppError(400, 'bad_request', '不能移除自己');
    const filter = { projectId: req.project!._id, userId: req.params.userId, ...ACTIVE_MEMBERSHIP_FILTER };
    const m = await Membership.findOne(filter);
    if (!m) throw new AppError(404, 'not_found', '成员不存在');
    await assertGrantableRole(req, m.roleName);
    const deleted = await Membership.deleteOne({ ...filter, roleName: m.roleName });
    if (deleted.deletedCount !== 1) throw new AppError(409, 'conflict', '成员资料已更新，请重试');
    const refs = await ExternalMember.find({ projectId: m.projectId, linkedUserId: m.userId }).distinct('_id');
    const history = await Promise.all([
      Transaction.exists(financeHistoryFilter(m.projectId, { kind: 'user', id: m.userId })),
      ...refs.map((id) => Transaction.exists(financeHistoryFilter(m.projectId, { kind: 'external', id }))),
    ]);
    logActivity({ projectId: req.project!._id, actorId: req.userId!, type: 'member:leave', message: `${req.user!.name}将一名成员移出了活动`, sourceType: 'member' });
    res.json({ members: await membersJson(req.project!._id), hasFinanceHistory: history.some(Boolean) });
  }),
);

// ---- 邀请 ----
projectsRouter.post(
  '/:id/invites',
  ...requirePermission('member:manage'),
  ah(async (req, res) => {
    const { roleName, targetUserId, expiresInHours } = req.body ?? {};
    const role = await assertGrantableRole(req, roleName);
    if (targetUserId) {
      const target = await User.findOne({ _id: targetUserId, ...ACTIVE_USER_FILTER });
      if (!target) throw new AppError(400, 'bad_request', '目标用户不存在');
      await assertSameTrialEnvironment(target, req.project!);
    }
    const hours = Number(expiresInHours ?? 72);
    if (!Number.isFinite(hours) || hours <= 0 || hours > 720) {
      throw new AppError(400, 'bad_request', '有效期需为 1~720 小时');
    }
    const token = crypto.randomBytes(24).toString('hex');
    await ProjectInvite.create({
      projectId: req.project!._id,
      token,
      targetUserId: targetUserId || undefined,
      roleName: role.name,
      rolePermissionsSnapshot: role.permissions,
      expiresAt: new Date(Date.now() + hours * 3600_000),
    });
    res.status(201).json({ token, url: `/invite/${token}` });
  }),
);

// ---- QQ 群通知绑定 ----

projectsRouter.post(
  '/:id/qq-bind-code',
  ...requirePermission('project:manage'),
  ah(async (req, res) => {
    if (!qqConfigured()) throw new AppError(503, 'qq_disabled', '部署未启用 QQ 通知');
    const { code, expiresAt } = await createBindCode('project', req.project!._id.toString());
    res.status(201).json({ code, expiresAt: expiresAt.toISOString() });
  }),
);

projectsRouter.delete(
  '/:id/qq-binding/:groupOpenId',
  ...requirePermission('project:manage'),
  ah(async (req, res) => {
    const updated = await Project.findByIdAndUpdate(
      req.project!._id,
      { $pull: { qqGroups: { groupOpenId: req.params.groupOpenId } } },
      { new: true },
    ).lean();
    res.json({ qqGroups: updated?.qqGroups ?? [] });
  }),
);

projectsRouter.patch(
  '/:id/qq-binding/:groupOpenId',
  ...requirePermission('project:manage'),
  ah(async (req, res) => {
    const { types, allowStageSignup } = req.body ?? {};
    if (types === undefined && allowStageSignup === undefined) {
      throw new AppError(400, 'bad_request', '请提供通知类型或舞台节目录入授权');
    }
    if (types !== undefined && (!Array.isArray(types) || types.some((t) => typeof t !== 'string' || !QQ_GROUP_TYPE_KEYS.includes(t)))) {
      throw new AppError(400, 'bad_request', '无效的通知类型');
    }
    if (allowStageSignup !== undefined && typeof allowStageSignup !== 'boolean') {
      throw new AppError(400, 'bad_request', '舞台节目录入授权必须为布尔值');
    }
    // 读-改-写整数组：规避 FerretDB 位置操作符（$）不确定性（管理操作并发极低，可接受）
    const project = await Project.findById(req.project!._id).lean();
    const groups = project?.qqGroups ?? [];
    if (!groups.some((g) => g.groupOpenId === req.params.groupOpenId)) {
      throw new AppError(404, 'not_found', '该群未绑定');
    }
    const next = groups.map((g) =>
      g.groupOpenId === req.params.groupOpenId ? {
        ...g,
        ...(types !== undefined ? { types: [...new Set(types)] } : {}),
        ...(allowStageSignup !== undefined ? { allowStageSignup } : {}),
      } : g,
    );
    await Project.updateOne({ _id: req.project!._id }, { $set: { qqGroups: next } });
    res.json({ qqGroups: next });
  }),
);
