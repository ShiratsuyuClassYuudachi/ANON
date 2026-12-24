import { createHash } from 'crypto';
import { Types } from 'mongoose';
import { StageAuditionMedia } from '../models/StageAuditionMedia';
import { StagePublicToken } from '../models/StagePublicToken';
import {
  StageSignup,
  type IStageSignupConstraints,
  type IStageSignupItem,
  type IStageSignupPrimaryContact,
  type StageSignupCompleteness,
  type StageSignupDoc,
  type StageSignupSource,
} from '../models/StageSignup';
import { appendAuditionMediaVersion, normalizeFormConfig, serializeAuditionMediaList, type SerializedAuditionMedia } from './stagePublic';
import { buildSignupSyncSummaryMap, type StageSignupItemSyncSummary } from './stageSync';
import { buildSignupDeliverableSummaryMap, type StageDeliverableSummaryView } from './stageDeliverables';
import { StageSignupImportPreview } from '../models/StageSignupImportPreview';
import { StageSignupImportReceipt } from '../models/StageSignupImportReceipt';
import type { IStageParticipant } from '../models/StageRundown';
import { ACTIVE_USER_FILTER, User } from '../models/User';
import { AppError } from '../utils/errors';
import type { StageSignupAccess } from './stageAccess';

export const IMPORT_COLUMN_KEYS = [
  'code',
  'name',
  'programType',
  'durationMin',
  'participants',
  'primaryContactName',
  'primaryContact',
  'auditionUrl',
  'unavailableSlots',
  'minChangeoverMin',
  'propsNote',
  'venueNote',
  'note',
  'ignore',
] as const;

export type ImportColumnKey = (typeof IMPORT_COLUMN_KEYS)[number];

export interface SignupItemInput {
  itemId?: Types.ObjectId;
  name: string;
  durationMin: number;
  participants: IStageParticipant[];
  note: string;
  programType?: string;
  primaryContact?: Partial<IStageSignupPrimaryContact>;
  auditionUrl?: string;
  constraints?: Partial<IStageSignupConstraints>;
  completeness?: StageSignupCompleteness;
  currentAuditionVersion?: number;
  source?: StageSignupSource;
  createdByUserId?: Types.ObjectId | string | null;
  formVersion?: number;
}

export class ItemRevisionConflictError extends AppError {
  constructor(public currentItem: Record<string, unknown>) {
    super(409, 'item_revision_conflict', '该节目已被其他人修改，请核对最新内容后再保存');
  }
}

export function assertSignupDuration(v: unknown): number {
  const n = Number(v);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < 1 || n > 1440) {
    throw new AppError(400, 'bad_request', '时长必须为 1–1440 分钟的整数');
  }
  return n;
}

export function normalizeCodePrefix(v: unknown): string {
  const raw = String(v ?? '').trim();
  if (!raw) return 'S';
  if (!/^[A-Za-z0-9-]{1,8}$/.test(raw)) {
    throw new AppError(400, 'bad_request', '编号前缀须为 1–8 位字母、数字或连字符');
  }
  return raw;
}

export function parseParticipants(v: unknown): IStageParticipant[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) throw new AppError(400, 'bad_request', 'participants 格式无效');
  return v
    .map((p) => {
      const o: Record<string, unknown> = p !== null && typeof p === 'object' ? (p as Record<string, unknown>) : {};
      return {
        cn: String(o.cn ?? '').trim(),
        contact: String(o.contact ?? '').trim(),
      };
    })
    .filter((p) => p.cn);
}

export function parsePrimaryContact(v: unknown): IStageSignupPrimaryContact {
  if (v === undefined || v === null) return { name: '', contact: '' };
  if (typeof v !== 'object') throw new AppError(400, 'bad_request', 'primaryContact 格式无效');
  const o = v as Record<string, unknown>;
  return {
    name: String(o.name ?? '').trim().slice(0, 80),
    contact: String(o.contact ?? '').trim().slice(0, 120),
  };
}

export function parseAuditionUrl(v: unknown): string {
  const raw = String(v ?? '').trim();
  if (!raw) return '';
  if (raw.length > 1000) throw new AppError(400, 'bad_request', '审核视频链接过长');
  // 外链只做基础格式校验，绝不主动抓取任意 URL（防 SSRF）
  if (/^(javascript|data|vbscript):/i.test(raw)) {
    throw new AppError(400, 'bad_request', '审核视频链接协议不支持');
  }
  return raw;
}

export function parseConstraints(v: unknown): IStageSignupConstraints {
  if (v === undefined || v === null) {
    return { unavailableSlots: [], minChangeoverMin: null, propsNote: '', venueNote: '' };
  }
  if (typeof v !== 'object') throw new AppError(400, 'bad_request', 'constraints 格式无效');
  const o = v as Record<string, unknown>;
  let unavailableSlots: string[] = [];
  if (Array.isArray(o.unavailableSlots)) {
    unavailableSlots = o.unavailableSlots.map((s) => String(s ?? '').trim()).filter(Boolean).slice(0, 20);
  } else if (typeof o.unavailableSlots === 'string' && o.unavailableSlots.trim()) {
    unavailableSlots = o.unavailableSlots.split(/[;,；，\n]+/).map((s) => s.trim()).filter(Boolean).slice(0, 20);
  }
  let minChangeoverMin: number | null = null;
  if (o.minChangeoverMin !== undefined && o.minChangeoverMin !== null && String(o.minChangeoverMin).trim() !== '') {
    const n = Number(o.minChangeoverMin);
    if (!Number.isFinite(n) || !Number.isInteger(n) || n < 0 || n > 1440) {
      throw new AppError(400, 'bad_request', '最短换装间隔须为 0–1440 的整数分钟');
    }
    minChangeoverMin = n;
  }
  return {
    unavailableSlots,
    minChangeoverMin,
    propsNote: String(o.propsNote ?? '').trim().slice(0, 300),
    venueNote: String(o.venueNote ?? '').trim().slice(0, 300),
  };
}

function escapeRegExp(s: string) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function extractMaxSeq(items: Array<{ code?: string }>, prefix: string): number {
  const re = new RegExp(`^${escapeRegExp(prefix)}(\\d+)$`);
  let max = 0;
  for (const it of items) {
    const m = re.exec(it.code ?? '');
    if (m) {
      const n = Number(m[1]);
      if (Number.isSafeInteger(n) && n > max) max = n;
    }
  }
  return max;
}

