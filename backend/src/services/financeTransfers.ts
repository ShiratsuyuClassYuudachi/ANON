import path from 'node:path';
import { Types } from 'mongoose';
import { fixFilename } from '../middleware/upload';
import { File } from '../models/File';
import {
  FinanceTransfer,
  type FinanceTransferDoc,
  type IFinanceTransfer,
  type ITransferParty,
} from '../models/FinanceTransfer';
import type { PersonRef } from '../models/Transaction';
import { ACTIVE_USER_FILTER, User } from '../models/User';
import type { KernelSummary } from '../models/FinanceSnapshot';
import { AppError } from '../utils/errors';
import { personKey, type loadFinancePeople } from './personRefs';
import { deleteStored, storeFile } from './storage';

export interface TransferReconciliationPerson {
  personKey: string;
  kind: 'user' | 'external';
  id: string;
  name: string;
  status: string;
  /** 本版应付/应收净额（正=应收，负=应付） */
  netCents: number;
  /** 累计有效转入（paid_pending_confirm + confirmed） */
  receivedCents: number;
  /** 累计有效转出（paid_pending_confirm + confirmed） */
  paidOutCents: number;
  /** 累计待收讫转入（对方已付、待本人确认） */
  pendingConfirmInCents: number;
  /** 累计待收讫转出（本人已付、待对方确认） */
  pendingConfirmOutCents: number;
  /** 争议中笔数与金额 */
  disputedCount: number;
  disputedCents: number;
  /** 剩余净额 R_p = N_p - I_p + O_p（正=待收，负=还需付） */
  remainingNetCents: number;
  /** 是否超付/争议/存在规则冲突需要财务核对（不自动催反向款） */
  needsReview: boolean;
  reviewReason: string;
}

export interface RemainingTransferSuggestion {
  from: { personKey: string; name: string };
  to: { personKey: string; name: string };
  amountCents: number;
}

export interface RemainingPoolFlow {
  person: { personKey: string; name: string };
  amountCents: number;
}

export interface TransferReconciliation {
  availablePoolCashCents: number;
  remainingPoolCashCents: number;
  poolRemittedInCents: number;
  poolPaidOutCents: number;
  perPerson: TransferReconciliationPerson[];
  remainingSettlement: RemainingTransferSuggestion[];
  remainingExecutablePayouts: RemainingPoolFlow[];
  remainingUnfundedPayables: RemainingPoolFlow[];
  remainingProjectRemittances: RemainingPoolFlow[];
  needsReviewCount: number;
}

export function partyKey(
  party: ITransferParty,
  resolve: (ref: PersonRef) => PersonRef,
): string {
  if (party.kind === 'pool') return 'pool';
  return personKey(resolve({ kind: party.kind, id: party.id! }));
}

export function parseTransferParty(raw: unknown): ITransferParty {
  if (!raw || typeof raw !== 'object') throw new AppError(400, 'bad_request', '转款参与方格式无效');
  const obj = raw as { kind?: unknown; id?: unknown };
  if (obj.kind === 'pool') return { kind: 'pool', id: null };
  if (obj.kind !== 'user' && obj.kind !== 'external') {
    throw new AppError(400, 'bad_request', '转款参与方类型无效');
  }
  const id = String(obj.id ?? '').trim();
  if (!Types.ObjectId.isValid(id)) throw new AppError(400, 'bad_request', '转款参与方 ID 无效');
  return { kind: obj.kind, id: new Types.ObjectId(id) };
}

