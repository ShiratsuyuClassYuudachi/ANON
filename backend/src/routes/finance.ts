import { unlink } from 'node:fs/promises';
import { Router, type Request } from 'express';
import { Types } from 'mongoose';
import { authRequired } from '../middleware/auth';
import { loadMembership, requirePermission } from '../middleware/projectAccess';
import { upload } from '../middleware/upload';
import { File } from '../models/File';
import { Transaction, type TransactionAllocation, type TransactionDoc } from '../models/Transaction';
import { ACTIVE_USER_FILTER, User } from '../models/User';
import { logActivity } from '../services/activity';
import { buildSummary, formatCents, ticketIncome } from '../services/finance';
import {
  assertNewAllocation, createFinanceEntry, legacySplit, MAX_FINANCE_CENTS, parseFinanceAmount as parseAmount,
  payerFields, validateNormalizedTransaction,
} from '../services/financeEntries';
import { removeFinanceFiles, saveFinanceFiles } from '../services/financeFiles';
import { assertAssignablePerson, loadFinancePeople, parsePersonRef, personKey, transactionAllocation, transactionPayer } from '../services/personRefs';
import { ah } from '../utils/async';
import { AppError } from '../utils/errors';

export const financeRouter = Router({ mergeParams: true });
financeRouter.use(authRequired, loadMembership);

function canManageFinance(req: Request) {
  return req.myPermissions!.has('finance:manage') || (!req.apiKey && req.myPermissions!.has('project:manage'));
}

function canAddFinance(req: Request) {
  return canManageFinance(req) || req.myPermissions!.has('finance:add');
}

function jsonValue(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    throw new AppError(400, 'bad_request', '人员或分摊格式无效');
  }
}

function parsePayer(body: Record<string, unknown>) {
  const modern = body.payer !== undefined ? parsePersonRef(jsonValue(body.payer)) : undefined;
  const legacy = body.payerUserId !== undefined ? parsePersonRef({ kind: 'user', id: body.payerUserId }) : undefined;
  if (modern && legacy && personKey(modern) !== personKey(legacy)) throw new AppError(400, 'bad_request', '付款人字段不一致');
  return modern ?? legacy;
}

function parseAllocation(body: Record<string, unknown>): TransactionAllocation | undefined {
  if (body.allocation !== undefined) {
    if (body.splitAmong !== undefined) throw new AppError(400, 'bad_request', '请只提交一种分摊格式');
    const a = jsonValue(body.allocation) as { mode?: unknown; entries?: unknown };
    if (!a || (a.mode !== 'pool' && a.mode !== 'equal') || !Array.isArray(a.entries) ||
        (a.mode === 'pool' ? a.entries.length !== 0 : !a.entries.length)) {
      throw new AppError(400, 'bad_request', '请选择有效的分摊方式和人员');
    }
    return { mode: a.mode, entries: a.entries.map((e) => ({ person: parsePersonRef(e?.person) })) };
  }
  if (body.splitAmong === undefined) return undefined;
  const value = body.splitAmong;
  const ids = typeof value === 'string' && !value.startsWith('[') ? value.split(',').filter(Boolean) : jsonValue(value);
  if (!Array.isArray(ids)) throw new AppError(400, 'bad_request', 'splitAmong 须为数组');
  const entries = [...new Set(ids)].map((id) => ({ person: parsePersonRef({ kind: 'user', id }) }));
  return { mode: entries.length ? 'equal' : 'pool', entries };
}

function parseType(v: unknown): 'income' | 'expense' {
  if (v !== 'income' && v !== 'expense') throw new AppError(400, 'bad_request', '收支类型无效');
  return v;
}

