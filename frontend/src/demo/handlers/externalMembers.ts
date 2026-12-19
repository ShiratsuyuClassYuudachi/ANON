import { demoTokenHash } from './personalInvites';
import { badRequest, currentUser, bodyObj, err, json, notFound, nowIso, requireProject, uid } from '../helpers';
import { assertGrantable, bindDemoProfile, financeEntries, financePayer, publicProfile, requirePeoplePermission, roster } from '../people';
import { def, type Route } from '../router';
import type { Ctx } from '../types';

function profile(ctx: Ctx, b = bodyObj(ctx)) {
  const out: { roleName?: string; name?: string; duty?: string; contacts?: { platform: string; value: string }[] } = {};
  if (b.name !== undefined) {
    if (typeof b.name !== 'string' || !b.name.trim()) throw badRequest('姓名必填');
    out.name = b.name.trim();
  }
  if (b.duty !== undefined) {
    if (typeof b.duty !== 'string') throw badRequest('岗位须为文字');
    out.duty = b.duty.trim();
  }
  if (b.roleName !== undefined) {
    if (typeof b.roleName !== 'string') throw badRequest('角色无效');
    out.roleName = b.roleName.trim();
    if (out.roleName) assertGrantable(ctx, out.roleName);
  }
  if (b.contacts !== undefined) {
    if (!Array.isArray(b.contacts)) throw badRequest('联系方式须为数组');
    out.contacts = b.contacts.map((c) => {
      if (!c || typeof c.platform !== 'string' || typeof c.value !== 'string' || !c.platform.trim() || !c.value.trim()) throw badRequest('联系方式的平台和内容均需填写');
      return { platform: c.platform.trim(), value: c.value.trim() };
    });
  }
  return out;
}
function find(ctx: Ctx) {
  const m = ctx.db.externalMembers.find((m) => m.projectId === ctx.params.pid && m.id === ctx.params.memberId);
  if (!m) throw notFound('成员不存在');
  return m;
}
function create(ctx: Ctx, body = bodyObj(ctx)) {
  const data = profile(ctx, body);
  if (!data.name) throw badRequest('姓名必填');
  const member = { id: uid(), projectId: ctx.params.pid, name: data.name, roleName: data.roleName ?? '',
    duty: data.duty ?? '', contacts: data.contacts ?? [], archivedAt: null, linkedUserId: null, linkedAt: null, profileVersion: 0 };
  ctx.db.externalMembers.push(member);
  return publicProfile(member);
}

function history(ctx: Ctx, id: string) {
  const txCount = ctx.db.transactions.filter((t) => t.projectId === ctx.params.pid &&
    [financePayer(t), ...financeEntries(t)].some((p) => p.kind === 'external' && p.id === id)).length;
  const hasExplicitFinanceRule = ctx.db.financeRules[ctx.params.pid]?.rules.some((rule) =>
    rule.person.kind === 'external' && rule.person.id === id && rule.source === 'explicit') ?? false;
  return { hasFinanceHistory: txCount > 0, txCount, hasExplicitFinanceRule };
}