export function computeTransferReconciliation(input: {
  summary: KernelSummary;
  transfers: (IFinanceTransfer & { _id?: Types.ObjectId })[];
  resolve: (ref: PersonRef) => PersonRef;
  hasUnresolvedConflicts: boolean;
}): TransferReconciliation {
  const { summary, transfers, resolve, hasUnresolvedConflicts } = input;
  const activeStatuses = new Set(['paid_pending_confirm', 'confirmed']);

  const stats = new Map<string, {
    inCents: bigint;
    outCents: bigint;
    pendInCents: bigint;
    pendOutCents: bigint;
    disputedCount: number;
    disputedCents: bigint;
  }>();

  const touch = (k: string) => {
    let row = stats.get(k);
    if (!row) {
      row = { inCents: 0n, outCents: 0n, pendInCents: 0n, pendOutCents: 0n, disputedCount: 0, disputedCents: 0n };
      stats.set(k, row);
    }
    return row;
  };

  let poolIn = 0n;
  let poolOut = 0n;

  for (const tr of transfers) {
    const fk = partyKey(tr.fromParty, resolve);
    const tk = partyKey(tr.toParty, resolve);
    const amt = BigInt(tr.amountCents);
    if (activeStatuses.has(tr.status)) {
      if (fk === 'pool') poolOut += amt;
      else {
        const s = touch(fk);
        s.outCents += amt;
        if (tr.status === 'paid_pending_confirm') s.pendOutCents += amt;
      }
      if (tk === 'pool') poolIn += amt;
      else {
        const s = touch(tk);
        s.inCents += amt;
        if (tr.status === 'paid_pending_confirm') s.pendInCents += amt;
      }
    } else if (tr.status === 'disputed') {
      if (fk !== 'pool') {
        const s = touch(fk);
        s.disputedCount += 1;
        s.disputedCents += amt;
      }
      if (tk !== 'pool') {
        const s = touch(tk);
        s.disputedCount += 1;
        s.disputedCents += amt;
      }
    }
  }

  const perPerson: TransferReconciliationPerson[] = summary.perPerson.map((p) => {
    const s = stats.get(p.personKey) ?? {
      inCents: 0n, outCents: 0n, pendInCents: 0n, pendOutCents: 0n, disputedCount: 0, disputedCents: 0n,
    };
    const netBig = BigInt(p.netCents);
    // R_p = N_p - I_p + O_p
    const remBig = netBig - s.inCents + s.outCents;
    const rem = Number(remBig);
    const overpaid =
      (p.netCents < 0 && rem > 0) ||
      (p.netCents > 0 && rem < 0) ||
      (p.netCents === 0 && rem !== 0);
    const reasons: string[] = [];
    if (overpaid) reasons.push('存在超付或方向反转，请财务人工核对');
    if (s.disputedCount > 0) reasons.push(`有 ${s.disputedCount} 笔争议中转款`);
    if (hasUnresolvedConflicts) reasons.push('存在未裁决人员绑定规则冲突');
    return {
      personKey: p.personKey,
      kind: p.kind,
      id: p.id,
      name: p.name,
      status: p.status,
      netCents: p.netCents,
      receivedCents: Number(s.inCents),
      paidOutCents: Number(s.outCents),
      pendingConfirmInCents: Number(s.pendInCents),
      pendingConfirmOutCents: Number(s.pendOutCents),
      disputedCount: s.disputedCount,
      disputedCents: Number(s.disputedCents),
      remainingNetCents: rem,
      needsReview: reasons.length > 0,
      reviewReason: reasons.join('；'),
    };
  });

  const availBig = BigInt(summary.availablePoolCashCents);
  const remPoolBig = availBig + poolIn - poolOut;

  // 仅对无需人工核对（无超付反转、无争议）的残余净额生成剩余建议转账，严禁对超付人员自动生成反向催款
  const debtors = perPerson
    .filter((p) => !p.needsReview && p.remainingNetCents < 0)
    .map((p) => ({ personKey: p.personKey, name: p.name, rem: BigInt(-p.remainingNetCents) }))
    .sort((a, b) => (b.rem > a.rem ? 1 : b.rem < a.rem ? -1 : a.personKey.localeCompare(b.personKey)));

  const creditors = perPerson
    .filter((p) => !p.needsReview && p.remainingNetCents > 0)
    .map((p) => ({ personKey: p.personKey, name: p.name, rem: BigInt(p.remainingNetCents) }))
    .sort((a, b) => (b.rem > a.rem ? 1 : b.rem < a.rem ? -1 : a.personKey.localeCompare(b.personKey)));

  const remainingSettlement: RemainingTransferSuggestion[] = [];
  let di = 0;
  let ci = 0;
  while (di < debtors.length && ci < creditors.length) {
    const pay = debtors[di].rem < creditors[ci].rem ? debtors[di].rem : creditors[ci].rem;
    if (pay > 0n) {
      remainingSettlement.push({
        from: { personKey: debtors[di].personKey, name: debtors[di].name },
        to: { personKey: creditors[ci].personKey, name: creditors[ci].name },
        amountCents: Number(pay),
      });
      debtors[di].rem -= pay;
      creditors[ci].rem -= pay;
    }
    if (debtors[di].rem === 0n) di++;
    if (creditors[ci].rem === 0n) ci++;
  }

  // 剩余债务人汇回项目公款
  const remainingProjectRemittances: RemainingPoolFlow[] = [];
  let poolCashAvailable = remPoolBig > 0n ? remPoolBig : 0n;
  for (const d of debtors) {
    if (d.rem > 0n) {
      remainingProjectRemittances.push({
        person: { personKey: d.personKey, name: d.name },
        amountCents: Number(d.rem),
      });
      poolCashAvailable += d.rem;
    }
  }

  // 剩余债权人按实际可用公款拨付，不虚增公款额度
  const remainingExecutablePayouts: RemainingPoolFlow[] = [];
  const remainingUnfundedPayables: RemainingPoolFlow[] = [];
  for (const c of creditors) {
    if (c.rem <= 0n) continue;
    const pay = poolCashAvailable >= c.rem ? c.rem : poolCashAvailable;
    if (pay > 0n) {
      remainingExecutablePayouts.push({
        person: { personKey: c.personKey, name: c.name },
        amountCents: Number(pay),
      });
      poolCashAvailable -= pay;
    }
    const gap = c.rem - pay;
    if (gap > 0n) {
      remainingUnfundedPayables.push({
        person: { personKey: c.personKey, name: c.name },
        amountCents: Number(gap),
      });
    }
  }

  return {
    availablePoolCashCents: summary.availablePoolCashCents,
    remainingPoolCashCents: Number(remPoolBig),
    poolRemittedInCents: Number(poolIn),
    poolPaidOutCents: Number(poolOut),
    perPerson,
    remainingSettlement,
    remainingExecutablePayouts,
    remainingUnfundedPayables,
    remainingProjectRemittances,
    needsReviewCount: perPerson.filter((p) => p.needsReview).length,
  };
}

