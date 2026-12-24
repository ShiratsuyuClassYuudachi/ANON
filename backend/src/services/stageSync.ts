import { Types } from 'mongoose';
import { File } from '../models/File';
import {
  StageRundown,
  type IStageAcceptedOverrides,
  type IStageOriginSnapshot,
  type IStageRundownItem,
  type IStageRundownItemOrigin,
  type StageRundownDoc,
} from '../models/StageRundown';
import { StageSignup, type IStageSignupItem, type StageSignupDoc } from '../models/StageSignup';
import { StageSyncProposal } from '../models/StageSyncProposal';
import { StageSyncReceipt, type IStageSyncResultSummary } from '../models/StageSyncReceipt';
import { logActivity } from './activity';
import { assertNotRunning, execOf, rundownJson } from './stageRundowns';
import { deleteStored } from './storage';
import { AppError } from '../utils/errors';

export type SyncDiffField = 'name' | 'durationMin' | 'participantCns';
export type SyncFieldStatus = 'source_changed' | 'conflict';
export type SyncLifecycleKind = 'source_deleted' | 'withdrawn' | 'revoked';

export interface SyncFieldDiff {
  field: SyncDiffField;
  label: string;
  status: SyncFieldStatus;
  baseVal: string | number | string[];
  sourceVal: string | number | string[];
  localVal: string | number | string[];
}

export interface SyncTimeImpact {
  durationDeltaMin: number;
  oldStart: string;
  oldEnd: string;
  newEnd: string;
  affectedFollowingCount: number;
  affectedSamples: Array<{ name: string; oldStart: string; newStart: string }>;
}

export interface SyncAddEntry {
  signupItemId: string;
  signupCode: string;
  name: string;
  programType: string;
  durationMin: number;
  participantCns: string[];
  sourceItemRev: number;
}

export interface SyncUpdateEntry {
  rundownItemId: string;
  rundownIndex: number;
  signupItemId: string;
  signupCode: string;
  rundownItemName: string;
  sourceItemRev: number;
  fields: SyncFieldDiff[];
  timeImpact: SyncTimeImpact | null;
}

export interface SyncLifecycleAlertEntry {
  rundownItemId: string;
  rundownIndex: number;
  signupItemId: string;
  signupCode: string;
  rundownItemName: string;
  kind: SyncLifecycleKind;
  reason: string;
  sourceItemRev: number | null;
}

export interface SyncUnchangedEntry {
  rundownItemId: string;
  signupItemId: string;
  signupCode: string;
  name: string;
  autoMergeBase: boolean;
  sourceItemRev: number;
}

export interface SyncIneligibleEntry {
  signupItemId: string;
  signupCode: string;
  name: string;
  reason: string;
}

export interface StageSyncPreviewResult {
  signupId: string;
  signupName: string;
  rundownId: string | null;
  rundownName: string | null;
  rundownRev: number | null;
  rundownRunning: boolean;
  sourceItemRevs: Record<string, number>;
  adds: SyncAddEntry[];
  sourceChanges: SyncUpdateEntry[];
  conflicts: SyncUpdateEntry[];
  lifecycleAlerts: SyncLifecycleAlertEntry[];
  unchanged: SyncUnchangedEntry[];
  ineligibleItems: SyncIneligibleEntry[];
  summary: {
    addCount: number;
    sourceChangedCount: number;
    conflictCount: number;
    lifecycleAlertCount: number;
    unchangedCount: number;
    autoMergeCount: number;
    ineligibleCount: number;
  };
}

export interface StageSignupItemSyncSummary {
  state: 'unscheduled' | 'synced' | 'diff_pending';
  linkedRundowns: Array<{
    rundownId: string;
    rundownName: string;
    rundownItemId: string;
    state: 'synced' | 'diff_pending';
  }>;
}

const FIELD_LABEL: Record<SyncDiffField, string> = {
  name: '节目名',
  durationMin: '时长',
  participantCns: '演员 CN',
};

function normCns(arr: string[] | undefined): string[] {
  return (arr ?? []).map((s) => s.trim()).filter(Boolean);
}

function itemParticipantCns(item: { participants?: Array<{ cn: string }> }): string[] {
  return normCns((item.participants ?? []).map((p) => p.cn));
}

function eqField(field: SyncDiffField, a: unknown, b: unknown): boolean {
  if (field === 'participantCns') {
    const aa = normCns(a as string[] | undefined);
    const bb = normCns(b as string[] | undefined);
    return aa.length === bb.length && aa.every((v, i) => v === bb[i]);
  }
  if (field === 'durationMin') return Number(a) === Number(b);
  return String(a ?? '').trim() === String(b ?? '').trim();
}

function isApprovedActive(it: IStageSignupItem): boolean {
  return it.status === 'approved' && !it.withdrawnAt;
}

