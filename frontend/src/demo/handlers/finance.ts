import { badRequest, bodyObj, currentUser, deleteDemoFiles, err, form, formFiles, json, myPermissions, nameOf, notFound, nowIso, requireProject, storeUpload, uid } from '../helpers';
import { allocationError, computeFinanceSummary, MAX_ITEM_CENTS, MAX_TICKET_COUNT, operatingTotals, ticketIncome, validMode, type LedgerEntry } from '../financeKernel';
import { applyRuleDraft, emptyRules, projectRules, resolveRuleConflict, type RuleDirectoryPerson } from '../financeRuleLogic';
import { settlementCsv, transactionsCsv } from '../financeCsv';
import { assertAssignable, financeAllocation, financeEntries, financePayer, keyOf, parseRef, resolveFinancePerson, viewPerson } from '../people';
import type { PersonRef } from '../../types';
import { def, type Route } from '../router';
import type { Ctx, Db, DbProject, DbTransaction } from '../types';

function txJson(db: Db, t: DbTransaction, showFiles: boolean) {
  const allocation = financeAllocation(t);
  const compatible = !allocation || allocation.mode === 'pool' ||
    (allocation.mode === 'equal' && allocation.entries.every((entry) => entry.person.kind === 'user'));
  const payer = viewPerson(db, t.projectId, financePayer(t));
  return {
    id: t.id, schemaVersion: 2,
    type: t.type,
    amountCents: t.amountCents,
    note: t.note,
    payer, payerUserId: t.payerUserId || null,
    allocation: allocation && { mode: allocation.mode, entries: allocation.entries.map(({ person, ...amounts }) => ({
      ...amounts, person: { ...viewPerson(db, t.projectId, person), ...person },
    })) },
    splitAmong: compatible ? (allocation?.entries ?? []).map(({ person }) =>
      ({ userId: person.id, name: nameOf(db, person.id) })) : null,
    createdBy: t.createdBy,
    createdByName: nameOf(db, t.createdBy),
    createdAt: t.createdAt,
    attachments: (showFiles ? t.attachments : [])
      .map((id) => (db.files[id] ? { id, filename: db.files[id].filename } : null))
      .filter((x): x is { id: string; filename: string } => !!x),
  };
}

function findTx(ctx: Ctx): DbTransaction {
  const { db, params } = ctx;
  const t = db.transactions.find((x) => x.id === params.txId && x.projectId === params.pid);
  if (!t) throw notFound('账目不存在');
  return t;
}

/** 元（最多两位小数）→ 整数分（与后端 parseAmount 一致） */
function parseAmount(v: unknown): number {
  if (typeof v === 'string' && /^\d+(?:\.\d{1,2})?$/.test(v.trim())) {
    const [whole, fraction = ''] = v.trim().split('.');
    const cents = BigInt(whole) * 100n + BigInt(fraction.padEnd(2, '0'));
    if (cents < 1n || cents > 10_000_000_000n) throw badRequest('金额必须为有效正数');
    return Number(cents);
  }
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0 || n > 100_000_000 || !Number.isSafeInteger(Math.round(n * 100))) throw badRequest('金额必须为有效正数');
  if (Math.abs(n * 100 - Math.round(n * 100)) > 1e-6) throw badRequest('金额最多两位小数');
  return Math.round(n * 100);
}

/** multipart 中的 splitAmong：JSON 字符串或逗号分隔，去重 */
function parseSplitAmong(v: string): string[] {
  if (!v) return [];
  let ids: string[];
  if (v.startsWith('[')) {
    try {
      const arr = JSON.parse(v);
      ids = Array.isArray(arr) ? arr.map(String) : [];
    } catch {
      throw badRequest('splitAmong 格式无效');
    }
  } else {
    ids = v.split(',').filter(Boolean);
  }
  return [...new Set(ids)];
}

function changePayer(ctx: Ctx, tx: DbTransaction, body: Record<string, unknown>) {
  const legacy = body.payerUserId === undefined ? undefined : parseRef({ kind: 'user', id: body.payerUserId });
  const modern = body.payer === undefined ? undefined : parseRef(typeof body.payer === 'string' ? parseJson(body.payer) : body.payer);
  if (modern && legacy && keyOf(modern) !== keyOf(legacy)) throw badRequest('付款人字段不一致');
  const ref = modern ?? legacy;
  if (!ref) {
    if (!tx.payerUserId && !tx.payerExternalMemberId) throw badRequest('付款人必填');
    return;
  }
  if (keyOf(financePayer(tx)) !== keyOf(ref)) assertAssignable(ctx, ref);
  tx.payerUserId = ref.kind === 'user' ? ref.id : '';
  tx.payerExternalMemberId = ref.kind === 'external' ? ref.id : undefined;
}

