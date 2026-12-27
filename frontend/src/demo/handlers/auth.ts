import { bodyObj, currentUser, err, myPermissions, fileResponse, getFileOr404, json, nowIso, uid } from '../helpers';
import { def } from '../router';
import type { DbUser } from '../types';
import type { Route } from '../router';

export function userJson(u: DbUser) {
  return {
    id: u.id,
    canIssueDirectRegisterInvite: u.isSuperAdmin || u.canIssueDirectRegisterInvite === true,
    email: u.email,
    name: u.name,
    isSuperAdmin: u.isSuperAdmin,
    contacts: u.contacts,
    onboardedAt: u.onboardedAt,
  };
}

export function demoSession(user: DbUser) {
  return { token: 'demo-token:' + user.id, refreshToken: 'demo-refresh:' + user.id, user: userJson(user) };
}

function requireAdmin(ctx: import('../types').Ctx) {
  if (!currentUser(ctx.db).isSuperAdmin) throw err(403, 'forbidden', '需要超级管理员权限');
}

export const authRoutes: Route[] = [
  def('POST', '/api/auth/login', async (ctx) => {
    const body = bodyObj(ctx);
    const email = String(body.email ?? '').toLowerCase().trim();
    const user = ctx.db.users.find((u) => u.email === email);
    if (!user) return err(401, 'bad_credentials', '演示账号邮箱不存在');
    ctx.db.currentUserId = user.id;
    return json(demoSession(user));
  }),
  def('POST', '/api/auth/refresh', async (ctx) => {
    const user = currentUser(ctx.db);
    if (bodyObj(ctx).refreshToken !== 'demo-refresh:' + user.id) return err(401, 'invalid_refresh', '登录已过期');
    return json(demoSession(user));
  }),
  def('POST', '/api/auth/logout', async (ctx) => {
    if (bodyObj(ctx).refreshToken === 'demo-refresh:' + ctx.db.currentUserId) ctx.db.currentUserId = null;
    return json({ ok: true });
  }),

  def('GET', '/api/admin/direct-invites', async (ctx) => {
    requireAdmin(ctx);
    return json({
      users: ctx.db.users.map((u) => ({ id: u.id, name: u.name, email: u.email, isSuperAdmin: u.isSuperAdmin, allowed: u.isSuperAdmin || u.canIssueDirectRegisterInvite === true })),
      projects: ctx.db.projects.map((p) => ({ id: p.id, name: p.name, allowed: p.allowDirectRegisterInvite === true })),
    });
  }),
  def('PATCH', '/api/admin/users/:userId/direct-invite', async (ctx) => {
    requireAdmin(ctx);
    const user = ctx.db.users.find((u) => u.id === ctx.params.userId);
    if (!user) return err(404, 'not_found', '账号不存在');
    const allowed = bodyObj(ctx).canIssueDirectRegisterInvite;
    if (typeof allowed !== 'boolean') return err(400, 'bad_request', '免码授权须为布尔值');
    user.canIssueDirectRegisterInvite = allowed;
    return json({ canIssueDirectRegisterInvite: user.isSuperAdmin || allowed });
  }),
  def('PATCH', '/api/admin/projects/:projectId/direct-invite', async (ctx) => {
    requireAdmin(ctx);
    const project = ctx.db.projects.find((p) => p.id === ctx.params.projectId);
    if (!project) return err(404, 'not_found', '活动不存在');
    const allowed = bodyObj(ctx).allowDirectRegisterInvite;
    if (typeof allowed !== 'boolean') return err(400, 'bad_request', '免码授权须为布尔值');
    project.allowDirectRegisterInvite = allowed;
    return json({ allowDirectRegisterInvite: allowed });
  }),
  // 演示环境关闭注册
  def('POST', '/api/auth/register', async () => {
    return err(403, 'demo_readonly', '演示环境无需注册，请从登录页直接进入演示');
  }),

  def('GET', '/api/me', async (ctx) => {
    // QQ：演示站未配置机器人凭证，卡片显示未启用（与 push 未配置一致）
    return json({ user: userJson(currentUser(ctx.db)), trialExpiresAt: null, qq: { enabled: false, bound: false } });
  }),

  def('PATCH', '/api/me', async (ctx) => {
    const u = currentUser(ctx.db);
    const b = bodyObj(ctx);
    if (b.name !== undefined) {
      if (!String(b.name).trim()) return err(400, 'bad_request', '姓名不能为空');
      u.name = String(b.name).trim();
    }
    if (b.contacts !== undefined) {
      if (!Array.isArray(b.contacts)) return err(400, 'bad_request', 'contacts 必须是数组');
      u.contacts = b.contacts.map((c: { platform?: string; value?: string }) => ({
        platform: String(c?.platform ?? ''),
        value: String(c?.value ?? ''),
      }));
    }
    return json({ user: userJson(u) });
  }),

  def('POST', '/api/me/onboarded', async (ctx) => {
    const u = currentUser(ctx.db);
    if (!u.onboardedAt) u.onboardedAt = nowIso();
    return json({ user: userJson(u) });
  }),

  // R1: 跨活动「今天待我处理」工作台镜像
  def('GET', '/api/me/pending-actions', async (ctx) => {
    const { db } = ctx;
    const uid = currentUser(db).id;
    const myMemberships = db.memberships.filter((m) => m.userId === uid);
    const soonMs = 3 * 24 * 60 * 60 * 1000;
    const now = Date.now();
    const groups: {
      projectId: string;
      projectName: string;
      timezone: string;
      counts: { total: number; overdue_soon: number; confirm_me: number; waiting_others: number };
      items: {
        id: string; projectId: string; projectName: string; timezone: string;
        module: string; bucket: 'overdue_soon' | 'confirm_me' | 'waiting_others';
        sourceType: string; sourceId: string; title: string; detail: string;
        actionLabel: string; href: string; dueAt: string | null; isOverdue: boolean; subCount: number;
      }[];
    }[] = [];

    for (const m of myMemberships) {
      const proj = db.projects.find((p) => p.id === m.projectId && p.status !== 'archived');
      if (!proj) continue;
      const role = proj.roles.find((r) => r.name === m.roleName);
      const perms = new Set(role?.permissions ?? []);
      const items: typeof groups[number]['items'] = [];

      // 1. 待办
      for (const t of db.todos.filter((x) => x.projectId === proj.id && x.status === 'open' && x.assigneeIds.includes(uid))) {
        const due = t.dueAt ?? t.nodeAt ?? null;
        const diff = due ? Date.parse(due) - now : null;
        const isOverdue = diff !== null && diff < 0;
        const bucket = diff !== null && diff <= soonMs ? 'overdue_soon' : 'confirm_me';
        items.push({
          id: `todo:${t.id}`, projectId: proj.id, projectName: proj.name, timezone: proj.timezone || 'Asia/Shanghai',
          module: 'todos', bucket, sourceType: 'todo', sourceId: t.id, title: t.title,
          detail: isOverdue ? '待办已逾期' : due ? '临近到期' : '指派给我的待办',
          actionLabel: '去处理待办', href: `/p/${proj.id}?tab=todos`, dueAt: due, isOverdue, subCount: 1,
        });
      }

      // 2. 现场岗位待确认
      for (const wm of db.workModules.filter((x) => x.projectId === proj.id)) {
        const me = wm.assignees.find((a) => a.userId === uid);
        if (!me || me.confirmedAt) continue;
        items.push({
          id: `work:${wm.id}`, projectId: proj.id, projectName: proj.name, timezone: proj.timezone || 'Asia/Shanghai',
          module: 'work', bucket: 'confirm_me', sourceType: 'work', sourceId: wm.id,
          title: `现场岗位待确认：${wm.name}`, detail: wm.location ? `地点：${wm.location}` : '请确认排班到岗',
          actionLabel: '去确认岗位', href: `/p/${proj.id}?tab=work`, dueAt: wm.startAt, isOverdue: false, subCount: 1,
        });
      }

      // 3. QQ 整理草稿
      for (const b of (db.intakeBatches ?? []).filter((x) => x.projectId === proj.id && x.ownerUserId === uid && x.status === 'ready')) {
        const pending = b.items.filter((i) => i.status === 'pending' || i.status === 'failed').length;
        if (pending > 0) {
          items.push({
            id: `intake:${b.id}`, projectId: proj.id, projectName: proj.name, timezone: proj.timezone || 'Asia/Shanghai',
            module: 'intake_batches', bucket: 'confirm_me', sourceType: 'intake_batch', sourceId: b.id,
            title: `QQ 整理第 ${b.batchNo} 批 · ${pending} 项待核对`, detail: '点击进入整理工作台处理待办、账目或后发原件',
            actionLabel: '去核对草稿', href: `/p/${proj.id}/intake/${b.id}`, dueAt: null, isOverdue: false, subCount: pending,
          });
        }
      }

      // 4. 物料跟货破损
      if (perms.has('materials:manage') || perms.has('project:manage')) {
        for (const deliv of (db.materialDeliveries ?? []).filter((d) => d.projectId === proj.id && !['completed', 'cancelled'].includes(d.status))) {
          const openDef = (db.materialReceipts ?? [])
            .filter((r) => r.deliveryId === deliv.id && r.kind === 'receive')
            .reduce((s, r) => s + r.defectItems.filter((df) => df.resolution === 'open').reduce((x, df) => x + df.qty, 0), 0);
          if (openDef > 0) {
            items.push({
              id: `delivery:${deliv.id}`, projectId: proj.id, projectName: proj.name, timezone: proj.timezone || 'Asia/Shanghai',
              module: 'materials_delivery', bucket: 'confirm_me', sourceType: 'material_delivery', sourceId: deliv.id,
              title: `跟货验收：${deliv.vendorName || '送印单'}（${deliv.orderedQty}${deliv.unit || '件'}）`,
              detail: `破损待处理 ${openDef} ${deliv.unit || '件'}`,
              actionLabel: '去物料验收', href: `/p/${proj.id}?tab=materials`, dueAt: deliv.promisedAt, isOverdue: false, subCount: openDef,
            });
          }
        }
      }

      // 5. 财务转款
      if (perms.has('finance:manage') || perms.has('finance:add')) {
        for (const tr of (db.financeTransfers ?? []).filter((t) => t.projectId === proj.id && (t.status === 'paid_pending_confirm' || t.status === 'disputed'))) {
          const isToMe = tr.toParty.kind === 'user' && tr.toParty.id === uid;
          const isFromMe = tr.fromParty.kind === 'user' && tr.fromParty.id === uid;
          if (!perms.has('finance:manage') && !isToMe && !isFromMe) continue;
          items.push({
            id: `transfer:${tr.id}`, projectId: proj.id, projectName: proj.name, timezone: proj.timezone || 'Asia/Shanghai',
            module: 'finance_transfers',
            bucket: tr.status === 'disputed' || isToMe ? 'confirm_me' : 'waiting_others',
            sourceType: 'finance_transfer', sourceId: tr.id,
            title: tr.status === 'disputed' ? `争议转款待核对（¥${(tr.amountCents / 100).toFixed(2)}）` : isToMe ? `待我确认收讫（¥${(tr.amountCents / 100).toFixed(2)}）` : `待对方确认收讫（¥${(tr.amountCents / 100).toFixed(2)}）`,
            detail: tr.note || '结算转款核对',
            actionLabel: '去财务核对', href: `/p/${proj.id}?tab=finance`, dueAt: null, isOverdue: false, subCount: 1,
          });
        }
      }

      if (items.length > 0) {
        groups.push({
          projectId: proj.id, projectName: proj.name, timezone: proj.timezone || 'Asia/Shanghai',
          counts: {
            total: items.length,
            overdue_soon: items.filter((i) => i.bucket === 'overdue_soon').length,
            confirm_me: items.filter((i) => i.bucket === 'confirm_me').length,
            waiting_others: items.filter((i) => i.bucket === 'waiting_others').length,
          },
          items,
        });
      }
    }

    const totals = groups.reduce(
      (acc, g) => ({
        total: acc.total + g.counts.total,
        overdue_soon: acc.overdue_soon + g.counts.overdue_soon,
        confirm_me: acc.confirm_me + g.counts.confirm_me,
        waiting_others: acc.waiting_others + g.counts.waiting_others,
      }),
      { total: 0, overdue_soon: 0, confirm_me: 0, waiting_others: 0 },
    );
    return json({ totals, degradedModules: [], groups });
  }),

  // Push：未配置 VAPID，前端据此隐藏订阅入口
  def('GET', '/api/push/config', async () => json({ publicKey: null })),
  def('POST', '/api/push/subscription', async () => json({ ok: true })),
  def('DELETE', '/api/push/subscription', async () => json({ ok: true, removed: 1 })),

  // 管理页邀请码（演示用户非超管，页面入口隐藏；数据仍可直接访问）
  def('GET', '/api/admin/invite-codes', async (ctx) => {
    requireAdmin(ctx);
    const inviteCodes = [...ctx.db.inviteCodes]
      .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
      .map((d) => ({ id: d.id, code: d.code, used: d.used, usedAt: d.usedAt, createdAt: d.createdAt }));
    return json({ inviteCodes });
  }),

  def('POST', '/api/admin/invite-codes', async (ctx) => {
    requireAdmin(ctx);
    const b = bodyObj(ctx);
    const code = b.code ? String(b.code) : `ANON-${Math.random().toString(16).slice(2, 10).toUpperCase()}`;
    const doc = { id: uid(), code, used: false, usedAt: null, createdAt: nowIso() };
    ctx.db.inviteCodes.push(doc);
    return json({ code: doc.code, id: doc.id }, 201);
  }),

  def('GET', '/api/invites/:token', async (ctx) => {
    const invite = ctx.db.invites.find((i) => i.token === ctx.params.token);
    if (!invite) return err(404, 'not_found', '邀请不存在');
    if (invite.acceptedBy || Date.parse(invite.expiresAt) <= Date.now()) return err(410, 'invite_gone', '邀请已使用或已过期');
    if (invite.targetUserId && invite.targetUserId !== currentUser(ctx.db).id) return err(403, 'forbidden', '该邀请指定其他账号');
    const project = ctx.db.projects.find((p) => p.id === invite.projectId);
    return json({ invite: { projectName: project?.name, roleName: invite.roleName, expiresAt: invite.expiresAt, targeted: !!invite.targetUserId } });
  }),
  def('POST', '/api/invites/:token/accept', async (ctx) => {
    const { db } = ctx;
    const userId = currentUser(db).id;
    const invite = db.invites.find((i) => i.token === ctx.params.token);
    if (!invite) return err(404, 'not_found', '邀请不存在');
    if (invite.targetUserId && invite.targetUserId !== userId) return err(403, 'forbidden', '该邀请指定其他账号');
    const role = db.projects.find((p) => p.id === invite.projectId)?.roles.find((r) => r.name === invite.roleName);
    if (!role || invite.acceptedBy || Date.parse(invite.expiresAt) <= Date.now() ||
        (invite.rolePermissionsSnapshot && role.permissions.some((p) => !invite.rolePermissionsSnapshot?.includes(p)))) {
      return err(410, 'invite_gone', '邀请已使用或已过期');
    }
    invite.acceptedBy = userId;
    if (!db.memberships.some((m) => m.projectId === invite.projectId && m.userId === userId)) {
      db.memberships.push({ projectId: invite.projectId, userId, roleName: role.name });
    }
    return json({ ok: true, projectId: invite.projectId });
  }),

  // 附件下载（凭证/完成附件等）
  def('GET', '/api/files/:id', async (ctx) => {
    const f = getFileOr404(ctx.db, ctx.params.id);
    const user = currentUser(ctx.db);
    const tx = ctx.db.transactions.find((t) => t.attachments.includes(ctx.params.id) &&
      (!f.ownerEntityId || f.ownerEntityId === t.id));
    if (f.purpose === 'finance_attachment' || tx) {
      const project = ctx.db.projects.find((p) => p.id === tx?.projectId);
      const member = ctx.db.memberships.find((m) => m.projectId === project?.id && m.userId === user.id);
      if (!tx || !project || !member || (tx.createdBy !== user.id && !myPermissions(ctx.db, project, member).has('finance:manage'))) {
        return err(403, 'forbidden', '没有权限访问该凭证');
      }
    }
    return fileResponse(f, ctx.origFetch, { download: true });
  }),
];
