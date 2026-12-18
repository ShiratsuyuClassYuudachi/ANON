import { emptyRules, mergeBoundRule, rosterFinanceFlags } from './financeRuleLogic';
import type { PersonRef, PersonRosterItem } from '../types';
import type { Ctx, Db, DbExternalMember, DbTransaction, DbTodo, DbWorkAssignee, DbWorkModule } from './types';
import { badRequest, err, nameOf, nowIso, myPermissions, requireProject } from './helpers';

export function requirePeoplePermission(ctx: Ctx, permission: string) {
  const { project, membership } = requireProject(ctx);
  const permissions = myPermissions(ctx.db, project, membership);
  if (!permissions.has('project:manage') && !permissions.has(permission)) throw err(403, 'forbidden', '没有权限');
}

export function linkedUser(db: Db, projectId: string, id: string): string | null {
  const profile = db.externalMembers.find((m) => m.projectId === projectId && m.id === id);
  return profile?.linkedUserId && db.memberships.some((m) => m.projectId === projectId && m.userId === profile.linkedUserId) ? profile.linkedUserId : null;
}

export function todoUsers(db: Db, t: DbTodo) {
  return [...new Set([...t.assigneeIds, ...(t.externalAssigneeIds ?? []).flatMap((id) => linkedUser(db, t.projectId, id) ?? [])])];
}
export function todoExternals(db: Db, t: DbTodo) {
  return [...new Set(t.externalAssigneeIds ?? [])].filter((id) => !linkedUser(db, t.projectId, id));
}
export function normalizeTodo(db: Db, t: DbTodo) {
  t.assigneeIds = todoUsers(db, t);
  t.externalAssigneeIds = todoExternals(db, t);
}

export function externalIds(ctx: Ctx, value: unknown, kept: string[] = []): string[] {
  if (!Array.isArray(value) || value.some((id) => typeof id !== 'string')) throw badRequest('externalAssigneeIds 须为 ID 数组');
  const ids = [...new Set(value as string[])];
  if (ids.some((id) => !ctx.db.externalMembers.some((m) => m.projectId === ctx.params.pid && m.id === id && ((!m.archivedAt && !m.linkedUserId) || kept.includes(id))))) throw badRequest('负责人必须是本活动未归档、未关联的成员；原有负责人可保留');
  return ids;
}

export function workAssignments(db: Db, m: DbWorkModule) {
  const registered = new Map<string, DbWorkAssignee>();
  const external: NonNullable<DbWorkModule['externalAssignees']> = [];
  const add = (a: DbWorkAssignee) => {
    const old = registered.get(a.userId);
    if (!old) { registered.set(a.userId, { ...a }); return; }
    const confirmed = !old.confirmedAt || (a.confirmedAt && a.confirmedAt < old.confirmedAt) ? a : old;
    const first = (a: string | null, b: string | null) => !a ? b : !b ? a : a < b ? a : b;
    registered.set(a.userId, { ...old, confirmedAt: confirmed.confirmedAt, confirmedBy: confirmed.confirmedBy,
      checkedInAt: first(old.checkedInAt, a.checkedInAt), completedAt: first(old.completedAt, a.completedAt) });
  };
  m.assignees.forEach(add);
  for (const a of m.externalAssignees ?? []) {
    const userId = linkedUser(db, m.projectId, a.externalMemberId);
    if (userId) add({ userId, confirmedAt: a.confirmedAt, confirmedBy: a.confirmedBy, checkedInAt: a.checkedInAt, completedAt: a.completedAt });
    else external.push({ ...a });
  }
  return { registered: [...registered.values()], external };
}
export function normalizeWork(db: Db, m: DbWorkModule) {
  const all = workAssignments(db, m);
  m.assignees = all.registered;
  m.externalAssignees = all.external;
}
export const blankState = () => ({ confirmedAt: null, confirmedBy: null, checkedInAt: null, completedAt: null });
export function publicProfile(m: DbExternalMember) {
  return { id: m.id, roleName: m.roleName ?? '', name: m.name, duty: m.duty, contacts: m.contacts, archivedAt: m.archivedAt, linkedUserId: m.linkedUserId, linkedAt: m.linkedAt };
}