async function transactionsJson(req: Request, txs: TransactionDoc[], people: Awaited<ReturnType<typeof loadFinancePeople>>) {
  const [files, creators] = await Promise.all([
    File.find({ _id: { $in: txs.flatMap((t) => t.attachments) } }).lean(),
    User.find({ ...ACTIVE_USER_FILTER, _id: { $in: txs.map((t) => t.createdBy) } }).lean(),
  ]);
  const fileById = new Map(files.map((f) => [String(f._id), f]));
  const creatorNames = new Map(creators.map((u) => [String(u._id), u.name]));
  return txs.map((t) => {
    const payer = people.view(transactionPayer(t));
    const allocation = transactionAllocation(t);
    const personView = (p: Parameters<typeof people.view>[0]) => {
      const person = people.view(p);
      return { ...person, kind: p.kind, id: String(p.id) };
    };
    const compatible = allocation?.entries.every((e) => e.person.kind === 'user') ?? true;
    const showFiles = !req.apiKey && (req.myPermissions!.has('finance:manage') || String(t.createdBy) === req.userId);
    return {
      id: String(t._id), schemaVersion: 2, type: t.type, amountCents: t.amountCents, note: t.note,
      payer: { ...payer, userId: payer.kind === 'user' ? payer.id : null },
      payerUserId: t.payerUserId ? String(t.payerUserId) : null,
      allocation: allocation && { mode: allocation.mode, entries: allocation.entries.map(({ person }) => ({ person: personView(person) })) },
      splitAmong: compatible ? (allocation?.entries ?? []).map(({ person }) =>
        ({ userId: String(person.id), name: people.view(person).name })) : null,
      createdBy: String(t.createdBy), createdByName: creatorNames.get(String(t.createdBy)) ?? '未知',
      createdAt: (t as unknown as { createdAt: Date }).createdAt,
      attachments: showFiles ? t.attachments.flatMap((id) => {
        const file = fileById.get(String(id));
        return file && !file.pendingDeleteAt ? [{ id: String(id), filename: file.filename }] : [];
      }) : [],
    };
  });
}

financeRouter.get('/', ah(async (req, res) => {
  const project = req.project!;
  const canManage = canManageFinance(req);
  const transactions = await Transaction.find({ projectId: project._id, ...(canManage ? {} : { createdBy: req.userId }) })
    .sort({ createdAt: -1, _id: -1 });
  const people = await loadFinancePeople(project._id, transactions);
  let summary = null;
  if (canManage) {
    const { perPerson, perUser, settlement, unallocatedCents, ...base } = buildSummary(project, transactions, people.people, people.resolve);
    summary = req.myPermissions!.has('finance:manage') ? { ...base, perPerson, perUser, settlement, unallocatedCents } : base;
  }
  res.json({ transactions: await transactionsJson(req, transactions, people), summary });
}));

const requireAddFinance = ah(async (req, _res, next) => {
  if (!canAddFinance(req)) throw new AppError(403, 'forbidden', '没有权限');
  next();
});

financeRouter.post('/', requireAddFinance, upload.array('files', 10), ah(async (req, res) => {
  const files = (req.files as Express.Multer.File[]) ?? [];
  const projectId = req.project!._id;
  const id = new Types.ObjectId();
  try {
    const body = req.body ?? {};
    const payer = parsePayer(body);
    if (!payer) throw new AppError(400, 'bad_request', '付款人必填');
    const type = parseType(body.type);
    const amountCents = parseAmount(body.amount);
    const allocation = parseAllocation(body);
    if (type === 'income' && body.allocation !== undefined) throw new AppError(400, 'bad_request', '收入不能设置分摊');
    await assertAssignablePerson(projectId, payer);
    if (allocation && type === 'expense') await assertNewAllocation(projectId, allocation);
    const attachments = await saveFinanceFiles(files, projectId, req.user!._id, id);
    const tx = await createFinanceEntry({ id, projectId, userId: req.userId!, userName: req.user!.name,
      type, amountCents, note: String(body.note ?? ''), payer, allocation, attachments });
    const [transaction] = await transactionsJson(req, [tx], await loadFinancePeople(projectId, [tx]));
    res.status(201).json({ transaction });
  } catch (error) {
    if (!await Transaction.exists({ _id: id, projectId })) await removeFinanceFiles({ projectId, ownerEntityId: id });
    throw error;
  } finally {
    // 本地模式成功时保留存储引用，只清理失败的未持久化文件。
    const paths = files.map((f) => f.path);
    if (paths.length) {
      const kept = new Set(await File.find({ path: { $in: paths } }).distinct('path'));
      await Promise.all(paths.filter((p) => !kept.has(p)).map((p) => unlink(p).catch(() => {})));
    }
  }
}));

