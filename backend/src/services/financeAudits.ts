import { Types } from 'mongoose';
import { Transaction, type PersonRef, type TransactionAllocation, type TransactionDoc } from '../models/Transaction';
import {
  TransactionAudit,
  type ITransactionAuditChange,
  type TransactionAuditAction,
} from '../models/TransactionAudit';
import { ACTIVE_USER_FILTER, User } from '../models/User';
import { loadFinancePeople, personKey, transactionAllocation, transactionPayer } from './personRefs';

export interface TransactionSnapshot {
  type: 'income' | 'expense';
  amountCents: number;
  note: string;
  payer: PersonRef;
  allocation?: TransactionAllocation;
  attachmentDeferred: boolean;
  version: number;
}

const ALLOCATION_MODE_LABELS: Record<TransactionAllocation['mode'], string> = {
  pool: '公款池',
  equal: '均摊',
  weighted: '按权重',
  amount: '按金额',
};

export function formatCentsYuan(cents: number): string {
  const sign = cents < 0 ? '-' : '';
  const abs = Math.abs(cents);
  return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
}

export function formatTypeLabel(type: 'income' | 'expense'): string {
  return type === 'income' ? '收入' : '支出';
}

export function formatWeightUnits(units?: number): string {
  const val = (units ?? 10_000) / 10_000;
  return Number.isInteger(val) ? String(val) : String(Number(val.toFixed(4)));
}

export function formatAllocationSummary(
  type: 'income' | 'expense',
  allocation: TransactionAllocation | undefined,
  people: Awaited<ReturnType<typeof loadFinancePeople>>,
): string {
  if (type === 'income') return '无（收入）';
  if (!allocation || allocation.mode === 'pool') return ALLOCATION_MODE_LABELS.pool;
  const entries = allocation.entries.map((e) => {
    const name = people.view(e.person).name;
    if (allocation.mode === 'weighted') return `${name}(${formatWeightUnits(e.weightUnits)})`;
    if (allocation.mode === 'amount') return `${name}(¥${formatCentsYuan(e.amountCents ?? 0)})`;
    return name;
  });
  return `${ALLOCATION_MODE_LABELS[allocation.mode]}：${entries.join('、')}`;
}

function canonicalAllocationKey(
  type: 'income' | 'expense',
  allocation: TransactionAllocation | undefined,
): string {
  if (type === 'income') return 'income';
  const a = allocation ?? { mode: 'pool' as const, entries: [] };
  const items = a.entries.map((e) => ({
    p: personKey(e.person),
    w: a.mode === 'weighted' ? (e.weightUnits ?? 10_000) : undefined,
    a: a.mode === 'amount' ? (e.amountCents ?? 0) : undefined,
  }));
  return JSON.stringify({ m: a.mode, items });
}

export function captureTransactionSnapshot(tx: TransactionDoc): TransactionSnapshot {
  const allocation = transactionAllocation(tx);
  return {
    type: tx.type,
    amountCents: tx.amountCents,
    note: tx.note ?? '',
    payer: transactionPayer(tx),
    allocation: allocation
      ? {
          mode: allocation.mode,
          entries: allocation.entries.map((e) => ({
            person: { kind: e.person.kind, id: e.person.id },
            weightUnits: e.weightUnits,
            amountCents: e.amountCents,
          })),
        }
      : undefined,
    attachmentDeferred: Boolean(tx.attachmentDeferred),
    version: typeof tx.__v === 'number' ? tx.__v : 0,
  };
}

export function diffTransactionSnapshots(
  before: TransactionSnapshot,
  after: TransactionSnapshot,
  people: Awaited<ReturnType<typeof loadFinancePeople>>,
): { changes: ITransactionAuditChange[]; requiresReason: boolean } {
  const changes: ITransactionAuditChange[] = [];
  let requiresReason = false;

  if (before.type !== after.type) {
    requiresReason = true;
    changes.push({
      field: 'type',
      before: formatTypeLabel(before.type),
      after: formatTypeLabel(after.type),
    });
  }
  if (before.amountCents !== after.amountCents) {
    requiresReason = true;
    changes.push({
      field: 'amount',
      before: formatCentsYuan(before.amountCents),
      after: formatCentsYuan(after.amountCents),
    });
  }
  if (personKey(before.payer) !== personKey(after.payer)) {
    requiresReason = true;
    changes.push({
      field: 'payer',
      before: people.view(before.payer).name,
      after: people.view(after.payer).name,
    });
  }
  if (canonicalAllocationKey(before.type, before.allocation) !== canonicalAllocationKey(after.type, after.allocation)) {
    requiresReason = true;
    changes.push({
      field: 'allocation',
      before: formatAllocationSummary(before.type, before.allocation, people),
      after: formatAllocationSummary(after.type, after.allocation, people),
    });
  }
  if ((before.note ?? '') !== (after.note ?? '')) {
    changes.push({
      field: 'note',
      before: before.note || '（空）',
      after: after.note || '（空）',
    });
  }
  if (before.attachmentDeferred !== after.attachmentDeferred) {
    changes.push({
      field: 'attachmentDeferred',
      before: before.attachmentDeferred ? '稍后补凭证' : '正常',
      after: after.attachmentDeferred ? '稍后补凭证' : '正常',
    });
  }

  return { changes, requiresReason };
}