export function roster(ctx: Ctx) {
  const { project, membership } = requireProject(ctx);
  const { db } = ctx;
  const permissions = myPermissions(db, project, membership);
  const manage = permissions.has('project:manage') || permissions.has('member:manage');
  const reveal = manage || permissions.has('finance:manage');
  const profiles = db.externalMembers.filter((p) => p.projectId === project.id);
  const memberships = db.memberships.filter((m) => m.projectId === project.id);
  const historical = new Set(profiles.flatMap((p) => p.linkedUserId ?? []));
  for (const tx of db.transactions.filter((t) => t.projectId === project.id)) {
    for (const p of [financePayer(tx), ...financeEntries(tx)]) if (p.kind === 'user') historical.add(p.id);
  }
  const showFinanceStatus = permissions.has('finance:manage') || permissions.has('member:manage');
  const finance = showFinanceStatus ? db.financeRules[project.id] ?? emptyRules() : undefined;
  for (const rule of finance?.rules ?? []) if (rule.source === 'explicit' && rule.person.kind === 'user') historical.add(rule.person.id);
  for (const conflict of finance?.conflicts ?? []) historical.add(conflict.targetUserId);
  const users: PersonRosterItem[] = db.users.flatMap((user) => {
    const member = memberships.find((m) => m.userId === user.id);
    if (!member && !historical.has(user.id)) return [];
    const linked = profiles.filter((p) => p.linkedUserId === user.id);
    const contacts = [...user.contacts, ...linked.filter((p) => !p.archivedAt).flatMap((p) => p.contacts)];
    return [{
      personKey: 'u:' + user.id, id: user.id, userId: user.id, kind: 'user', name: user.name,
      roleName: member?.roleName ?? '', duty: member?.duty ?? linked.map((p) => p.duty).filter(Boolean).join('；'),
      status: member ? 'bound' : 'left', email: member || reveal ? user.email : null,
      contacts: member || reveal ? contacts.filter((c, i) => contacts.findIndex((a) => a.platform === c.platform && a.value === c.value) === i) : [],
      linkedExternalCount: linked.length, invitation: null, externalMemberId: null,
    }];
  });
  const external: PersonRosterItem[] = profiles.filter((p) => !p.linkedUserId).map((p) => {
    const invite = p.personalInvite;
    const active = !!invite && Date.parse(invite.expiresAt) > Date.now() && !p.archivedAt;
    return {
      personKey: 'e:' + p.id, id: p.id, kind: 'external', name: p.name, duty: p.duty, roleName: p.roleName ?? '',
      userId: null, externalMemberId: p.id, email: null, contacts: p.contacts, linkedExternalCount: 0,
      status: p.archivedAt ? 'archived' : active ? 'pending' : 'unbound',
      invitation: active && manage ? { expiresAt: invite.expiresAt, issuedAt: invite.issuedAt, generation: invite.generation, allowDirectRegister: invite.allowDirectRegister } : null,
    };
  });
  const financeFlags = finance && rosterFinanceFlags(finance);
  const poolDefaults = new Set(memberships.filter((m) => m.defaultPoolParticipant !== false).map((m) => m.userId));
  const people = [...users, ...external].map((person) => ({
    ...person, ...financeFlags?.(person.personKey, person.status, person.kind === 'user' && poolDefaults.has(person.id)),
  }));
  return {
    people, grantableRoles: manage ? grantable(ctx) : [],
    counts: Object.fromEntries(['bound', 'unbound', 'pending', 'archived', 'left'].map((status) =>
      [status, people.filter((p) => p.status === status).length])),
    externalMembers: profiles.map((p) => {
      const view = publicProfile(p);
      if (!reveal && p.linkedUserId && !memberships.some((m) => m.userId === p.linkedUserId)) view.contacts = [];
      return view;
    }),
  };
}

export function grantable(ctx: Ctx) {
  const { project, membership } = requireProject(ctx);
  const perms = myPermissions(ctx.db, project, membership);
  const restricted = new Set([...ctx.db.accounts, ...ctx.db.resources, ...ctx.db.resourceTypes]
    .filter((r) => r.projectId === project.id).flatMap((r) => r.visibility?.roleNames ?? []));
  return project.roles.filter((r) => perms.has('project:manage') || (r.permissions.every((p) => perms.has(p)) &&
    (!restricted.has(r.name) || r.name === membership.roleName))).map((r) => r.name);
}

