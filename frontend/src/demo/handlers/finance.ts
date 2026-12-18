import { badRequest, bodyObj, currentUser, deleteDemoFiles, err, form, formFiles, json, myPermissions, nameOf, notFound, nowIso, requireProject, storeUpload, uid } from '../helpers';
import { formatCents } from '../../lib/financeMoney';
import { assertAssignable, financeEntries, financePayer, keyOf, parseRef, resolveFinancePerson, viewPerson } from '../people';
import type { PersonRef } from '../../types';
import { buildFinanceSummary } from '../aggregate';
import { def, type Route } from '../router';
import type { Ctx, Db, DbTransaction } from '../types';

function txJson(db: Db, t: DbTransaction, showFiles: boolean) {
  const people = financeEntries(t);
  const payer = viewPerson(db, t.projectId, financePayer(t));
  return {
    id: t.id, schemaVersion: 2,
    type: t.type,
    amountCents: t.amountCents,
    note: t.note,
    payer, payerUserId: t.payerUserId || null,
    allocation: t.type === 'expense' ? { mode: people.length ? 'equal' : 'pool', entries: people.map((person) => ({
      person: { ...viewPerson(db, t.projectId, person), ...person },
    })) } : null,
    splitAmong: people.every((p) => p.kind === 'user') ? people.map((p) => ({ userId: p.id, name: nameOf(db, p.id) })) : null,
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

function changeAllocation(ctx: Ctx, tx: DbTransaction, body: Record<string, unknown>) {
  if (body.allocation !== undefined && body.splitAmong !== undefined) throw badRequest('请只提交一种分摊格式');
  if (body.splitAmong !== undefined && financeEntries(tx).some((p) => p.kind === 'external')) {
    throw err(409, 'legacy_allocation_incompatible', '该账目已使用新版分摊配置，请使用新版界面编辑');
  }
  if (tx.type === 'income') {
    if (body.allocation !== undefined) throw badRequest('收入不能设置分摊');
    tx.allocation = undefined;
    tx.splitAmong = [];
    return;
  }
  let refs: PersonRef[];
  if (body.allocation !== undefined) {
    const a = (typeof body.allocation === 'string' ? parseJson(body.allocation) : body.allocation) as DbTransaction['allocation'];
    if (!a || !Array.isArray(a.entries) || (a.mode === 'pool' ? a.entries.length !== 0 : a.mode !== 'equal' || !a.entries.length)) throw badRequest('分摊配置无效');
    refs = a.entries.map((e) => parseRef(e?.person));
  } else if (body.splitAmong !== undefined) {
    const ids = Array.isArray(body.splitAmong) ? [...new Set(body.splitAmong)] : parseSplitAmong(String(body.splitAmong ?? ''));
    refs = ids.map((id) => parseRef({ kind: 'user', id }));
  } else return;
  if (new Set(refs.map(keyOf)).size !== refs.length) throw err(400, 'duplicate_split_person', '分摊人员重复');
  refs.forEach((p) => assertAssignable(ctx, p));
  tx.allocation = { mode: refs.length ? 'equal' : 'pool', entries: refs.map((person) => ({ person })) };
  tx.splitAmong = refs.every((p) => p.kind === 'user') ? refs.map((p) => p.id) : [];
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
    const { perPerson, perUser, settlement, unallocatedCents, ...base } = buildFinanceSummary(db, project);
    return json({ transactions: transactions.map((t) => txJson(db, t, !ctx.authorization.startsWith('Bearer anonk_') && (strict || t.createdBy === db.currentUserId))),
      summary: strict ? { ...base, perPerson, perUser, settlement, unallocatedCents } : manage ? base : null });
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
    changeAllocation(ctx, tx, body);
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
    return json({ transaction: txJson(db, tx, true) }, 201);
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
        if (!Number.isFinite(price) || price < 0 || Math.abs(price * 100 - Math.round(price * 100)) > 1e-6) {
          throw badRequest('票种价格无效');
        }
        const count = Number(t?.count);
        if (!Number.isInteger(count) || count < 0) throw badRequest('票种数量无效');
        return { name, priceCents: Math.round(price * 100), count };
      });
      project.ticketTypes = parsed;
      project.ticketPriceCents = 0;
      project.ticketCount = 0;
      const ticketIncomeCents = parsed.reduce((s, t) => s + t.priceCents * t.count, 0);
      return json({ ticketTypes: parsed, ticketIncomeCents });
    }
    return badRequest('ticketTypes 必填');
  }),

  // R6 CSV 导出：BOM + CRLF + UTC 时间戳（与后端 routes/finance.ts export 一致）
  def('GET', '/api/projects/:pid/finance/export', async (ctx) => {
    const { db, query, params } = ctx;
    const { manage, strict } = flags(ctx);
    if (!manage || (!strict && ['userId', 'personKind', 'personId'].some((key) => query.has(key)))) return err(403, 'forbidden', '没有权限');
    const ref = parseRef({ kind: query.get('personKind') ?? 'user', id: query.get('personId') ?? query.get('userId') ?? db.currentUserId });
    const target = keyOf(resolveFinancePerson(db, params.pid, ref));
    const poolParticipant = ref.kind === 'user' && db.memberships.some((m) => m.projectId === params.pid && m.userId === ref.id && m.defaultPoolParticipant !== false);
    const all = db.transactions.filter((t) => t.projectId === params.pid).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    const related = strict ? all.filter((t) => {
      const entries = financeEntries(t);
      return poolParticipant && !entries.length ||
        [financePayer(t), ...entries].some((p) => keyOf(resolveFinancePerson(db, params.pid, p)) === target);
    }) : all;
    const text = (v: string) => /^[=+\-@\t\r]/.test(v) ? "'" + v : v;
    const esc = (v: string) => /[",\n\r]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v;
    const rows = related.map((t) =>
      [
        t.createdAt.slice(0, 19).replace('T', ' '),
        t.type === 'income' ? '收入' : '支出',
        formatCents(t.amountCents), text(viewPerson(db, t.projectId, financePayer(t)).name),
        text(financeEntries(t).map((r) => viewPerson(db, t.projectId, r).name).join('、') || '公款池'),
        text(t.note), text(nameOf(db, t.createdBy)),
      ]
        .map(esc)
        .join(','),
    );
    const csv = '\uFEFF' + ['日期,类型,金额(元),付款人,参与平摊,备注,添加人', ...rows].join('\r\n') + '\r\n';
    return new Response(csv, {
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="finance-${ref.id}.csv"`,
      },
    });
  }),

  def('PATCH', '/api/projects/:pid/finance/:txId', async (ctx) => {
    const { db } = ctx;
    const { project, membership } = requireProject(ctx);
    const perms = myPermissions(db, project, membership);
    const canManage = perms.has('project:manage') || perms.has('finance:manage');
    if (!canManage && !perms.has('finance:add')) return err(403, 'forbidden', '没有权限');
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
    changeAllocation(ctx, updated, b);
    Object.assign(tx, updated);
    return json({ transaction: txJson(db, tx, perms.has('finance:manage') || tx.createdBy === db.currentUserId) });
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