function parseJson(text: string): unknown {
  try { return JSON.parse(text); }
  catch { throw badRequest('人员或分摊格式无效'); }
}

function changeAllocation(ctx: Ctx, tx: DbTransaction, body: Record<string, unknown>, original: ReturnType<typeof financeAllocation>) {
  if (body.allocation !== undefined && body.splitAmong !== undefined) throw badRequest('请只提交一种分摊格式');
  if (body.splitAmong !== undefined && (original?.mode === 'weighted' || original?.mode === 'amount')) {
    throw err(409, 'legacy_split_conflict', '该账目已使用新版分摊配置，请使用新版界面编辑');
  }
  if (body.splitAmong !== undefined && original?.entries.some((e) => e.person.kind === 'external')) {
    throw err(409, 'legacy_allocation_incompatible', '该账目已使用新版分摊配置，请使用新版界面编辑');
  }
  if (tx.type === 'income') {
    if (body.allocation !== undefined) throw badRequest('收入不能设置分摊');
    tx.allocation = undefined;
    tx.splitAmong = [];
    return;
  }
  let next: DbTransaction['allocation'];
  if (body.allocation !== undefined) {
    const a = (typeof body.allocation === 'string' ? parseJson(body.allocation) : body.allocation) as DbTransaction['allocation'];
    if (!a || !validMode(a.mode) || !Array.isArray(a.entries)) throw badRequest('分摊配置无效');
    const mode = a.mode;
    next = { mode, entries: a.entries.map((e) => ({
      person: parseRef(e?.person),
      ...(mode === 'weighted' ? { weightUnits: e?.weightUnits } : {}),
      ...(mode === 'amount' ? { amountCents: e?.amountCents } : {}),
    })) };
  } else if (body.splitAmong !== undefined) {
    const ids = Array.isArray(body.splitAmong) ? [...new Set(body.splitAmong)]
      : typeof body.splitAmong === 'string' ? parseSplitAmong(body.splitAmong) : null;
    if (!ids) throw badRequest('splitAmong 须为数组');
    next = { mode: ids.length ? 'equal' : 'pool', entries: ids.map((id) => ({ person: parseRef({ kind: 'user', id }) })) };
  }
  if (next) {
    const refs = next.entries.map((entry) => entry.person);
    const keys = refs.map((ref) => keyOf(resolveFinancePerson(ctx.db, tx.projectId, ref)));
    if (new Set(keys).size !== keys.length) throw err(400, 'duplicate_split_person', '分摊人员重复');
    refs.forEach((p) => assertAssignable(ctx, p));
  }
  const allocation = next ?? original ?? { mode: 'pool', entries: [] };
  const error = allocationError(allocation, tx.amountCents);
  if (error) throw err(400, error, error === 'allocation_amount_mismatch' ? '各人分摊金额之和须等于账目总额' : '分摊配置无效');
  tx.allocation = allocation;
  tx.splitAmong = allocation.mode === 'equal' && allocation.entries.every(({ person }) => person.kind === 'user')
    ? allocation.entries.map(({ person }) => person.id) : [];
}

function ledgerEntry(db: Db, tx: DbTransaction): LedgerEntry {
  const key = (ref: PersonRef) => keyOf(resolveFinancePerson(db, tx.projectId, ref));
  const allocation = financeAllocation(tx);
  return { type: tx.type, amountCents: tx.amountCents, payerKey: key(financePayer(tx)),
    allocation: allocation && { mode: allocation.mode, entries: allocation.entries.map(({ person, ...amounts }) =>
      ({ ...amounts, key: key(person) })) } };
}

