import { workAssignments, todoUsers, financePayer, financeEntries, keyOf, resolveFinancePerson, viewPerson } from './people';
import type {
  DashboardData,
  DashboardActionItem,
  DashboardPreferences,
  HealthStatus,
  OnsiteData,
  ProjectSummary,
  RiskItem,
  ScheduleGroup,
  ScheduleItem,
} from '../types';
import { canSee, currentStageOf, currentUser, membersJson, nameOf, err } from './helpers';
import type { Db, DbAnnouncement, DbProject, DbRisk } from './types';

// 聚合规则 R1–R7：逻辑移植自后端源码（出处见各函数注释），按 demo store 现算，
// 保证会话内的修改在看板/列表/汇总上正确联动。

const DAY = 86400000;
const LEVEL_ORDER: Record<string, number> = { critical: 0, warning: 1, info: 2 };

/** services/risk.ts computeHealth */
export function computeHealth(levels: string[]): HealthStatus {
  const criticals = levels.filter((l) => l === 'critical').length;
  const warnings = levels.filter((l) => l === 'warning').length;
  if (criticals > 0) return 'critical';
  if (warnings >= 2) return 'at_risk';
  if (warnings === 1 || levels.some((l) => l === 'info')) return 'attention';
  return 'normal';
}

function activeRisksOf(db: Db, projectId: string): DbRisk[] {
  return db.risks.filter((r) => r.projectId === projectId && r.status === 'active');
}

/** routes/dashboard.ts riskJson（dashboard 版：不含 ignored 系与 resolvedAt 字段） */
function riskJson(r: DbRisk): RiskItem {
  return {
    id: r.id,
    ruleCode: r.ruleCode,
    level: r.level,
    sourceType: r.sourceType,
    sourceId: r.sourceId,
    title: r.title,
    description: r.description,
    status: r.status,
    firstDetectedAt: r.firstDetectedAt,
    lastDetectedAt: r.lastDetectedAt,
  };
}

/** routes/risks.ts riskJson（全字段版，R4） */
export function riskJsonFull(r: DbRisk): RiskItem {
  return {
    ...riskJson(r),
    ignoredBy: r.ignoredBy,
    ignoredUntil: r.ignoredUntil,
    ignoreReason: r.ignoreReason,
  };
}

export function sortRisks(risks: DbRisk[]): DbRisk[] {
  return [...risks].sort(
    (a, b) =>
      (LEVEL_ORDER[a.level] ?? 9) - (LEVEL_ORDER[b.level] ?? 9) ||
      new Date(b.lastDetectedAt).getTime() - new Date(a.lastDetectedAt).getTime(),
  );
}

/** R1 ProjectSummary（routes/projects.ts GET /） */
export function projectSummary(db: Db, p: DbProject): ProjectSummary {
  const todos = db.todos.filter((t) => t.projectId === p.id);
  const done = todos.filter((t) => t.status === 'done').length;
  const levels = activeRisksOf(db, p.id).map((r) => r.level);
  const stages = [...p.stages].sort((a, b) => a.order - b.order);
  const membership = db.memberships.find((m) => m.projectId === p.id && m.userId === db.currentUserId);
  return {
    id: p.id,
    name: p.name,
    description: p.description,
    status: p.status,
    startDate: p.startDate,
    endDate: p.endDate,
    myRole: membership?.roleName ?? null,
    currentStage: currentStageOf(p),
    stageProgress: { completed: stages.filter((s) => s.completedAt).length, total: stages.length },
    health: computeHealth(levels),
    todoCompletionRate: todos.length > 0 ? Math.round((done / todos.length) * 100) : 0,
    activeRiskCount: levels.length,
  };
}

