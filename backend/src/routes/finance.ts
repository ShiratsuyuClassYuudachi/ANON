import { unlink } from 'node:fs/promises';
import { Router, type Request } from 'express';
import { Error as MongooseError, Types } from 'mongoose';
import { authRequired, rejectApiKey } from '../middleware/auth';
import { loadMembership, requirePermission } from '../middleware/projectAccess';
import { upload } from '../middleware/upload';
import { File } from '../models/File';
import { FinanceSnapshot } from '../models/FinanceSnapshot';
import { FinanceTransfer, type ITransferParty } from '../models/FinanceTransfer';
import { Transaction, type PersonRef, type TransactionAllocation, type TransactionDoc } from '../models/Transaction';
import { TransactionAudit } from '../models/TransactionAudit';
import { ACTIVE_USER_FILTER, User } from '../models/User';
import { logActivity } from '../services/activity';
import { buildSummary, ledgerEntry, ticketIncome } from '../services/finance';
import {
  buildSnapshotPrecheck,
  computeSnapshotDirtyState,
  createFinanceSnapshot,
  diffSnapshots,
  serializeSnapshotsMeta,
} from '../services/financeSnapshots';
import {
  buildPersonalStatement,
  normalizePersonKey,
  personalStatementCsv,
  personalStatementText,
} from '../services/financeStatement';
import {
  computeTransferReconciliation,
  parseTransferParty,
  partyKey,
  saveTransferFiles,
  serializeTransfers,
} from '../services/financeTransfers';
import {
  captureTransactionSnapshot,
  countTransactionAudits,
  diffTransactionSnapshots,
  findSimilarTransactions,
  listTransactionAudits,
  recordTransactionAudit,
} from '../services/financeAudits';
import { MAX_TICKET_COUNT, operatingTotals, validMode } from '../services/financeKernel';
import { settlementCsv, transactionsCsv } from '../services/financeCsv';
import { applyRuleDraft, projectRules, resolveRuleConflict, RuleInputError, type RuleState } from '../services/financeRuleLogic';
import { loadRuleState, saveRuleState } from '../services/financeRules';
import {
  assertNewAllocation, createFinanceEntry, legacySplit, MAX_FINANCE_CENTS, parseFinanceAmount as parseAmount,
  payerFields, validateAllocation, validateNormalizedTransaction,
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
    if (!a || !validMode(a.mode) || !Array.isArray(a.entries) ||
        (a.mode === 'pool' ? a.entries.length !== 0 : !a.entries.length)) {
      throw new AppError(400, 'bad_request', '请选择有效的分摊方式和人员');
    }
    const mode = a.mode;
    return { mode, entries: a.entries.map((e) => ({
      person: parsePersonRef(e?.person),
      ...(mode === 'weighted' ? { weightUnits: e?.weightUnits } : {}),
      ...(mode === 'amount' ? { amountCents: e?.amountCents } : {}),
    })) };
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
  const [files, creators, auditCounts] = await Promise.all([
    File.find({ _id: { $in: txs.flatMap((t) => t.attachments) } }).lean(),
    User.find({ ...ACTIVE_USER_FILTER, _id: { $in: txs.map((t) => t.createdBy) } }).lean(),
    txs.length ? countTransactionAudits(req.project!._id, txs.map((t) => t._id)) : Promise.resolve(new Map<string, number>()),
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
    const compatible = !allocation || allocation.mode === 'pool' ||
      (allocation.mode === 'equal' && allocation.entries.every((e) => e.person.kind === 'user'));
    const showFiles = !req.apiKey && (req.myPermissions!.has('finance:manage') || String(t.createdBy) === req.userId);
    return {
      id: String(t._id), schemaVersion: 2, type: t.type, amountCents: t.amountCents, note: t.note,
      version: typeof t.__v === 'number' ? t.__v : 0,
      auditCount: auditCounts.get(String(t._id)) ?? 0,
      attachmentDeferred: Boolean(t.attachmentDeferred),
      payer: { ...payer, userId: payer.kind === 'user' ? payer.id : null },
      payerUserId: t.payerUserId ? String(t.payerUserId) : null,
      allocation: allocation && { mode: allocation.mode, entries: allocation.entries.map(({ person, weightUnits, amountCents }) => ({
        person: personView(person), weightUnits, amountCents,
      })) },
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

function strictFinance(req: Request) {
  return req.myPermissions!.has('finance:manage');
}

const requireStrictFinance = ah(async (req, _res, next) => {
  if (!strictFinance(req)) throw new AppError(403, 'forbidden', '没有财务管理权限');
  next();
});

async function financeContext(projectId: Types.ObjectId, transactions: TransactionDoc[]) {
  const state = await loadRuleState(projectId);
  const refs = [
    ...state.rules.filter((rule) => rule.source === 'explicit').map((rule) => rule.person),
    ...state.conflicts.map((conflict) => ({ kind: 'user' as const, id: conflict.targetUserId })),
  ].map((person) => ({ kind: person.kind, id: new Types.ObjectId(person.id) }));
  const directory = await loadFinancePeople(projectId, transactions, refs);
  return { state, directory, view: projectRules(state, directory.people) };
}

financeRouter.get('/', ah(async (req, res) => {
  const project = req.project!;
  const canManage = canManageFinance(req);
  const transactions = await Transaction.find({ projectId: project._id, ...(canManage ? {} : { createdBy: req.userId }) })
    .sort({ createdAt: -1, _id: -1 });
  if (strictFinance(req)) {
    const { view, directory } = await financeContext(project._id, transactions);
    res.json({ transactions: await transactionsJson(req, transactions, directory),
      summary: { ...buildSummary(project, transactions, view.rules, directory.resolve), conflictCount: view.conflicts.length,
        inactiveActiveCount: view.inactiveActiveCount } });
    return;
  }
  const directory = await loadFinancePeople(project._id, transactions);
  const tickets = canManage ? ticketIncome(project) : null;
  const summary = tickets ? { ...tickets,
    ...operatingTotals(tickets.ticketIncomeCents, transactions.map((tx) => ledgerEntry(tx, directory.resolve))) } : null;
  res.json({ transactions: await transactionsJson(req, transactions, directory), summary });
}));

async function ruleContext(req: Request) {
  const transactions = await Transaction.find({ projectId: req.project!._id });
  return { transactions, ...await financeContext(req.project!._id, transactions) };
}

function revisionValid(expected: unknown, state: RuleState) {
  if (typeof expected !== 'number' || !Number.isSafeInteger(expected) || expected < 0) {
    throw new AppError(400, 'bad_request', '请提供有效的分账规则版本');
  }
  return expected === state.revision;
}

function ruleInput<T>(apply: () => T) {
  try {
    return apply();
  } catch (error) {
    if (error instanceof RuleInputError) throw new AppError(400, 'bad_request', error.message);
    throw error;
  }
}

async function ruleConflict(req: Request, res: import('express').Response) {
  const { view } = await ruleContext(req);
  res.status(409).json({
    error: { code: 'rule_revision_conflict', message: '分账规则已被他人更新，请刷新最新配置后再保存' },
    current: view,
  });
}

financeRouter.get('/rules', requireStrictFinance, ah(async (req, res) => {
  res.json((await ruleContext(req)).view);
}));

financeRouter.put('/rules', requireStrictFinance, ah(async (req, res) => {
  const { state, directory, transactions } = await ruleContext(req);
  if (!revisionValid(req.body?.expectedRevision, state)) return ruleConflict(req, res);
  const now = new Date().toISOString();
  let updated = ruleInput(() => applyRuleDraft(state, directory.people, req.body?.rules, now));
  if (req.body.resolveConflicts !== undefined) {
    if (!Array.isArray(req.body.resolveConflicts)) throw new AppError(400, 'bad_request', '冲突处理须为数组');
    for (const resolution of req.body.resolveConflicts) {
      const resolved = ruleInput(() => resolveRuleConflict(updated, resolution?.conflictId, resolution?.resolution, now));
      if (!resolved) throw new AppError(404, 'not_found', '规则冲突不存在');
      updated = resolved;
    }
  }
  const view = projectRules(updated, directory.people);
  buildSummary(req.project!, transactions, view.rules, directory.resolve);
  if (!await saveRuleState(req.project!._id, updated, req.user!._id)) return ruleConflict(req, res);
  res.json({ ...view, revision: state.revision + 1 });
}));

financeRouter.post('/preview', requireStrictFinance, ah(async (req, res) => {
  const { state, view, directory, transactions } = await ruleContext(req);
  const draft = ruleInput(() => applyRuleDraft(state, directory.people, req.body?.rules, new Date().toISOString()));
  const summarize = (projection: typeof view) => ({
    ...buildSummary(req.project!, transactions, projection.rules, directory.resolve),
    conflictCount: projection.conflicts.length, inactiveActiveCount: projection.inactiveActiveCount,
  });
  const current = summarize(view);
  const preview = summarize(projectRules(draft, directory.people));
  const before = new Map(current.perPerson.map((p) => [p.personKey, p.netCents]));
  res.json({ current, preview, diffs: preview.perPerson.flatMap((p) => {
    const currentNetCents = before.get(p.personKey) ?? 0;
    return currentNetCents === p.netCents ? [] : [{ personKey: p.personKey, currentNetCents, previewNetCents: p.netCents }];
  }) });
}));

financeRouter.post('/rules/conflicts/:conflictId/resolve', requireStrictFinance, ah(async (req, res) => {
  const { state, directory, transactions } = await ruleContext(req);
  if (!revisionValid(req.body?.expectedRevision, state)) return ruleConflict(req, res);
  const resolution = req.body?.resolution;
  if (resolution !== 'keep_user' && resolution !== 'use_external') throw new AppError(400, 'bad_request', '请选择账号或档案规则');
  const updated = resolveRuleConflict(state, req.params.conflictId, resolution, new Date().toISOString());
  if (!updated) throw new AppError(404, 'not_found', '规则冲突不存在');
  const view = projectRules(updated, directory.people);
  buildSummary(req.project!, transactions, view.rules, directory.resolve);
  if (!await saveRuleState(req.project!._id, updated, req.user!._id)) return ruleConflict(req, res);
  res.json({ ...view, revision: state.revision + 1 });
}));

const requireAddFinance = ah(async (req, _res, next) => {
  if (!canAddFinance(req)) throw new AppError(403, 'forbidden', '没有权限');
  next();
});

function parseBooleanFlag(value: unknown): boolean {
  return value === true || value === 'true' || value === '1';
}

financeRouter.post('/check-similar', requireAddFinance, ah(async (req, res) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const type = parseType(body.type);
  const amountCents = parseAmount(body.amount);
  const payer = parsePayer(body);
  if (!payer) throw new AppError(400, 'bad_request', '付款人必填');
  const similar = await findSimilarTransactions({
    projectId: req.project!._id,
    type,
    amountCents,
    payer,
    canManage: canManageFinance(req),
    userId: req.userId!,
    excludeTxId: typeof body.excludeTxId === 'string' ? body.excludeTxId : undefined,
  });
  res.json({ similar });
}));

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
    if (allocation && type === 'expense') {
      validateAllocation(allocation, amountCents);
      await assertNewAllocation(projectId, allocation);
    }
    const attachments = await saveFinanceFiles(files, projectId, req.user!._id, id);
    const tx = await createFinanceEntry({
      id, projectId, userId: req.userId!, userName: req.user!.name,
      type, amountCents, note: String(body.note ?? ''), payer, allocation, attachments,
      attachmentDeferred: attachments.length === 0 && parseBooleanFlag(body.attachmentDeferred),
    });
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
        if (!Number.isInteger(count) || count < 0 || count > MAX_TICKET_COUNT) throw new AppError(400, 'bad_request', '票种数量无效');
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
    if (!Number.isInteger(count) || count < 0 || count > MAX_TICKET_COUNT) throw new AppError(400, 'bad_request', '售票数量无效');
    req.project!.ticketPriceCents = Math.round(price * 100);
    req.project!.ticketCount = count;
    ticketIncome(req.project!);
    await req.project!.save();
    res.json({ ticketPriceCents: req.project!.ticketPriceCents, ticketCount: count });
  }),
);


