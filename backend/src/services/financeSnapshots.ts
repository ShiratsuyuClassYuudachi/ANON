import { Types } from 'mongoose';
import { FinanceSnapshot, type IFinanceSnapshot, type KernelSummary, type SnapshotTicketSummary, type SnapshotTransactionRef } from '../models/FinanceSnapshot';
import type { IProject } from '../models/Project';
import type { TransactionDoc } from '../models/Transaction';
import { ACTIVE_USER_FILTER, User } from '../models/User';
import { buildSummary, ledgerEntry } from './finance';
import type { projectRules } from './financeRuleLogic';
import type { loadFinancePeople } from './personRefs';
import { AppError } from '../utils/errors';

export interface SnapshotDirtyState {
  isDirty: boolean;
  latestVersion: number | null;
  changedTxCount: number;
  ruleChanged: boolean;
  ticketChanged: boolean;
  reasons: string[];
}

export interface SnapshotPrecheck {
  canSave: boolean;
  conflictCount: number;
  fundingGapCents: number;
  unallocatedCents: number;
  inactiveActiveCount: number;
  lossFallbackTriggered: boolean;
  ruleRevision: number;
  transactionCount: number;
}

export interface SnapshotPersonDiff {
  personKey: string;
  name: string;
  status: string;
  beforeNetCents: number;
  afterNetCents: number;
  deltaCents: number;
  changes: string[];
}

export interface SnapshotDiff {
  fromVersion: number;
  toVersion: number;
  incomeDeltaCents: number;
  expenseDeltaCents: number;
  profitDeltaCents: number;
  personDiffs: SnapshotPersonDiff[];
}

export function buildSnapshotPrecheck(
  view: ReturnType<typeof projectRules>,
  summary: KernelSummary & SnapshotTicketSummary,
  transactionCount: number,
): SnapshotPrecheck {
  return {
    canSave: view.conflicts.length === 0,
    conflictCount: view.conflicts.length,
    fundingGapCents: summary.fundingGapCents,
    unallocatedCents: summary.unallocatedCents,
    inactiveActiveCount: view.inactiveActiveCount,
    lossFallbackTriggered: summary.lossFallbackTriggered,
    ruleRevision: view.revision,
    transactionCount,
  };
}

function ticketSig(t: SnapshotTicketSummary): string {
  return JSON.stringify({
    p: t.ticketPriceCents,
    c: t.ticketCount,
    i: t.ticketIncomeCents,
    types: (t.ticketTypes ?? []).map((x) => [x.name, x.priceCents, x.count]),
  });
}

export function computeSnapshotDirtyState(
  currentTxs: TransactionDoc[],
  currentRuleRevision: number,
  currentTickets: SnapshotTicketSummary,
  latestSnapshot: Pick<IFinanceSnapshot, 'version' | 'ruleRevision' | 'ticketSummary' | 'transactionRefs'> | null,
): SnapshotDirtyState {
  if (!latestSnapshot) {
    return {
      isDirty: false,
      latestVersion: null,
      changedTxCount: 0,
      ruleChanged: false,
      ticketChanged: false,
      reasons: [],
    };
  }

  const snapMap = new Map<string, SnapshotTransactionRef>(
    (latestSnapshot.transactionRefs ?? []).map((r) => [r.txId, r]),
  );
  const currentIds = new Set<string>();
  let changedTxCount = 0;

  for (const tx of currentTxs) {
    const id = String(tx._id);
    currentIds.add(id);
    const ref = snapMap.get(id);
    const ver = typeof tx.__v === 'number' ? tx.__v : 0;
    if (!ref || ref.version !== ver || ref.amountCents !== tx.amountCents || ref.type !== tx.type) {
      changedTxCount++;
    }
  }
  for (const id of snapMap.keys()) {
    if (!currentIds.has(id)) changedTxCount++;
  }

  const ruleChanged = currentRuleRevision !== latestSnapshot.ruleRevision;
  const ticketChanged = ticketSig(currentTickets) !== ticketSig(latestSnapshot.ticketSummary);
  const reasons: string[] = [];
  if (changedTxCount > 0) reasons.push(`${changedTxCount} 笔账目新增/修改/删除`);
  if (ruleChanged) reasons.push('分账规则已更新');
  if (ticketChanged) reasons.push('门票收入配置已变更');

  return {
    isDirty: changedTxCount > 0 || ruleChanged || ticketChanged,
    latestVersion: latestSnapshot.version,
    changedTxCount,
    ruleChanged,
    ticketChanged,
    reasons,
  };
}