/** 原子分配连续的稳定编号，删除/改名/排序永不回收 */
export async function allocateItemCodes(projectId: Types.ObjectId, signupId: string | Types.ObjectId, count: number): Promise<string[]> {
  if (count <= 0) return [];
  const snapshot = await StageSignup.findOne({ _id: signupId, projectId }, { codePrefix: 1, nextItemSeq: 1, items: 1 }).lean();
  if (!snapshot) throw new AppError(404, 'not_found', '报名批次不存在');
  const prefix = snapshot.codePrefix || 'S';
  const minSeq = Math.max(1, extractMaxSeq(snapshot.items ?? [], prefix) + 1);
  if ((snapshot.nextItemSeq ?? 0) < minSeq) {
    await StageSignup.findOneAndUpdate(
      { _id: signupId, projectId, $or: [{ nextItemSeq: { $exists: false } }, { nextItemSeq: { $lt: minSeq } }] },
      { $set: { nextItemSeq: minSeq } },
    );
  }
  const bumped = await StageSignup.findOneAndUpdate(
    { _id: signupId, projectId },
    { $inc: { nextItemSeq: count } },
    { new: true },
  );
  if (!bumped) throw new AppError(404, 'not_found', '报名批次不存在');
  const endSeq = bumped.nextItemSeq;
  const startSeq = endSeq - count;
  return Array.from({ length: count }, (_, i) => `${prefix}${startSeq + i}`);
}

/** 为历史无 code 的报名条目一次性幂等分配稳定编号，已有 code 的条目绝不改写 */
export async function assignMissingCodes(projectId: Types.ObjectId, signupId: string): Promise<{ assignedCount: number; doc: StageSignupDoc }> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const doc = await StageSignup.findOne({ _id: signupId, projectId });
    if (!doc) throw new AppError(404, 'not_found', '报名批次不存在');
    const missing = doc.items.filter((it) => !it.code);
    if (missing.length === 0) return { assignedCount: 0, doc };
    const codes = await allocateItemCodes(projectId, doc._id, missing.length);
    const fresh = await StageSignup.findOne({ _id: signupId, projectId });
    if (!fresh) throw new AppError(404, 'not_found', '报名批次不存在');
    const oldRev = fresh.rev ?? 1;
    let idx = 0;
    let assigned = 0;
    for (const it of fresh.items) {
      if (!it.code && idx < codes.length) {
        it.code = codes[idx++];
        it.rev = (it.rev ?? 1) + 1;
        assigned++;
      }
    }
    if (assigned === 0) return { assignedCount: 0, doc: fresh };
    const saved = await StageSignup.findOneAndUpdate(
      { _id: fresh._id, projectId, $or: [{ rev: oldRev }, { rev: { $exists: false } }] },
      { $set: { items: fresh.items, rev: oldRev + 1 } },
      { new: true },
    );
    if (saved) return { assignedCount: assigned, doc: saved };
  }
  throw new AppError(409, 'conflict', '批次正在被并发修改，请重试');
}

function normalizeText(s: string) {
  return s.trim().toLowerCase().replace(/\s+/g, '');
}

function normalizeContact(s: string) {
  return s.trim().toLowerCase().replace(/[\s\-_()（）]+/g, '');
}

function defaultCompleteness(item: { auditionUrl?: string; completeness?: StageSignupCompleteness }): StageSignupCompleteness {
  if (item.completeness) return item.completeness;
  return item.auditionUrl?.trim() ? 'complete' : 'draft_incomplete';
}

export function resolveCurrentAuditionVersion(
  it: Pick<IStageSignupItem, 'currentAuditionVersion' | 'auditionUrl'>,
  latestMedia?: { version: number } | null,
): number {
  return Math.max(it.currentAuditionVersion ?? 0, latestMedia?.version ?? 0, it.auditionUrl?.trim() ? 1 : 0);
}

/** 换片产生新版本时，将旧版投票全部归档只读；若已录用则标记 needsReapproval */
export function archiveReviewsForNewAudition(it: IStageSignupItem, nextVersion: number): void {
  for (const r of it.reviews ?? []) {
    if ((r.auditionVersion ?? 0) < nextVersion) {
      r.archived = true;
    }
  }
  it.currentAuditionVersion = nextVersion;
  if (it.status === 'approved') {
    it.needsReapproval = true;
  }
}

export async function buildReviewUserMap(items: IStageSignupItem[]): Promise<Map<string, string>> {
  const ids = [
    ...new Set([
      ...items.flatMap((it) => (it.reviews ?? []).map((r) => r.userId.toString())),
      ...items.flatMap((it) => (it.decisionLogs ?? []).map((l) => l.operatorUserId.toString())),
    ]),
  ];
  if (ids.length === 0) return new Map();
  const users = await User.find({ ...ACTIVE_USER_FILTER, _id: { $in: ids } }).lean();
  return new Map(users.map((u) => [u._id.toString(), u.name]));
}