/** R3 metrics + modules（services/dashboard.ts buildSummary） */
export function buildSummary(db: Db, p: DbProject) {
  const now = Date.now();
  const weekLater = now + 7 * DAY;
  const todos = db.todos.filter((t) => t.projectId === p.id);
  const txs = db.transactions.filter((t) => t.projectId === p.id);
  const resources = db.resources.filter((r) => r.projectId === p.id);
  const modules = db.workModules.filter((m) => m.projectId === p.id);
  const members = membersJson(db, p.id);
  const activeRisks = activeRisksOf(db, p.id).length;

  const total = todos.length;
  const done = todos.filter((t) => t.status === 'done').length;
  const overdue = todos.filter((t) => t.status === 'open' && t.dueAt && new Date(t.dueAt).getTime() < now).length;
  const dueThisWeek = todos.filter(
    (t) => t.status === 'open' && t.dueAt && new Date(t.dueAt).getTime() >= now && new Date(t.dueAt).getTime() <= weekLater,
  ).length;
  const todoSummary = {
    total,
    done,
    open: total - done,
    overdue,
    dueThisWeek,
    completionRate: total > 0 ? Math.round((done / total) * 100) : 0,
  };

  const ticketIncomeCents =
    p.ticketTypes.reduce((s, t) => s + t.priceCents * t.count, 0) + p.ticketPriceCents * p.ticketCount;
  let incomeCents = 0;
  let expenseCents = 0;
  for (const t of txs) {
    if (t.type === 'income') incomeCents += t.amountCents;
    else expenseCents += t.amountCents;
  }
  const financeSummary = {
    ticketIncomeCents,
    incomeCents,
    expenseCents,
    profitCents: ticketIncomeCents + incomeCents - expenseCents,
  };

  const versionCount = new Map<string, number>();
  for (const v of db.versions) {
    versionCount.set(v.resourceId, (versionCount.get(v.resourceId) ?? 0) + 1);
  }
  const sevenDaysAgo = now - 7 * DAY;
  const materialSummary = {
    totalResources: resources.length,
    noVersionCount: resources.filter((r) => !versionCount.has(r.id)).length,
    recentCount: resources.filter((r) => new Date(r.createdAt).getTime() >= sevenDaysAgo).length,
  };

  let totalRequired = 0;
  let totalAssigned = 0;
  let confirmedCount = 0;
  let shortageCount = 0;
  for (const m of modules) {
    totalRequired += m.requiredCount;
    const all = workAssignments(db, m);
    const assigned = [...all.registered, ...all.external];
    totalAssigned += assigned.length;
    confirmedCount += assigned.filter((a) => a.confirmedAt).length;
    if (assigned.length < m.requiredCount) shortageCount++;
  }
  const workSummary = {
    totalModules: modules.length,
    totalRequired,
    totalAssigned,
    confirmedCount,
    shortageCount,
  };

  const totalIncome = ticketIncomeCents + incomeCents;
  return {
    metrics: {
      todoCompletionRate: todoSummary.completionRate,
      overdueCount: overdue,
      budgetUsageRate: totalIncome > 0 ? Math.round((expenseCents / totalIncome) * 100) : null,
      pendingMaterialCount: materialSummary.noVersionCount,
      workConfirmationRate: totalAssigned > 0 ? Math.round((confirmedCount / totalAssigned) * 100) : 100,
      memberCount: members.length + db.externalMembers.filter((m) => m.projectId === p.id && !m.archivedAt && !m.linkedUserId).length,
      activeRiskCount: activeRisks,
    },
    modules: {
      todos: todoSummary,
      finance: financeSummary,
      materials: materialSummary,
      work: workSummary,
    },
  };
}