export async function recordTransactionAudit(input: {
  projectId: Types.ObjectId;
  transactionId: Types.ObjectId;
  action: TransactionAuditAction;
  fromVersion: number;
  toVersion: number;
  changes: ITransactionAuditChange[];
  reason: string;
  operatorUserId: Types.ObjectId;
}) {
  return TransactionAudit.create({
    projectId: input.projectId,
    transactionId: input.transactionId,
    action: input.action,
    fromVersion: input.fromVersion,
    toVersion: input.toVersion,
    changes: input.changes,
    reason: input.reason,
    operatorUserId: input.operatorUserId,
  });
}

export async function countTransactionAudits(projectId: Types.ObjectId, txIds: Types.ObjectId[]): Promise<Map<string, number>> {
  const counts = new Map<string, number>();
  if (!txIds.length) return counts;
  const rows = await TransactionAudit.find({ projectId, transactionId: { $in: txIds } })
    .select('transactionId')
    .lean();
  for (const row of rows) {
    const key = String(row.transactionId);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

export async function listTransactionAudits(projectId: Types.ObjectId, transactionId: Types.ObjectId) {
  const audits = await TransactionAudit.find({ projectId, transactionId })
    .sort({ createdAt: -1, toVersion: -1, _id: -1 })
    .lean();
  const userIds = [...new Set(audits.map((a) => String(a.operatorUserId)))];
  const users = userIds.length
    ? await User.find({ ...ACTIVE_USER_FILTER, _id: { $in: userIds } }).select('name').lean()
    : [];
  const nameById = new Map(users.map((u) => [String(u._id), u.name]));
  return audits.map((a) => ({
    id: String(a._id),
    action: a.action,
    fromVersion: a.fromVersion,
    toVersion: a.toVersion,
    changes: a.changes.map((c) => ({ field: c.field, before: c.before, after: c.after })),
    reason: a.reason,
    operatorUserId: String(a.operatorUserId),
    operatorName: nameById.get(String(a.operatorUserId)) ?? '未知',
    createdAt: a.createdAt,
  }));
}

export async function findSimilarTransactions(input: {
  projectId: Types.ObjectId;
  type: 'income' | 'expense';
  amountCents: number;
  payer: PersonRef;
  canManage: boolean;
  userId: string;
  excludeTxId?: string;
}) {
  const since = new Date(Date.now() - 48 * 60 * 60 * 1000);
  const filter: Record<string, unknown> = {
    projectId: input.projectId,
    type: input.type,
    amountCents: input.amountCents,
    createdAt: { $gte: since },
  };
  if (!input.canManage) {
    filter.createdBy = new Types.ObjectId(input.userId);
  }
  if (input.excludeTxId && Types.ObjectId.isValid(input.excludeTxId)) {
    filter._id = { $ne: new Types.ObjectId(input.excludeTxId) };
  }
  const candidates = await Transaction.find(filter).sort({ createdAt: -1, _id: -1 }).limit(20);
  if (!candidates.length) return [];
  const people = await loadFinancePeople(input.projectId, candidates, [input.payer]);
  const targetKey = personKey(people.resolve(input.payer));
  const matched = candidates.filter((tx) => personKey(people.resolve(transactionPayer(tx))) === targetKey).slice(0, 5);
  return matched.map((tx) => ({
    id: String(tx._id),
    type: tx.type,
    amountCents: tx.amountCents,
    note: tx.note,
    payerName: people.view(transactionPayer(tx)).name,
    createdAt: (tx as unknown as { createdAt: Date }).createdAt,
    attachmentCount: tx.attachments.length,
  }));
}