export function serializeSignupItem(
  it: IStageSignupItem,
  userMap: Map<string, string>,
  access: StageSignupAccess,
  auditionInfo?: { latest: SerializedAuditionMedia | null; count: number },
  syncSummary?: StageSignupItemSyncSummary,
  deliverableSummary?: StageDeliverableSummaryView,
) {
  const primaryContact = it.primaryContact ?? { name: '', contact: '' };
  const constraints = it.constraints ?? { unavailableSlots: [], minChangeoverMin: null, propsNote: '', venueNote: '' };
  const auditionUrl = it.auditionUrl ?? '';
  const hasAudition = Boolean(auditionUrl.trim()) || Boolean(auditionInfo?.latest);
  const completeness = it.completeness ?? (hasAudition ? 'complete' : 'draft_incomplete');
  const currentAuditionVersion = resolveCurrentAuditionVersion(it, auditionInfo?.latest ?? null);
  const reviewsList = it.reviews ?? [];
  const activeReviews = reviewsList.filter((r) => !r.archived);
  const archivedCount = reviewsList.length - activeReviews.length;
  const approveCount = activeReviews.filter((r) => r.decision === 'approve').length;
  const rejectCount = activeReviews.filter((r) => r.decision === 'reject').length;
  const needsReReview = archivedCount > 0 && approveCount === 0 && rejectCount === 0;
  return {
    id: it._id.toString(),
    code: it.code ?? '',
    rev: it.rev ?? 1,
    name: it.name,
    programType: it.programType ?? '',
    durationMin: it.durationMin,
    participants: (it.participants ?? []).map((p) => ({
      cn: p.cn,
      contact: access.canSeeContacts ? p.contact : '',
    })),
    primaryContact: {
      name: primaryContact.name ?? '',
      contact: access.canSeeContacts ? (primaryContact.contact ?? '') : '',
    },
    auditionUrl,
    latestAudition: auditionInfo?.latest ?? null,
    auditionMediaCount: auditionInfo?.count ?? 0,
    currentAuditionVersion,
    needsReapproval: Boolean(it.needsReapproval),
    constraints: {
      unavailableSlots: Array.isArray(constraints.unavailableSlots) ? constraints.unavailableSlots : [],
      minChangeoverMin: constraints.minChangeoverMin ?? null,
      propsNote: constraints.propsNote ?? '',
      venueNote: constraints.venueNote ?? '',
    },
    completeness,
    isWaitlist: Boolean(it.isWaitlist && it.status === 'pending'),
    waitlistOrder: it.isWaitlist && it.status === 'pending' ? (it.waitlistOrder ?? null) : null,
    withdrawnAt: it.withdrawnAt ?? null,
    withdrawnReason: it.withdrawnReason ?? '',
    reopenUntil: it.reopenUntil ?? null,
    source: it.source ?? 'manual',
    note: it.note ?? '',
    status: it.status,
    activeReviewSummary: access.canSeeReviews
      ? {
          currentVersion: currentAuditionVersion,
          approveCount,
          rejectCount,
          archivedCount,
          needsReReview,
        }
      : { currentVersion: currentAuditionVersion, approveCount: 0, rejectCount: 0, archivedCount: 0, needsReReview: false },
    reviews: access.canSeeReviews
      ? reviewsList.map((r) => ({
          userId: r.userId.toString(),
          userName: userMap.get(r.userId.toString()) ?? '未知用户',
          decision: r.decision,
          comment: r.comment,
          auditionVersion: r.auditionVersion ?? 0,
          archived: Boolean(r.archived),
          updatedAt: r.updatedAt,
        }))
      : [],
    decisionLogs: access.canSeeReviews
      ? [...(it.decisionLogs ?? [])]
          .sort((a, b) => new Date(b.at).getTime() - new Date(a.at).getTime())
          .map((l) => ({
            action: l.action,
            fromStatus: l.fromStatus,
            toStatus: l.toStatus,
            reason: l.reason ?? '',
            operatorUserId: l.operatorUserId.toString(),
            operatorName: userMap.get(l.operatorUserId.toString()) ?? '未知用户',
            at: l.at,
          }))
      : [],
    syncSummary: syncSummary ?? { state: 'unscheduled', linkedRundowns: [] },
    deliverableSummary: deliverableSummary ?? {
      state: it.withdrawnAt ? 'closed' : it.status === 'approved' ? 'collecting' : 'locked',
      totalCount: 0,
      requiredCount: 0,
      readyCount: 0,
      pendingCheckCount: 0,
      missingCount: 0,
      failedCount: 0,
    },
    productionSpec: {
      cueStart: it.productionSpec?.cueStart ?? '',
      fadeOut: it.productionSpec?.fadeOut ?? '',
      micCount: it.productionSpec?.micCount ?? null,
      entryDirection: it.productionSpec?.entryDirection ?? '',
      changeoverNote: it.productionSpec?.changeoverNote ?? '',
    },
    authorizedQqOpenIds: access.canManageBatch || access.isStageAdmin ? [...(it.authorizedQqOpenIds ?? [])] : [],
  };
}