financeRouter.get('/export', ...requirePermission('finance:manage'), ah(async (req, res) => {
  if (!canManageFinance(req)) throw new AppError(403, 'forbidden', '没有权限');
  const project = req.project!;
  const scope = req.query.scope ?? 'transactions';
  if (scope !== 'transactions' && scope !== 'settlement') throw new AppError(400, 'bad_request', '导出范围无效');
  const filtered = [req.query.userId, req.query.personId, req.query.personKind].some((value) => value !== undefined);
  if ((filtered || scope === 'settlement') && !strictFinance(req)) throw new AppError(403, 'forbidden', '没有权限导出按人账目');
  const all = await Transaction.find({ projectId: project._id }).sort({ createdAt: 1, _id: 1 });
  const context = filtered || scope === 'settlement' ? await financeContext(project._id, all) : null;
  const directory = context?.directory ?? await loadFinancePeople(project._id, all);
  const ref = filtered ? parsePersonRef({ kind: req.query.personKind ?? 'user', id: req.query.personId ?? req.query.userId }) : null;
  const key = ref ? personKey(directory.resolve(ref)) : undefined;
  const person = key ? context?.view.rules.find((p) => p.personKey === key) : undefined;
  if (key && !person) throw new AppError(400, 'bad_request', '人员不属于本活动');
  let csv: string;
  if (scope === 'settlement') {
    csv = settlementCsv(buildSummary(project, all, context!.view.rules, directory.resolve), key);
  } else {
    const creators = await User.find({ ...ACTIVE_USER_FILTER, _id: { $in: all.map((t) => t.createdBy) } }).lean();
    const creatorNames = new Map(creators.map((u) => [String(u._id), u.name]));
    csv = transactionsCsv(all.map((tx) => ({
      entry: ledgerEntry(tx, directory.resolve), date: (tx as unknown as { createdAt: Date }).createdAt.toISOString(),
      payer: directory.view(transactionPayer(tx)).name,
      people: (transactionAllocation(tx)?.entries ?? []).map((e) => directory.view(e.person).name),
      note: tx.note, creator: creatorNames.get(String(tx.createdBy)) ?? '未知',
    })), person && { key: person.personKey, participates: person.participates });
  }
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="finance-${scope}-${ref?.id ?? project._id}.csv"`);
  res.send(csv);
}));

// --- F2: 结算快照与脱敏个人对账单（必须注册在 /:txId 之前） ---

financeRouter.get('/snapshots', ah(async (req, res) => {
  const project = req.project!;
  const allSnapshots = await FinanceSnapshot.find({ projectId: project._id }).sort({ version: -1 }).lean();

  if (strictFinance(req)) {
    const transactions = await Transaction.find({ projectId: project._id }).sort({ createdAt: -1, _id: -1 });
    const { view, directory } = await financeContext(project._id, transactions);
    const summary = buildSummary(project, transactions, view.rules, directory.resolve);
    const latest = allSnapshots[0] ?? null;
    const dirtyState = computeSnapshotDirtyState(
      transactions,
      view.revision,
      {
        ticketPriceCents: summary.ticketPriceCents,
        ticketCount: summary.ticketCount,
        ticketTypes: summary.ticketTypes,
        ticketIncomeCents: summary.ticketIncomeCents,
      },
      latest,
    );
    const precheck = buildSnapshotPrecheck(view, summary, transactions.length);
    const snapshots = await serializeSnapshotsMeta(allSnapshots);
    res.json({
      strict: true,
      snapshots,
      latestSnapshot: latest ? {
        id: String(latest._id),
        version: latest.version,
        title: latest.title,
        note: latest.note,
        ruleRevision: latest.ruleRevision,
        warnings: latest.warnings,
        summary: latest.summary,
        transactionCount: latest.transactionRefs.length,
        createdAt: latest.createdAt,
      } : null,
      dirtyState,
      precheck,
    });
    return;
  }

  // 非严格财务成员：严格白名单，仅返回本人出现在快照中的版本与本人净额，严禁泄露他人和公款汇总
  const myKey = 'u:' + req.userId!;
  const mySnapshots = allSnapshots.flatMap((s) => {
    const me = s.summary?.perPerson?.find((p) => p.personKey === myKey);
    if (!me) return [];
    return [{
      version: s.version,
      title: s.title,
      createdAt: s.createdAt,
      myNetCents: me.netCents,
    }];
  });
  res.json({ strict: false, myPersonKey: myKey, snapshots: mySnapshots });
}));

financeRouter.post('/snapshots', rejectApiKey, requireStrictFinance, ah(async (req, res) => {
  const project = req.project!;
  const transactions = await Transaction.find({ projectId: project._id }).sort({ createdAt: 1, _id: 1 });
  const { view, directory } = await financeContext(project._id, transactions);
  const body = (req.body ?? {}) as Record<string, unknown>;
  const expectedRuleRevision = body.expectedRuleRevision !== undefined ? Number(body.expectedRuleRevision) : undefined;
  const doc = await createFinanceSnapshot({
    project,
    transactions,
    directory,
    view,
    userId: req.user!._id,
    title: typeof body.title === 'string' ? body.title : undefined,
    note: typeof body.note === 'string' ? body.note : undefined,
    expectedRuleRevision,
  });
  logActivity({
    projectId: project._id,
    actorId: req.userId!,
    type: 'finance:snapshot',
    message: `${req.user!.name}保存了第 ${doc.version} 版结算快照「${doc.title}」`,
    sourceType: 'finance',
    permissionGate: 'finance:manage',
  });
  res.status(201).json({
    snapshot: {
      id: String(doc._id),
      version: doc.version,
      title: doc.title,
      note: doc.note,
      ruleRevision: doc.ruleRevision,
      ticketSummary: doc.ticketSummary,
      transactionCount: doc.transactionRefs.length,
      summary: doc.summary,
      warnings: doc.warnings,
      createdBy: String(doc.createdBy),
      createdByName: req.user!.name,
      createdAt: doc.createdAt,
    },
  });
}));

financeRouter.get('/snapshots/:ver', requireStrictFinance, ah(async (req, res) => {
  const ver = Number(req.params.ver);
  if (!Number.isInteger(ver) || ver < 1) throw new AppError(400, 'bad_request', '结算版本号无效');
  const snap = await FinanceSnapshot.findOne({ projectId: req.project!._id, version: ver }).lean();
  if (!snap) throw new AppError(404, 'not_found', '结算快照不存在');
  const prev = ver > 1
    ? await FinanceSnapshot.findOne({ projectId: req.project!._id, version: ver - 1 }).lean()
    : null;
  const creator = await User.findOne({ ...ACTIVE_USER_FILTER, _id: snap.createdBy }).select('name').lean();
  res.json({
    snapshot: {
      id: String(snap._id),
      version: snap.version,
      title: snap.title,
      note: snap.note,
      ruleRevision: snap.ruleRevision,
      ticketSummary: snap.ticketSummary,
      transactionCount: snap.transactionRefs.length,
      summary: snap.summary,
      warnings: snap.warnings,
      createdBy: String(snap.createdBy),
      createdByName: creator?.name ?? '未知',
      createdAt: snap.createdAt,
    },
    diffFromPrevious: prev ? diffSnapshots(prev, snap) : null,
  });
}));

financeRouter.get('/snapshots/:ver/statements/:personKey', ah(async (req, res) => {
  const ver = Number(req.params.ver);
  if (!Number.isInteger(ver) || ver < 1) throw new AppError(400, 'bad_request', '结算版本号无效');
  const targetKey = normalizePersonKey(req.params.personKey);
  const myKey = 'u:' + req.userId!;
  if (!strictFinance(req) && targetKey !== myKey) {
    throw new AppError(403, 'forbidden', '仅可查看本人对账单');
  }
  const snap = await FinanceSnapshot.findOne({ projectId: req.project!._id, version: ver }).lean();
  if (!snap) throw new AppError(404, 'not_found', '结算快照不存在');
  const statement = buildPersonalStatement({
    projectName: req.project!.name,
    snapshot: snap,
    personKey: targetKey,
  });
  if (!statement) throw new AppError(404, 'not_found', '该人员不在该版结算快照中');
  const format = String(req.query.format ?? 'json');
  if (format === 'text') {
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.send(personalStatementText(statement));
    return;
  }
  if (format === 'csv') {
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="statement-v${ver}-${statement.person.id}.csv"`);
    res.send(personalStatementCsv(statement));
    return;
  }
  if (format !== 'json') throw new AppError(400, 'bad_request', '导出格式无效，仅支持 json / text / csv');
  res.json({ statement });
}));