export function assertGrantable(ctx: Ctx, roleName: unknown) {
  const { project } = requireProject(ctx);
  const role = project.roles.find((r) => r.name === roleName);
  if (!role) throw badRequest('角色不存在');
  if (!grantable(ctx).includes(role.name)) throw err(403, 'role_not_grantable', '无法委派或管理该角色');
  return role;
}

export function parseRef(value: unknown): PersonRef {
  const ref = value as PersonRef;
  if (!ref || (ref.kind !== 'user' && ref.kind !== 'external') || typeof ref.id !== 'string' || !ref.id) throw badRequest('人员引用无效');
  return { id: ref.id, kind: ref.kind };
}

export function assertAssignable(ctx: Ctx, ref: PersonRef) {
  const valid = ref.kind === 'user'
    ? ctx.db.memberships.some((m) => m.projectId === ctx.params.pid && m.userId === ref.id)
    : ctx.db.externalMembers.some((m) => m.projectId === ctx.params.pid && m.id === ref.id && !m.archivedAt && !m.linkedUserId);
  if (!valid) throw badRequest('请选择本活动的在列人员');
}

export function financePayer(t: DbTransaction): PersonRef {
  return t.payerExternalMemberId ? { kind: 'external', id: t.payerExternalMemberId } : { kind: 'user', id: t.payerUserId };
}

export function financeAllocation(t: DbTransaction): NonNullable<DbTransaction['allocation']> | null {
  if (t.type === 'income') return null;
  if (t.allocation) return t.allocation;
  const entries = t.splitAmong.map((id) => ({ person: { kind: 'user' as const, id } }));
  return { mode: entries.length ? 'equal' : 'pool', entries };
}

export function financeEntries(t: DbTransaction): PersonRef[] {
  return financeAllocation(t)?.entries.map((e) => e.person) ?? [];
}

export function resolveFinancePerson(db: Db, projectId: string, ref: PersonRef): PersonRef {
  const link = ref.kind === 'external' && db.externalMembers.find((p) => p.projectId === projectId && p.id === ref.id)?.linkedUserId;
  return link ? { kind: 'user', id: link } : ref;
}
export const keyOf = (ref: PersonRef) => (ref.kind === 'user' ? 'u:' : 'e:') + ref.id;

export function viewPerson(db: Db, projectId: string, ref: PersonRef) {
  const resolved = resolveFinancePerson(db, projectId, ref);
  const profile = resolved.kind === 'external' ? db.externalMembers.find((p) => p.projectId === projectId && p.id === resolved.id) : undefined;
  const member = resolved.kind === 'user' && db.memberships.some((m) => m.projectId === projectId && m.userId === resolved.id);
  const status: 'bound' | 'left' | 'archived' | 'unbound' = resolved.kind === 'user' ? member ? 'bound' : 'left' : profile?.archivedAt ? 'archived' : 'unbound';
  return { ...resolved, userId: resolved.kind === 'user' ? resolved.id : null,
    name: resolved.kind === 'user' ? nameOf(db, resolved.id) : profile?.name ?? '未知人员',
    status };
}

export function bindDemoProfile(db: Db, profile: DbExternalMember, userId: string, createMembership: boolean) {
  if (profile.archivedAt || (profile.linkedUserId && profile.linkedUserId !== userId)) throw err(409, 'member_already_linked', '档案无法关联该账号');
  let member = db.memberships.find((m) => m.projectId === profile.projectId && m.userId === userId);
  const firstMembership = !member;
  if (!member) {
    if (!createMembership) throw badRequest('只能关联本活动已加入的账号');
    member = { projectId: profile.projectId, userId, roleName: profile.roleName!, defaultPoolParticipant: false };
    db.memberships.push(member);
  }
  if (!member.dutyMergedFromIds?.includes(profile.id)) {
    member.duty = [...new Set([...(member.duty ?? '').split('；'), profile.duty].filter(Boolean))].join('；');
    member.dutyMergedFromIds = [...(member.dutyMergedFromIds ?? []), profile.id];
  }
  const state = db.financeRules[profile.projectId] ?? emptyRules();
  const updated = mergeBoundRule(state, { profileId: profile.id, profileName: profile.name, userId,
    firstMembership, defaultParticipant: member.defaultPoolParticipant !== false, now: nowIso() });
  if (updated !== state) db.financeRules[profile.projectId] = { ...updated, revision: state.revision + 1 };
  profile.linkedUserId = userId;
  profile.linkedAt = nowIso();
  delete profile.personalInvite;
}