/** R3 待我处理（services/dashboard.ts buildMyActions） */
export function buildMyActions(db: Db, p: DbProject): DashboardActionItem[] {
  const now = Date.now();
  const me = currentUser(db).id;
  const actions: DashboardActionItem[] = [];

  for (const t of db.todos.filter((x) => x.projectId === p.id && x.status === 'open' && todoUsers(db, x).includes(me))) {
    const isOverdue = !!(t.dueAt && new Date(t.dueAt).getTime() < now);
    actions.push({
      id: t.id,
      sourceType: 'todo',
      title: t.title,
      detail: t.category || '待办',
      dueAt: t.dueAt,
      isOverdue,
      action: 'complete',
    });
  }

  for (const m of db.workModules.filter((x) => x.projectId === p.id && workAssignments(db, x).registered.some((a) => a.userId === me))) {
    const mine = workAssignments(db, m).registered.find((a) => a.userId === me)!;
    if (!mine.confirmedAt) {
      const isOverdue = !!(m.startAt && new Date(m.startAt).getTime() < now);
      actions.push({
        id: m.id,
        sourceType: 'work',
        title: `确认岗位排班：${m.name}`,
        detail: m.location || '现场岗位',
        dueAt: m.startAt,
        isOverdue,
        action: 'confirm',
      });
    }
  }

  actions.sort((a, b) => {
    if (a.isOverdue !== b.isOverdue) return a.isOverdue ? -1 : 1;
    if (a.dueAt && b.dueAt) return new Date(a.dueAt).getTime() - new Date(b.dueAt).getTime();
    if (a.dueAt) return -1;
    if (b.dueAt) return 1;
    return 0;
  });
  return actions;
}