// --- F3: 实付转款登记、收讫、争议、冲销与剩余差额（必须注册在 /:txId 之前） ---

function transferPartyRefs(transfers: { fromParty: ITransferParty; toParty: ITransferParty }[]): PersonRef[] {
  const refs: PersonRef[] = [];
  for (const t of transfers) {
    if (t.fromParty.kind !== 'pool' && t.fromParty.id) refs.push({ kind: t.fromParty.kind, id: t.fromParty.id });
    if (t.toParty.kind !== 'pool' && t.toParty.id) refs.push({ kind: t.toParty.kind, id: t.toParty.id });
  }
  return refs;
}

financeRouter.get('/transfers', ah(async (req, res) => {
  const project = req.project!;
  const allTransfers = await FinanceTransfer.find({ projectId: project._id }).sort({ transferredAt: -1, createdAt: -1 });
  const transactions = await Transaction.find({ projectId: project._id }).sort({ createdAt: -1, _id: -1 });
  const { state, view } = await financeContext(project._id, transactions);
  const extraRefs: PersonRef[] = [
    ...state.rules.filter((r) => r.source === 'explicit').map((r) => ({ kind: r.person.kind, id: new Types.ObjectId(r.person.id) })),
    ...state.conflicts.map((c) => ({ kind: 'user' as const, id: new Types.ObjectId(c.targetUserId) })),
    ...transferPartyRefs(allTransfers),
  ];
  const directory = await loadFinancePeople(project._id, transactions, extraRefs);
  const summary = buildSummary(project, transactions, view.rules, directory.resolve);
  const reconciliation = computeTransferReconciliation({
    summary,
    transfers: allTransfers,
    resolve: directory.resolve,
    hasUnresolvedConflicts: view.conflicts.length > 0,
  });

  if (strictFinance(req)) {
    const transfers = await serializeTransfers(allTransfers, directory);
    res.json({ strict: true, transfers, reconciliation });
    return;
  }

  // 普通成员：仅返回与本人相关的转款记录及本人残余净额摘要，绝不泄露他人与公款池余额
  const myKey = 'u:' + req.userId!;
  const mine = allTransfers.filter(
    (t) => partyKey(t.fromParty, directory.resolve) === myKey || partyKey(t.toParty, directory.resolve) === myKey,
  );
  const myRow = reconciliation.perPerson.find((p) => p.personKey === myKey) ?? null;
  const transfers = await serializeTransfers(mine, directory);
  res.json({ strict: false, myPersonKey: myKey, transfers, myReconciliation: myRow });
}));

