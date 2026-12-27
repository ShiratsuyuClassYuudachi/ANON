import { assertGrantable, requirePeoplePermission, roster, financeEntries, financePayer, resolveFinancePerson } from '../people';
import { currentUser, badRequest, bodyObj, currentStageOf, err, json, membersJson, myPermissions, nameOf, notFound, nowIso, requireProject, uid } from '../helpers';
import { projectSummary } from '../aggregate';
import { def, type Route } from '../router';
import type { DbProject, DbStage } from '../types';

function projectJson(p: DbProject) {
  const stages = [...p.stages].sort((a, b) => a.order - b.order);
  return {
    id: p.id,
    name: p.name,
    allowDirectRegisterInvite: p.allowDirectRegisterInvite === true,
    description: p.description,
    status: p.status,
    startDate: p.startDate,
    endDate: p.endDate,
    location: p.location,
    timezone: p.timezone,
    currentStage: currentStageOf(p),
    stages: stages.map((s) => ({ id: s.id, name: s.name, order: s.order, completedAt: s.completedAt, note: s.note })),
    roles: p.roles,
    createdBy: p.createdBy,
    qqGroups: [],
    qqEnabled: false,
  };
}

const ALL_PERMISSIONS = [
  'project:manage',
  'member:manage',
  'role:manage',
  'todo:create',
  'todo:manage',
  'todo:complete',
  'file:upload',
  'finance:manage',
  'finance:add',
  'materials:manage',
  'accounts:manage',
  'work:manage',
  'announcement:manage',
  'lostfound:manage',
];

/** routes/stages.ts stagesJson：变更类端点统一返回 {stages, currentStageIndex} */
function stagesJson(p: DbProject) {
  const stages = [...p.stages].sort((a, b) => a.order - b.order);
  return {
    stages: stages.map((s) => ({ id: s.id, name: s.name, order: s.order, completedAt: s.completedAt, note: s.note })),
    currentStageIndex: stages.findIndex((s) => !s.completedAt),
  };
}