function ruleContext(db: Db, project: DbProject) {
  const txs = db.transactions.filter((tx) => tx.projectId === project.id);
  const state = db.financeRules[project.id] ?? emptyRules();
  const people = new Map<string, RuleDirectoryPerson>();
  const members = db.memberships.filter((m) => m.projectId === project.id);
  const register = (ref: PersonRef) => {
    const person = viewPerson(db, project.id, ref);
    const personKey = keyOf(person);
    people.set(personKey, { ...person, personKey, participates: person.kind === 'user' &&
      members.some((m) => m.userId === person.id && m.defaultPoolParticipant !== false) });
  };
  members.forEach((m) => register({ kind: 'user', id: m.userId }));
  db.externalMembers.filter((p) => p.projectId === project.id && !p.linkedUserId && !p.archivedAt)
    .forEach((p) => register({ kind: 'external', id: p.id }));
  txs.forEach((tx) => [financePayer(tx), ...financeEntries(tx)].forEach(register));
  state.rules.filter((row) => row.source === 'explicit').forEach(({ person }) => register(person));
  state.conflicts.forEach((conflict) => register({ kind: 'user', id: conflict.targetUserId }));
  const directory = [...people.values()];
  return { state, txs, directory, view: projectRules(state, directory) };
}

function summarize(db: Db, project: DbProject, txs: DbTransaction[], rules: ReturnType<typeof projectRules>['rules']) {
  const tickets = ticketIncome(project);
  return { ...tickets, ...computeFinanceSummary(tickets.ticketIncomeCents, txs.map((tx) => ledgerEntry(db, tx)), rules) };
}

function revisionError(expected: unknown, view: ReturnType<typeof projectRules>) {
  if (typeof expected !== 'number' || !Number.isSafeInteger(expected) || expected < 0) return badRequest('请提供有效的分账规则版本');
  if (expected !== view.revision) return json({
    error: { code: 'rule_revision_conflict', message: '分账规则已被他人更新，请刷新最新配置后再保存' }, current: view,
  }, 409);
  return null;
}

function flags(ctx: Ctx) {
  const { project, membership } = requireProject(ctx);
  const perms = myPermissions(ctx.db, project, membership);
  const strict = perms.has('finance:manage');
  const manage = strict || (!ctx.authorization.startsWith('Bearer anonk_') && perms.has('project:manage'));
  return { project, strict, manage, add: manage || perms.has('finance:add') };
}