financeRouter.post('/transfers', rejectApiKey, requireStrictFinance, upload.array('files', 6), ah(async (req, res) => {
  const files = (req.files as Express.Multer.File[]) ?? [];
  const project = req.project!;
  const body = (req.body ?? {}) as Record<string, unknown>;
  const clientOpId = typeof body.clientOpId === 'string' && body.clientOpId.trim()
    ? body.clientOpId.trim().slice(0, 100)
    : `tr-${new Types.ObjectId().toString()}`;

  // 幂等检查：相同 clientOpId 直接返回既有转款记录
  const existing = await FinanceTransfer.findOne({ projectId: project._id, clientOpId });
  if (existing) {
    const paths = files.map((f) => f.path);
    await Promise.all(paths.map((p) => unlink(p).catch(() => {})));
    const transactions = await Transaction.find({ projectId: project._id });
    const directory = await loadFinancePeople(project._id, transactions, transferPartyRefs([existing]));
    const [transfer] = await serializeTransfers([existing], directory);
    res.status(200).json({ deduplicated: true, transfer });
    return;
  }

  const transferId = new Types.ObjectId();
  let savedFileIds: Types.ObjectId[] = [];
  try {
    const fromParty = parseTransferParty(jsonValue(body.fromParty));
    const toParty = parseTransferParty(jsonValue(body.toParty));
    if (fromParty.kind === 'pool' && toParty.kind === 'pool') {
      throw new AppError(400, 'bad_request', '付款方与收款方不能同为公款池');
    }
    if (fromParty.kind === toParty.kind && String(fromParty.id ?? '') === String(toParty.id ?? '')) {
      throw new AppError(400, 'bad_request', '付款方与收款方不能为同一人');
    }
    const amountCents = parseAmount(body.amount);
    const transferredAt = body.transferredAt ? new Date(String(body.transferredAt)) : new Date();
    if (Number.isNaN(transferredAt.getTime())) throw new AppError(400, 'bad_request', '转款时间格式无效');
    let snapshotVersion: number | null = null;
    if (body.snapshotVersion !== undefined && body.snapshotVersion !== '' && body.snapshotVersion !== null) {
      const sv = Number(body.snapshotVersion);
      if (!Number.isInteger(sv) || sv < 1) throw new AppError(400, 'bad_request', '关联快照版本号无效');
      snapshotVersion = sv;
    }
    const note = typeof body.note === 'string' ? body.note.trim().slice(0, 500) : '';

    savedFileIds = await saveTransferFiles(files, project._id, req.user!._id, transferId);
    let doc;
    try {
      doc = await FinanceTransfer.create({
        _id: transferId,
        projectId: project._id,
        clientOpId,
        snapshotVersion,
        fromParty,
        toParty,
        amountCents,
        transferredAt,
        note,
        attachmentFileIds: savedFileIds,
        status: 'paid_pending_confirm',
        createdBy: req.user!._id,
      });
    } catch (error) {
      if ((error as { code?: number })?.code === 11000) {
        const dup = await FinanceTransfer.findOne({ projectId: project._id, clientOpId });
        if (dup) {
          if (savedFileIds.length) {
            await File.updateMany({ _id: { $in: savedFileIds } }, { $set: { pendingDeleteAt: new Date() } });
          }
          const transactions = await Transaction.find({ projectId: project._id });
          const directory = await loadFinancePeople(project._id, transactions, transferPartyRefs([dup]));
          const [transfer] = await serializeTransfers([dup], directory);
          res.status(200).json({ deduplicated: true, transfer });
          return;
        }
      }
      throw error;
    }

    logActivity({
      projectId: project._id,
      actorId: req.userId!,
      type: 'finance:transfer',
      message: `${req.user!.name}登记了一笔 ¥${(amountCents / 100).toFixed(2)} 结算转款`,
      sourceType: 'finance',
      permissionGate: 'finance:manage',
    });

    const transactions = await Transaction.find({ projectId: project._id });
    const directory = await loadFinancePeople(project._id, transactions, transferPartyRefs([doc]));
    const [transfer] = await serializeTransfers([doc], directory);
    res.status(201).json({ deduplicated: false, transfer });
  } catch (error) {
    if (savedFileIds.length && !(await FinanceTransfer.exists({ _id: transferId }))) {
      await File.updateMany({ _id: { $in: savedFileIds } }, { $set: { pendingDeleteAt: new Date() } });
    }
    throw error;
  } finally {
    const paths = files.map((f) => f.path);
    if (paths.length) {
      const kept = new Set(await File.find({ path: { $in: paths } }).distinct('path'));
      await Promise.all(paths.filter((p) => !kept.has(p)).map((p) => unlink(p).catch(() => {})));
    }
  }
}));