export const projectRoutes: Route[] = [
  def('GET', '/api/projects', async (ctx) => {
    const { db } = ctx;
    const mine = db.projects.filter((p) =>
      db.memberships.some((m) => m.projectId === p.id && m.userId === currentUser(db).id),
    );
    return json({ projects: mine.map((p) => projectSummary(db, p)) });
  }),

  def('POST', '/api/projects', async (ctx) => {
    const { db } = ctx;
    const b = bodyObj(ctx);
    if (!b.name || !String(b.name).trim()) return badRequest('活动名称必填');
    const parseOptDate = (v: unknown) => {
      if (v === undefined || v === null || v === '') return null;
      const d = new Date(String(v));
      return Number.isNaN(d.getTime()) ? null : d.toISOString();
    };
    const id = uid();
    const project: DbProject = {
      id,
      name: String(b.name).trim(),
      description: String(b.description ?? ''),
      status: 'draft',
      startDate: parseOptDate(b.startDate),
      endDate: parseOptDate(b.endDate),
      location: '',
      timezone: 'Asia/Shanghai',
      stages: ['选题', '立项', '宣传', '售票', '筹备', '布展', '现场', '结算'].map(
        (name, i): DbStage => ({ id: `${id}-st${i}`, name, order: i, completedAt: null, note: '' }),
      ),
      roles: [
        { name: '管理者', permissions: [...ALL_PERMISSIONS] },
        { name: '财务', permissions: ['finance:add', 'finance:manage'] },
        { name: '成员', permissions: ['todo:complete', 'file:upload'] },
      ],
      createdBy: currentUser(db).id,
      ticketTypes: [],
      ticketPriceCents: 0,
      ticketCount: 0,
    };
    db.projects.push(project);
    db.memberships.push({ projectId: id, userId: currentUser(db).id, roleName: '管理者' });
    return json({ project: projectJson(project) }, 201);
  }),

  // R2: 从往届活动选择性复制结构（只读预览 + 幂等应用）
  def('POST', '/api/projects/:pid/clone/preview', async (ctx) => {
    const { db } = ctx;
    const { project: src } = requireProject(ctx);
    const b = bodyObj(ctx);
    const modules = Array.isArray(b.modules) ? b.modules.map(String) : [];
    const selected = new Set(modules);
    const targetStart = b.targetStartDate ? new Date(String(b.targetStartDate)) : null;
    const srcStart = src.startDate ? new Date(src.startDate) : null;
    const shiftIso = (iso: string | null) => {
      if (!iso || !targetStart || !srcStart) return { target: null as string | null, offsetDays: null as number | null };
      const d = new Date(iso);
      const offsetDays = Math.round((d.getTime() - srcStart.getTime()) / 86_400_000);
      return { target: new Date(targetStart.getTime() + offsetDays * 86_400_000).toISOString(), offsetDays };
    };
    const todos = selected.has('todos') ? db.todos.filter((t) => t.projectId === src.id) : [];
    const works = selected.has('work') ? db.workModules.filter((w) => w.projectId === src.id) : [];
    const signups = selected.has('stage_signups') ? db.stageSignups.filter((s) => s.projectId === src.id) : [];
    const rts = selected.has('materials') ? db.resourceTypes.filter((r) => r.projectId === src.id) : [];
    const pcats = selected.has('physical') ? db.physicalCategories.filter((c) => c.projectId === src.id) : [];
    const pitems = selected.has('physical') ? db.physicalItems.filter((i) => i.projectId === src.id) : [];
    const todoDatePreviews = todos.map((t) => {
      const srcDue = t.dueAt ?? t.nodeAt ?? null;
      const s = shiftIso(srcDue);
      return {
        title: t.title, category: t.category, sourceDueAt: srcDue, targetDueAt: s.target,
        anchor: s.offsetDays !== null ? 'start' : null, offsetDays: s.offsetDays,
        isPastWarning: !!s.target && Date.parse(s.target) < Date.now(),
      };
    });
    return json({
      preview: {
        sourceProjectId: src.id,
        sourceProjectName: src.name,
        targetName: String(b.name ?? `${src.name}（下一届）`).trim(),
        targetStartDate: targetStart ? targetStart.toISOString() : null,
        targetEndDate: b.targetEndDate ? new Date(String(b.targetEndDate)).toISOString() : null,
        timezone: String(b.timezone ?? src.timezone ?? 'Asia/Shanghai'),
        selectedModules: modules,
        counts: {
          stages: selected.has('stages') ? src.stages.length : 0,
          work: works.length,
          stage_signups: signups.length,
          materials: rts.length,
          physical: pcats.length + pitems.length,
          todos: todos.length,
        },
        todoDatePreviews,
        pastDateWarningCount: todoDatePreviews.filter((x) => x.isPastWarning).length,
        unassignedSummary: {
          todosWithoutAssignee: todos.length,
          workModulesWithoutAssignee: works.length,
          physicalItemsWithoutResponsible: pitems.length,
        },
        excludedItems: [
          '团队成员列表、未注册人员档案（ExternalMember）与全部联系方式',
          'QQ 通知群绑定、个人绑定与舞台群授权',
          '项目邀请链接、API 密钥与自定义工具密钥',
          '全部历史财务流水、凭证附件、结算快照与实付转款',
          '全部实际文件、设计稿版本、试演视频与正式音视频',
          '历史舞台报名行、审片投票、回执令牌、流程单实际执行记录与公开分享令牌',
        ],
      },
    });
  }),

  def('POST', '/api/projects/:pid/clone/apply', async (ctx) => {
    const { db } = ctx;
    const { project: src } = requireProject(ctx);
    const b = bodyObj(ctx);
    const name = String(b.name ?? '').trim();
    if (!name) return badRequest('新活动名称必填');
    const selected = new Set(Array.isArray(b.modules) ? b.modules.map(String) : []);
    const targetStart = b.targetStartDate ? new Date(String(b.targetStartDate)) : null;
    const srcStart = src.startDate ? new Date(src.startDate) : null;
    const shiftIso = (iso: string | null) => {
      if (!iso || !targetStart || !srcStart) return null;
      const offsetDays = Math.round((Date.parse(iso) - srcStart.getTime()) / 86_400_000);
      return new Date(targetStart.getTime() + offsetDays * 86_400_000).toISOString();
    };
    const id = uid();
    const stages: DbStage[] = selected.has('stages') && src.stages.length
      ? [...src.stages].sort((a, b2) => a.order - b2.order).map((s, i) => ({ id: `${id}-st${i}`, name: s.name, order: i, completedAt: null, note: s.note }))
      : ['选题', '立项', '宣传', '售票', '筹备', '布展', '现场', '结算'].map((n, i) => ({ id: `${id}-st${i}`, name: n, order: i, completedAt: null, note: '' }));
    const project: DbProject = {
      id, name, description: '', status: 'preparing',
      startDate: targetStart ? targetStart.toISOString() : null,
      endDate: b.targetEndDate ? new Date(String(b.targetEndDate)).toISOString() : null,
      location: '', timezone: String(b.timezone ?? src.timezone ?? 'Asia/Shanghai'),
      stages,
      roles: [
        { name: '管理者', permissions: [...ALL_PERMISSIONS] },
        { name: '财务', permissions: ['finance:add', 'finance:manage'] },
        { name: '成员', permissions: ['todo:complete', 'file:upload'] },
      ],
      createdBy: currentUser(db).id, ticketTypes: [], ticketPriceCents: 0, ticketCount: 0,
    };
    db.projects.push(project);
    db.memberships.push({ projectId: id, userId: currentUser(db).id, roleName: '管理者' });
    if (selected.has('todos')) {
      for (const t of db.todos.filter((x) => x.projectId === src.id)) {
        db.todos.push({
          id: uid(), projectId: id, title: t.title, category: t.category, assigneeIds: [],
          nodeAt: shiftIso(t.nodeAt), dueAt: shiftIso(t.dueAt), remindAt: shiftIso(t.remindAt),
          status: 'open', note: t.note, createdBy: currentUser(db).id, createdAt: nowIso(),
          completedAt: null, completedBy: null, completionNote: null, attachments: [], updates: [],
        });
      }
    }
    if (selected.has('physical')) {
      const cmap = new Map<string, string>();
      for (const c of db.physicalCategories.filter((x) => x.projectId === src.id)) {
        const nid = uid(); cmap.set(c.id, nid);
        db.physicalCategories.push({ id: nid, projectId: id, name: c.name, order: c.order, createdAt: nowIso() });
      }
      for (const it of db.physicalItems.filter((x) => x.projectId === src.id)) {
        const cid = cmap.get(it.categoryId); if (!cid) continue;
        db.physicalItems.push({
          id: uid(), projectId: id, categoryId: cid, name: it.name, spec: it.spec, unit: it.unit,
          plannedQty: it.plannedQty, onHandQty: 0, usedQty: 0, lostQty: 0, status: 'planned',
          responsibleId: null, location: it.location, tags: [...it.tags], note: '',
          createdBy: currentUser(db).id, createdAt: nowIso(), updatedAt: nowIso(),
        });
      }
    }
    return json({ deduplicated: false, job: { id: uid(), status: 'completed', modules: {} }, project: projectJson(project) }, 201);
  }),

  def('GET', '/api/projects/:pid/people', async (ctx) => {
    const { externalMembers, ...data } = roster(ctx);
    return json(data);
  }),
  def('GET', '/api/projects/:pid', async (ctx) => {
    const { db } = ctx;
    const { project, membership } = requireProject(ctx);
    return json({
      project: projectJson(project),
      members: membersJson(db, project.id),
      ...roster(ctx),
      myRole: membership.roleName,
      myPermissions: [...myPermissions(db, project, membership)],
    });
  }),

  def('PATCH', '/api/projects/:pid', async (ctx) => {
    const { project } = requireProject(ctx);
    const b = bodyObj(ctx);
    if (b.name !== undefined) project.name = String(b.name).trim();
    if (b.description !== undefined) project.description = String(b.description);
    if (b.startDate !== undefined) project.startDate = b.startDate ? new Date(String(b.startDate)).toISOString() : null;
    if (b.endDate !== undefined) project.endDate = b.endDate ? new Date(String(b.endDate)).toISOString() : null;
    if (b.status !== undefined) project.status = b.status as DbProject['status'];
    if (b.location !== undefined) project.location = String(b.location);
    if (b.timezone !== undefined) project.timezone = String(b.timezone);
    return json({ project: projectJson(project) });
  }),

  // ---- 角色 ----
  def('POST', '/api/projects/:pid/roles', async (ctx) => {
    const { project } = requireProject(ctx);
    const b = bodyObj(ctx);
    if (!b.name || !Array.isArray(b.permissions)) return badRequest('角色名与权限数组必填');
    requirePeoplePermission(ctx, 'role:manage');
    const membership = requireProject(ctx).membership;
    const perms = myPermissions(ctx.db, project, membership);
    if (!perms.has('project:manage') && b.permissions.some((p) => !perms.has(p))) return err(403, 'role_not_grantable', '不能管理超出自身权限的角色');
    const invalid = (b.permissions as unknown[]).map(String).filter((x) => !ALL_PERMISSIONS.includes(x));
    if (invalid.length) return badRequest(`未知权限点: ${invalid.join(',')}`);
    const name = String(b.name);
    if (project.roles.some((r) => r.name === name)) return err(409, 'role_exists', '角色已存在');
    project.roles.push({ name, permissions: (b.permissions as unknown[]).map(String) });
    return json({ roles: project.roles }, 201);
  }),

  def('PATCH', '/api/projects/:pid/roles/:roleName', async (ctx) => {
    const { project } = requireProject(ctx);
    requirePeoplePermission(ctx, 'role:manage');
    const role = assertGrantable(ctx, ctx.params.roleName);
    if (!role) return notFound('角色不存在');
    const b = bodyObj(ctx);
    if (!Array.isArray(b.permissions)) return badRequest('权限数组必填');
    requirePeoplePermission(ctx, 'role:manage');
    const membership = requireProject(ctx).membership;
    const perms = myPermissions(ctx.db, project, membership);
    if (!perms.has('project:manage') && b.permissions.some((p) => !perms.has(p))) return err(403, 'role_not_grantable', '不能管理超出自身权限的角色');
    const invalid = (b.permissions as unknown[]).map(String).filter((x) => !ALL_PERMISSIONS.includes(x));
    if (invalid.length) return badRequest(`未知权限点: ${invalid.join(',')}`);
    role.permissions = (b.permissions as unknown[]).map(String);
    return json({ roles: project.roles });
  }),

  def('DELETE', '/api/projects/:pid/roles/:roleName', async (ctx) => {
    const { db, params } = ctx;
    const { project } = requireProject(ctx);
    requirePeoplePermission(ctx, 'role:manage');
    assertGrantable(ctx, params.roleName);
    if (db.memberships.some((m) => m.projectId === project.id && m.roleName === params.roleName) ||
      db.externalMembers.some((p) => p.projectId === project.id && p.roleName === params.roleName && !p.archivedAt && !p.linkedUserId) ||
      db.invites.some((i) => i.projectId === project.id && i.roleName === params.roleName && !i.acceptedBy && Date.parse(i.expiresAt) > Date.now())) {
      return err(409, 'role_in_use', '仍有成员使用该角色');
    }
    const before = project.roles.length;
    project.roles = project.roles.filter((r) => r.name !== params.roleName);
    if (project.roles.length === before) return notFound('角色不存在');
    return json({ roles: project.roles });
  }),

  // ---- 成员 ----
  def('PATCH', '/api/projects/:pid/members/:userId', async (ctx) => {
    const { db, params } = ctx;
    const { project } = requireProject(ctx);
    requirePeoplePermission(ctx, 'member:manage');
    const { roleName, duty } = bodyObj(ctx);
    const m = db.memberships.find((x) => x.projectId === project.id && x.userId === params.userId);
    if (!m) return notFound('成员不存在');
    assertGrantable(ctx, m.roleName);
    if (roleName !== undefined) m.roleName = assertGrantable(ctx, roleName).name;
    if (duty !== undefined) m.duty = String(duty).trim();
    return json({ members: membersJson(db, project.id) });
  }),

  def('DELETE', '/api/projects/:pid/members/:userId', async (ctx) => {
    const { db, params } = ctx;
    const { project } = requireProject(ctx);
    if (params.userId === currentUser(db).id) return badRequest('不能移除自己');
    const idx = db.memberships.findIndex((x) => x.projectId === project.id && x.userId === params.userId);
    if (idx < 0) return notFound('成员不存在');
    requirePeoplePermission(ctx, 'member:manage');
    assertGrantable(ctx, db.memberships[idx].roleName);
    db.memberships.splice(idx, 1);
    const hasFinanceHistory = db.transactions.some((t) => t.projectId === project.id &&
      [financePayer(t), ...financeEntries(t)].some((p) => resolveFinancePerson(db, project.id, p).id === params.userId));
    return json({ members: membersJson(db, project.id), hasFinanceHistory });
  }),

  // ---- 项目邀请 ----
  def('POST', '/api/projects/:pid/invites', async (ctx) => {
    const { db } = ctx;
    const { project } = requireProject(ctx);
    const b = bodyObj(ctx);
    const roleName = String(b.roleName ?? '');
    requirePeoplePermission(ctx, 'member:manage');
    const inviteRole = assertGrantable(ctx, roleName);
    const targetUserId = b.targetUserId ? String(b.targetUserId) : null;
    if (targetUserId && !db.users.some((u) => u.id === targetUserId)) return badRequest('目标用户不存在');
    const token = crypto.randomUUID().replaceAll('-', '');
    db.invites.push({
      token,
      projectId: project.id,
      roleName,
      targetUserId,
      rolePermissionsSnapshot: inviteRole.permissions.slice(),
      expiresAt: new Date(Date.now() + Number(b.expiresInHours ?? 72) * 3600000).toISOString(),
    });
    return json({ token, url: `/invite/${token}` }, 201);
  }),

  // ---- 里程碑 ----
  def('GET', '/api/projects/:pid/milestones', async (ctx) => {
    const { db, query } = ctx;
    const { project } = requireProject(ctx);
    const from = query.get('from') ? new Date(query.get('from')!).getTime() : null;
    const to = query.get('to') ? new Date(query.get('to')!).getTime() : null;
    const milestones = db.milestones
      .filter((m) => m.projectId === project.id)
      .filter((m) => (from === null || new Date(m.date).getTime() >= from) && (to === null || new Date(m.date).getTime() <= to))
      .sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime())
      .map((m) => {
        const stage = m.stageId ? project.stages.find((s) => s.id === m.stageId) : null;
        return {
          id: m.id,
          title: m.title,
          date: m.date,
          description: m.description,
          stageId: m.stageId,
          stageName: stage?.name ?? null,
          completedAt: m.completedAt,
          createdBy: { userId: m.createdBy, name: nameOf(db, m.createdBy) },
        };
      });
    return json({ milestones });
  }),

  def('POST', '/api/projects/:pid/milestones', async (ctx) => {
    const { db } = ctx;
    const { project } = requireProject(ctx);
    const b = bodyObj(ctx);
    if (!b.title || !String(b.title).trim()) return badRequest('标题必填');
    if (!b.date) return badRequest('日期必填');
    const d = new Date(String(b.date));
    if (Number.isNaN(d.getTime())) return badRequest('日期格式无效');
    const milestone = {
      id: uid(),
      projectId: project.id,
      title: String(b.title).trim(),
      date: d.toISOString(),
      description: String(b.description ?? ''),
      stageId: b.stageId ? String(b.stageId) : null,
      completedAt: null,
      createdBy: currentUser(db).id,
    };
    db.milestones.push(milestone);
    const stage = milestone.stageId ? project.stages.find((s) => s.id === milestone.stageId) : null;
    return json(
      {
        milestone: {
          id: milestone.id,
          title: milestone.title,
          date: milestone.date,
          description: milestone.description,
          stageId: milestone.stageId,
          stageName: stage?.name ?? null,
          completedAt: null,
          createdBy: { userId: milestone.createdBy, name: nameOf(db, milestone.createdBy) },
        },
      },
      201,
    );
  }),

  // ---- 阶段 ----（reorder 必须排在 :sid 之前，路由器按数组顺序匹配）
  def('POST', '/api/projects/:pid/stages', async (ctx) => {
    const { project } = requireProject(ctx);
    const b = bodyObj(ctx);
    if (!b.name || !String(b.name).trim()) return badRequest('阶段名称必填');
    const maxOrder = project.stages.length ? Math.max(...project.stages.map((s) => s.order)) : -1;
    project.stages.push({
      id: uid(),
      name: String(b.name).trim(),
      order: typeof b.order === 'number' ? b.order : maxOrder + 1,
      completedAt: null,
      note: '',
    });
    return json(stagesJson(project));
  }),

  def('PATCH', '/api/projects/:pid/stages/reorder', async (ctx) => {
    const { project } = requireProject(ctx);
    const b = bodyObj(ctx);
    if (!Array.isArray(b.orderedIds) || b.orderedIds.length === 0) return badRequest('orderedIds 必须是非空数组');
    const map = new Map(project.stages.map((s) => [s.id, s]));
    project.stages = (b.orderedIds as unknown[])
      .map((id, i) => {
        const s = map.get(String(id));
        if (s) s.order = i;
        return s;
      })
      .filter((s): s is DbStage => !!s);
    return json(stagesJson(project));
  }),

  def('PATCH', '/api/projects/:pid/stages/:sid', async (ctx) => {
    const { params } = ctx;
    const { project } = requireProject(ctx);
    const s = project.stages.find((x) => x.id === params.sid);
    if (!s) return notFound('阶段不存在');
    const b = bodyObj(ctx);
    if (b.completedAt !== undefined) {
      s.completedAt = b.completedAt === null ? null : new Date(String(b.completedAt)).toISOString();
    }
    if (b.note !== undefined) s.note = String(b.note);
    return json(stagesJson(project));
  }),

  def('DELETE', '/api/projects/:pid/stages/:sid', async (ctx) => {
    const { db, params } = ctx;
    const { project } = requireProject(ctx);
    if (project.stages.length <= 1) return err(409, 'conflict', '至少需要保留一个阶段');
    const idx = project.stages.findIndex((x) => x.id === params.sid);
    if (idx < 0) return notFound('阶段不存在');
    project.stages.splice(idx, 1);
    db.milestones.forEach((m) => {
      if (m.projectId === project.id && m.stageId === params.sid) m.stageId = null;
    });
    return json(stagesJson(project));
  }),
];
