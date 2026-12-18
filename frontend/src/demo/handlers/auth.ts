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