financeRouter.post('/transfers/:tid/confirm', rejectApiKey, ah(async (req, res) => {
  const project = req.project!;
  if (!Types.ObjectId.isValid(req.params.tid)) throw new AppError(404, 'not_found', '转款记录不存在');
  const tr = await FinanceTransfer.findOne({ _id: req.params.tid, projectId: project._id });
  if (!tr) throw new AppError(404, 'not_found', '转款记录不存在');
  const transactions = await Transaction.find({ projectId: project._id });
  const directory = await loadFinancePeople(project._id, transactions, transferPartyRefs([tr]));
  const myKey = 'u:' + req.userId!;
  const toKey = partyKey(tr.toParty, directory.resolve);
  const isStrict = strictFinance(req);
  const isRecipientSelf = toKey === myKey;
  if (!isStrict && !isRecipientSelf) {
    throw new AppError(403, 'forbidden', '仅收款人本人或财务管理者可确认收讫');
  }
  if (tr.status === 'reversed') {
    throw new AppError(409, 'invalid_transfer_state', '已冲销的转款无法确认收讫');
  }
  if (tr.status === 'confirmed') {
    const [transfer] = await serializeTransfers([tr], directory);
    res.json({ deduplicated: true, transfer });
    return;
  }

  const body = (req.body ?? {}) as Record<string, unknown>;
  const mode: 'self' | 'proxy' = isRecipientSelf && body.mode !== 'proxy'
    ? 'self'
    : (tr.toParty.kind === 'pool' && isStrict ? 'self' : 'proxy');
  const sourceNote = typeof body.sourceNote === 'string' ? body.sourceNote.trim().slice(0, 300) : '';
  if (mode === 'proxy') {
    if (!isStrict) throw new AppError(403, 'forbidden', '仅财务管理者可代记收讫');
    if (!sourceNote) throw new AppError(400, 'source_note_required', '财务代记收讫时须填写确认来源与时间（如 QQ 私聊确认已收）');
  }

  tr.status = 'confirmed';
  tr.confirmedBy = req.user!._id;
  tr.confirmedAt = new Date();
  tr.confirmMode = mode;
  tr.confirmSourceNote = sourceNote;
  tr.disputeReason = '';
  await tr.save();

  const [transfer] = await serializeTransfers([tr], directory);
  res.json({ deduplicated: false, transfer });
}));