export async function saveTransferFiles(
  files: Express.Multer.File[],
  projectId: Types.ObjectId,
  userId: Types.ObjectId,
  transferId: Types.ObjectId,
): Promise<Types.ObjectId[]> {
  const ids: Types.ObjectId[] = [];
  for (const file of files) {
    const ref = await storeFile(file.path, `${projectId}/${path.basename(file.path)}`, file.mimetype);
    try {
      const doc = await File.create({
        projectId,
        uploadedBy: userId,
        ownerEntityId: transferId,
        purpose: 'finance_transfer',
        filename: fixFilename(file.originalname),
        path: ref,
        mime: file.mimetype,
        size: file.size,
      });
      ids.push(doc._id);
    } catch (error) {
      if (!(await File.exists({ projectId, ownerEntityId: transferId, path: ref }))) {
        await deleteStored(ref, true);
      }
      throw error;
    }
  }
  return ids;
}

export async function serializeTransfers(
  transfers: (FinanceTransferDoc | (IFinanceTransfer & { _id: Types.ObjectId }))[],
  directory: Awaited<ReturnType<typeof loadFinancePeople>>,
) {
  const fileIds = transfers.flatMap((t) => t.attachmentFileIds ?? []);
  const userIds = [
    ...new Set(
      transfers.flatMap((t) => [t.createdBy, t.confirmedBy, t.disputedBy, t.reversedBy].filter(Boolean).map(String)),
    ),
  ];
  const [files, users] = await Promise.all([
    fileIds.length ? File.find({ _id: { $in: fileIds }, pendingDeleteAt: null }).lean() : Promise.resolve([]),
    userIds.length ? User.find({ ...ACTIVE_USER_FILTER, _id: { $in: userIds } }).select('name').lean() : Promise.resolve([]),
  ]);
  const fileById = new Map(files.map((f) => [String(f._id), f]));
  const nameById = new Map(users.map((u) => [String(u._id), u.name]));

  const viewParty = (p: ITransferParty) => {
    if (p.kind === 'pool') return { kind: 'pool' as const, id: null, personKey: 'pool', name: '项目公款池' };
    const ref = { kind: p.kind, id: p.id! };
    const resolved = directory.resolve(ref);
    const v = directory.view(ref);
    return {
      kind: p.kind,
      id: String(p.id),
      personKey: personKey(resolved),
      name: v.name,
    };
  };

  return transfers.map((t) => ({
    id: String(t._id),
    clientOpId: t.clientOpId,
    snapshotVersion: t.snapshotVersion,
    fromParty: viewParty(t.fromParty),
    toParty: viewParty(t.toParty),
    amountCents: t.amountCents,
    transferredAt: t.transferredAt,
    note: t.note,
    attachments: (t.attachmentFileIds ?? []).flatMap((id) => {
      const f = fileById.get(String(id));
      return f ? [{ id: String(id), filename: f.filename }] : [];
    }),
    status: t.status,
    confirmedBy: t.confirmedBy ? String(t.confirmedBy) : null,
    confirmedByName: t.confirmedBy ? nameById.get(String(t.confirmedBy)) ?? '未知' : null,
    confirmedAt: t.confirmedAt ?? null,
    confirmMode: t.confirmMode ?? null,
    confirmSourceNote: t.confirmSourceNote ?? '',
    disputeReason: t.disputeReason ?? '',
    disputedByName: t.disputedBy ? nameById.get(String(t.disputedBy)) ?? '未知' : null,
    disputedAt: t.disputedAt ?? null,
    reversalReason: t.reversalReason ?? '',
    reversedByName: t.reversedBy ? nameById.get(String(t.reversedBy)) ?? '未知' : null,
    reversedAt: t.reversedAt ?? null,
    createdBy: String(t.createdBy),
    createdByName: nameById.get(String(t.createdBy)) ?? '未知',
    createdAt: t.createdAt,
  }));
}

export async function canDownloadTransferFile(
  fileId: Types.ObjectId,
  projectId: Types.ObjectId | undefined,
  ownerEntityId: Types.ObjectId | null | undefined,
  userId: string,
  isSuperAdmin: boolean,
  isFinanceManager: boolean,
): Promise<boolean> {
  if (isSuperAdmin || isFinanceManager) return true;
  if (!projectId) return false;
  const transfer = ownerEntityId
    ? await FinanceTransfer.findOne({ _id: ownerEntityId, projectId, attachmentFileIds: fileId }).lean()
    : await FinanceTransfer.findOne({ projectId, attachmentFileIds: fileId }).lean();
  if (!transfer) return false;
  const matchFrom = transfer.fromParty.kind === 'user' && String(transfer.fromParty.id) === userId;
  const matchTo = transfer.toParty.kind === 'user' && String(transfer.toParty.id) === userId;
  return matchFrom || matchTo;
}
