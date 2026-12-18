import { Router, type Request } from 'express';
import { isValidObjectId, Types } from 'mongoose';
import { authRequired } from '../middleware/auth';
import { loadMembership, requirePermission } from '../middleware/projectAccess';
import { ACTIVE_MEMBERSHIP_FILTER, Membership } from '../models/Membership';
import { WorkModule } from '../models/WorkModule';
import { logActivity } from '../services/activity';
import { notify } from '../services/notifications';
import { memberNameMap, moduleJson } from '../services/workModules';
import { loadProjectPeople, parseAssigneeIds, assertExternalAssignees } from '../services/projectPeople';
import { ah } from '../utils/async';
import { AppError } from '../utils/errors';

export const workModulesRouter = Router({ mergeParams: true });
workModulesRouter.use(authRequired, loadMembership);

interface BodyShape {
  name?: unknown;
  description?: unknown;
  location?: unknown;
  startAt?: unknown;
  endAt?: unknown;
  requiredCount?: unknown;
  assigneeIds?: unknown;
  externalAssigneeIds?: unknown;
}

/** 解析并校验 body；返回净化后的字段（assigneeIds 已校验全是项目成员）。 */
async function parseBody(projectId: Types.ObjectId, body: BodyShape, keptExternalIds: string[] = []) {
  const out: {
    name?: string;
    description?: string;
    location?: string;
    startAt?: Date | null;
    endAt?: Date | null;
    requiredCount?: number;
    assigneeIds?: Types.ObjectId[];
    externalAssigneeIds?: Types.ObjectId[];
  } = {};
  if (body.name !== undefined) {
    const name = String(body.name ?? '').trim();
    if (!name || name.length > 100) throw new AppError(400, 'bad_request', '名称必填且不超过 100 字');
    out.name = name;
  }
  if (body.description !== undefined) out.description = String(body.description ?? '').trim();
  if (body.location !== undefined) out.location = String(body.location ?? '').trim();
  if (body.startAt !== undefined || body.endAt !== undefined) {
    const s = body.startAt ? new Date(String(body.startAt)) : null;
    const e = body.endAt ? new Date(String(body.endAt)) : null;
    if (s && Number.isNaN(s.getTime())) throw new AppError(400, 'bad_request', 'startAt 非法');
    if (e && Number.isNaN(e.getTime())) throw new AppError(400, 'bad_request', 'endAt 非法');
    if (s && e && s.getTime() > e.getTime()) throw new AppError(400, 'bad_request', '开始时间不能晚于结束时间');
    out.startAt = s;
    out.endAt = e;
  }
  if (body.requiredCount !== undefined) {
    const n = Number(body.requiredCount);
    if (!Number.isInteger(n) || n < 1) throw new AppError(400, 'bad_request', '所需人力须为 ≥1 的整数');
    out.requiredCount = n;
  }
  if (body.assigneeIds !== undefined) {
    if (!Array.isArray(body.assigneeIds)) throw new AppError(400, 'bad_request', 'assigneeIds 须为数组');
    const ids = [...new Set(body.assigneeIds.map(String))];
    if (ids.some((x) => !isValidObjectId(x))) throw new AppError(400, 'bad_request', 'assigneeIds 含非法 ID');
    const cnt = await Membership.countDocuments({ ...ACTIVE_MEMBERSHIP_FILTER, projectId, userId: { $in: ids } });
    if (cnt !== ids.length) throw new AppError(400, 'bad_request', '排班成员含非活动成员');
    out.assigneeIds = ids.map((x) => new Types.ObjectId(x));
  }
  if (body.externalAssigneeIds !== undefined) {
    const ids = parseAssigneeIds(body.externalAssigneeIds);
    await assertExternalAssignees(projectId, ids, keptExternalIds);
    out.externalAssigneeIds = ids.map((id) => new Types.ObjectId(id));
  }
  return out;
}

function workAssignBody(m: {
  name: string;
  location?: string | null;
  startAt?: Date | null;
}): string {
  const parts = [`现场岗位「${m.name}」`];
  if (m.location) parts.push(`地点 ${m.location}`);
  if (m.startAt) parts.push(`开始 ${m.startAt.toISOString()}`);
  return parts.join('，');
}

function workLink(projectId: unknown): string {
  return `/p/${String(projectId)}?tab=work`;
}

async function findInProject(req: Request) {
  const m = await WorkModule.findOne({ _id: req.params.mid, projectId: req.project!._id });
  if (!m) throw new AppError(404, 'not_found', '现场岗位不存在');
  return m;
}