financeRouter.post('/transfers/:tid/dispute', rejectApiKey, ah(async (req, res) => {
  const project = req.project!;
  if (!Types.ObjectId.isValid(req.params.tid)) throw new AppError(404, 'not_found', '转款记录不存在');
  const tr = await FinanceTransfer.findOne({ _id: req.params.tid, projectId: project._id });
  if (!tr) throw new AppError(404, 'not_found', '转款记录不存在');
  const transactions = await Transaction.find({ projectId: project._id });
  const directory = await loadFinancePeople(project._id, transactions, transferPartyRefs([tr]));
  const myKey = 'u:' + req.userId!;
  const isParticipant = partyKey(tr.fromParty, directory.resolve) === myKey || partyKey(tr.toParty, directory.resolve) === myKey;
  if (!strictFinance(req) && !isParticipant) {
    throw new AppError(403, 'forbidden', '仅转款双方本人或财务管理者可提出异议');
  }
  if (tr.status === 'reversed') {
    throw new AppError(409, 'invalid_transfer_state', '已冲销的转款无法提出异议');
  }
  const body = (req.body ?? {}) as Record<string, unknown>;
  const reason = typeof body.reason === 'string' ? body.reason.trim().slice(0, 500) : '';
  if (!reason) throw new AppError(400, 'reason_required', '请填写异议说明');

  tr.status = 'disputed';
  tr.disputeReason = reason;
  tr.disputedBy = req.user!._id;
  tr.disputedAt = new Date();
  await tr.save();

  const [transfer] = await serializeTransfers([tr], directory);
  res.json({ transfer });
}));

financeRouter.post('/transfers/:tid/reverse', rejectApiKey, requireStrictFinance, ah(async (req, res) => {
  const project = req.project!;
  if (!Types.ObjectId.isValid(req.params.tid)) throw new AppError(404, 'not_found', '转款记录不存在');
  const tr = await FinanceTransfer.findOne({ _id: req.params.tid, projectId: project._id });
  if (!tr) throw new AppError(404, 'not_found', '转款记录不存在');
  const transactions = await Transaction.find({ projectId: project._id });
  const directory = await loadFinancePeople(project._id, transactions, transferPartyRefs([tr]));
  if (tr.status === 'reversed') {
    const [transfer] = await serializeTransfers([tr], directory);
    res.json({ deduplicated: true, transfer });
    return;
  }
  const body = (req.body ?? {}) as Record<string, unknown>;
  const reason = typeof body.reason === 'string' ? body.reason.trim().slice(0, 500) : '';
  if (!reason) throw new AppError(400, 'reason_required', '冲销转款须填写冲销原因');

  tr.status = 'reversed';
  tr.reversalReason = reason;
  tr.reversedBy = req.user!._id;
  tr.reversedAt = new Date();
  await tr.save();

  const [transfer] = await serializeTransfers([tr], directory);
  res.json({ deduplicated: false, transfer });
}));

async function editableTransaction(req: Request) {
  if (!canAddFinance(req)) throw new AppError(403, 'forbidden', '没有权限');
  const tx = await Transaction.findOne({ _id: req.params.txId, projectId: req.project!._id });
  if (!tx) throw new AppError(404, 'not_found', '账目不存在');
  if (!canManageFinance(req) && String(tx.createdBy) !== req.userId) throw new AppError(403, 'forbidden', '没有权限');
  return tx;
}

async function readableTransaction(req: Request) {
  const tx = await Transaction.findOne({ _id: req.params.txId, projectId: req.project!._id });
  if (!tx) throw new AppError(404, 'not_found', '账目不存在');
  if (!canManageFinance(req) && String(tx.createdBy) !== req.userId) throw new AppError(403, 'forbidden', '没有权限查看该账目');
  return tx;
}