export async function serializeSignupDetail(doc: StageSignupDoc, access: StageSignupAccess) {
  const [userMap, mediaRows, activeFormToken, syncMap, delivMap] = await Promise.all([
    access.canSeeReviews ? buildReviewUserMap(doc.items) : Promise.resolve(new Map<string, string>()),
    StageAuditionMedia.find({ signupId: doc._id }).sort({ version: -1 }).lean(),
    StagePublicToken.findOne({ signupId: doc._id, kind: 'batch_form', revokedAt: null }).sort({ createdAt: -1 }).lean(),
    buildSignupSyncSummaryMap(doc.projectId, doc),
    buildSignupDeliverableSummaryMap(doc.projectId, doc),
  ]);
  const serializedMedia = mediaRows.length ? await serializeAuditionMediaList(mediaRows) : [];
  const auditionMap = new Map<string, { latest: SerializedAuditionMedia | null; count: number }>();
  for (let i = 0; i < mediaRows.length; i++) {
    const key = mediaRows[i].itemId.toString();
    const sm = serializedMedia[i];
    const prev = auditionMap.get(key) ?? { latest: null, count: 0 };
    prev.count += 1;
    if (!prev.latest && sm.status !== 'superseded') prev.latest = sm;
    auditionMap.set(key, prev);
  }
  const a = doc.assignments ?? { managerUserIds: [], reviewerUserIds: [], deciderUserIds: [] };
  const formConfig = normalizeFormConfig(doc.formConfig);
  return {
    id: doc._id.toString(),
    name: doc.name,
    startAt: doc.startAt,
    endAt: doc.endAt,
    note: doc.note,
    rev: doc.rev ?? 1,
    codePrefix: doc.codePrefix || 'S',
    nextItemSeq: doc.nextItemSeq ?? 1,
    formConfig,
    formLinkActive: Boolean(formConfig.enabled && activeFormToken),
    formLinkUpdatedAt: activeFormToken?.createdAt ?? null,
    assignments: access.isStageAdmin || access.canManageBatch
      ? {
          managerUserIds: (a.managerUserIds ?? []).map((id) => id.toString()),
          reviewerUserIds: (a.reviewerUserIds ?? []).map((id) => id.toString()),
          deciderUserIds: (a.deciderUserIds ?? []).map((id) => id.toString()),
        }
      : { managerUserIds: [], reviewerUserIds: [], deciderUserIds: [] },
    myBatchAccess: access,
    items: doc.items.map((it) =>
      serializeSignupItem(
        it,
        userMap,
        access,
        auditionMap.get(it._id.toString()),
        syncMap.get(it._id.toString()),
        delivMap.get(it._id.toString()),
      ),
    ),
    createdBy: doc.createdBy.toString(),
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
}

export function serializeSignupSummary(
  doc: StageSignupDoc,
  access: StageSignupAccess,
  itemsWithAudition?: Set<string>,
) {
  return {
    id: doc._id.toString(),
    name: doc.name,
    startAt: doc.startAt,
    endAt: doc.endAt,
    note: doc.note,
    rev: doc.rev ?? 1,
    codePrefix: doc.codePrefix || 'S',
    itemCount: doc.items.length,
    approvedCount: doc.items.filter((it) => it.status === 'approved' && !it.withdrawnAt).length,
    missingAuditionCount: doc.items.filter(
      (it) => !it.auditionUrl?.trim() && !itemsWithAudition?.has(it._id.toString()) && defaultCompleteness(it) !== 'complete',
    ).length,
    totalDurationMin: doc.items.reduce((sum, it) => sum + it.durationMin, 0),
    availableMin: Math.round((doc.endAt.getTime() - doc.startAt.getTime()) / 60000),
    formEnabled: Boolean(doc.formConfig?.enabled),
    myBatchAccess: access,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
}

/** 网页与机器人共用校验；分配稳定编号并只追加条目，避免覆盖同时录入的其他节目。 */
export async function addSignupItem(projectId: Types.ObjectId, signupId: string, input: SignupItemInput) {
  const name = input.name.trim();
  if (!name) throw new AppError(400, 'bad_request', '节目名称不能为空');
  const auditionUrl = parseAuditionUrl(input.auditionUrl);
  const primaryContact = parsePrimaryContact(input.primaryContact);
  const constraints = parseConstraints(input.constraints);
  const participants = input.participants.map((p) => ({ cn: p.cn.trim(), contact: p.contact.trim() })).filter((p) => p.cn);
  const [code] = await allocateItemCodes(projectId, signupId, 1);
  const completeness: StageSignupCompleteness = input.completeness ?? (auditionUrl ? 'complete' : 'draft_incomplete');
  const item = {
    _id: input.itemId ?? new Types.ObjectId(),
    code,
    rev: 1,
    name,
    programType: String(input.programType ?? '').trim().slice(0, 40),
    durationMin: assertSignupDuration(input.durationMin),
    participants,
    primaryContact,
    auditionUrl,
    constraints,
    completeness,
    isWaitlist: false,
    waitlistOrder: null,
    withdrawnAt: null,
    withdrawnReason: '',
    reopenUntil: null,
    currentAuditionVersion: input.currentAuditionVersion ?? (auditionUrl ? 1 : 0),
    needsReapproval: false,
    source: input.source ?? 'manual',
    createdByUserId: input.createdByUserId ? new Types.ObjectId(String(input.createdByUserId)) : null,
    formVersion: input.formVersion ?? 0,
    note: input.note.trim(),
    status: 'pending' as const,
    reviews: [],
    decisionLogs: [],
  };
  const doc = await StageSignup.findOneAndUpdate(
    { _id: signupId, projectId },
    { $push: { items: item }, $inc: { rev: 1 } },
    { new: true, runValidators: true },
  );
  if (!doc) throw new AppError(404, 'not_found', '报名批次不存在');
  return doc;
}

/** 并发安全的单行更新（加载 + 校验 expectedItemRev + 按批次 rev 条件回写，避开 FerretDB $[elem]） */
export async function updateSignupItemWithLock(
  projectId: Types.ObjectId,
  signupId: string,
  itemId: string,
  body: Record<string, unknown>,
  access: StageSignupAccess,
): Promise<StageSignupDoc> {
  const expectedItemRev =
    body.expectedItemRev !== undefined && body.expectedItemRev !== null
      ? Number(body.expectedItemRev)
      : undefined;
  if (expectedItemRev !== undefined && (!Number.isInteger(expectedItemRev) || expectedItemRev < 1)) {
    throw new AppError(400, 'bad_request', 'expectedItemRev 无效');
  }

  for (let attempt = 0; attempt < 3; attempt++) {
    const doc = await StageSignup.findOne({ _id: signupId, projectId });
    if (!doc) throw new AppError(404, 'not_found', '报名批次不存在');
    const item = doc.items.id(itemId);
    if (!item) throw new AppError(404, 'not_found', '节目不存在');
    const currentItemRev = item.rev ?? 1;
    if (expectedItemRev !== undefined && currentItemRev !== expectedItemRev) {
      const userMap = access.canSeeReviews ? await buildReviewUserMap([item]) : new Map<string, string>();
      throw new ItemRevisionConflictError(serializeSignupItem(item, userMap, access));
    }

    const oldDocRev = doc.rev ?? 1;
    let keyContentChanged = false;
    let newExternalAuditionUrl: string | null = null;
    if (body.name !== undefined) {
      const name = String(body.name).trim();
      if (!name) throw new AppError(400, 'bad_request', '节目名称不能为空');
      if (name !== item.name) keyContentChanged = true;
      item.name = name;
    }
    if (body.programType !== undefined) item.programType = String(body.programType).trim().slice(0, 40);
    if (body.durationMin !== undefined) {
      const nextDur = assertSignupDuration(body.durationMin);
      if (nextDur !== item.durationMin) keyContentChanged = true;
      item.durationMin = nextDur;
    }
    if (body.participants !== undefined) item.participants = parseParticipants(body.participants);
    if (body.primaryContact !== undefined) item.primaryContact = parsePrimaryContact(body.primaryContact);
    if (body.auditionUrl !== undefined) {
      const parsedUrl = parseAuditionUrl(body.auditionUrl);
      if (parsedUrl !== (item.auditionUrl ?? '')) {
        if (parsedUrl) {
          newExternalAuditionUrl = parsedUrl;
        }
        keyContentChanged = true;
      }
      item.auditionUrl = parsedUrl;
      if (body.completeness === undefined) {
        if (item.auditionUrl && (item.completeness === 'draft_incomplete' || item.completeness === 'need_fix')) {
          item.completeness = 'complete';
        } else if (!item.auditionUrl && item.completeness === 'complete') {
          item.completeness = 'draft_incomplete';
        }
      }
    }
    if (newExternalAuditionUrl) {
      const existingMedia = await StageAuditionMedia.find({ signupId: doc._id, itemId: item._id }).sort({ version: -1 }).lean();
      const prevMax = Math.max(existingMedia[0]?.version ?? 0, item.currentAuditionVersion ?? 0);
      archiveReviewsForNewAudition(item, prevMax + 1);
    } else if (keyContentChanged && item.status === 'approved') {
      item.needsReapproval = true;
    }
    if (body.constraints !== undefined) item.constraints = parseConstraints(body.constraints);
    if (body.completeness !== undefined) {
      const c = body.completeness;
      if (c !== 'draft_incomplete' && c !== 'complete' && c !== 'need_fix') {
        throw new AppError(400, 'bad_request', 'completeness 值无效');
      }
      item.completeness = c;
    }
    if (body.note !== undefined) item.note = String(body.note).trim();
    item.rev = currentItemRev + 1;

    const saved = await StageSignup.findOneAndUpdate(
      { _id: doc._id, projectId, $or: [{ rev: oldDocRev }, { rev: { $exists: false } }] },
      { $set: { items: doc.items, rev: oldDocRev + 1 } },
      { new: true },
    );
    if (saved) {
      if (newExternalAuditionUrl) {
        await appendAuditionMediaVersion({
          projectId,
          signupId: doc._id,
          itemId: item._id,
          kind: 'external_link',
          externalUrl: newExternalAuditionUrl,
          submittedSource: 'manual',
        });
      }
      return saved;
    }
  }

  // 并发冲突兜底：读取最新行返回 409
  const latestDoc = await StageSignup.findOne({ _id: signupId, projectId });
  const latestItem = latestDoc?.items.id(itemId);
  if (latestItem) {
    const userMap = access.canSeeReviews ? await buildReviewUserMap([latestItem]) : new Map<string, string>();
    throw new ItemRevisionConflictError(serializeSignupItem(latestItem, userMap, access));
  }
  throw new AppError(409, 'conflict', '批次正在被并发修改，请重试');
}

// ---------- 表格粘贴导入（预览 + 幂等应用） ----------

export interface ParsedImportRow {
  rowNo: number;
  raw: string[];
  code: string;
  name: string;
  programType: string;
  durationMin: number | null;
  participants: IStageParticipant[];
  primaryContact: IStageSignupPrimaryContact;
  auditionUrl: string;
  constraints: Partial<IStageSignupConstraints>;
  note: string;
  classification: 'create' | 'update' | 'duplicate_suspect' | 'invalid';
  errors: Array<{ field: string; message: string }>;
  matchedItemId: string | null;
  matchedCode: string | null;
  candidates: Array<{ itemId: string; code: string; name: string; reason: string }>;
  emptyFields: string[];
}

export interface ImportSelection {
  rowNo: number;
  action: 'create' | 'update' | 'skip';
  targetItemId?: string;
  clearEmptyFields?: string[];
}

function parseImportDuration(raw: string): { value: number | null; error?: string } {
  const s = raw.trim();
  if (!s) return { value: null, error: '缺少时长' };
  // 严禁静默取整 4:30 / 4分30秒 / 4.5 等格式
  if (/\d+\s*[:：]\s*\d+/.test(s) || /秒/.test(s)) {
    return { value: null, error: `时长「${s}」含秒数，请确认并填写 1–1440 整分钟` };
  }
  const m = /^(\d+)(?:\s*(?:分钟|分|min|mins|m))?$/i.exec(s);
  if (!m) {
    return { value: null, error: `时长「${s}」无效，须为 1–1440 整分钟` };
  }
  const n = Number(m[1]);
  if (!Number.isInteger(n) || n < 1 || n > 1440) {
    return { value: null, error: '时长必须为 1–1440 分钟的整数' };
  }
  return { value: n };
}

function parseParticipantsCell(raw: string): IStageParticipant[] {
  const s = raw.trim();
  if (!s) return [];
  return s
    .split(/[、,，;；/|\n]+/)
    .map((part) => part.trim())
    .filter(Boolean)
    .map((cn) => ({ cn, contact: '' }));
}

function parseChangeoverCell(raw: string): { value: number | null | undefined; error?: string } {
  const s = raw.trim();
  if (!s) return { value: undefined };
  const m = /^(\d+)(?:\s*(?:分钟|分|min|mins|m))?$/i.exec(s);
  if (!m) return { value: null, error: `换装间隔「${s}」须为 0–1440 整分钟` };
  const n = Number(m[1]);
  if (!Number.isInteger(n) || n < 0 || n > 1440) {
    return { value: null, error: '换装间隔须为 0–1440 整分钟' };
  }
  return { value: n };
}

const VALID_COLUMN_SET = new Set<string>(IMPORT_COLUMN_KEYS);

export async function previewTableImport(
  projectId: Types.ObjectId,
  signupId: string,
  actorId: string,
  input: { rows?: unknown; columnMap?: unknown; hasHeader?: unknown },
) {
  const doc = await StageSignup.findOne({ _id: signupId, projectId });
  if (!doc) throw new AppError(404, 'not_found', '报名批次不存在');
  if (!Array.isArray(input.rows)) throw new AppError(400, 'bad_request', 'rows 必须为二维数组');
  if (input.rows.length > 500) throw new AppError(400, 'bad_request', '单次最多导入 500 行');
  if (!input.columnMap || typeof input.columnMap !== 'object') {
    throw new AppError(400, 'bad_request', 'columnMap 格式无效');
  }

  const rawMap = input.columnMap as Record<string, unknown>;
  const columnMap: Record<string, ImportColumnKey> = {};
  for (const [k, v] of Object.entries(rawMap)) {
    const field = String(v ?? 'ignore');
    if (!VALID_COLUMN_SET.has(field)) throw new AppError(400, 'bad_request', `不支持的映射列：${field}`);
    columnMap[k] = field as ImportColumnKey;
  }

  const hasHeader = input.hasHeader !== false;
  const startIdx = hasHeader ? 1 : 0;

  const existingByCode = new Map<string, IStageSignupItem>();
  const existingByName = new Map<string, IStageSignupItem[]>();
  const existingByContact = new Map<string, IStageSignupItem[]>();
  for (const it of doc.items) {
    if (it.code) existingByCode.set(normalizeText(it.code), it);
    const nk = normalizeText(it.name);
    if (nk) existingByName.set(nk, [...(existingByName.get(nk) ?? []), it]);
    const ck = normalizeContact(it.primaryContact?.contact ?? '');
    if (ck) existingByContact.set(ck, [...(existingByContact.get(ck) ?? []), it]);
  }

  const seenBatchNames = new Map<string, number[]>();
  const parsedRows: ParsedImportRow[] = [];

  for (let i = startIdx; i < input.rows.length; i++) {
    const rawRow = input.rows[i];
    if (!Array.isArray(rawRow)) continue;
    const cells = rawRow.map((c) => String(c ?? '').trim());
    if (cells.every((c) => !c)) continue;

    const fields: Record<string, string> = {};
    for (let col = 0; col < cells.length; col++) {
      const target = columnMap[String(col)] ?? 'ignore';
      if (target !== 'ignore' && fields[target] === undefined) {
        fields[target] = cells[col];
      }
    }

    const rowNo = i + 1;
    const code = (fields.code ?? '').trim();
    const name = (fields.name ?? '').trim();
    const programType = (fields.programType ?? '').trim().slice(0, 40);
    const rawDuration = fields.durationMin ?? '';
    const participants = parseParticipantsCell(fields.participants ?? '');
    const primaryContact: IStageSignupPrimaryContact = {
      name: (fields.primaryContactName ?? '').trim().slice(0, 80),
      contact: (fields.primaryContact ?? '').trim().slice(0, 120),
    };
    const auditionUrlRaw = (fields.auditionUrl ?? '').trim();
    const unavailableRaw = (fields.unavailableSlots ?? '').trim();
    const unavailableSlots = unavailableRaw
      ? unavailableRaw.split(/[;,；，\n]+/).map((s) => s.trim()).filter(Boolean).slice(0, 20)
      : [];
    const propsNote = (fields.propsNote ?? '').trim().slice(0, 300);
    const venueNote = (fields.venueNote ?? '').trim().slice(0, 300);
    const note = (fields.note ?? '').trim();

    const errors: Array<{ field: string; message: string }> = [];
    let auditionUrl = '';
    if (auditionUrlRaw) {
      if (auditionUrlRaw.length > 1000 || /^(javascript|data|vbscript):/i.test(auditionUrlRaw)) {
        errors.push({ field: 'auditionUrl', message: '审核视频链接格式无效' });
      } else {
        auditionUrl = auditionUrlRaw;
      }
    }

    const changeover = parseChangeoverCell(fields.minChangeoverMin ?? '');
    if (changeover.error) errors.push({ field: 'minChangeoverMin', message: changeover.error });

    const matchedByCode = code ? existingByCode.get(normalizeText(code)) : undefined;
    if (code && !matchedByCode) {
      errors.push({ field: 'code', message: `编号「${code}」在本批次中不存在，留空可作为新节目导入` });
    }

    let durationMin: number | null = null;
    if (rawDuration) {
      const parsedDur = parseImportDuration(rawDuration);
      if (parsedDur.error) errors.push({ field: 'durationMin', message: parsedDur.error });
      else durationMin = parsedDur.value;
    } else if (!matchedByCode) {
      errors.push({ field: 'durationMin', message: '新增节目必须填写时长（1–1440 整分钟）' });
    }

    if (!name && !matchedByCode) {
      errors.push({ field: 'name', message: '新增节目必须填写节目名' });
    }

    const emptyFields: string[] = [];
    if (matchedByCode) {
      const checkEmpty = (key: string, val: string) => {
        if (Object.values(columnMap).includes(key as ImportColumnKey) && !val) emptyFields.push(key);
      };
      checkEmpty('name', name);
      checkEmpty('programType', programType);
      checkEmpty('durationMin', rawDuration);
      checkEmpty('participants', fields.participants ?? '');
      checkEmpty('primaryContactName', primaryContact.name);
      checkEmpty('primaryContact', primaryContact.contact);
      checkEmpty('auditionUrl', auditionUrlRaw);
      checkEmpty('unavailableSlots', unavailableRaw);
      checkEmpty('minChangeoverMin', fields.minChangeoverMin ?? '');
      checkEmpty('propsNote', propsNote);
      checkEmpty('venueNote', venueNote);
      checkEmpty('note', note);
    }

    const candidates: ParsedImportRow['candidates'] = [];
    let classification: ParsedImportRow['classification'] = 'create';
    let matchedItemId: string | null = null;
    let matchedCode: string | null = null;

    if (errors.length > 0) {
      classification = 'invalid';
    } else if (matchedByCode) {
      classification = 'update';
      matchedItemId = matchedByCode._id.toString();
      matchedCode = matchedByCode.code;
    } else {
      const nk = normalizeText(name);
      const ck = normalizeContact(primaryContact.contact);
      const seen = new Set<string>();
      for (const hit of existingByName.get(nk) ?? []) {
        const id = hit._id.toString();
        if (!seen.has(id)) {
          seen.add(id);
          candidates.push({ itemId: id, code: hit.code, name: hit.name, reason: '节目名相同' });
        }
      }
      if (ck) {
        for (const hit of existingByContact.get(ck) ?? []) {
          const id = hit._id.toString();
          if (!seen.has(id)) {
            seen.add(id);
            candidates.push({ itemId: id, code: hit.code, name: hit.name, reason: '对接人联系方式相同' });
          }
        }
      }
      if (nk) {
        const prevRows = seenBatchNames.get(nk) ?? [];
        if (prevRows.length > 0) {
          candidates.push({ itemId: '', code: '', name, reason: `与本表第 ${prevRows.join('、')} 行重名` });
        }
        seenBatchNames.set(nk, [...prevRows, rowNo]);
      }
      classification = candidates.length > 0 ? 'duplicate_suspect' : 'create';
    }

    const constraints: Partial<IStageSignupConstraints> = {};
    if (unavailableRaw) constraints.unavailableSlots = unavailableSlots;
    if (changeover.value !== undefined && changeover.value !== null) constraints.minChangeoverMin = changeover.value;
    if (propsNote) constraints.propsNote = propsNote;
    if (venueNote) constraints.venueNote = venueNote;

    parsedRows.push({
      rowNo,
      raw: cells,
      code,
      name,
      programType,
      durationMin,
      participants,
      primaryContact,
      auditionUrl,
      constraints,
      note,
      classification,
      errors,
      matchedItemId,
      matchedCode,
      candidates,
      emptyFields,
    });
  }

  const expiresAt = new Date(Date.now() + 30 * 60_000);
  const preview = await StageSignupImportPreview.create({
    projectId,
    signupId: doc._id,
    createdBy: new Types.ObjectId(actorId),
    hasHeader,
    columnMap,
    rows: parsedRows as unknown as Record<string, unknown>[],
    expiresAt,
  });

  const summary = {
    total: parsedRows.length,
    create: parsedRows.filter((r) => r.classification === 'create').length,
    update: parsedRows.filter((r) => r.classification === 'update').length,
    duplicateSuspect: parsedRows.filter((r) => r.classification === 'duplicate_suspect').length,
    invalid: parsedRows.filter((r) => r.classification === 'invalid').length,
  };

  return {
    previewId: preview._id.toString(),
    expiresAt,
    summary,
    rows: parsedRows,
  };
}

export async function applyTableImport(
  projectId: Types.ObjectId,
  signupId: string,
  actorId: string,
  access: StageSignupAccess,
  input: { previewId?: unknown; clientOpId?: unknown; selections?: unknown },
) {
  const previewId = String(input.previewId ?? '').trim();
  const clientOpId = String(input.clientOpId ?? '').trim();
  if (!previewId || !Types.ObjectId.isValid(previewId)) throw new AppError(400, 'bad_request', 'previewId 无效');
  if (!clientOpId || clientOpId.length > 120) throw new AppError(400, 'bad_request', 'clientOpId 无效');
  if (!Array.isArray(input.selections)) throw new AppError(400, 'bad_request', 'selections 必须为数组');

  const selections: ImportSelection[] = input.selections.map((s) => {
    const o = (s ?? {}) as Record<string, unknown>;
    const action = o.action;
    if (action !== 'create' && action !== 'update' && action !== 'skip') {
      throw new AppError(400, 'bad_request', '导入动作无效');
    }
    const rowNo = Number(o.rowNo);
    if (!Number.isInteger(rowNo) || rowNo < 1) throw new AppError(400, 'bad_request', 'rowNo 无效');
    return {
      rowNo,
      action,
      targetItemId: o.targetItemId ? String(o.targetItemId).trim() : undefined,
      clearEmptyFields: Array.isArray(o.clearEmptyFields) ? o.clearEmptyFields.map(String) : [],
    };
  });

  const requestHash = createHash('sha256')
    .update(JSON.stringify({ previewId, selections }))
    .digest('hex');

  // 幂等抢占：同 (projectId, signupId, clientOpId) 重放返回既有结果
  let receipt;
  try {
    receipt = await StageSignupImportReceipt.create({
      projectId,
      signupId: new Types.ObjectId(signupId),
      actorId: new Types.ObjectId(actorId),
      clientOpId,
      previewId: new Types.ObjectId(previewId),
      requestHash,
      status: 'processing',
      responseBody: null,
      expiresAt: new Date(Date.now() + 24 * 60 * 60_000),
    });
  } catch (err) {
    if ((err as { code?: number })?.code === 11000) {
      const existing = await StageSignupImportReceipt.findOne({ projectId, signupId, clientOpId }).lean();
      if (existing) {
        if (existing.requestHash !== requestHash) {
          throw new AppError(409, 'idempotency_conflict', '同一 clientOpId 的请求内容不一致');
        }
        if (existing.status === 'completed' && existing.responseBody) {
          return existing.responseBody;
        }
        throw new AppError(409, 'operation_in_progress', '该导入请求正在处理中，请稍候');
      }
    }
    throw err;
  }

  try {
    const preview = await StageSignupImportPreview.findOne({ _id: previewId, projectId, signupId }).lean();
    if (!preview) throw new AppError(404, 'preview_not_found', '导入预览不存在或已过期，请重新预览');
    if (preview.expiresAt.getTime() <= Date.now()) {
      throw new AppError(409, 'preview_expired', '导入预览已过期，请重新预览');
    }

    const rowMap = new Map<number, ParsedImportRow>();
    for (const r of preview.rows as unknown as ParsedImportRow[]) rowMap.set(r.rowNo, r);

    const activeSelections = selections.filter((sel) => sel.action !== 'skip');
    for (const sel of activeSelections) {
      const row = rowMap.get(sel.rowNo);
      if (!row) throw new AppError(400, 'bad_request', `第 ${sel.rowNo} 行不在预览中`);
      if (row.classification === 'invalid') {
        throw new AppError(400, 'invalid_import_row', `第 ${sel.rowNo} 行存在格式错误，不能直接导入`);
      }
      if (sel.action === 'create' && (!row.name || row.durationMin === null)) {
        throw new AppError(400, 'invalid_import_row', `第 ${sel.rowNo} 行缺少节目名或有效时长`);
      }
      if (sel.action === 'update' && !sel.targetItemId && !row.matchedItemId) {
        throw new AppError(400, 'bad_request', `第 ${sel.rowNo} 行缺少更新目标`);
      }
    }

    const createRows = activeSelections.filter((s) => s.action === 'create');
    const newCodes = await allocateItemCodes(projectId, signupId, createRows.length);

    let savedDoc: StageSignupDoc | null = null;
    const results: Array<{ rowNo: number; action: 'create' | 'update' | 'skip'; itemId?: string; code?: string }> = [];

    for (let attempt = 0; attempt < 3; attempt++) {
      results.length = 0;
      const doc = await StageSignup.findOne({ _id: signupId, projectId });
      if (!doc) throw new AppError(404, 'not_found', '报名批次不存在');
      const oldRev = doc.rev ?? 1;
      let codeIdx = 0;

      for (const sel of selections) {
        const row = rowMap.get(sel.rowNo);
        if (!row) continue;
        if (sel.action === 'skip') {
          results.push({ rowNo: sel.rowNo, action: 'skip' });
          continue;
        }
        if (sel.action === 'create') {
          const itemId = new Types.ObjectId();
          const code = newCodes[codeIdx++];
          const rc = row.constraints ?? {};
          const rpc = row.primaryContact ?? { name: '', contact: '' };
          doc.items.push({
            _id: itemId,
            code,
            rev: 1,
            name: row.name,
            programType: row.programType ?? '',
            durationMin: row.durationMin!,
            participants: (row.participants ?? []).map((p) => ({ cn: p.cn, contact: p.contact })),
            primaryContact: { name: rpc.name ?? '', contact: rpc.contact ?? '' },
            auditionUrl: row.auditionUrl ?? '',
            constraints: {
              unavailableSlots: rc.unavailableSlots ?? [],
              minChangeoverMin: rc.minChangeoverMin ?? null,
              propsNote: rc.propsNote ?? '',
              venueNote: rc.venueNote ?? '',
            },
            completeness: row.auditionUrl ? 'complete' : 'draft_incomplete',
            isWaitlist: false,
            withdrawnAt: null,
            withdrawnReason: '',
            source: 'table_import',
            createdByUserId: new Types.ObjectId(actorId),
            formVersion: 0,
            note: row.note ?? '',
            status: 'pending',
            reviews: [],
          } as unknown as IStageSignupItem);
          results.push({ rowNo: sel.rowNo, action: 'create', itemId: itemId.toString(), code });
        } else {
          const targetId = sel.targetItemId || row.matchedItemId!;
          const target = doc.items.id(targetId);
          if (!target) throw new AppError(404, 'not_found', `第 ${sel.rowNo} 行的更新目标已不存在`);
          const clearSet = new Set(sel.clearEmptyFields ?? []);
          const currentContact = target.primaryContact ?? { name: '', contact: '' };
          const currentConstraints = target.constraints ?? { unavailableSlots: [], minChangeoverMin: null, propsNote: '', venueNote: '' };
          const rc = row.constraints ?? {};
          const rpc = row.primaryContact ?? { name: '', contact: '' };

          // 空单元格默认保留现有值；仅显式勾选清空才清空；绝不覆盖 reviews/status/isWaitlist/withdrawnAt
          if (row.name) target.name = row.name;
          if (row.programType) target.programType = row.programType;
          else if (clearSet.has('programType')) target.programType = '';

          if (row.durationMin !== null) target.durationMin = row.durationMin;

          if ((row.participants ?? []).length > 0) target.participants = row.participants;
          else if (clearSet.has('participants')) target.participants = [];

          const nextPrimary = { name: currentContact.name ?? '', contact: currentContact.contact ?? '' };
          if (rpc.name) nextPrimary.name = rpc.name;
          else if (clearSet.has('primaryContactName')) nextPrimary.name = '';
          if (rpc.contact) nextPrimary.contact = rpc.contact;
          else if (clearSet.has('primaryContact')) nextPrimary.contact = '';
          target.primaryContact = nextPrimary;

          if (row.auditionUrl) {
            target.auditionUrl = row.auditionUrl;
            if (target.completeness === 'draft_incomplete' || target.completeness === 'need_fix') {
              target.completeness = 'complete';
            }
          } else if (clearSet.has('auditionUrl')) {
            target.auditionUrl = '';
            if (target.completeness === 'complete') target.completeness = 'draft_incomplete';
          }

          const nextConstraints = {
            unavailableSlots: Array.isArray(currentConstraints.unavailableSlots) ? currentConstraints.unavailableSlots : [],
            minChangeoverMin: currentConstraints.minChangeoverMin ?? null,
            propsNote: currentConstraints.propsNote ?? '',
            venueNote: currentConstraints.venueNote ?? '',
          };
          if (rc.unavailableSlots !== undefined) nextConstraints.unavailableSlots = rc.unavailableSlots;
          else if (clearSet.has('unavailableSlots')) nextConstraints.unavailableSlots = [];
          if (rc.minChangeoverMin !== undefined) nextConstraints.minChangeoverMin = rc.minChangeoverMin;
          else if (clearSet.has('minChangeoverMin')) nextConstraints.minChangeoverMin = null;
          if (rc.propsNote !== undefined) nextConstraints.propsNote = rc.propsNote;
          else if (clearSet.has('propsNote')) nextConstraints.propsNote = '';
          if (rc.venueNote !== undefined) nextConstraints.venueNote = rc.venueNote;
          else if (clearSet.has('venueNote')) nextConstraints.venueNote = '';
          target.constraints = nextConstraints;

          if (row.note) target.note = row.note;
          else if (clearSet.has('note')) target.note = '';

          target.rev = (target.rev ?? 1) + 1;
          results.push({ rowNo: sel.rowNo, action: 'update', itemId: target._id.toString(), code: target.code });
        }
      }

      savedDoc = await StageSignup.findOneAndUpdate(
        { _id: doc._id, projectId, $or: [{ rev: oldRev }, { rev: { $exists: false } }] },
        { $set: { items: doc.items, rev: oldRev + 1 } },
        { new: true },
      );
      if (savedDoc) break;
    }

    if (!savedDoc) throw new AppError(409, 'conflict', '批次正在被并发修改，请重试');

    const responseBody = {
      createdCount: results.filter((r) => r.action === 'create').length,
      updatedCount: results.filter((r) => r.action === 'update').length,
      skippedCount: results.filter((r) => r.action === 'skip').length,
      results,
      signup: await serializeSignupDetail(savedDoc, access),
    };
    await StageSignupImportReceipt.updateOne(
      { _id: receipt._id },
      { $set: { status: 'completed', responseBody } },
    );
    return responseBody;
  } catch (err) {
    await StageSignupImportReceipt.deleteOne({ _id: receipt._id, status: 'processing' }).catch(() => {});
    throw err;
  }
}

const csvText = (v: string) => (/^[=+\-@\t\r]/.test(v) ? `'${v}` : v);
const csvCell = (v: string) => (/[",\n\r]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
const buildCsv = (header: string[], rows: string[][]) =>
  `\uFEFF${[header.map(csvCell).join(','), ...rows.map((r) => r.map(csvCell).join(','))].join('\r\n')}\r\n`;

function decisionText(it: IStageSignupItem): string {
  if (it.withdrawnAt) return '已退演';
  if (it.status === 'approved') return '录用';
  if (it.status === 'rejected') return '不通过';
  if (it.isWaitlist) return it.waitlistOrder ? `候补 #${it.waitlistOrder}` : '候补';
  return '待审';
}

function completenessText(c: StageSignupCompleteness): string {
  if (c === 'complete') return '已齐';
  if (c === 'need_fix') return '待补改';
  return '缺试演片';
}

/** 导出脱敏现场表或内部联络表 CSV（带 UTF-8 BOM 与公式防注入） */
export function exportStageSignupCsv(
  doc: StageSignupDoc,
  scope: 'onsite' | 'internal',
  auditionMap: Map<string, { latest: SerializedAuditionMedia | null; count: number }>,
): string {
  if (scope === 'onsite') {
    // 公开/现场审核表：严格剔除联系方式、审核链接与原始评语
    const header = ['编号', '节目名', '类型', '时长(分钟)', '公开演员CN', '录用结论', '候补顺位', '不可上场时段', '最短换装(分钟)', '道具说明', '场地要求'];
    const rows = doc.items.map((it) => {
      const c = it.constraints ?? { unavailableSlots: [], minChangeoverMin: null, propsNote: '', venueNote: '' };
      return [
        csvText(it.code ?? ''),
        csvText(it.name),
        csvText(it.programType ?? ''),
        String(it.durationMin),
        csvText((it.participants ?? []).map((p) => p.cn).filter(Boolean).join('、')),
        decisionText(it),
        it.isWaitlist && it.status === 'pending' && it.waitlistOrder ? String(it.waitlistOrder) : '',
        csvText((c.unavailableSlots ?? []).join('；')),
        c.minChangeoverMin !== null && c.minChangeoverMin !== undefined ? String(c.minChangeoverMin) : '',
        csvText(c.propsNote ?? ''),
        csvText(c.venueNote ?? ''),
      ];
    });
    return buildCsv(header, rows);
  }

  const header = [
    '编号', '节目名', '类型', '时长(分钟)', '录用结论', '候补顺位', '资料状态',
    '主要对接人', '主要联系方式', '演员及联系方式', '试演状态',
    '当前版赞成票', '当前版反对票', '历史归档票', '待复核', '备注', '最新拍板原因',
  ];
  const rows = doc.items.map((it) => {
    const pc = it.primaryContact ?? { name: '', contact: '' };
    const latest = auditionMap.get(it._id.toString())?.latest ?? null;
    const auditionState =
      latest?.status === 'broken'
        ? `打不开（${latest.brokenReason || '未填原因'}）`
        : latest?.kind === 'file'
          ? `已上传 v${latest.version}`
          : latest?.kind === 'external_link' || it.auditionUrl
            ? `外链 v${latest?.version ?? Math.max(1, it.currentAuditionVersion ?? 1)}`
            : '未提交';
    const reviews = it.reviews ?? [];
    const active = reviews.filter((r) => !r.archived);
    const archivedCount = reviews.length - active.length;
    const approveCount = active.filter((r) => r.decision === 'approve').length;
    const rejectCount = active.filter((r) => r.decision === 'reject').length;
    const needsRe = Boolean(it.needsReapproval) || (archivedCount > 0 && approveCount === 0 && rejectCount === 0);
    const logs = [...(it.decisionLogs ?? [])].sort((a, b) => new Date(b.at).getTime() - new Date(a.at).getTime());
    return [
      csvText(it.code ?? ''),
      csvText(it.name),
      csvText(it.programType ?? ''),
      String(it.durationMin),
      decisionText(it),
      it.isWaitlist && it.status === 'pending' && it.waitlistOrder ? String(it.waitlistOrder) : '',
      completenessText(it.completeness ?? (it.auditionUrl || latest ? 'complete' : 'draft_incomplete')),
      csvText(pc.name ?? ''),
      csvText(pc.contact ?? ''),
      csvText((it.participants ?? []).map((p) => (p.contact ? `${p.cn}(${p.contact})` : p.cn)).join('、')),
      csvText(auditionState),
      String(approveCount),
      String(rejectCount),
      String(archivedCount),
      needsRe ? '是' : '否',
      csvText(it.note ?? ''),
      csvText(logs[0]?.reason ?? ''),
    ];
  });
  return buildCsv(header, rows);
}