workModulesRouter.get(
  '/',
  ah(async (req, res) => {
    const [modules, names] = await Promise.all([
      WorkModule.find({ projectId: req.project!._id }).sort({ createdAt: 1 }),
      memberNameMap(req.project!._id),
    ]);
    res.json({ modules: modules.map((m) => moduleJson(m, names)) });
  }),
);

workModulesRouter.post(
  '/',
  ...requirePermission('work:manage'),
  ah(async (req, res) => {
    const p = await parseBody(req.project!._id, req.body);
    if (!p.name) throw new AppError(400, 'bad_request', '名称必填');
    const m = await WorkModule.create({
      projectId: req.project!._id,
      name: p.name,
      description: p.description,
      location: p.location,
      startAt: p.startAt ?? undefined,
      endAt: p.endAt ?? undefined,
      requiredCount: p.requiredCount ?? 1,
      assignees: (p.assigneeIds ?? []).map((userId) => ({ userId })),
      externalAssignees: (p.externalAssigneeIds ?? []).map((externalMemberId) => ({ externalMemberId })),
      createdBy: new Types.ObjectId(req.userId!),
    });
    const names = await memberNameMap(req.project!._id);
    logActivity({ projectId: req.project!._id, actorId: req.userId!, type: 'work:create', message: `${req.user!.name}创建了现场岗位「${m.name}」`, sourceType: 'work', sourceId: m._id });
    if (p.assigneeIds?.length) {
      notify({
        projectId: req.project!._id,
        type: 'work:assigned',
        title: `你被安排了现场岗位：${m.name}`,
        body: workAssignBody(m),
        link: workLink(req.project!._id),
        metadata: { moduleId: m._id.toString() },
        recipients: p.assigneeIds.map((id) => id.toString()),
        actorId: req.userId!,
      });
    }
    res.status(201).json({ module: moduleJson(m, names) });
  }),
);

workModulesRouter.patch(
  '/:mid',
  ...requirePermission('work:manage'),
  ah(async (req, res) => {
    const m = await findInProject(req);
    const people = await loadProjectPeople(req.project!._id);
    const previousExternal = (m.externalAssignees ?? []).map((a) => ({ externalMemberId: a.externalMemberId, confirmedAt: a.confirmedAt, confirmedBy: a.confirmedBy, checkedInAt: a.checkedInAt, completedAt: a.completedAt }));
    const keptExternalIds = previousExternal.map((a) => String(a.externalMemberId));
    const p = await parseBody(req.project!._id, req.body, keptExternalIds);
    people.normalizeWork(m);
    if (p.name !== undefined) m.name = p.name;
    if (p.description !== undefined) m.description = p.description;
    if (p.location !== undefined) m.location = p.location;
    if (p.startAt !== undefined) m.startAt = p.startAt ?? undefined;
    if (p.endAt !== undefined) m.endAt = p.endAt ?? undefined;
    if (p.requiredCount !== undefined) m.requiredCount = p.requiredCount;
    let added: Types.ObjectId[] = [];
    if (p.assigneeIds !== undefined) {
      added = p.assigneeIds.filter(
        (id) => !m.assignees.some((a) => String(a.userId) === String(id)),
      );
      // 留任成员保留确认记录，被移除者清除
      m.assignees = p.assigneeIds.map((userId) => {
        const kept = m.assignees.find((a) => String(a.userId) === String(userId));
        return kept
          ? {
              userId: kept.userId,
              confirmedAt: kept.confirmedAt,
              confirmedBy: kept.confirmedBy,
              checkedInAt: kept.checkedInAt,
              completedAt: kept.completedAt,
            }
          : { userId };
      });
    }
    if (p.externalAssigneeIds !== undefined) {
      m.externalAssignees = p.externalAssigneeIds.map((externalMemberId) => {
        const kept = m.externalAssignees.find((a) => String(a.externalMemberId) === String(externalMemberId)) ?? previousExternal.find((a) => String(a.externalMemberId) === String(externalMemberId));
        return kept ?? { externalMemberId };
      });
    }
    people.normalizeWork(m);
    await m.save();
    const names = await memberNameMap(req.project!._id);
    logActivity({ projectId: req.project!._id, actorId: req.userId!, type: 'work:update', message: `${req.user!.name}调整了现场岗位「${m.name}」`, sourceType: 'work', sourceId: m._id });
    if (added.length) {
      notify({
        projectId: req.project!._id,
        type: 'work:assigned',
        title: `你被安排了现场岗位：${m.name}`,
        body: workAssignBody(m),
        link: workLink(req.project!._id),
        metadata: { moduleId: m._id.toString() },
        recipients: added.map((id) => id.toString()),
        actorId: req.userId!,
      });
    }
    res.json({ module: moduleJson(m, names) });
  }),
);