const requireEditableTransaction = ah(async (req, _res, next) => {
  await editableTransaction(req);
  next();
});

async function sendVersionConflict(req: Request, res: import('express').Response, txId: string | Types.ObjectId) {
  const latest = await Transaction.findOne({ _id: txId, projectId: req.project!._id });
  const latestTransaction = latest
    ? (await transactionsJson(req, [latest], await loadFinancePeople(req.project!._id, [latest])))[0]
    : null;
  res.status(409).json({
    error: { code: 'tx_version_conflict', message: '该账目已被他人更新，请刷新对照最新内容后再保存' },
    latestTransaction,
  });
}

financeRouter.get('/:txId/audits', ah(async (req, res) => {
  const tx = await readableTransaction(req);
  const audits = await listTransactionAudits(tx.projectId, tx._id);
  res.json({ audits });
}));

financeRouter.post('/:txId/attachments', requireEditableTransaction, upload.array('files', 10), ah(async (req, res) => {
  const files = (req.files as Express.Multer.File[]) ?? [];
  const projectId = req.project!._id;
  if (!files.length) throw new AppError(400, 'bad_request', '请至少选择一张凭证文件');
  const reason = typeof req.body?.reason === 'string' && req.body.reason.trim()
    ? req.body.reason.trim().slice(0, 500)
    : '补充凭证';
  const txInit = await editableTransaction(req);
  let newFileIds: Types.ObjectId[] = [];
  let attached = false;
  try {
    newFileIds = await saveFinanceFiles(files, projectId, req.user!._id, txInit._id);
    const createdFiles = await File.find({ _id: { $in: newFileIds } }).lean();
    const fileMap = new Map(createdFiles.map((f) => [String(f._id), f]));
    const addedAttachments = newFileIds.flatMap((fid) => {
      const f = fileMap.get(String(fid));
      return f ? [{ id: String(fid), filename: f.filename }] : [];
    });

    let savedTx: TransactionDoc | null = null;
    let fromVersion = 0;
    let prevFilenames: string[] = [];
    for (let attempt = 0; attempt < 3; attempt++) {
      const current = attempt === 0 ? txInit : await editableTransaction(req);
      fromVersion = typeof current.__v === 'number' ? current.__v : 0;
      const existingDocs = current.attachments.length
        ? await File.find({ _id: { $in: current.attachments }, pendingDeleteAt: null }).select('filename').lean()
        : [];
      prevFilenames = existingDocs.map((f) => f.filename);
      current.attachments.push(...newFileIds);
      current.attachmentDeferred = false;
      current.increment();
      try {
        await current.save();
        savedTx = current;
        attached = true;
        break;
      } catch (error) {
        if (error instanceof MongooseError.VersionError && attempt < 2) continue;
        throw error;
      }
    }
    if (!savedTx) throw new AppError(409, 'tx_version_conflict', '账目并发更新冲突，请重试补传凭证');

    const toVersion = typeof savedTx.__v === 'number' ? savedTx.__v : fromVersion + 1;
    const addedNames = addedAttachments.map((a) => a.filename);
    await recordTransactionAudit({
      projectId,
      transactionId: savedTx._id,
      action: 'attach',
      fromVersion,
      toVersion,
      changes: [{
        field: 'attachments',
        before: prevFilenames.length ? `${prevFilenames.length} 份（${prevFilenames.join('、')}）` : '无凭证',
        after: `新增 ${addedNames.length} 份：${addedNames.join('、')}`,
      }],
      reason,
      operatorUserId: req.user!._id,
    });
    logActivity({
      projectId,
      actorId: req.userId!,
      type: 'finance:update',
      message: `${req.user!.name}为一笔账目补充了 ${addedNames.length} 份凭证`,
      sourceType: 'finance',
      sourceId: savedTx._id,
      permissionGate: 'finance:manage',
    });
    const [transaction] = await transactionsJson(req, [savedTx], await loadFinancePeople(projectId, [savedTx]));
    res.status(201).json({ transaction, addedAttachments });
  } catch (error) {
    if (!attached && newFileIds.length) {
      for (const fid of newFileIds) {
        await removeFinanceFiles({ projectId, ownerEntityId: txInit._id, _id: fid }).catch(() => {});
      }
    }
    throw error;
  } finally {
    const paths = files.map((f) => f.path);
    if (paths.length) {
      const kept = new Set(await File.find({ path: { $in: paths } }).distinct('path'));
      await Promise.all(paths.filter((p) => !kept.has(p)).map((p) => unlink(p).catch(() => {})));
    }
  }
}));

financeRouter.delete('/:txId/attachments/:fileId', ah(async (req, res) => {
  const tx = await editableTransaction(req);
  const fileId = req.params.fileId;
  if (!Types.ObjectId.isValid(fileId)) throw new AppError(404, 'not_found', '凭证附件不存在');
  const idx = tx.attachments.findIndex((id) => String(id) === fileId);
  if (idx === -1) throw new AppError(404, 'not_found', '凭证附件不存在');
  const fileObjId = tx.attachments[idx];
  const fileDoc = await File.findOne({ _id: fileObjId, projectId: tx.projectId }).select('filename').lean();
  const filename = fileDoc?.filename ?? '未知凭证';
  const fromVersion = typeof tx.__v === 'number' ? tx.__v : 0;
  tx.attachments.splice(idx, 1);
  tx.increment();
  try {
    await tx.save();
  } catch (error) {
    if (error instanceof MongooseError.VersionError) return sendVersionConflict(req, res, tx._id);
    throw error;
  }
  await removeFinanceFiles({ projectId: tx.projectId, ownerEntityId: tx._id, _id: fileObjId });
  const toVersion = typeof tx.__v === 'number' ? tx.__v : fromVersion + 1;
  const reason = typeof req.body?.reason === 'string' && req.body.reason.trim()
    ? req.body.reason.trim().slice(0, 500)
    : '移除凭证';
  await recordTransactionAudit({
    projectId: tx.projectId,
    transactionId: tx._id,
    action: 'detach',
    fromVersion,
    toVersion,
    changes: [{ field: 'attachments', before: filename, after: '已移除' }],
    reason,
    operatorUserId: req.user!._id,
  });
  logActivity({
    projectId: tx.projectId,
    actorId: req.userId!,
    type: 'finance:update',
    message: `${req.user!.name}移除了一笔账目的凭证附件`,
    sourceType: 'finance',
    sourceId: tx._id,
    permissionGate: 'finance:manage',
  });
  const [transaction] = await transactionsJson(req, [tx], await loadFinancePeople(tx.projectId, [tx]));
  res.json({ transaction });
}));