export const financeRoutes: Route[] = [
  def('GET', '/api/projects/:pid/finance', async (ctx) => {
    const { db } = ctx;
    const { project, strict, manage } = flags(ctx);
    const transactions = db.transactions.filter((t) => t.projectId === project.id && (manage || t.createdBy === db.currentUserId))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
    let summary = null;
    if (strict) {
      const { txs, view } = ruleContext(db, project);
      summary = { ...summarize(db, project, txs, view.rules), conflictCount: view.conflicts.length, inactiveActiveCount: view.inactiveActiveCount };
    } else if (manage) {
      const tickets = ticketIncome(project);
      summary = { ...tickets, ...operatingTotals(tickets.ticketIncomeCents, transactions.map((tx) => ledgerEntry(db, tx))) };
    }
    return json({ transactions: transactions.map((t) => txJson(db, t, !ctx.authorization.startsWith('Bearer anonk_') && (strict || t.createdBy === db.currentUserId))), summary });
  }),

  def('GET', '/api/projects/:pid/finance/rules', async (ctx) => {
    const { project, strict } = flags(ctx);
    return strict ? json(ruleContext(ctx.db, project).view) : err(403, 'forbidden', '没有财务管理权限');
  }),

  def('PUT', '/api/projects/:pid/finance/rules', async (ctx) => {
    const { db } = ctx;
    const { project, strict } = flags(ctx);
    if (!strict) return err(403, 'forbidden', '没有财务管理权限');
    const { state, view, directory, txs } = ruleContext(db, project);
    const body = bodyObj(ctx);
    const error = revisionError(body.expectedRevision, view);
    if (error) return error;
    const now = nowIso();
    let next = applyRuleDraft(state, directory, body.rules, now);
    if (body.resolveConflicts !== undefined) {
      if (!Array.isArray(body.resolveConflicts)) return badRequest('冲突处理须为数组');
      for (const item of body.resolveConflicts) {
        const resolved = resolveRuleConflict(next, item?.conflictId, item?.resolution, now);
        if (!resolved) return notFound('规则冲突不存在');
        next = resolved;
      }
    }
    next = { ...next, revision: state.revision + 1 };
    const projected = projectRules(next, directory);
    summarize(db, project, txs, projected.rules);
    db.financeRules[project.id] = next;
    return json(projected);
  }),

  def('POST', '/api/projects/:pid/finance/preview', async (ctx) => {
    const { db } = ctx;
    const { project, strict } = flags(ctx);
    if (!strict) return err(403, 'forbidden', '没有财务管理权限');
    const { state, view, directory, txs } = ruleContext(db, project);
    const draft = applyRuleDraft(state, directory, bodyObj(ctx).rules, nowIso());
    const calculate = (projection: typeof view) => ({
      ...summarize(db, project, txs, projection.rules),
      conflictCount: projection.conflicts.length, inactiveActiveCount: projection.inactiveActiveCount,
    });
    const current = calculate(view);
    const preview = calculate(projectRules(draft, directory));
    const before = new Map(current.perPerson.map((p) => [p.personKey, p.netCents]));
    return json({ current, preview, diffs: preview.perPerson.flatMap((p) => {
      const currentNetCents = before.get(p.personKey) ?? 0;
      return currentNetCents === p.netCents ? [] : [{ personKey: p.personKey, currentNetCents, previewNetCents: p.netCents }];
    }) });
  }),

  def('POST', '/api/projects/:pid/finance/rules/conflicts/:conflictId/resolve', async (ctx) => {
    const { db } = ctx;
    const { project, strict } = flags(ctx);
    if (!strict) return err(403, 'forbidden', '没有财务管理权限');
    const { state, view, directory, txs } = ruleContext(db, project);
    const body = bodyObj(ctx);
    const error = revisionError(body.expectedRevision, view);
    if (error) return error;
    if (body.resolution !== 'keep_user' && body.resolution !== 'use_external') return badRequest('请选择账号或档案规则');
    const resolved = resolveRuleConflict(state, ctx.params.conflictId, body.resolution, nowIso());
    if (!resolved) return notFound('规则冲突不存在');
    const next = { ...resolved, revision: state.revision + 1 };
    const projected = projectRules(next, directory);
    summarize(db, project, txs, projected.rules);
    db.financeRules[project.id] = next;
    return json(projected);
  }),

  def('POST', '/api/projects/:pid/finance', async (ctx) => {
    const { db } = ctx;
    if (!flags(ctx).add) return err(403, 'forbidden', '没有权限');
    const fd = form(ctx);
    const body = ctx.body instanceof FormData ? Object.fromEntries(fd.entries()) : bodyObj(ctx);
    const type = body.type;
    if (type !== 'income' && type !== 'expense') return badRequest('收支类型无效');
    const tx: DbTransaction = {
      id: uid(), projectId: ctx.params.pid, type, amountCents: parseAmount(body.amount),
      note: String(body.note ?? ''), payerUserId: '', splitAmong: [], createdBy: currentUser(db).id,
      createdAt: nowIso(), attachments: [],
    };
    changePayer(ctx, tx, body);
    changeAllocation(ctx, tx, body, null);
    try {
      for (const file of formFiles(fd)) {
        const id = await storeUpload(db, file);
        tx.attachments.push(id);
        Object.assign(db.files[id], { purpose: 'finance_attachment', projectId: tx.projectId, ownerEntityId: tx.id });
      }
    } catch (error) {
      await deleteDemoFiles(db, tx.attachments);
      throw error;
    }
    db.transactions.push(tx);
    return json({ transaction: txJson(db, tx, !ctx.authorization.startsWith('Bearer anonk_')) }, 201);
  }),

  // /ticket 与 /export 必须先于 /:txId 注册
  def('PATCH', '/api/projects/:pid/finance/ticket', async (ctx) => {
    const { project, manage } = flags(ctx);
    if (!manage) return err(403, 'forbidden', '没有权限');
    const b = bodyObj(ctx);
    if (b.ticketTypes !== undefined) {
      if (!Array.isArray(b.ticketTypes) || b.ticketTypes.length > 20) return badRequest('票种数量无效（0-20 个）');
      const parsed = b.ticketTypes.map((t: { name?: unknown; price?: unknown; count?: unknown }) => {
        const name = String(t?.name ?? '').trim();
        if (!name || name.length > 20) throw badRequest('票种名称无效');
        const price = Number(t?.price);
        if (!Number.isFinite(price) || price < 0 || price * 100 > MAX_ITEM_CENTS || Math.abs(price * 100 - Math.round(price * 100)) > 1e-6) {
          throw badRequest('票种价格无效');
        }
        const count = Number(t?.count);
        if (!Number.isInteger(count) || count < 0 || count > MAX_TICKET_COUNT) throw badRequest('票种数量无效');
        return { name, priceCents: Math.round(price * 100), count };
      });
      const tickets = ticketIncome({ ticketTypes: parsed });
      Object.assign(project, tickets);
      return json({ ticketTypes: parsed, ticketIncomeCents: tickets.ticketIncomeCents });
    }
    const price = Number(b.ticketPrice);
    const count = Number(b.ticketCount);
    if (!Number.isFinite(price) || price < 0 || price * 100 > MAX_ITEM_CENTS ||
        Math.abs(price * 100 - Math.round(price * 100)) > 1e-6) return badRequest('门票价格无效');
    if (!Number.isInteger(count) || count < 0 || count > MAX_TICKET_COUNT) return badRequest('售票数量无效');
    const tickets = ticketIncome({ ...project, ticketPriceCents: Math.round(price * 100), ticketCount: count });
    project.ticketPriceCents = tickets.ticketPriceCents;
    project.ticketCount = count;
    return json({ ticketPriceCents: tickets.ticketPriceCents, ticketCount: count });
  }),

  def('GET', '/api/projects/:pid/finance/export', async (ctx) => {
    const { db, query } = ctx;
    const { project, manage, strict } = flags(ctx);
    const scope = query.get('scope') ?? 'transactions';
    if (scope !== 'transactions' && scope !== 'settlement') return badRequest('导出范围无效');
    const filtered = ['userId', 'personKind', 'personId'].some((key) => query.has(key));
    if (!manage || ((filtered || scope === 'settlement') && !strict)) return err(403, 'forbidden', '没有权限');
    const context = filtered || scope === 'settlement' ? ruleContext(db, project) : null;
    const ref = filtered ? parseRef({ kind: query.get('personKind') ?? 'user', id: query.get('personId') ?? query.get('userId') }) : null;
    const key = ref ? keyOf(resolveFinancePerson(db, project.id, ref)) : undefined;
    const person = key ? context?.view.rules.find((p) => p.personKey === key) : undefined;
    if (key && !person) return badRequest('人员不属于本活动');
    const all = db.transactions.filter((tx) => tx.projectId === project.id)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
    const csv = scope === 'settlement' ? settlementCsv(summarize(db, project, all, context!.view.rules), key) :
      transactionsCsv(all.map((tx) => ({
        entry: ledgerEntry(db, tx), date: tx.createdAt, payer: viewPerson(db, project.id, financePayer(tx)).name,
        people: financeEntries(tx).map((ref) => viewPerson(db, project.id, ref).name),
        note: tx.note, creator: nameOf(db, tx.createdBy),
      })), person && { key: person.personKey, participates: person.participates });
    return new Response(csv, { headers: { 'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="finance-${scope}-${ref?.id ?? project.id}.csv"` } });
  }),

  def('PATCH', '/api/projects/:pid/finance/:txId', async (ctx) => {
    const { db } = ctx;
    const { manage: canManage, add, strict } = flags(ctx);
    if (!add) return err(403, 'forbidden', '没有权限');
    const tx = findTx(ctx);
    if (!canManage && tx.createdBy !== db.currentUserId) return err(403, 'forbidden', '没有权限');
    const b = bodyObj(ctx);
    // 校验通过后再写回，非法输入不改变原账目。
    const updated = { ...tx };
    if (b.type !== undefined) {
      if (b.type !== 'income' && b.type !== 'expense') return badRequest('type 必须是 income 或 expense');
      updated.type = b.type;
    }
    if (b.amount !== undefined) updated.amountCents = parseAmount(b.amount);
    if (b.note !== undefined) updated.note = String(b.note);
    changePayer(ctx, updated, b);
    changeAllocation(ctx, updated, b, financeAllocation(tx));
    Object.assign(tx, updated);
    return json({ transaction: txJson(db, tx, !ctx.authorization.startsWith('Bearer anonk_') && (strict || tx.createdBy === db.currentUserId)) });
  }),

  def('DELETE', '/api/projects/:pid/finance/:txId', async (ctx) => {
    const { db } = ctx;
    const { manage, add } = flags(ctx);
    const tx = findTx(ctx);
    if (!add || (!manage && tx.createdBy !== db.currentUserId)) return err(403, 'forbidden', '没有权限');
    await deleteDemoFiles(db, tx.attachments);
    db.transactions.splice(db.transactions.indexOf(tx), 1);
    return json({ ok: true });
  }),
];