// 注意：/ticket 与 /export 必须注册在 /:txId 之前
financeRouter.patch(
  '/ticket',
  ...requirePermission('finance:manage'),
  ah(async (req, res) => {
    if (!canManageFinance(req)) throw new AppError(403, 'forbidden', '没有权限');
    const { ticketTypes, ticketPrice, ticketCount } = req.body ?? {};
    // 新格式：多票种；保存时清零旧字段，防止重复计收入
    if (ticketTypes !== undefined) {
      if (!Array.isArray(ticketTypes) || ticketTypes.length > 20) {
        throw new AppError(400, 'bad_request', '票种数量无效（0-20 个）');
      }
      const parsed = ticketTypes.map((t: unknown) => {
        const item = (t ?? {}) as { name?: unknown; price?: unknown; count?: unknown };
        const name = String(item.name ?? '').trim();
        if (!name || name.length > 20) throw new AppError(400, 'bad_request', '票种名称无效');
        const price = Number(item.price);
        if (!Number.isFinite(price) || price < 0 || price * 100 > MAX_FINANCE_CENTS || Math.abs(price * 100 - Math.round(price * 100)) > 1e-6) {
          throw new AppError(400, 'bad_request', '票种价格无效');
        }
        const count = Number(item.count);
        if (!Number.isInteger(count) || count < 0 || count > 10_000_000) throw new AppError(400, 'bad_request', '票种数量无效');
        return { name, priceCents: Math.round(price * 100), count };
      });
      req.project!.ticketTypes = parsed;
      req.project!.ticketPriceCents = 0;
      req.project!.ticketCount = 0;
      const { ticketIncomeCents } = ticketIncome(req.project!);
      await req.project!.save();
      res.json({ ticketTypes: parsed, ticketIncomeCents });
      return;
    }
    // 旧格式兼容：单一票价 × 数量
    const price = Number(ticketPrice);
    if (!Number.isFinite(price) || price < 0 || price * 100 > MAX_FINANCE_CENTS || Math.abs(price * 100 - Math.round(price * 100)) > 1e-6) {
      throw new AppError(400, 'bad_request', '门票价格无效');
    }
    const count = Number(ticketCount);
    if (!Number.isInteger(count) || count < 0 || count > 10_000_000) throw new AppError(400, 'bad_request', '售票数量无效');
    req.project!.ticketPriceCents = Math.round(price * 100);
    req.project!.ticketCount = count;
    ticketIncome(req.project!);
    await req.project!.save();
    res.json({ ticketPriceCents: req.project!.ticketPriceCents, ticketCount: count });
  }),
);