financeRouter.patch('/:txId', ah(async (req, res) => {
  const tx = await editableTransaction(req);
  const body = (req.body ?? {}) as Record<string, unknown>;
  const currentVersion = typeof tx.__v === 'number' ? tx.__v : 0;
  const hasExpectedVersion = body.expectedVersion !== undefined;
  if (hasExpectedVersion) {
    if (typeof body.expectedVersion !== 'number' || !Number.isSafeInteger(body.expectedVersion) || body.expectedVersion < 0) {
      throw new AppError(400, 'bad_request', '请提供有效的账目版本号');
    }
    if (body.expectedVersion !== currentVersion) {
      return sendVersionConflict(req, res, tx._id);
    }
  }

  const beforeSnap = captureTransactionSnapshot(tx);
  const original = transactionAllocation(tx);
  if (body.splitAmong !== undefined && body.allocation !== undefined) {
    throw new AppError(400, 'bad_request', '请只提交一种分摊格式');
  }
  if (body.splitAmong !== undefined && (original?.mode === 'weighted' || original?.mode === 'amount')) {
    throw new AppError(409, 'legacy_split_conflict', '该账目已使用新版分摊配置，请使用新版界面编辑');
  }
  if (body.splitAmong !== undefined && original?.entries.some((e) => e.person.kind !== 'user')) {
    throw new AppError(409, 'legacy_allocation_incompatible', '该账目已使用新版分摊配置，请使用新版界面编辑');
  }
  const allocation = parseAllocation(body);
  if (body.type !== undefined) tx.type = parseType(body.type);
  if (body.amount !== undefined) tx.amountCents = parseAmount(body.amount);
  if (body.note !== undefined) tx.note = String(body.note);
  if (body.attachmentDeferred !== undefined) {
    tx.attachmentDeferred = tx.attachments.length === 0 && parseBooleanFlag(body.attachmentDeferred);
  }
  const payer = parsePayer(body);
  if (payer) {
    if (personKey(payer) !== personKey(transactionPayer(tx))) await assertAssignablePerson(tx.projectId, payer);
    tx.set(payerFields(payer));
  }
  if (!payer && !tx.payerUserId && !tx.payerExternalMemberId) tx.set(payerFields(transactionPayer(tx)));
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

  const afterSnap = captureTransactionSnapshot(tx);
  const extraRefs: PersonRef[] = [
    beforeSnap.payer,
    ...(beforeSnap.allocation?.entries.map((e) => e.person) ?? []),
    afterSnap.payer,
    ...(afterSnap.allocation?.entries.map((e) => e.person) ?? []),
  ];
  const people = await loadFinancePeople(tx.projectId, [tx], extraRefs);
  const { changes, requiresReason } = diffTransactionSnapshots(beforeSnap, afterSnap, people);
  const reason = typeof body.reason === 'string' ? body.reason.trim().slice(0, 500) : '';
  if (hasExpectedVersion && requiresReason && !reason) {
    throw new AppError(400, 'reason_required', '修改金额、类型、付款人或分摊时请填写更正原因');
  }

  if (changes.length > 0) {
    tx.increment();
    try {
      await tx.save();
    } catch (error) {
      if (error instanceof MongooseError.VersionError) {
        return sendVersionConflict(req, res, tx._id);
      }
      throw error;
    }
    const toVersion = typeof tx.__v === 'number' ? tx.__v : beforeSnap.version + 1;
    await recordTransactionAudit({
      projectId: tx.projectId,
      transactionId: tx._id,
      action: 'amend',
      fromVersion: beforeSnap.version,
      toVersion,
      changes,
      reason,
      operatorUserId: req.user!._id,
    });
    logActivity({
      projectId: tx.projectId,
      actorId: req.userId!,
      type: 'finance:update',
      message: `${req.user!.name}更正了一笔财务记录`,
      sourceType: 'finance',
      sourceId: tx._id,
      permissionGate: 'finance:manage',
    });
  }

  const [transaction] = await transactionsJson(req, [tx], people);
  res.json({ transaction });
}));

financeRouter.delete('/:txId', ah(async (req, res) => {
  const tx = await editableTransaction(req);
  await File.updateMany({ projectId: tx.projectId, _id: { $in: tx.attachments } },
    { $set: { purpose: 'finance_attachment', ownerEntityId: tx._id } });
  await Transaction.deleteOne({ _id: tx._id });
  await TransactionAudit.deleteMany({ projectId: tx.projectId, transactionId: tx._id });
  await removeFinanceFiles({ projectId: tx.projectId, ownerEntityId: tx._id });
  logActivity({ projectId: tx.projectId, actorId: req.userId!, type: 'finance:delete',
    message: `${req.user!.name}删除了一笔财务记录`, sourceType: 'finance', permissionGate: 'finance:manage' });
  res.json({ ok: true });
}));
