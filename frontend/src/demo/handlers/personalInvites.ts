import { badRequest, bodyObj, currentUser, err, json, nowIso, uid } from '../helpers';
import { bindDemoProfile } from '../people';
import { def, type Route } from '../router';
import type { Ctx } from '../types';
import { demoSession } from './auth';

export async function demoTokenHash(token: string) {
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token)))]
    .map((value) => value.toString(16).padStart(2, '0')).join('');
}

async function load(ctx: Ctx) {
  const token = bodyObj(ctx).token;
  const gone = err(410, 'invite_gone', '邀请链接已失效，请联系活动主办');
  if (typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)) throw gone;
  const hash = await demoTokenHash(token);
  const profile = ctx.db.externalMembers.find((p) => p.personalInvite?.tokenHash === hash);
  const invitation = profile?.personalInvite;
  const project = ctx.db.projects.find((p) => p.id === profile?.projectId);
  const role = project?.roles.find((r) => r.name === profile?.roleName);
  if (!profile || !invitation || profile.archivedAt || profile.linkedUserId || !project || !role ||
      Date.parse(invitation.expiresAt) <= Date.now() || role.permissions.some((p) => !invitation.permissions.includes(p))) throw gone;
  const issuer = ctx.db.users.find((u) => u.id === invitation.issuedBy);
  const invite = {
    projectName: project.name, roleName: role.name, name: profile.name, duty: profile.duty,
    expiresAt: invitation.expiresAt, profileVersion: profile.profileVersion ?? 0,
    allowDirectRegister: invitation.allowDirectRegister &&
      !!(issuer?.canIssueDirectRegisterInvite || issuer?.isSuperAdmin || project.allowDirectRegisterInvite),
  };
  return { profile, project, invite, invitation };
}

export const personalInviteRoutes: Route[] = [
  def('POST', '/api/public/invites/preview', async (ctx) => json({ invite: (await load(ctx)).invite })),
  def('POST', '/api/auth/register-with-invite', async (ctx) => {
    const { db } = ctx;
    const { profile, project, invite, invitation } = await load(ctx);
    if (profile.personalInvite !== invitation || profile.linkedUserId) return err(410, 'invite_gone', '邀请已失效');
    const body = bodyObj(ctx);
    const email = String(body.email ?? '').trim().toLowerCase();
    const name = String(body.name ?? '').trim();
    if (!email.includes('@') || !name || typeof body.password !== 'string' || body.password.length < 8) return badRequest('请填写有效邮箱、姓名与 8 位以上密码');
    if (db.users.some((u) => u.email === email)) return err(409, 'email_taken', '该邮箱已注册');
    const code = db.inviteCodes.find((c) => c.code === body.inviteCode && !c.used);
    if (!invite.allowDirectRegister && !code) return err(400, 'invalid_invite', '邀请码无效或已使用');
    const user = { id: uid(), email, name, contacts: profile.contacts.slice(), isSuperAdmin: false, onboardedAt: nowIso(), personalInviteAccount: true };
    bindDemoProfile(db, profile, user.id, true);
    if (!invite.allowDirectRegister && code) { code.used = true; code.usedAt = nowIso(); }
    db.users.push(user);
    db.currentUserId = user.id;
    return json({ ...demoSession(user), projectId: project.id }, 201);
  }),
  def('POST', '/api/invites/preview-personal-authenticated', async (ctx) => {
    const user = currentUser(ctx.db);
    const { profile, project, invite } = await load(ctx);
    const member = ctx.db.memberships.find((m) => m.projectId === project.id && m.userId === user.id);
    return json({ invite: { ...invite, contacts: profile.contacts, alreadyMember: !!member, currentRoleName: member?.roleName ?? null } });
  }),
  def('POST', '/api/invites/accept-personal', async (ctx) => {
    const user = currentUser(ctx.db);
    const { profile, project, invite, invitation } = await load(ctx);
    if (profile.personalInvite !== invitation || profile.linkedUserId) return err(410, 'invite_gone', '邀请已失效');
    const { mergeContacts, expectedProfileVersion } = bodyObj(ctx);
    if (mergeContacts === true && expectedProfileVersion !== invite.profileVersion) return err(409, 'profile_changed', '档案资料已更新，请重新确认');
    bindDemoProfile(ctx.db, profile, user.id, true);
    if (mergeContacts === true) for (const c of profile.contacts) {
      if (!user.contacts.some((old) => old.platform === c.platform && old.value === c.value)) user.contacts.push(c);
    }
    return json({ ok: true, projectId: project.id, contactsSyncWarning: false });
  }),
];