workModulesRouter.delete(
  '/:mid',
  ...requirePermission('work:manage'),
  ah(async (req, res) => {
    const m = await findInProject(req);
    const name = m.name;
    await m.deleteOne();
    logActivity({ projectId: req.project!._id, actorId: req.userId!, type: 'work:delete', message: `${req.user!.name}删除了现场岗位「${name}」`, sourceType: 'work' });
    res.json({ ok: true });
  }),
);

/** confirm/checkin/finish 等共用：解析目标 userId 并做权限判断，返回模块与目标 assignee */
async function resolveConfirmTarget(req: Request, action = '确认') {
  const m = await findInProject(req);
  const people = await loadProjectPeople(req.project!._id);
  people.normalizeWork(m);
  if (req.body.userId && req.body.externalMemberId) throw new AppError(400, 'bad_request', '只能指定一种成员身份');
  const externalId = req.body.externalMemberId ? String(req.body.externalMemberId) : null;
  if ((externalId && !isValidObjectId(externalId)) || (req.body.userId && !isValidObjectId(req.body.userId))) throw new AppError(400, 'bad_request', '成员 ID 非法');
  const linked = externalId ? people.links.get(externalId) : undefined;
  const target = linked ?? (externalId || (req.body.userId ? String(req.body.userId) : req.userId!));
  const managing = !!externalId || target !== req.userId;
  if (managing) {
    const perms = req.myPermissions ?? new Set<string>();
    if (!perms.has('project:manage') && !perms.has('work:manage')) {
      throw new AppError(403, 'forbidden', `无权代他人${action}`);
    }
  }
  const a = externalId && !linked
    ? m.externalAssignees.find((x) => String(x.externalMemberId) === target)
    : m.assignees.find((x) => String(x.userId) === target);
  if (!a) throw new AppError(400, 'bad_request', '该成员未被安排到此岗位');
  return { m, a, target };
}

workModulesRouter.post(
  '/:mid/confirm',
  ah(async (req, res) => {
    const { m, a } = await resolveConfirmTarget(req);
    if (!a.confirmedAt) {
      a.confirmedAt = new Date();
      a.confirmedBy = new Types.ObjectId(req.userId!);
      await m.save();
    }
    const names = await memberNameMap(req.project!._id);
    logActivity({ projectId: req.project!._id, actorId: req.userId!, type: 'work:confirm', message: `${req.user!.name}确认了现场岗位「${m.name}」`, sourceType: 'work', sourceId: m._id });
    res.json({ module: moduleJson(m, names) });
  }),
);

workModulesRouter.post(
  '/:mid/unconfirm',
  ah(async (req, res) => {
    const { m, a } = await resolveConfirmTarget(req);
    a.confirmedAt = undefined;
    a.confirmedBy = undefined;
    await m.save();
    const names = await memberNameMap(req.project!._id);
    res.json({ module: moduleJson(m, names) });
  }),
);

workModulesRouter.post(
  '/:mid/checkin',
  ah(async (req, res) => {
    const { m, a } = await resolveConfirmTarget(req, '签到');
    if (!a.checkedInAt) {
      a.checkedInAt = new Date();
      await m.save();
    }
    const names = await memberNameMap(req.project!._id);
    logActivity({ projectId: req.project!._id, actorId: req.userId!, type: 'work:checkin', message: `${req.user!.name}签到现场岗位「${m.name}」`, sourceType: 'work', sourceId: m._id });
    res.json({ module: moduleJson(m, names) });
  }),
);

workModulesRouter.post(
  '/:mid/finish',
  ah(async (req, res) => {
    const { m, a } = await resolveConfirmTarget(req, '完成');
    if (!a.completedAt) {
      const now = new Date();
      // 未签到的同时补签到
      if (!a.checkedInAt) a.checkedInAt = now;
      a.completedAt = now;
      await m.save();
    }
    const names = await memberNameMap(req.project!._id);
    logActivity({ projectId: req.project!._id, actorId: req.userId!, type: 'work:finish', message: `${req.user!.name}完成了现场岗位「${m.name}」`, sourceType: 'work', sourceId: m._id });
    res.json({ module: moduleJson(m, names) });
  }),
);