export const externalMemberRoutes: Route[] = [
  def('GET', '/api/projects/:pid/external-members', async (ctx) => {
    requireProject(ctx);
    for (const key of ['includeArchived', 'includeLinked']) if (ctx.query.has(key) && !['true', 'false'].includes(ctx.query.get(key)!)) return badRequest(`${key} 须为布尔值`);
    return json({ externalMembers: roster(ctx).externalMembers.filter((m) => (!m.archivedAt || ctx.query.get('includeArchived') === 'true') && (!m.linkedUserId || ctx.query.get('includeLinked') === 'true')) });
  }),
  def('POST', '/api/projects/:pid/external-members', async (ctx) => {
    requirePeoplePermission(ctx, 'member:manage');
    return json({ externalMember: create(ctx) }, 201);
  }),
  def('POST', '/api/projects/:pid/external-members/batch', async (ctx) => {
    requirePeoplePermission(ctx, 'member:manage');
    const { items, idempotencyKey } = bodyObj(ctx);
    if (!Array.isArray(items) || !items.length || items.length > 100 || typeof idempotencyKey !== 'string' || !idempotencyKey) return badRequest('每批可提交 1 至 100 行');
    const key = [ctx.params.pid, currentUser(ctx.db).id, idempotencyKey].join(':');
    const hash = JSON.stringify(items, (_key, value) => value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map((k) => [k, value[k]])) : value);
    const previous = ctx.db.batchReceipts[key];
    if (previous && previous.expiresAt > Date.now()) {
      return previous.hash === hash ? json(previous.response, 201) : err(409, 'idempotency_conflict', '该批次已提交不同的人员资料');
    }
    const results = [];
    for (let rowIndex = 0; rowIndex < items.length; rowIndex++) {
      try { results.push({ rowIndex, status: 'created', externalMember: create(ctx, items[rowIndex] ?? {}) }); }
      catch (error) {
        if (!(error instanceof Response)) throw error;
        const { error: detail } = await error.json();
        results.push({ rowIndex, status: 'error', error: detail });
      }
    }
    const created = results.filter((r) => r.status === 'created').length;
    const response = { results, summary: { total: items.length, created, failed: items.length - created } };
    ctx.db.batchReceipts[key] = { hash, response, expiresAt: Date.now() + 86_400_000 };
    return json(response, 201);
  }),
  def('POST', '/api/projects/:pid/external-members/:memberId/invitation', async (ctx) => {
    requirePeoplePermission(ctx, 'member:manage');
    const m = find(ctx);
    const { project } = requireProject(ctx);
    if (m.archivedAt || m.linkedUserId) return err(410, 'invite_gone', '邀请已失效');
    const role = assertGrantable(ctx, m.roleName);
    const user = currentUser(ctx.db);
    const highPrivilegeWarning = role.permissions.some((p) => p.endsWith(':manage'));
    const expiresInHours = Number(bodyObj(ctx).expiresInHours ?? (highPrivilegeWarning ? 24 : 72));
    if (!Number.isInteger(expiresInHours) || expiresInHours < 1 || expiresInHours > 720) return badRequest('有效期需为 1~720 小时');
    const token = [...crypto.getRandomValues(new Uint8Array(32))].map((n) => n.toString(16).padStart(2, '0')).join('');
    const tokenHash = await demoTokenHash(token);
    if (m.archivedAt || m.linkedUserId || m.roleName !== role.name) return err(409, 'conflict', '档案已更新');
    const expiresAt = new Date(Date.now() + expiresInHours * 3600_000).toISOString();
    const generation = (m.generation ?? 0) + 1;
    const allowDirectRegister = !!(user.isSuperAdmin || user.canIssueDirectRegisterInvite || project.allowDirectRegisterInvite);
    m.generation = generation;
    m.personalInvite = { tokenHash, expiresAt, generation, allowDirectRegister, issuedAt: nowIso(), issuedBy: user.id, permissions: role.permissions.slice() };
    return json({ token, expiresAt, generation, allowDirectRegister, highPrivilegeWarning, url: '/invite/person#' + token }, 201);
  }),
  def('DELETE', '/api/projects/:pid/external-members/:memberId/invitation', async (ctx) => {
    requirePeoplePermission(ctx, 'member:manage');
    const m = find(ctx);
    if (m.roleName) assertGrantable(ctx, m.roleName);
    delete m.personalInvite;
    return json({ ok: true });
  }),
  def('GET', '/api/projects/:pid/external-members/:memberId/link-check', async (ctx) => {
    requirePeoplePermission(ctx, 'member:manage');
    return json(history(ctx, find(ctx).id));
  }),
  def('PATCH', '/api/projects/:pid/external-members/:memberId', async (ctx) => {
    requirePeoplePermission(ctx, 'member:manage');
    const m = find(ctx);
    const data = profile(ctx);
    const archived = bodyObj(ctx).archived;
    if (m.linkedUserId) return err(409, 'member_already_linked', '档案已绑定账号');
    const { project } = requireProject(ctx);
    const roleExists = project.roles.some((r) => r.name === m.roleName);
    if (m.roleName && roleExists) assertGrantable(ctx, m.roleName);
    const roleCleared = archived === false && !!m.roleName && !roleExists && data.roleName === undefined;
    if (roleCleared) data.roleName = '';
    const revoke = archived === true || (data.roleName !== undefined && data.roleName !== m.roleName);
    const invitationRevoked = revoke && !!m.personalInvite;
    if (revoke) delete m.personalInvite;
    if (data.name !== undefined || data.duty !== undefined || data.contacts !== undefined) m.profileVersion = (m.profileVersion ?? 0) + 1;
    if (archived !== undefined && typeof archived !== 'boolean') return badRequest('archived 须为布尔值');
    Object.assign(m, data, archived === undefined ? {} : { archivedAt: archived ? nowIso() : null });
    return json({ externalMember: publicProfile(m), invitationRevoked, roleCleared });
  }),
  def('POST', '/api/projects/:pid/external-members/:memberId/link', async (ctx) => {
    requirePeoplePermission(ctx, 'member:manage');
    const m = find(ctx);
    const userId = bodyObj(ctx).userId;
    if (typeof userId !== 'string' || !ctx.db.memberships.some((x) => x.projectId === ctx.params.pid && x.userId === userId)) return badRequest('只能关联本活动已加入的账号');
    if (m.linkedUserId && m.linkedUserId !== userId) return err(409, 'member_already_linked', '成员已关联其他账号');
    const finance = history(ctx, m.id);
    if (!m.linkedUserId && (finance.hasFinanceHistory || finance.hasExplicitFinanceRule) && bodyObj(ctx).confirmFinanceMerge !== true) {
      return err(409, 'finance_merge_confirmation_required', '该档案有财务记录，请二次确认关联');
    }
    if (m.roleName) assertGrantable(ctx, m.roleName);
    assertGrantable(ctx, ctx.db.memberships.find((x) => x.projectId === ctx.params.pid && x.userId === userId)?.roleName);
    bindDemoProfile(ctx.db, m, userId, false);
    return json({ externalMember: publicProfile(m) });
  }),
];