function ineligibleReason(it: IStageSignupItem): string {
  if (it.withdrawnAt) return '已退演';
  if (it.isWaitlist && it.status === 'pending') return '候补中，尚未录用';
  if (it.status === 'rejected') return '已标记不通过';
  return '尚未录用';
}

function pad2(n: number) {
  return String(n).padStart(2, '0');
}

function hhmm(d: Date): string {
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function computeScheduleBounds(startAt: Date, items: Array<{ durationMin: number; changeoverMin?: number }>) {
  let cursor = startAt.getTime();
  return items.map((it, idx) => {
    if (idx > 0) {
      const prevGap = Math.max(0, items[idx - 1].changeoverMin ?? 0);
      cursor += prevGap * 60_000;
    }
    const start = new Date(cursor);
    const end = new Date(cursor + it.durationMin * 60_000);
    cursor = end.getTime();
    return { start, end };
  });
}

function buildSnapshot(src: IStageSignupItem, at: Date): IStageOriginSnapshot {
  return {
    name: src.name.trim(),
    durationMin: src.durationMin,
    participantCns: itemParticipantCns(src),
    programType: src.programType ?? '',
    syncedAt: at,
    sourceItemRev: src.rev ?? 1,
  };
}

function diffLinkedItem(
  rItem: IStageRundownItem,
  src: IStageSignupItem,
): { diffs: SyncFieldDiff[]; autoMergeBase: boolean } {
  const origin = rItem.origin!;
  const base = origin.lastSyncedSource;
  const accepted = origin.acceptedLocalOverrides ?? {};

  const sourceValues: Record<SyncDiffField, string | number | string[]> = {
    name: src.name.trim(),
    durationMin: src.durationMin,
    participantCns: itemParticipantCns(src),
  };
  const localValues: Record<SyncDiffField, string | number | string[]> = {
    name: rItem.name.trim(),
    durationMin: rItem.durationMin,
    participantCns: itemParticipantCns(rItem),
  };
  const baseValues: Record<SyncDiffField, string | number | string[]> = {
    name: (base.name ?? '').trim(),
    durationMin: base.durationMin,
    participantCns: normCns(base.participantCns),
  };

  const diffs: SyncFieldDiff[] = [];
  let autoMergeBase = false;

  for (const field of ['name', 'durationMin', 'participantCns'] as SyncDiffField[]) {
    const srcVal = sourceValues[field];
    const locVal = localValues[field];
    const baseVal = baseValues[field];
    const accVal = accepted[field];

    if (eqField(field, srcVal, locVal)) {
      if (!eqField(field, srcVal, baseVal)) autoMergeBase = true;
      continue;
    }
    if (eqField(field, srcVal, baseVal)) {
      // 报名未改，仅编排侧人工修改 -> 保留人工编排
      continue;
    }
    if (accVal !== undefined && eqField(field, srcVal, accVal)) {
      // 源值仍等于上次显式选择「保留编排」时的源值指纹 -> 不重复误报冲突
      continue;
    }
    if (eqField(field, locVal, baseVal)) {
      diffs.push({ field, label: FIELD_LABEL[field], status: 'source_changed', baseVal, sourceVal: srcVal, localVal: locVal });
    } else {
      diffs.push({ field, label: FIELD_LABEL[field], status: 'conflict', baseVal, sourceVal: srcVal, localVal: locVal });
    }
  }
  return { diffs, autoMergeBase };
}

export function previewStageSync(params: {
  signup: StageSignupDoc;
  rundown: StageRundownDoc | null;
  itemIds?: string[];
}): StageSyncPreviewResult {
  const { signup, rundown } = params;
  const sourceById = new Map<string, IStageSignupItem>(
    signup.items.map((it) => [it._id.toString(), it]),
  );

  // 未传 itemIds 时，默认选取全部已录用未退演条目；传了空数组则不自动新增
  const requestedIds = Array.isArray(params.itemIds)
    ? [...new Set(params.itemIds.map((x) => String(x ?? '').trim()).filter(Boolean))]
    : signup.items.filter(isApprovedActive).map((it) => it._id.toString());

  const sourceItemRevs: Record<string, number> = {};
  const adds: SyncAddEntry[] = [];
  const sourceChanges: SyncUpdateEntry[] = [];
  const conflicts: SyncUpdateEntry[] = [];
  const lifecycleAlerts: SyncLifecycleAlertEntry[] = [];
  const unchanged: SyncUnchangedEntry[] = [];
  const ineligibleItems: SyncIneligibleEntry[] = [];

  if (!rundown) {
    for (const id of requestedIds) {
      const src = sourceById.get(id);
      if (!src) {
        ineligibleItems.push({ signupItemId: id, signupCode: '', name: '（已删除条目）', reason: '报名条目已不存在' });
        continue;
      }
      sourceItemRevs[id] = src.rev ?? 1;
      if (!isApprovedActive(src)) {
        ineligibleItems.push({
          signupItemId: id,
          signupCode: src.code ?? '',
          name: src.name,
          reason: ineligibleReason(src),
        });
        continue;
      }
      adds.push({
        signupItemId: id,
        signupCode: src.code ?? '',
        name: src.name.trim(),
        programType: src.programType ?? '',
        durationMin: src.durationMin,
        participantCns: itemParticipantCns(src),
        sourceItemRev: src.rev ?? 1,
      });
    }
    return {
      signupId: signup._id.toString(),
      signupName: signup.name,
      rundownId: null,
      rundownName: null,
      rundownRev: null,
      rundownRunning: false,
      sourceItemRevs,
      adds,
      sourceChanges,
      conflicts,
      lifecycleAlerts,
      unchanged,
      ineligibleItems,
      summary: {
        addCount: adds.length,
        sourceChangedCount: 0,
        conflictCount: 0,
        lifecycleAlertCount: 0,
        unchangedCount: 0,
        autoMergeCount: 0,
        ineligibleCount: ineligibleItems.length,
      },
    };
  }

  const bounds = computeScheduleBounds(rundown.startAt, rundown.items);
  const linkedBySignupItemId = new Map<string, { item: IStageRundownItem; idx: number }>();

  rundown.items.forEach((rItem, idx) => {
    const origin = rItem.origin;
    if (!origin || !origin.signupId.equals(signup._id)) return;
    const sid = origin.signupItemId.toString();
    linkedBySignupItemId.set(sid, { item: rItem, idx });

    const src = sourceById.get(sid);
    if (!src) {
      lifecycleAlerts.push({
        rundownItemId: rItem._id.toString(),
        rundownIndex: idx,
        signupItemId: sid,
        signupCode: origin.signupCode ?? '',
        rundownItemName: rItem.name,
        kind: 'source_deleted',
        reason: '报名条目已从批次删除',
        sourceItemRev: null,
      });
      return;
    }

    sourceItemRevs[sid] = src.rev ?? 1;

    if (src.withdrawnAt) {
      lifecycleAlerts.push({
        rundownItemId: rItem._id.toString(),
        rundownIndex: idx,
        signupItemId: sid,
        signupCode: src.code || origin.signupCode || '',
        rundownItemName: rItem.name,
        kind: 'withdrawn',
        reason: src.withdrawnReason ? `演员已退演（${src.withdrawnReason}）` : '演员已退演',
        sourceItemRev: src.rev ?? 1,
      });
      return;
    }

    if (src.status !== 'approved') {
      lifecycleAlerts.push({
        rundownItemId: rItem._id.toString(),
        rundownIndex: idx,
        signupItemId: sid,
        signupCode: src.code || origin.signupCode || '',
        rundownItemName: rItem.name,
        kind: 'revoked',
        reason: src.status === 'rejected' ? '报名已改为不通过' : src.isWaitlist ? '报名已转回候补' : '报名已撤销录用',
        sourceItemRev: src.rev ?? 1,
      });
      return;
    }

    const { diffs, autoMergeBase } = diffLinkedItem(rItem, src);
    if (diffs.length === 0) {
      unchanged.push({
        rundownItemId: rItem._id.toString(),
        signupItemId: sid,
        signupCode: src.code || origin.signupCode || '',
        name: rItem.name,
        autoMergeBase,
        sourceItemRev: src.rev ?? 1,
      });
      return;
    }

    const durationDiff = diffs.find((d) => d.field === 'durationMin');
    let timeImpact: SyncTimeImpact | null = null;
    if (durationDiff) {
      const delta = Number(durationDiff.sourceVal) - Number(durationDiff.localVal);
      const b = bounds[idx];
      const newEnd = new Date(b.end.getTime() + delta * 60_000);
      const following = rundown.items.slice(idx + 1);
      const samples = following.slice(0, 5).map((f, offset) => {
        const fb = bounds[idx + 1 + offset];
        return {
          name: f.name,
          oldStart: hhmm(fb.start),
          newStart: hhmm(new Date(fb.start.getTime() + delta * 60_000)),
        };
      });
      timeImpact = {
        durationDeltaMin: delta,
        oldStart: hhmm(b.start),
        oldEnd: hhmm(b.end),
        newEnd: hhmm(newEnd),
        affectedFollowingCount: following.length,
        affectedSamples: samples,
      };
    }

    const entry: SyncUpdateEntry = {
      rundownItemId: rItem._id.toString(),
      rundownIndex: idx,
      signupItemId: sid,
      signupCode: src.code || origin.signupCode || '',
      rundownItemName: rItem.name,
      sourceItemRev: src.rev ?? 1,
      fields: diffs,
      timeImpact,
    };
    if (diffs.some((d) => d.status === 'conflict')) conflicts.push(entry);
    else sourceChanges.push(entry);
  });

  // 本次勾选且未关联到本流程单的条目
  for (const id of requestedIds) {
    if (linkedBySignupItemId.has(id)) continue;
    const src = sourceById.get(id);
    if (!src) {
      ineligibleItems.push({ signupItemId: id, signupCode: '', name: '（已删除条目）', reason: '报名条目已不存在' });
      continue;
    }
    sourceItemRevs[id] = src.rev ?? 1;
    if (!isApprovedActive(src)) {
      ineligibleItems.push({
        signupItemId: id,
        signupCode: src.code ?? '',
        name: src.name,
        reason: ineligibleReason(src),
      });
      continue;
    }
    adds.push({
      signupItemId: id,
      signupCode: src.code ?? '',
      name: src.name.trim(),
      programType: src.programType ?? '',
      durationMin: src.durationMin,
      participantCns: itemParticipantCns(src),
      sourceItemRev: src.rev ?? 1,
    });
  }

  return {
    signupId: signup._id.toString(),
    signupName: signup.name,
    rundownId: rundown._id.toString(),
    rundownName: rundown.name,
    rundownRev: rundown.rev ?? 1,
    rundownRunning: execOf(rundown).status === 'running',
    sourceItemRevs,
    adds,
    sourceChanges,
    conflicts,
    lifecycleAlerts,
    unchanged,
    ineligibleItems,
    summary: {
      addCount: adds.length,
      sourceChangedCount: sourceChanges.length,
      conflictCount: conflicts.length,
      lifecycleAlertCount: lifecycleAlerts.length,
      unchangedCount: unchanged.length,
      autoMergeCount: unchanged.filter((u) => u.autoMergeBase).length,
      ineligibleCount: ineligibleItems.length,
    },
  };
}

interface DecisionInput {
  action: 'add' | 'update' | 'merge_base' | 'detach' | 'remove' | 'skip';
  signupItemId?: string;
  rundownItemId?: string;
  insertAt?: number;
  fieldChoices?: Partial<Record<SyncDiffField, 'use_source' | 'keep_local'>>;
}

function buildPlainItemFromSource(
  signupId: Types.ObjectId,
  src: IStageSignupItem,
  at: Date,
): IStageRundownItem {
  const cns = itemParticipantCns(src);
  return {
    _id: new Types.ObjectId(),
    name: src.name.trim(),
    durationMin: src.durationMin,
    changeoverMin: 0,
    cueNote: '',
    // 严格白名单：不复制联系方式与报名备注
    participants: cns.map((cn) => ({ cn, contact: '' })),
    attachmentIds: [],
    note: '',
    origin: {
      signupId,
      signupItemId: src._id,
      signupCode: src.code ?? '',
      lastSyncedSource: buildSnapshot(src, at),
    },
  };
}

function cloneRawItem(it: IStageRundownItem): Record<string, unknown> {
  return {
    _id: it._id,
    name: it.name,
    durationMin: it.durationMin,
    changeoverMin: it.changeoverMin ?? 0,
    cueNote: it.cueNote ?? '',
    participants: (it.participants ?? []).map((p) => ({ cn: p.cn, contact: p.contact })),
    attachmentIds: [...(it.attachmentIds ?? [])],
    note: it.note ?? '',
    origin: it.origin
      ? {
          signupId: it.origin.signupId,
          signupItemId: it.origin.signupItemId,
          signupCode: it.origin.signupCode ?? '',
          lastSyncedSource: {
            name: it.origin.lastSyncedSource.name,
            durationMin: it.origin.lastSyncedSource.durationMin,
            participantCns: [...(it.origin.lastSyncedSource.participantCns ?? [])],
            programType: it.origin.lastSyncedSource.programType ?? '',
            syncedAt: it.origin.lastSyncedSource.syncedAt,
            sourceItemRev: it.origin.lastSyncedSource.sourceItemRev ?? 1,
          },
          ...(it.origin.acceptedLocalOverrides
            ? {
                acceptedLocalOverrides: {
                  ...(it.origin.acceptedLocalOverrides.name !== undefined
                    ? { name: it.origin.acceptedLocalOverrides.name }
                    : {}),
                  ...(it.origin.acceptedLocalOverrides.durationMin !== undefined
                    ? { durationMin: it.origin.acceptedLocalOverrides.durationMin }
                    : {}),
                  ...(it.origin.acceptedLocalOverrides.participantCns !== undefined
                    ? { participantCns: [...it.origin.acceptedLocalOverrides.participantCns] }
                    : {}),
                },
              }
            : {}),
        }
      : null,
  };
}

async function deleteOrphanFiles(ids: Types.ObjectId[]) {
  if (ids.length === 0) return;
  const files = await File.find({ _id: { $in: ids } });
  for (const f of files) await deleteStored(f.path).catch(() => {});
  await File.deleteMany({ _id: { $in: files.map((f) => f._id) } });
}

export async function applyStageSync(params: {
  projectId: Types.ObjectId;
  userId: string;
  userName: string;
  signup: StageSignupDoc;
  body: Record<string, unknown>;
}) {
  const { projectId, userId, userName, signup, body } = params;
  const clientOpId = String(body.clientOpId ?? '').trim().slice(0, 120);
  if (!clientOpId) throw new AppError(400, 'bad_request', '缺少 clientOpId 幂等键');

  // 1. 幂等回执查询
  const existingReceipt = await StageSyncReceipt.findOne({ projectId, signupId: signup._id, clientOpId }).lean();
  if (existingReceipt) {
    const rd = await StageRundown.findOne({ _id: existingReceipt.rundownId, projectId });
    return {
      deduplicated: true,
      ...existingReceipt.resultSummary,
      rundown: rd ? await rundownJson(rd) : null,
    };
  }

  // 2. 校验报名项修订号快照
  const sourceById = new Map<string, IStageSignupItem>(signup.items.map((it) => [it._id.toString(), it]));
  const rawRevs = body.sourceItemRevs;
  if (!rawRevs || typeof rawRevs !== 'object' || Array.isArray(rawRevs)) {
    throw new AppError(400, 'bad_request', '缺少 sourceItemRevs 修订号映射');
  }
  const expectedRevs = rawRevs as Record<string, unknown>;
  for (const [sid, exp] of Object.entries(expectedRevs)) {
    const src = sourceById.get(sid);
    if (!src) throw new AppError(409, 'sync_stale', '报名条目已发生变化（存在已删除条目），请刷新差异预览');
    if ((src.rev ?? 1) !== Number(exp)) {
      throw new AppError(409, 'sync_stale', `报名条目「${src.code || src.name}」已更新，请刷新差异预览`);
    }
  }

  const decisions = Array.isArray(body.decisions) ? (body.decisions as DecisionInput[]) : [];
  const now = new Date();
  let createdCount = 0;
  let updatedCount = 0;
  let removedCount = 0;
  let unlinkedCount = 0;
  let skippedCount = 0;
  let finalRundown: StageRundownDoc;
  let removedAttachmentIds: Types.ObjectId[] = [];

  if (body.createRundown && typeof body.createRundown === 'object') {
    const cr = body.createRundown as Record<string, unknown>;
    const name = String(cr.name ?? '').trim();
    if (!name) throw new AppError(400, 'bad_request', '流程单名称不能为空');
    const startAt = new Date(String(cr.startAt ?? ''));
    if (Number.isNaN(startAt.getTime())) throw new AppError(400, 'bad_request', '流程单开始时间无效');

    const addedSet = new Set<string>();
    const newItems: IStageRundownItem[] = [];
    for (const dec of decisions) {
      if (dec.action === 'skip') {
        skippedCount += 1;
        continue;
      }
      if (dec.action !== 'add') continue;
      const sid = String(dec.signupItemId ?? '');
      if (!sid || addedSet.has(sid)) continue;
      const src = sourceById.get(sid);
      if (!src || !isApprovedActive(src)) {
        throw new AppError(409, 'sync_stale', '所选报名条目已不是已录用状态，请刷新差异预览');
      }
      addedSet.add(sid);
      newItems.push(buildPlainItemFromSource(signup._id, src, now));
      createdCount += 1;
    }

    finalRundown = await StageRundown.create({
      projectId,
      name,
      startAt,
      note: String(cr.note ?? '').trim(),
      rev: 1,
      items: newItems,
      createdBy: new Types.ObjectId(userId),
    });
  } else {
    const rundownId = String(body.rundownId ?? '').trim();
    if (!rundownId || !Types.ObjectId.isValid(rundownId)) {
      throw new AppError(400, 'bad_request', '缺少有效的目标流程单');
    }
    const expectedRundownRev = Number(body.rundownRev);
    if (!Number.isInteger(expectedRundownRev) || expectedRundownRev < 1) {
      throw new AppError(400, 'bad_request', '缺少有效的 rundownRev');
    }
    const rundown = await StageRundown.findOne({ _id: rundownId, projectId });
    if (!rundown) throw new AppError(404, 'not_found', '流程单不存在');
    assertNotRunning(rundown);
    const currentRev = rundown.rev ?? 1;
    if (currentRev !== expectedRundownRev) {
      throw new AppError(409, 'sync_stale', '流程单已被他人修改，请刷新差异预览后再应用');
    }

    const nextItems = rundown.items.map(cloneRawItem);
    const linkedIds = new Set<string>();
    for (const it of nextItems) {
      const origin = it.origin as IStageRundownItemOrigin | null;
      if (origin && origin.signupId.equals(signup._id)) {
        linkedIds.add(origin.signupItemId.toString());
      }
    }
    const removeIds = new Set<string>();

    for (const dec of decisions) {
      if (dec.action === 'skip') {
        skippedCount += 1;
        continue;
      }
      if (dec.action === 'add') {
        const sid = String(dec.signupItemId ?? '');
        if (!sid || linkedIds.has(sid)) {
          skippedCount += 1;
          continue;
        }
        const src = sourceById.get(sid);
        if (!src || !isApprovedActive(src)) {
          throw new AppError(409, 'sync_stale', '所选报名条目已不是已录用状态，请刷新差异预览');
        }
        const plain = cloneRawItem(buildPlainItemFromSource(signup._id, src, now));
        const insertAt =
          dec.insertAt !== undefined && Number.isInteger(dec.insertAt) && dec.insertAt >= 0
            ? Math.min(dec.insertAt, nextItems.length)
            : nextItems.length;
        nextItems.splice(insertAt, 0, plain);
        linkedIds.add(sid);
        createdCount += 1;
        continue;
      }

      const rid = String(dec.rundownItemId ?? '');
      const targetIdx = nextItems.findIndex((it) => String(it._id) === rid);
      if (targetIdx < 0) {
        throw new AppError(409, 'sync_stale', '关联的流程项已被移除，请刷新差异预览');
      }
      const target = nextItems[targetIdx];
      const origin = target.origin as IStageRundownItemOrigin | null;

      if (dec.action === 'detach') {
        target.origin = null;
        unlinkedCount += 1;
        continue;
      }
      if (dec.action === 'remove') {
        removeIds.add(rid);
        removedAttachmentIds.push(...((target.attachmentIds as Types.ObjectId[]) ?? []));
        removedCount += 1;
        continue;
      }
      if (!origin || !origin.signupId.equals(signup._id)) continue;
      const src = sourceById.get(origin.signupItemId.toString());
      if (!src) throw new AppError(409, 'sync_stale', '报名条目已删除，请刷新差异预览');

      if (dec.action === 'merge_base') {
        origin.signupCode = src.code || origin.signupCode;
        origin.lastSyncedSource = buildSnapshot(src, now);
        updatedCount += 1;
        continue;
      }
      if (dec.action === 'update') {
        const fakeDocItem = {
          name: String(target.name),
          durationMin: Number(target.durationMin),
          participants: target.participants as Array<{ cn: string; contact: string }>,
          origin,
        } as IStageRundownItem;
        const { diffs } = diffLinkedItem(fakeDocItem, src);
        const choices = dec.fieldChoices ?? {};
        const overrides: IStageAcceptedOverrides = { ...(origin.acceptedLocalOverrides ?? {}) };

        for (const d of diffs) {
          const choice = choices[d.field] ?? (d.status === 'source_changed' ? 'use_source' : undefined);
          if (!choice) {
            throw new AppError(400, 'bad_request', `冲突字段「${d.label}」须明确选择采用报名或保留编排`);
          }
          if (choice === 'use_source') {
            if (d.field === 'name') {
              target.name = src.name.trim();
              delete overrides.name;
            } else if (d.field === 'durationMin') {
              target.durationMin = src.durationMin;
              delete overrides.durationMin;
            } else if (d.field === 'participantCns') {
              target.participants = itemParticipantCns(src).map((cn) => ({ cn, contact: '' }));
              delete overrides.participantCns;
            }
          } else {
            if (d.field === 'name') overrides.name = src.name.trim();
            else if (d.field === 'durationMin') overrides.durationMin = src.durationMin;
            else if (d.field === 'participantCns') overrides.participantCns = itemParticipantCns(src);
          }
        }

        origin.signupCode = src.code || origin.signupCode;
        origin.lastSyncedSource = buildSnapshot(src, now);
        origin.acceptedLocalOverrides = Object.keys(overrides).length > 0 ? overrides : undefined;
        updatedCount += 1;
      }
    }

    const filteredItems = removeIds.size > 0 ? nextItems.filter((it) => !removeIds.has(String(it._id))) : nextItems;
    const revFilter =
      currentRev === 1 ? { $or: [{ rev: 1 }, { rev: { $exists: false } }] } : { rev: currentRev };

    const updated = await StageRundown.findOneAndUpdate(
      { _id: rundown._id, projectId, 'execution.status': { $ne: 'running' }, ...revFilter },
      { $set: { items: filteredItems, rev: currentRev + 1, updatedAt: now } },
      { new: true },
    );
    if (!updated) {
      throw new AppError(409, 'sync_stale', '流程单已更新或进入执行中，请刷新差异预览后重试');
    }
    finalRundown = updated;
    if (removedAttachmentIds.length > 0) {
      await deleteOrphanFiles(removedAttachmentIds);
    }
  }

  const resultSummary: IStageSyncResultSummary = {
    createdCount,
    updatedCount,
    removedCount,
    unlinkedCount,
    skippedCount,
    rundownRev: finalRundown.rev ?? 1,
  };

  try {
    await StageSyncReceipt.create({
      projectId,
      signupId: signup._id,
      rundownId: finalRundown._id,
      clientOpId,
      resultSummary,
      createdBy: new Types.ObjectId(userId),
      expiresAt: new Date(now.getTime() + 7 * 86400 * 1000),
    });
  } catch (e) {
    if ((e as { code?: number }).code === 11000) {
      const winner = await StageSyncReceipt.findOne({ projectId, signupId: signup._id, clientOpId }).lean();
      if (winner) {
        const rd = await StageRundown.findOne({ _id: winner.rundownId, projectId });
        return { deduplicated: true, ...winner.resultSummary, rundown: rd ? await rundownJson(rd) : null };
      }
    }
    throw e;
  }

  // 若来自待接收选单，标记为已应用
  const proposalId = String(body.proposalId ?? '').trim();
  if (proposalId && Types.ObjectId.isValid(proposalId)) {
    await StageSyncProposal.findOneAndUpdate(
      { _id: proposalId, projectId, status: 'pending' },
      {
        $set: {
          status: 'applied',
          resolvedBy: new Types.ObjectId(userId),
          resolvedAt: now,
          appliedRundownId: finalRundown._id,
        },
      },
    );
  }

  logActivity({
    projectId,
    actorId: userId,
    type: 'stage_signup:sync_rundown',
    message: `${userName}将报名批次「${signup.name}」同步至流程单「${finalRundown.name}」（新增 ${createdCount} / 更新 ${updatedCount} / 移除 ${removedCount} / 解绑 ${unlinkedCount}）`,
    sourceType: 'stage_rundown',
    sourceId: finalRundown._id,
  });

  return {
    deduplicated: false,
    ...resultSummary,
    rundown: await rundownJson(finalRundown),
  };
}

// ---------- 维度 4：排期同步状态聚合 ----------

export async function buildSignupSyncSummaryMap(
  projectId: Types.ObjectId,
  signup: StageSignupDoc,
): Promise<Map<string, StageSignupItemSyncSummary>> {
  const rundowns = await StageRundown.find({
    projectId,
    'items.origin.signupId': signup._id,
  });
  const map = new Map<string, StageSignupItemSyncSummary>();
  if (rundowns.length === 0) return map;

  const sourceById = new Map<string, IStageSignupItem>(signup.items.map((it) => [it._id.toString(), it]));

  for (const rd of rundowns) {
    for (const rItem of rd.items) {
      const origin = rItem.origin;
      if (!origin || !origin.signupId.equals(signup._id)) continue;
      const sid = origin.signupItemId.toString();
      const src = sourceById.get(sid);
      let itemState: 'synced' | 'diff_pending' = 'synced';
      if (!src || src.withdrawnAt || src.status !== 'approved') {
        itemState = 'diff_pending';
      } else {
        const { diffs } = diffLinkedItem(rItem, src);
        if (diffs.length > 0) itemState = 'diff_pending';
      }
      const prev = map.get(sid) ?? { state: 'synced', linkedRundowns: [] };
      prev.linkedRundowns.push({
        rundownId: rd._id.toString(),
        rundownName: rd.name,
        rundownItemId: rItem._id.toString(),
        state: itemState,
      });
      if (itemState === 'diff_pending') prev.state = 'diff_pending';
      map.set(sid, prev);
    }
  }
  return map;
}

// ---------- 老流程单无 origin 节目认领关联 ----------

function normTitle(s: string): string {
  return s.trim().toLowerCase().replace(/[\s《》「」【】()（）·—\-_:：]/g, '');
}

function diceSimilarity(a: string, b: string): number {
  const na = normTitle(a);
  const nb = normTitle(b);
  if (!na || !nb) return 0;
  if (na === nb) return 1;
  if (na.includes(nb) || nb.includes(na)) return 0.78;
  if (na.length < 2 || nb.length < 2) return 0;
  const bigrams = new Map<string, number>();
  for (let i = 0; i < na.length - 1; i++) {
    const g = na.slice(i, i + 2);
    bigrams.set(g, (bigrams.get(g) ?? 0) + 1);
  }
  let overlap = 0;
  for (let i = 0; i < nb.length - 1; i++) {
    const g = nb.slice(i, i + 2);
    const cnt = bigrams.get(g) ?? 0;
    if (cnt > 0) {
      overlap++;
      bigrams.set(g, cnt - 1);
    }
  }
  return (2 * overlap) / (na.length - 1 + nb.length - 1);
}

export async function listClaimCandidates(
  projectId: Types.ObjectId,
  rundown: StageRundownDoc,
  signupId?: string,
) {
  const unlinked = rundown.items.filter((it) => !it.origin);
  if (unlinked.length === 0) return { rundownId: rundown._id.toString(), rundownRev: rundown.rev ?? 1, items: [] };

  const filter: Record<string, unknown> = { projectId };
  if (signupId && Types.ObjectId.isValid(signupId)) filter._id = new Types.ObjectId(signupId);
  const signups = await StageSignup.find(filter);

  const alreadyLinked = new Set<string>(
    rundown.items
      .filter((it) => Boolean(it.origin))
      .map((it) => `${it.origin!.signupId.toString()}:${it.origin!.signupItemId.toString()}`),
  );

  const items = unlinked.map((rItem) => {
    const candidates: Array<{
      signupId: string;
      signupName: string;
      signupItemId: string;
      signupCode: string;
      name: string;
      durationMin: number;
      participantCns: string[];
      status: string;
      score: number;
    }> = [];

    for (const s of signups) {
      for (const sItem of s.items) {
        const key = `${s._id.toString()}:${sItem._id.toString()}`;
        if (alreadyLinked.has(key)) continue;
        const score = diceSimilarity(rItem.name, sItem.name);
        if (score >= 0.35 || (sItem.durationMin === rItem.durationMin && score >= 0.2)) {
          candidates.push({
            signupId: s._id.toString(),
            signupName: s.name,
            signupItemId: sItem._id.toString(),
            signupCode: sItem.code ?? '',
            name: sItem.name,
            durationMin: sItem.durationMin,
            participantCns: itemParticipantCns(sItem),
            status: sItem.withdrawnAt ? 'withdrawn' : sItem.isWaitlist ? 'waitlist' : sItem.status,
            score: Math.round(score * 100) / 100,
          });
        }
      }
    }
    candidates.sort((a, b) => b.score - a.score || Math.abs(a.durationMin - rItem.durationMin) - Math.abs(b.durationMin - rItem.durationMin));
    return {
      rundownItemId: rItem._id.toString(),
      name: rItem.name,
      durationMin: rItem.durationMin,
      candidates: candidates.slice(0, 5),
    };
  });

  return {
    rundownId: rundown._id.toString(),
    rundownRev: rundown.rev ?? 1,
    items,
  };
}

export async function applyClaimLinks(params: {
  projectId: Types.ObjectId;
  rundown: StageRundownDoc;
  links: Array<{ rundownItemId: string; signupId: string; signupItemId: string }>;
  expectedRundownRev?: number;
}) {
  const { projectId, rundown, links, expectedRundownRev } = params;
  assertNotRunning(rundown);
  const currentRev = rundown.rev ?? 1;
  if (expectedRundownRev !== undefined && Number(expectedRundownRev) !== currentRev) {
    throw new AppError(409, 'sync_stale', '流程单已更新，请刷新候选列表后再认领');
  }

  const signupIds = [...new Set(links.map((l) => l.signupId).filter((id) => Types.ObjectId.isValid(id)))];
  const signups = await StageSignup.find({ _id: { $in: signupIds }, projectId });
  const signupMap = new Map(signups.map((s) => [s._id.toString(), s]));

  const nextItems = rundown.items.map(cloneRawItem);
  const usedSignupKeys = new Set<string>(
    nextItems
      .filter((it) => Boolean(it.origin))
      .map((it) => {
        const o = it.origin as IStageRundownItemOrigin;
        return `${o.signupId.toString()}:${o.signupItemId.toString()}`;
      }),
  );

  const now = new Date();
  let linkedCount = 0;
  for (const link of links) {
    const rItem = nextItems.find((it) => String(it._id) === link.rundownItemId);
    if (!rItem || rItem.origin) continue;
    const signup = signupMap.get(link.signupId);
    if (!signup) continue;
    const sItem = signup.items.id(link.signupItemId);
    if (!sItem) continue;
    const key = `${signup._id.toString()}:${sItem._id.toString()}`;
    if (usedSignupKeys.has(key)) {
      throw new AppError(409, 'duplicate_link', `报名条目「${sItem.code || sItem.name}」已关联到其他流程项`);
    }
    rItem.origin = {
      signupId: signup._id,
      signupItemId: sItem._id,
      signupCode: sItem.code ?? '',
      lastSyncedSource: buildSnapshot(sItem, now),
    };
    usedSignupKeys.add(key);
    linkedCount += 1;
  }

  if (linkedCount === 0) {
    return { linkedCount: 0, rundown: await rundownJson(rundown) };
  }

  const revFilter =
    currentRev === 1 ? { $or: [{ rev: 1 }, { rev: { $exists: false } }] } : { rev: currentRev };
  const updated = await StageRundown.findOneAndUpdate(
    { _id: rundown._id, projectId, 'execution.status': { $ne: 'running' }, ...revFilter },
    { $set: { items: nextItems, rev: currentRev + 1, updatedAt: now } },
    { new: true },
  );
  if (!updated) throw new AppError(409, 'sync_stale', '流程单已更新，请刷新候选列表后再认领');
  return { linkedCount, rundown: await rundownJson(updated) };
}