export function diffSnapshots(
  older: Pick<IFinanceSnapshot, 'version' | 'summary'>,
  newer: Pick<IFinanceSnapshot, 'version' | 'summary'>,
): SnapshotDiff {
  const prevByKey = new Map(older.summary.perPerson.map((p) => [p.personKey, p]));
  const nextByKey = new Map(newer.summary.perPerson.map((p) => [p.personKey, p]));
  const allKeys = [...new Set([...prevByKey.keys(), ...nextByKey.keys()])];

  const personDiffs: SnapshotPersonDiff[] = [];
  for (const key of allKeys) {
    const a = prevByKey.get(key);
    const b = nextByKey.get(key);
    const beforeNetCents = a?.netCents ?? 0;
    const afterNetCents = b?.netCents ?? 0;
    const deltaCents = afterNetCents - beforeNetCents;
    const changes: string[] = [];
    const pairs: [string, number, number][] = [
      ['垫付', a?.advanceCents ?? 0, b?.advanceCents ?? 0],
      ['代收', a?.collectedCents ?? 0, b?.collectedCents ?? 0],
      ['指定分摊', a?.specifiedSplitCents ?? 0, b?.specifiedSplitCents ?? 0],
      ['补贴', a?.subsidyCents ?? 0, b?.subsidyCents ?? 0],
      ['盈利分成', a?.profitShareCents ?? 0, b?.profitShareCents ?? 0],
      ['亏损承担', (a?.normalLossCents ?? 0) + (a?.fallbackLossCents ?? 0), (b?.normalLossCents ?? 0) + (b?.fallbackLossCents ?? 0)],
    ];
    for (const [label, bv, av] of pairs) {
      if (bv !== av) {
        const d = av - bv;
        changes.push(`${label} ${d > 0 ? '+' : '-'}${(Math.abs(d) / 100).toFixed(2)}`);
      }
    }
    if (deltaCents !== 0 || changes.length > 0) {
      personDiffs.push({
        personKey: key,
        name: b?.name ?? a?.name ?? key,
        status: b?.status ?? a?.status ?? 'unbound',
        beforeNetCents,
        afterNetCents,
        deltaCents,
        changes,
      });
    }
  }

  return {
    fromVersion: older.version,
    toVersion: newer.version,
    incomeDeltaCents: (newer.summary.ticketIncomeCents + newer.summary.incomeCents) - (older.summary.ticketIncomeCents + older.summary.incomeCents),
    expenseDeltaCents: newer.summary.expenseCents - older.summary.expenseCents,
    profitDeltaCents: newer.summary.profitCents - older.summary.profitCents,
    personDiffs,
  };
}

export async function createFinanceSnapshot(input: {
  project: IProject & { _id: Types.ObjectId };
  transactions: TransactionDoc[];
  directory: Awaited<ReturnType<typeof loadFinancePeople>>;
  view: ReturnType<typeof projectRules>;
  userId: Types.ObjectId;
  title?: string;
  note?: string;
  expectedRuleRevision?: number;
}) {
  if (input.view.conflicts.length > 0) {
    throw new AppError(409, 'unresolved_rule_conflicts', '存在未裁决的人员绑定规则冲突，请先在「分账规则」处理后再保存快照');
  }
  if (input.expectedRuleRevision !== undefined) {
    if (!Number.isSafeInteger(input.expectedRuleRevision) || input.expectedRuleRevision < 0) {
      throw new AppError(400, 'bad_request', '分账规则版本号无效');
    }
    if (input.expectedRuleRevision !== input.view.revision) {
      throw new AppError(409, 'rule_revision_conflict', '分账规则已更新，请刷新最新试算后再保存快照');
    }
  }

  const summary = buildSummary(input.project, input.transactions, input.view.rules, input.directory.resolve);
  const ticketSummary: SnapshotTicketSummary = {
    ticketPriceCents: summary.ticketPriceCents,
    ticketCount: summary.ticketCount,
    ticketTypes: summary.ticketTypes,
    ticketIncomeCents: summary.ticketIncomeCents,
  };
  const transactionRefs: SnapshotTransactionRef[] = input.transactions.map((tx) => {
    const entry = ledgerEntry(tx, input.directory.resolve);
    return {
      txId: String(tx._id),
      version: typeof tx.__v === 'number' ? tx.__v : 0,
      type: tx.type,
      amountCents: tx.amountCents,
      note: tx.note ?? '',
      payerKey: entry.payerKey,
      createdAt: (tx as unknown as { createdAt: Date }).createdAt ?? new Date(),
      allocation: entry.allocation,
    };
  });

  const latest = await FinanceSnapshot.findOne({ projectId: input.project._id }).sort({ version: -1 }).select('version').lean();
  const nextVersion = (latest?.version ?? 0) + 1;
  const rawTitle = typeof input.title === 'string' ? input.title.trim().slice(0, 80) : '';
  const title = rawTitle || `第 ${nextVersion} 版结算`;
  const note = typeof input.note === 'string' ? input.note.trim().slice(0, 500) : '';

  try {
    const doc = await FinanceSnapshot.create({
      projectId: input.project._id,
      version: nextVersion,
      title,
      note,
      ruleRevision: input.view.revision,
      ticketSummary,
      transactionRefs,
      summary,
      warnings: {
        fundingGapCents: summary.fundingGapCents,
        unallocatedCents: summary.unallocatedCents,
        inactiveActiveCount: input.view.inactiveActiveCount,
        lossFallbackTriggered: summary.lossFallbackTriggered,
      },
      createdBy: input.userId,
    });
    return doc;
  } catch (error) {
    const code = (error as { code?: number })?.code;
    if (code === 11000) {
      throw new AppError(409, 'snapshot_version_conflict', '其他管理员刚保存了新版本快照，请刷新后重试');
    }
    throw error;
  }
}

export async function serializeSnapshotsMeta(
  snapshots: (IFinanceSnapshot & { _id: Types.ObjectId })[],
) {
  const userIds = [...new Set(snapshots.map((s) => String(s.createdBy)))];
  const users = userIds.length
    ? await User.find({ ...ACTIVE_USER_FILTER, _id: { $in: userIds } }).select('name').lean()
    : [];
  const nameById = new Map(users.map((u) => [String(u._id), u.name]));
  return snapshots.map((s) => ({
    id: String(s._id),
    version: s.version,
    title: s.title,
    note: s.note,
    ruleRevision: s.ruleRevision,
    transactionCount: s.transactionRefs.length,
    incomeCents: s.summary.incomeCents,
    ticketIncomeCents: s.summary.ticketIncomeCents,
    expenseCents: s.summary.expenseCents,
    profitCents: s.summary.profitCents,
    warnings: s.warnings,
    createdBy: String(s.createdBy),
    createdByName: nameById.get(String(s.createdBy)) ?? '未知',
    createdAt: s.createdAt,
  }));
}