/** R3 近期日程（services/dashboard.ts buildSchedule） */
export function buildSchedule(db: Db, p: DbProject, days: number): ScheduleGroup[] {
  const now = Date.now();
  const end = now + days * DAY;
  const inWindow = (iso: string | null) => iso !== null && new Date(iso).getTime() >= now && new Date(iso).getTime() <= end;

  const items: ScheduleItem[] = [];
  for (const t of db.todos.filter((x) => x.projectId === p.id && x.status === 'open' && inWindow(x.dueAt))) {
    items.push({ id: t.id, sourceType: 'todo', title: t.title, time: t.dueAt!, allDay: false });
  }
  for (const m of db.workModules.filter((x) => x.projectId === p.id && inWindow(x.startAt))) {
    items.push({ id: m.id, sourceType: 'work', title: m.name, time: m.startAt!, allDay: false });
  }
  for (const ms of db.milestones.filter((x) => x.projectId === p.id && !x.completedAt && inWindow(x.date))) {
    items.push({ id: ms.id, sourceType: 'milestone', title: ms.title, time: ms.date, allDay: true });
  }
  if (inWindow(p.startDate)) {
    items.push({ id: p.id, sourceType: 'project', title: '活动开始', time: p.startDate!, allDay: false });
  }
  if (inWindow(p.endDate)) {
    items.push({ id: p.id, sourceType: 'project', title: '活动结束', time: p.endDate!, allDay: false });
  }

  items.sort((a, b) => new Date(a.time).getTime() - new Date(b.time).getTime());

  const dayKey = (d: Date) =>
    `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const groups = new Map<string, ScheduleItem[]>();
  for (const item of items) {
    const key = dayKey(new Date(item.time));
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(item);
  }
  const todayKey = dayKey(new Date());
  const tomorrowKey = dayKey(new Date(Date.now() + DAY));
  return [...groups.entries()].map(([date, groupItems]) => ({
    date,
    label: date === todayKey ? '今天' : date === tomorrowKey ? '明天' : date.slice(5),
    items: groupItems,
  }));
}

export const DEFAULT_PREFS: DashboardPreferences = {
  defaultView: 'project',
  collapsedCards: [],
  hiddenCards: [],
  scheduleRange: 7,
  cardOrder: [],
};

export function prefsOf(db: Db, projectId: string): DashboardPreferences {
  const doc = db.dashboardPreferences.find((x) => x.projectId === projectId && x.userId === db.currentUserId);
  return doc
    ? {
        defaultView: doc.defaultView,
        collapsedCards: doc.collapsedCards,
        hiddenCards: doc.hiddenCards,
        scheduleRange: doc.scheduleRange,
        cardOrder: doc.cardOrder,
      }
    : { ...DEFAULT_PREFS };
}

/** routes/announcements.ts 列表端点单条 shape（看板聚合与管理列表共用） */
export function announcementJson(db: Db, a: DbAnnouncement) {
  return {
    id: a.id,
    title: a.title,
    content: a.content,
    type: a.type,
    isPinned: a.isPinned,
    requireConfirmation: a.requireConfirmation,
    publishedBy: { userId: a.publishedBy, name: nameOf(db, a.publishedBy) },
    publishedAt: a.publishedAt,
    expiresAt: a.expiresAt,
    confirmedByMe: a.confirmedBy.includes(currentUser(db).id),
  };
}

function buildAnnouncements(db: Db, p: DbProject, membershipRole: string | null, limit = 5) {
  const now = Date.now();
  const visible = db.announcements
    .filter((a) => a.projectId === p.id && (!a.expiresAt || new Date(a.expiresAt).getTime() > now))
    .filter((a) => canSee(a.visibility, currentUser(db).id, membershipRole))
    .sort((a, b) => Number(b.isPinned) - Number(a.isPinned) || new Date(b.publishedAt).getTime() - new Date(a.publishedAt).getTime())
    .slice(0, limit);
  return visible.map((a) => announcementJson(db, a));
}

function buildActivities(db: Db, p: DbProject, permissions: Set<string>, limit = 10) {
  return db.activities
    .filter((a) => a.projectId === p.id)
    .filter((a) => !a.permissionGate || permissions.has(a.permissionGate) || permissions.has('project:manage'))
    .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
    .slice(0, limit)
    .map((a) => ({
      id: a.id,
      actor: { userId: a.actorId, name: nameOf(db, a.actorId) },
      type: a.type,
      message: a.message,
      sourceType: a.sourceType,
      sourceId: a.sourceId,
      createdAt: a.createdAt,
    }));
}

/** R3 DashboardData 整体（routes/dashboard.ts GET /） */
export function buildDashboard(db: Db, p: DbProject, membershipRole: string | null, permissions: Set<string>, scheduleDays: number): DashboardData {
  const prefs = prefsOf(db, p.id);
  const days = Math.min(scheduleDays || prefs.scheduleRange, 30);
  const active = sortRisks(activeRisksOf(db, p.id));
  const summary = buildSummary(db, p);
  const canReadFinance = permissions.has('finance:manage') || permissions.has('project:manage') || permissions.has('finance:add');
  return {
    summary: canReadFinance ? summary : {
      ...summary, metrics: { ...summary.metrics, budgetUsageRate: null },
      modules: { ...summary.modules, finance: null },
    },
    myActions: { items: buildMyActions(db, p) },
    risks: { risks: active.map(riskJson), health: computeHealth(active.map((r) => r.level)) },
    schedule: { groups: buildSchedule(db, p, days) },
    announcements: { items: buildAnnouncements(db, p, membershipRole) },
    activities: { items: buildActivities(db, p, permissions) },
    preferences: prefs,
  };
}

/** R5 财务汇总（services/finance.ts buildSummary） */
export function buildFinanceSummary(db: Db, p: DbProject) {
  const members = db.memberships.filter((m) => m.projectId === p.id).sort((a, b) => a.userId.localeCompare(b.userId));
  const txs = db.transactions.filter((t) => t.projectId === p.id);
  const key = (person: import('../types').PersonRef) => keyOf(resolveFinancePerson(db, p.id, person));
  const people = new Map(members.map((m) => {
    const view = viewPerson(db, p.id, { kind: 'user', id: m.userId });
    return [keyOf(view), view];
  }));
  const participants = members.filter((m) => m.defaultPoolParticipant !== false).map((m) => 'u:' + m.userId);
  const net = new Map<string, bigint>();
  const add = (id: string, amount: bigint) => net.set(id, (net.get(id) ?? 0n) + amount);
  const register = (person: import('../types').PersonRef) => people.set(key(person), viewPerson(db, p.id, person));
  const shares = (amount: bigint, count: number) => {
    if (!count) return [];
    const base = amount / BigInt(count);
    const remainder = amount % BigInt(count);
    const sign = remainder < 0n ? -1n : 1n;
    return Array.from({ length: count }, (_, i) => base + (BigInt(i) < remainder * sign ? sign : 0n));
  };
  const ticketTotal = p.ticketTypes.reduce((sum, t) => sum + BigInt(t.priceCents) * BigInt(t.count), BigInt(p.ticketPriceCents) * BigInt(p.ticketCount));
  let income = 0n;
  let expense = 0n;
  let commonExpense = 0n;
  for (const tx of txs) {
    const payer = financePayer(tx);
    const entries = financeEntries(tx);
    register(payer);
    entries.forEach(register);
    const amount = BigInt(tx.amountCents);
    if (tx.type === 'income') { income += amount; add(key(payer), -amount); }
    else {
      expense += amount; add(key(payer), amount);
      if (entries.length) {
        const amounts = shares(amount, entries.length);
        entries.forEach((ref, i) => add(key(ref), -amounts[i]));
      } else commonExpense += amount;
    }
  }
  const pool = ticketTotal + income - commonExpense;
  const amounts = shares(pool, participants.length);
  participants.forEach((person, i) => add(person, amounts[i]));
  const asNumber = (value: bigint) => {
    const converted = Number(value);
    if (!Number.isSafeInteger(converted)) throw err(422, 'finance_amount_overflow', '财务金额超出可计算范围');
    return converted;
  };
  const perPerson = [...people].map(([personKey, person]) => ({ ...person, personKey, netCents: asNumber(net.get(personKey) ?? 0n) }));
  const unsettled = (sign: number) => perPerson.filter((m) => m.netCents * sign > 0)
    .sort((a, b) => sign * (b.netCents - a.netCents) || a.personKey.localeCompare(b.personKey))
    .map(({ netCents, ...person }) => ({ person, amount: BigInt(netCents) * BigInt(sign) }));
  const debtors = unsettled(-1);
  const creditors = unsettled(1);
  const settlement = [];
  let i = 0;
  let j = 0;
  while (i < debtors.length && j < creditors.length) {
    const from = debtors[i];
    const to = creditors[j];
    const amount = from.amount < to.amount ? from.amount : to.amount;
    settlement.push({ from: from.person, to: to.person, amountCents: asNumber(amount) });
    from.amount -= amount;
    to.amount -= amount;
    if (from.amount === 0n) i++;
    if (to.amount === 0n) j++;
  }
  return {
    ticketPriceCents: p.ticketPriceCents, ticketCount: p.ticketCount, ticketTypes: p.ticketTypes,
    ticketIncomeCents: asNumber(ticketTotal), incomeCents: asNumber(income), expenseCents: asNumber(expense),
    profitCents: asNumber(ticketTotal + income - expense),
    perUser: perPerson.filter((person) => person.kind === 'user'), perPerson, settlement,
    unallocatedCents: participants.length ? 0 : asNumber(pool),
  };
}

/** R7 现场模式（routes/onsite.ts GET /） */
export function buildOnsite(db: Db, p: DbProject, membershipRole: string | null, permissions: Set<string>): OnsiteData {
  const me = currentUser(db).id;
  const now = new Date();
  const nowMs = now.getTime();

  const STATE_ORDER = { current: 0, upcoming: 1, done: 2 } as const;
  const myModules = db.workModules
    .filter((m) => m.projectId === p.id && workAssignments(db, m).registered.some((a) => a.userId === me))
    .map((m) => {
      const mine = workAssignments(db, m).registered.find((a) => a.userId === me)!;
      const startMs = m.startAt ? new Date(m.startAt).getTime() : null;
      const endMs = m.endAt ? new Date(m.endAt).getTime() : null;
      const state: 'current' | 'upcoming' | 'done' = mine.completedAt
        ? 'done'
        : startMs !== null && startMs <= nowMs && (endMs === null || endMs >= nowMs)
          ? 'current'
          : 'upcoming';
      return {
        id: m.id,
        name: m.name,
        location: m.location || null,
        startAt: m.startAt,
        endAt: m.endAt,
        myAssignee: {
          confirmedAt: mine.confirmedAt,
          checkedInAt: mine.checkedInAt,
          completedAt: mine.completedAt,
        },
        state,
        startAtTs: startMs ?? Number.POSITIVE_INFINITY,
      };
    })
    .sort((a, b) => STATE_ORDER[a.state] - STATE_ORDER[b.state] || a.startAtTs - b.startAtTs)
    .map(({ startAtTs: _ts, ...rest }) => rest);

  const emergency = db.announcements
    .filter((a) => a.projectId === p.id && (a.type === 'emergency' || a.type === 'important'))
    .filter((a) => !a.expiresAt || new Date(a.expiresAt).getTime() > nowMs)
    .filter((a) => canSee(a.visibility, me, membershipRole))
    .sort((a, b) => Number(b.isPinned) - Number(a.isPinned) || new Date(b.publishedAt).getTime() - new Date(a.publishedAt).getTime())
    .slice(0, 5)
    .map((a) => ({ id: a.id, title: a.title, content: a.content, type: a.type as 'emergency' | 'important', publishedAt: a.publishedAt }));

  const contacts = membersJson(db, p.id)
    .map((m) => {
      const u = db.users.find((x) => x.id === m.userId);
      const profiles = m.externalProfiles ?? [];
      const contacts = [...(u?.contacts ?? []), ...profiles.flatMap((x) => x.contacts)];
      return { userId: m.userId as string | null, name: m.name, roleName: m.roleName as string | null, duty: m.duty, contacts: contacts.filter((c, i) => contacts.findIndex((x) => x.platform === c.platform && x.value === c.value) === i) };
    })
    .filter((c) => c.contacts.length > 0);

  contacts.push(...db.externalMembers.filter((m) => m.projectId === p.id && !m.archivedAt && !m.linkedUserId && m.contacts.length).map((m) => ({ userId: null, externalMemberId: m.id, name: m.name, roleName: m.roleName ?? null, duty: m.duty, contacts: m.contacts })));

  const moduleNameOf = new Map(db.workModules.filter((m) => m.projectId === p.id).map((m) => [m.id, m.name]));
  const incidents = db.incidents
    .filter((x) => x.projectId === p.id)
    .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
    .slice(0, 50)
    .map((x) => ({
      id: x.id,
      category: x.category,
      note: x.note,
      moduleId: x.moduleId,
      moduleName: x.moduleId ? (moduleNameOf.get(x.moduleId) ?? null) : null,
      reporter: { userId: x.reporterId, name: nameOf(db, x.reporterId) },
      status: x.status,
      createdAt: x.createdAt,
    }));

  // 执行中的 rundown 恒在列；未开始的仅取 ±24h 窗口内（与后端 onsite.ts 一致）
  const rundowns = db.stageRundowns
    .filter((r) => r.projectId === p.id)
    .filter((r) => {
      if (r.execution.status === 'running') return true;
      if (r.execution.status !== 'idle') return false;
      const t = new Date(r.startAt).getTime();
      return t >= nowMs - 24 * 3600_000 && t <= nowMs + 24 * 3600_000;
    })
    .sort((a, b) => a.startAt.localeCompare(b.startAt))
    .slice(0, 5)
    .map((r) => {
      const e = r.execution;
      const running = e.status === 'running';
      const idx = running ? r.items.findIndex((it) => it.id === e.currentItemId) : -1;
      const cur = idx >= 0 ? r.items[idx] : null;
      const actual = cur ? (e.actuals.find((a) => a.itemId === cur.id) ?? null) : null;
      // 逐项累加 durationMin 得当前节目计划开始时刻（与 computeSchedule 同算法）
      let currentPlannedStart: string | null = null;
      if (cur) {
        let t = new Date(r.startAt).getTime();
        for (const it of r.items) {
          if (it.id === cur.id) {
            currentPlannedStart = new Date(t).toISOString();
            break;
          }
          t += it.durationMin * 60_000;
        }
      }
      return {
        id: r.id,
        name: r.name,
        status: running ? ('running' as const) : ('idle' as const),
        startAt: r.startAt,
        itemCount: r.items.length,
        currentIndex: cur ? idx : null,
        currentItemId: cur ? cur.id : null,
        currentItemName: cur ? cur.name : null,
        currentPlannedStart,
        currentActualStart: actual ? actual.startedAt : null,
        shiftMin: running ? e.shiftMin : 0,
      };
    });

  return { now: now.toISOString(), myModules, emergency, contacts, incidents, rundowns, myPermissions: [...permissions] };
}