financeRouter.get('/export', ...requirePermission('finance:manage'), ah(async (req, res) => {
  if (!canManageFinance(req)) throw new AppError(403, 'forbidden', '没有权限');
  const projectId = req.project!._id;
  const filtered = req.query.userId !== undefined || req.query.personId !== undefined || req.query.personKind !== undefined;
  if (filtered && !req.myPermissions!.has('finance:manage')) throw new AppError(403, 'forbidden', '没有权限导出按人账目');
  const all = await Transaction.find({ projectId }).sort({ createdAt: 1, _id: 1 });
  const directory = await loadFinancePeople(projectId, all);
  const ref = parsePersonRef({ kind: req.query.personKind ?? 'user', id: req.query.personId ?? req.query.userId ?? req.userId });
  const key = personKey(directory.resolve(ref));
  const person = directory.people.find((p) => p.personKey === key);
  const activeExternal = directory.profiles.some((p) => p._id.equals(ref.id) && !p.archivedAt && !p.linkedUserId);
  const byPerson = filtered || req.myPermissions!.has('finance:manage');
  if (byPerson && !person && !activeExternal) throw new AppError(400, 'bad_request', '人员不属于本活动');
  const related = byPerson ? all.filter((tx) => {
    const allocation = transactionAllocation(tx);
    return personKey(directory.resolve(transactionPayer(tx))) === key ||
      (person?.participates && (allocation === null || allocation.mode === 'pool')) ||
      allocation?.entries.some((e) => personKey(directory.resolve(e.person)) === key);
  }) : all;
  const creators = await User.find({ ...ACTIVE_USER_FILTER, _id: { $in: related.map((t) => t.createdBy) } }).lean();
  const creatorNames = new Map(creators.map((u) => [String(u._id), u.name]));
  const esc = (value: string) => /[",\n\r]/.test(value) ? '"' + value.replace(/"/g, '""') + '"' : value;
  const text = (value: string) => /^[=+\-@\t\r]/.test(value) ? "'" + value : value;
  const rows = related.map((tx) => {
    const allocation = transactionAllocation(tx);
    return [
      (tx as unknown as { createdAt: Date }).createdAt.toISOString().slice(0, 19).replace('T', ' '),
      tx.type === 'income' ? '收入' : '支出', formatCents(tx.amountCents),
      text(directory.view(transactionPayer(tx)).name),
      allocation?.mode === 'equal' ? text(allocation.entries.map((e) => directory.view(e.person).name).join('、')) : '公款池',
      text(tx.note), text(creatorNames.get(String(tx.createdBy)) ?? '未知'),
    ].map(esc).join(',');
  });
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="finance-${byPerson ? ref.id : projectId}.csv"`);
  res.send('\uFEFF' + ['日期,类型,金额(元),付款人,参与平摊,备注,添加人', ...rows].join('\r\n') + '\r\n');
}));

async function editableTransaction(req: Request) {
  if (!canAddFinance(req)) throw new AppError(403, 'forbidden', '没有权限');
  const tx = await Transaction.findOne({ _id: req.params.txId, projectId: req.project!._id });
  if (!tx) throw new AppError(404, 'not_found', '账目不存在');
  if (!canManageFinance(req) && String(tx.createdBy) !== req.userId) throw new AppError(403, 'forbidden', '没有权限');
  return tx;
}

financeRouter.patch('/:txId', ah(async (req, res) => {
  const tx = await editableTransaction(req);
  const body = req.body ?? {};
  const original = transactionAllocation(tx);
  if (body.splitAmong !== undefined && original?.entries.some((e) => e.person.kind !== 'user')) {
    throw new AppError(409, 'legacy_allocation_incompatible', '该账目已使用新版分摊配置，请使用新版界面编辑');
  }
  const allocation = parseAllocation(body);
  if (body.type !== undefined) tx.type = parseType(body.type);
  if (body.amount !== undefined) tx.amountCents = parseAmount(body.amount);
  if (body.note !== undefined) tx.note = String(body.note);
  const payer = parsePayer(body);
  if (payer) {
    if (personKey(payer) !== personKey(transactionPayer(tx))) await assertAssignablePerson(tx.projectId, payer);
    tx.set(payerFields(payer));
  }
  if (tx.type === 'income') {
    if (body.allocation !== undefined) throw new AppError(400, 'bad_request', '收入不能设置分摊');
    tx.allocation = undefined;
    tx.splitAmong = [];
  } else {
    if (allocation) await assertNewAllocation(tx.projectId, allocation);
    tx.allocation = allocation ?? original ?? { mode: 'pool', entries: [] };
    tx.splitAmong = legacySplit(tx.allocation);
  }
  validateNormalizedTransaction(tx);
  await tx.save();
  logActivity({ projectId: tx.projectId, actorId: req.userId!, type: 'finance:update',
    message: `${req.user!.name}修改了一笔财务记录`, sourceType: 'finance', sourceId: tx._id, permissionGate: 'finance:manage' });
  const [transaction] = await transactionsJson(req, [tx], await loadFinancePeople(tx.projectId, [tx]));
  res.json({ transaction });
}));

financeRouter.delete('/:txId', ah(async (req, res) => {
  const tx = await editableTransaction(req);
  await File.updateMany({ projectId: tx.projectId, _id: { $in: tx.attachments } },
    { $set: { purpose: 'finance_attachment', ownerEntityId: tx._id } });
  await Transaction.deleteOne({ _id: tx._id });
  await removeFinanceFiles({ projectId: tx.projectId, ownerEntityId: tx._id });
  logActivity({ projectId: tx.projectId, actorId: req.userId!, type: 'finance:delete',
    message: `${req.user!.name}删除了一笔财务记录`, sourceType: 'finance', permissionGate: 'finance:manage' });
  res.json({ ok: true });
}));
