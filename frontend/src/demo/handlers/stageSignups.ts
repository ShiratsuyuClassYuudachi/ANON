import { currentUser, badRequest, bodyObj, err, form, formFiles, json, nameOf, notFound, nowIso, requireProject, storeUpload, uid } from '../helpers';
import { def, type Route } from '../router';
import type { Ctx, Db, DbStageDeliverable, DbStageDeliverableToken, DbStageRundown, DbStageSignup, DbStageSignupItem } from '../types';
import type {
  StageSignupBatchAccess,
  StageSignupImportColumnKey,
  StageSignupImportRow,
} from '../../types';

const DEMO_IMPORT_COLS = new Set<string>([
  'code', 'name', 'programType', 'durationMin', 'participants', 'primaryContactName',
  'primaryContact', 'auditionUrl', 'unavailableSlots', 'minChangeoverMin', 'propsNote', 'venueNote', 'note', 'ignore',
]);

interface DemoPreview {
  signupId: string;
  projectId: string;
  expiresAt: number;
  rows: StageSignupImportRow[];
}

const demoPreviews = new Map<string, DemoPreview>();
const demoReceipts = new Map<string, { requestHash: string; responseBody: Record<string, unknown> }>();

interface DemoAuditionMedia {
  id: string;
  version: number;
  kind: 'file' | 'external_link';
  fileId: string | null;
  filename: string;
  mime: string;
  size: number;
  sha256: string;
  externalUrl: string;
  externalNote: string;
  status: 'active' | 'broken' | 'superseded';
  brokenReason: string;
  submittedSource: string;
  createdAt: string;
}

const demoFormTokens = new Map<string, { signupId: string; revoked: boolean }>([
  ['demo-stage-form', { signupId: 'ss-01', revoked: false }],
]);
const demoItemReceiptTokens = new Map<string, { signupId: string; itemId: string; revoked: boolean }>([
  ['demo-stage-receipt', { signupId: 'ss-01', itemId: 'ssi-01', revoked: false }],
]);
const demoSubmissionsDedup = new Map<string, { itemId: string; code: string }>();
const demoAuditions = new Map<string, DemoAuditionMedia[]>();
const demoUploads = new Map<string, { token: string; filename: string; mime: string; size: number; received: number }>();

function defaultDemoFormConfig() {
  return {
    enabled: false,
    version: 1,
    submitDeadlineAt: null as string | null,
    allowedProgramTypes: ['宅舞', '翻唱', '乐队', '舞台剧', '走秀', '其他'],
    fieldVisibility: {
      showUnavailableSlots: true,
      showMinChangeover: true,
      showPropsNote: true,
      showVenueNote: true,
      showNote: true,
    },
    auditionMode: 'both' as 'upload' | 'external_link' | 'both',
    privacyNotice: '你提交的节目信息、联系方式与试演视频仅用于本次活动舞台报名审核与对接联系，不对外公开，审核结束后按活动安排清理。',
    retentionDays: 30,
    maxBatchStorageMb: 2048,
  };
}

function getDemoFormConfig(s: DbStageSignup) {
  return s.formConfig ?? defaultDemoFormConfig();
}

function latestDemoAudition(itemId: string): DemoAuditionMedia | null {
  const list = demoAuditions.get(itemId) ?? [];
  return list.find((a) => a.status === 'active') ?? list[0] ?? null;
}

function appendDemoAudition(itemId: string, entry: Omit<DemoAuditionMedia, 'id' | 'version' | 'status' | 'brokenReason' | 'createdAt'>) {
  const list = demoAuditions.get(itemId) ?? [];
  for (const row of list) if (row.status === 'active') row.status = 'superseded';
  const next: DemoAuditionMedia = {
    id: uid(),
    version: list.length + 1,
    status: 'active',
    brokenReason: '',
    createdAt: nowIso(),
    ...entry,
  };
  list.unshift(next);
  demoAuditions.set(itemId, list);
  return next;
}

function serializeDemoPublicMeta(db: Db, s: DbStageSignup) {
  const proj = db.projects.find((p) => p.id === s.projectId);
  return {
    projectName: proj?.name ?? '演示项目',
    signupId: s.id,
    batchName: s.name,
    startAt: s.startAt,
    endAt: s.endAt,
    note: s.note,
    formConfig: getDemoFormConfig(s),
    limits: {
      maxFileMb: 200,
      maxFileBytes: 200 * 1024 * 1024,
      chunkSizeBytes: 8 * 1024 * 1024,
      allowedExtensions: ['.mp4', '.mov', '.webm', '.m4v', '.3gp', '.mkv', '.mp3', '.wav', '.ogg', '.m4a', '.aac', '.flac'],
    },
  };
}

function serializeDemoPublicItem(it: DbStageSignupItem) {
  const auditions = demoAuditions.get(it.id) ?? [];
  return {
    id: it.id,
    code: it.code ?? '',
    name: it.name,
    programType: it.programType ?? '',
    durationMin: it.durationMin,
    participants: it.participants.map((p) => ({ cn: p.cn, contact: p.contact })),
    primaryContact: { name: it.primaryContact?.name ?? '', contact: it.primaryContact?.contact ?? '' },
    auditionUrl: it.auditionUrl ?? '',
    constraints: {
      unavailableSlots: it.constraints?.unavailableSlots ?? [],
      minChangeoverMin: it.constraints?.minChangeoverMin ?? null,
      propsNote: it.constraints?.propsNote ?? '',
      venueNote: it.constraints?.venueNote ?? '',
    },
    note: it.note ?? '',
    status: it.status,
    withdrawnAt: it.withdrawnAt ?? null,
    reopenUntil: it.reopenUntil ?? null,
    completeness: defaultCompleteness(it),
    auditions,
  };
}

function normText(s: string) {
  return s.trim().toLowerCase().replace(/\s+/g, '');
}

function normContact(s: string) {
  return s.trim().toLowerCase().replace(/[\s\-_()（）]+/g, '');
}

function resolveDemoAccess(db: Db, s?: DbStageSignup): StageSignupBatchAccess {
  const userId = currentUser(db).id;
  const a = s?.assignments ?? { managerUserIds: [], reviewerUserIds: [], deciderUserIds: [] };
  const isStageAdmin = true;
  const canManageBatch = isStageAdmin || a.managerUserIds.includes(userId);
  const canReview = isStageAdmin || a.reviewerUserIds.includes(userId);
  const canDecide = isStageAdmin || a.deciderUserIds.includes(userId);
  return {
    isStageAdmin,
    canManageBatch,
    canReview,
    canDecide,
    canSeeContacts: canManageBatch,
    canSeeReviews: canManageBatch || canReview || canDecide,
  };
}

function defaultCompleteness(it: DbStageSignupItem) {
  if (it.completeness) return it.completeness;
  return it.auditionUrl?.trim() ? 'complete' : 'draft_incomplete';
}

function demoEqField(field: 'name' | 'durationMin' | 'participantCns', a: unknown, b: unknown) {
  if (field === 'participantCns') {
    const aa = ((a as string[]) ?? []).map((x) => x.trim()).filter(Boolean);
    const bb = ((b as string[]) ?? []).map((x) => x.trim()).filter(Boolean);
    return aa.length === bb.length && aa.every((v, i) => v === bb[i]);
  }
  if (field === 'durationMin') return Number(a) === Number(b);
  return String(a ?? '').trim() === String(b ?? '').trim();
}

function demoDiffLinked(rItem: Db['stageRundowns'][number]['items'][number], si: DbStageSignupItem) {
  const o = rItem.origin!;
  const base = o.lastSyncedSource;
  const acc = o.acceptedLocalOverrides ?? {};
  const srcVals = { name: si.name.trim(), durationMin: si.durationMin, participantCns: si.participants.map((p) => p.cn.trim()).filter(Boolean) };
  const locVals = { name: rItem.name.trim(), durationMin: rItem.durationMin, participantCns: rItem.participants.map((p) => p.cn.trim()).filter(Boolean) };
  const baseVals = { name: base.name.trim(), durationMin: base.durationMin, participantCns: base.participantCns.map((c) => c.trim()).filter(Boolean) };
  const labels = { name: '节目名', durationMin: '时长', participantCns: '演员 CN' } as const;
  const diffs: Array<{ field: 'name' | 'durationMin' | 'participantCns'; label: string; status: 'source_changed' | 'conflict'; baseVal: string | number | string[]; sourceVal: string | number | string[]; localVal: string | number | string[] }> = [];
  let autoMergeBase = false;
  for (const field of ['name', 'durationMin', 'participantCns'] as const) {
    const sv = srcVals[field];
    const lv = locVals[field];
    const bv = baseVals[field];
    const av = acc[field];
    if (demoEqField(field, sv, lv)) { if (!demoEqField(field, sv, bv)) autoMergeBase = true; continue; }
    if (demoEqField(field, sv, bv)) continue;
    if (av !== undefined && demoEqField(field, sv, av)) continue;
    diffs.push({ field, label: labels[field], status: demoEqField(field, lv, bv) ? 'source_changed' : 'conflict', baseVal: bv, sourceVal: sv, localVal: lv });
  }
  return { diffs, autoMergeBase };
}

function computeDemoSyncSummary(db: Db, s: DbStageSignup, it: DbStageSignupItem) {
  const linkedRundowns: Array<{ rundownId: string; rundownName: string; rundownItemId: string; state: 'synced' | 'diff_pending' }> = [];
  let anyDiff = false;
  for (const r of db.stageRundowns.filter((x) => x.projectId === s.projectId)) {
    for (const ri of r.items) {
      if (!ri.origin || ri.origin.signupId !== s.id || ri.origin.signupItemId !== it.id) continue;
      let st: 'synced' | 'diff_pending' = 'synced';
      if (it.withdrawnAt || it.status !== 'approved') st = 'diff_pending';
      else if (demoDiffLinked(ri, it).diffs.length > 0) st = 'diff_pending';
      if (st === 'diff_pending') anyDiff = true;
      linkedRundowns.push({ rundownId: r.id, rundownName: r.name, rundownItemId: ri.id, state: st });
    }
  }
  return { state: linkedRundowns.length === 0 ? 'unscheduled' as const : anyDiff ? 'diff_pending' as const : 'synced' as const, linkedRundowns };
}

function itemJson(db: Db, it: DbStageSignupItem, access: StageSignupBatchAccess, signup?: DbStageSignup) {
  const latestAudition = latestDemoAudition(it.id);
  const count = (demoAuditions.get(it.id) ?? []).length;
  const currentVer = Math.max(it.currentAuditionVersion ?? 0, latestAudition?.version ?? 0, it.auditionUrl?.trim() ? 1 : 0);
  const activeReviews = it.reviews.filter((r) => !r.archived);
  const archivedCount = it.reviews.length - activeReviews.length;
  const approveCount = activeReviews.filter((r) => r.decision === 'approve').length;
  const rejectCount = activeReviews.filter((r) => r.decision === 'reject').length;
  const needsReReview = archivedCount > 0 && approveCount === 0 && rejectCount === 0;
  return {
    id: it.id,
    code: it.code ?? '',
    rev: it.rev ?? 1,
    name: it.name,
    programType: it.programType ?? '',
    durationMin: it.durationMin,
    participants: it.participants.map((p) => ({ cn: p.cn, contact: access.canSeeContacts ? p.contact : '' })),
    primaryContact: {
      name: it.primaryContact?.name ?? '',
      contact: access.canSeeContacts ? (it.primaryContact?.contact ?? '') : '',
    },
    auditionUrl: it.auditionUrl ?? '',
    latestAudition,
    auditionMediaCount: count,
    currentAuditionVersion: currentVer,
    needsReapproval: Boolean(it.needsReapproval),
    constraints: {
      unavailableSlots: it.constraints?.unavailableSlots ?? [],
      minChangeoverMin: it.constraints?.minChangeoverMin ?? null,
      propsNote: it.constraints?.propsNote ?? '',
      venueNote: it.constraints?.venueNote ?? '',
    },
    completeness: latestAudition && latestAudition.status !== 'broken' ? 'complete' : defaultCompleteness(it),
    isWaitlist: Boolean(it.isWaitlist && it.status === 'pending'),
    waitlistOrder: it.isWaitlist && it.status === 'pending' ? (it.waitlistOrder ?? null) : null,
    withdrawnAt: it.withdrawnAt ?? null,
    withdrawnReason: it.withdrawnReason ?? '',
    reopenUntil: it.reopenUntil ?? null,
    source: it.source ?? 'manual',
    note: it.note,
    status: it.status,
    activeReviewSummary: access.canSeeReviews
      ? { currentVersion: currentVer, approveCount, rejectCount, archivedCount, needsReReview }
      : { currentVersion: currentVer, approveCount: 0, rejectCount: 0, archivedCount: 0, needsReReview: false },
    reviews: access.canSeeReviews
      ? it.reviews.map((r) => ({
          userId: r.userId,
          userName: nameOf(db, r.userId),
          decision: r.decision,
          comment: r.comment,
          auditionVersion: r.auditionVersion ?? currentVer,
          archived: Boolean(r.archived),
          updatedAt: r.updatedAt,
        }))
      : [],
    decisionLogs: access.canSeeReviews
      ? [...(it.decisionLogs ?? [])].reverse().map((l) => ({
          ...l,
          operatorName: nameOf(db, l.operatorUserId),
        }))
      : [],
    productionSpec: it.productionSpec ?? {
      cueStart: '',
      fadeOut: '',
      micCount: null,
      entryDirection: '',
      changeoverNote: '',
    },
    authorizedQqOpenIds: access.canManageBatch ? (it.authorizedQqOpenIds ?? []) : [],
    deliverableSummary: buildDemoDeliverableSummary(db, it),
    syncSummary: signup ? computeDemoSyncSummary(db, signup, it) : { state: 'unscheduled', linkedRundowns: [] },
  };
}

function buildDemoDeliverableSummary(db: Db, it: DbStageSignupItem) {
  const list = (db.stageDeliverables ?? []).filter((d) => d.signupItemId === it.id);
  if (it.withdrawnAt) {
    return {
      state: 'closed' as const,
      totalCount: list.length,
      requiredCount: list.filter((x) => x.required).length,
      readyCount: list.filter((x) => x.status === 'adopted' || x.status === 'waived').length,
      pendingCheckCount: 0,
      missingCount: 0,
      failedCount: 0,
    };
  }
  if (it.status !== 'approved') {
    return {
      state: 'locked' as const,
      totalCount: 0,
      requiredCount: 0,
      readyCount: 0,
      pendingCheckCount: 0,
      missingCount: 0,
      failedCount: 0,
    };
  }
  const reqList = list.filter((x) => x.required);
  const readyReq = reqList.filter((x) => x.status === 'adopted' || x.status === 'waived').length;
  let pendingCheckCount = 0;
  let missingCount = 0;
  let failedCount = 0;
  for (const d of list) {
    const latest = [...d.versions].sort((a, b) => b.version - a.version)[0];
    if (d.status === 'pending') {
      if (d.required) missingCount += 1;
    } else if (d.status === 'check_failed' || (latest && latest.checkStatus === 'failed')) {
      failedCount += 1;
    } else if (latest && latest.checkStatus === 'pending') {
      pendingCheckCount += 1;
    }
  }
  const allReady = reqList.length > 0 && readyReq === reqList.length && failedCount === 0;
  return {
    state: allReady ? ('ready' as const) : ('collecting' as const),
    totalCount: list.length,
    requiredCount: reqList.length,
    readyCount: list.filter((x) => x.status === 'adopted' || x.status === 'waived').length,
    pendingCheckCount,
    missingCount,
    failedCount,
  };
}

function serializeDemoDeliverables(db: Db, signupId: string, itemId: string) {
  const rows = (db.stageDeliverables ?? []).filter((d) => d.signupId === signupId && d.signupItemId === itemId);
  const tokens = db.stageDeliverableTokens ?? [];
  return rows.map((d) => {
    const activeToken = tokens
      .filter((t) => t.deliverableId === d.id && !t.revokedAt && (!t.expiresAt || new Date(t.expiresAt).getTime() > Date.now()))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0] ?? null;
    return {
      id: d.id,
      signupId: d.signupId,
      signupItemId: d.signupItemId,
      kind: d.kind,
      title: d.title,
      required: d.required,
      assigneeUserId: d.assigneeUserId,
      assigneeName: d.assigneeUserId ? nameOf(db, d.assigneeUserId) : null,
      dueAt: d.dueAt,
      specNote: d.specNote,
      status: d.status,
      adoptedVersion: d.adoptedVersion,
      adoptedByName: d.adoptedBy ? nameOf(db, d.adoptedBy) : null,
      adoptedAt: d.adoptedAt,
      waivedReason: d.waivedReason,
      waivedByName: d.waivedBy ? nameOf(db, d.waivedBy) : null,
      waivedAt: d.waivedAt,
      activeToken: activeToken
        ? {
            maxUploads: activeToken.maxUploads,
            usedUploads: activeToken.usedUploads,
            remainingUploads: Math.max(0, activeToken.maxUploads - activeToken.usedUploads),
            expiresAt: activeToken.expiresAt,
            createdAt: activeToken.createdAt,
          }
        : null,
      versions: [...d.versions]
        .sort((a, b) => b.version - a.version)
        .map((v) => ({
          version: v.version,
          fileId: v.fileId,
          filename: v.filename,
          mime: v.mime,
          size: v.size,
          sha256: v.sha256,
          durationSec: v.durationSec,
          source: v.source,
          submittedByLabel: v.submittedByLabel,
          submittedAt: v.submittedAt,
          checkStatus: v.checkStatus,
          checkNote: v.checkNote,
          checkedByName: v.checkedBy ? nameOf(db, v.checkedBy) : null,
          checkedAt: v.checkedAt,
        })),
      rev: d.rev,
    };
  });
}

function demoDelivAccess(db: Db, s: DbStageSignup) {
  const base = resolveDemoAccess(db, s);
  const me = currentUser(db);
  const isConsole = base.isStageAdmin || db.stageRundowns.some((r) => r.projectId === s.projectId && (r.postAssignments?.consoleUserIds ?? []).includes(me.id));
  return {
    isStageAdmin: base.isStageAdmin,
    isBatchManager: base.canManageBatch,
    isConsole,
    canView: base.isStageAdmin || base.canManageBatch || isConsole,
    canManage: base.isStageAdmin || base.canManageBatch,
    canCheck: isConsole,
    canAdopt: base.isStageAdmin,
  };
}

function demoDelivStore(db: Db): DbStageDeliverable[] {
  if (!db.stageDeliverables) db.stageDeliverables = [];
  return db.stageDeliverables;
}

function demoDelivTokens(db: Db): DbStageDeliverableToken[] {
  if (!db.stageDeliverableTokens) db.stageDeliverableTokens = [];
  return db.stageDeliverableTokens;
}

function demoNormalizeSpec(raw: unknown) {
  const o = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  let micCount: number | null = null;
  if (o.micCount !== undefined && o.micCount !== null && String(o.micCount).trim() !== '') {
    const n = Number(o.micCount);
    if (!Number.isInteger(n) || n < 0 || n > 64) throw badRequest('麦克风数量须为 0–64 的整数');
    micCount = n;
  }
  return {
    cueStart: String(o.cueStart ?? '').trim().slice(0, 200),
    fadeOut: String(o.fadeOut ?? '').trim().slice(0, 200),
    micCount,
    entryDirection: String(o.entryDirection ?? '').trim().slice(0, 120),
    changeoverNote: String(o.changeoverNote ?? '').trim().slice(0, 300),
  };
}

const DEMO_DELIV_EXTS = ['.mp4', '.mov', '.webm', '.m4v', '.3gp', '.mkv', '.mp3', '.wav', '.ogg', '.m4a', '.aac', '.flac', '.pdf', '.png', '.jpg', '.jpeg', '.webp', '.txt'];

function signupJson(db: Db, s: DbStageSignup) {
  const access = resolveDemoAccess(db, s);
  const a = s.assignments ?? { managerUserIds: [], reviewerUserIds: [], deciderUserIds: [] };
  return {
    id: s.id,
    name: s.name,
    startAt: s.startAt,
    endAt: s.endAt,
    note: s.note,
    rev: s.rev ?? 1,
    codePrefix: s.codePrefix || 'S',
    nextItemSeq: s.nextItemSeq ?? 1,
    formConfig: getDemoFormConfig(s),
    formLinkActive: Boolean(s.formConfig?.enabled && [...demoFormTokens.values()].some((t) => t.signupId === s.id && !t.revoked)),
    formLinkUpdatedAt: s.updatedAt,
    assignments: {
      managerUserIds: [...a.managerUserIds],
      reviewerUserIds: [...a.reviewerUserIds],
      deciderUserIds: [...a.deciderUserIds],
    },
    myBatchAccess: access,
    items: s.items.map((it) => itemJson(db, it, access, s)),
    createdBy: s.createdBy,
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
  };
}

function summaryJson(db: Db, s: DbStageSignup) {
  const access = resolveDemoAccess(db, s);
  return {
    id: s.id,
    name: s.name,
    startAt: s.startAt,
    endAt: s.endAt,
    note: s.note,
    rev: s.rev ?? 1,
    codePrefix: s.codePrefix || 'S',
    itemCount: s.items.length,
    approvedCount: s.items.filter((it) => it.status === 'approved' && !it.withdrawnAt).length,
    missingAuditionCount: s.items.filter((it) => !it.auditionUrl?.trim() && defaultCompleteness(it) !== 'complete').length,
    totalDurationMin: s.items.reduce((sum, it) => sum + it.durationMin, 0),
    availableMin: Math.round((new Date(s.endAt).getTime() - new Date(s.startAt).getTime()) / 60000),
    myBatchAccess: access,
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
  };
}

function nextCodes(s: DbStageSignup, count: number): string[] {
  const prefix = s.codePrefix || 'S';
  let max = 0;
  for (const it of s.items) {
    const m = (it.code ?? '').match(new RegExp(`^${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(\\d+)$`));
    if (m) max = Math.max(max, Number(m[1]));
  }
  const base = Math.max(s.nextItemSeq ?? 1, max + 1);
  s.nextItemSeq = base + count;
  return Array.from({ length: count }, (_, i) => `${prefix}${base + i}`);
}

/** 与 demo stageRundowns 同形的 rundown 序列化（import 响应用） */
function rundownJson(db: Db, r: DbStageRundown) {
  return {
    id: r.id,
    name: r.name,
    startAt: r.startAt,
    note: r.note,
    items: r.items.map((it) => ({
      id: it.id,
      name: it.name,
      durationMin: it.durationMin,
      participants: it.participants.map((p) => ({ cn: p.cn, contact: p.contact })),
      attachments: it.attachmentIds
        .map((id) => {
          const f = db.files[id];
          return f ? { id, filename: f.filename, mime: f.mime, size: f.size } : null;
        })
        .filter((x): x is { id: string; filename: string; mime: string; size: number } => !!x),
      note: it.note,
    })),
    createdBy: r.createdBy,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  };
}

function findSignup(ctx: Ctx): DbStageSignup {
  const s = ctx.db.stageSignups.find((x) => x.id === ctx.params.sid && x.projectId === ctx.params.pid);
  if (!s) throw notFound('报名批次不存在');
  return s;
}

function findItem(s: DbStageSignup, itemId: string): DbStageSignupItem {
  const it = s.items.find((x) => x.id === itemId);
  if (!it) throw notFound('节目不存在');
  return it;
}

function assertDurationMin(v: unknown): number {
  const n = Number(v);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < 1 || n > 1440) {
    throw badRequest('时长必须为 1–1440 分钟的整数');
  }
  return n;
}

function parseTime(v: unknown): string {
  const d = new Date(String(v));
  if (Number.isNaN(d.getTime())) throw badRequest('时间格式无效');
  return d.toISOString();
}

function parseParticipants(v: unknown): { cn: string; contact: string }[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) throw badRequest('participants 格式无效');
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

function parsePrimaryContact(v: unknown) {
  if (v === undefined || v === null || typeof v !== 'object') return { name: '', contact: '' };
  const o = v as Record<string, unknown>;
  return { name: String(o.name ?? '').trim(), contact: String(o.contact ?? '').trim() };
}

function parseConstraints(v: unknown) {
  if (v === undefined || v === null || typeof v !== 'object') {
    return { unavailableSlots: [], minChangeoverMin: null, propsNote: '', venueNote: '' };
  }
  const o = v as Record<string, unknown>;
  const unavailableSlots = Array.isArray(o.unavailableSlots)
    ? o.unavailableSlots.map((x) => String(x ?? '').trim()).filter(Boolean)
    : typeof o.unavailableSlots === 'string' && o.unavailableSlots.trim()
      ? o.unavailableSlots.split(/[;,；，\n]+/).map((x) => x.trim()).filter(Boolean)
      : [];
  let minChangeoverMin: number | null = null;
  if (o.minChangeoverMin !== undefined && o.minChangeoverMin !== null && String(o.minChangeoverMin).trim() !== '') {
    const n = Number(o.minChangeoverMin);
    if (!Number.isInteger(n) || n < 0 || n > 1440) throw badRequest('最短换装间隔须为 0–1440 整数');
    minChangeoverMin = n;
  }
  return {
    unavailableSlots,
    minChangeoverMin,
    propsNote: String(o.propsNote ?? '').trim(),
    venueNote: String(o.venueNote ?? '').trim(),
  };
}

function parseImportDuration(raw: string): { value: number | null; error?: string } {
  const s = raw.trim();
  if (!s) return { value: null, error: '缺少时长' };
  if (/\d+\s*[:：]\s*\d+/.test(s) || /秒/.test(s)) {
    return { value: null, error: `时长「${s}」含秒数，请确认并填写 1–1440 整分钟` };
  }
  const m = /^(\d+)(?:\s*(?:分钟|分|min|mins|m))?$/i.exec(s);
  if (!m) return { value: null, error: `时长「${s}」无效，须为 1–1440 整分钟` };
  const n = Number(m[1]);
  if (!Number.isInteger(n) || n < 1 || n > 1440) return { value: null, error: '时长必须为 1–1440 分钟的整数' };
  return { value: n };
}

export const stageSignupRoutes: Route[] = [
  def('GET', '/api/projects/:pid/stage-signups', async (ctx) => {
    requireProject(ctx);
    const signups = ctx.db.stageSignups
      .filter((s) => s.projectId === ctx.params.pid)
      .sort((a, b) => a.startAt.localeCompare(b.startAt) || a.createdAt.localeCompare(b.createdAt));
    return json({ signups: signups.map((s) => summaryJson(ctx.db, s)) });
  }),

  def('POST', '/api/projects/:pid/stage-signups', async (ctx) => {
    requireProject(ctx);
    const b = bodyObj(ctx);
    const name = String(b.name ?? '').trim();
    if (!name) throw badRequest('名称不能为空');
    const startAt = parseTime(b.startAt);
    const endAt = parseTime(b.endAt);
    if (new Date(endAt).getTime() <= new Date(startAt).getTime()) throw badRequest('结束时间必须晚于开始时间');
    const now = nowIso();
    const signup: DbStageSignup = {
      id: uid(),
      projectId: ctx.params.pid,
      name,
      startAt,
      endAt,
      note: String(b.note ?? '').trim(),
      rev: 1,
      codePrefix: String(b.codePrefix ?? 'S').trim() || 'S',
      nextItemSeq: 1,
      assignments: { managerUserIds: [], reviewerUserIds: [], deciderUserIds: [] },
      items: [],
      createdBy: currentUser(ctx.db).id,
      createdAt: now,
      updatedAt: now,
    };
    ctx.db.stageSignups.push(signup);
    return json({ signup: signupJson(ctx.db, signup) }, 201);
  }),

  def('GET', '/api/projects/:pid/stage-signups/:sid', async (ctx) => {
    requireProject(ctx);
    return json({ signup: signupJson(ctx.db, findSignup(ctx)) });
  }),

  def('PATCH', '/api/projects/:pid/stage-signups/:sid', async (ctx) => {
    requireProject(ctx);
    const s = findSignup(ctx);
    const b = bodyObj(ctx);
    if (b.name !== undefined) {
      const name = String(b.name).trim();
      if (!name) throw badRequest('名称不能为空');
      s.name = name;
    }
    if (b.startAt !== undefined) s.startAt = parseTime(b.startAt);
    if (b.endAt !== undefined) s.endAt = parseTime(b.endAt);
    if (new Date(s.endAt).getTime() <= new Date(s.startAt).getTime()) throw badRequest('结束时间必须晚于开始时间');
    if (b.note !== undefined) s.note = String(b.note).trim();
    if (b.codePrefix !== undefined) s.codePrefix = String(b.codePrefix).trim() || 'S';
    s.rev = (s.rev ?? 1) + 1;
    s.updatedAt = nowIso();
    return json({ signup: signupJson(ctx.db, s) });
  }),

  def('DELETE', '/api/projects/:pid/stage-signups/:sid', async (ctx) => {
    requireProject(ctx);
    const s = findSignup(ctx);
    ctx.db.stageSignups = ctx.db.stageSignups.filter((x) => x.id !== s.id);
    return json({ ok: true });
  }),

  def('PATCH', '/api/projects/:pid/stage-signups/:sid/assignments', async (ctx) => {
    requireProject(ctx);
    const s = findSignup(ctx);
    const b = bodyObj(ctx);
    const managerUserIds = Array.isArray(b.managerUserIds) ? b.managerUserIds.map(String) : [];
    const reviewerUserIds = Array.isArray(b.reviewerUserIds) ? b.reviewerUserIds.map(String) : [];
    const deciderUserIds = Array.isArray(b.deciderUserIds) ? b.deciderUserIds.map(String) : [];
    s.assignments = { managerUserIds, reviewerUserIds, deciderUserIds };
    s.rev = (s.rev ?? 1) + 1;
    s.updatedAt = nowIso();
    return json({ assignments: s.assignments, signup: signupJson(ctx.db, s) });
  }),

  def('POST', '/api/projects/:pid/stage-signups/:sid/assign-codes', async (ctx) => {
    requireProject(ctx);
    const s = findSignup(ctx);
    const missing = s.items.filter((it) => !it.code);
    const codes = nextCodes(s, missing.length);
    missing.forEach((it, idx) => {
      it.code = codes[idx];
      it.rev = (it.rev ?? 1) + 1;
    });
    if (missing.length > 0) {
      s.rev = (s.rev ?? 1) + 1;
      s.updatedAt = nowIso();
    }
    return json({ assignedCount: missing.length, signup: signupJson(ctx.db, s) });
  }),

  def('POST', '/api/projects/:pid/stage-signups/:sid/import-table/preview', async (ctx) => {
    requireProject(ctx);
    const s = findSignup(ctx);
    const b = bodyObj(ctx);
    if (!Array.isArray(b.rows)) throw badRequest('rows 必须为二维数组');
    const columnMap = (b.columnMap ?? {}) as Record<string, StageSignupImportColumnKey>;
    for (const v of Object.values(columnMap)) {
      if (!DEMO_IMPORT_COLS.has(String(v))) throw badRequest(`不支持的映射列：${v}`);
    }
    const startIdx = b.hasHeader !== false ? 1 : 0;
    const byCode = new Map<string, DbStageSignupItem>();
    const byName = new Map<string, DbStageSignupItem[]>();
    const byContact = new Map<string, DbStageSignupItem[]>();
    for (const it of s.items) {
      if (it.code) byCode.set(normText(it.code), it);
      const nk = normText(it.name);
      if (nk) byName.set(nk, [...(byName.get(nk) ?? []), it]);
      const ck = normContact(it.primaryContact?.contact ?? '');
      if (ck) byContact.set(ck, [...(byContact.get(ck) ?? []), it]);
    }
    const seenBatchNames = new Map<string, number[]>();
    const rows: StageSignupImportRow[] = [];

    for (let i = startIdx; i < b.rows.length; i++) {
      const rawRow = b.rows[i];
      if (!Array.isArray(rawRow)) continue;
      const cells = rawRow.map((c) => String(c ?? '').trim());
      if (cells.every((c) => !c)) continue;
      const fields: Record<string, string> = {};
      cells.forEach((cell, col) => {
        const key = columnMap[String(col)] ?? 'ignore';
        if (key !== 'ignore' && fields[key] === undefined) fields[key] = cell;
      });
      const rowNo = i + 1;
      const code = fields.code ?? '';
      const name = fields.name ?? '';
      const programType = fields.programType ?? '';
      const rawDur = fields.durationMin ?? '';
      const participants = (fields.participants ?? '')
        .split(/[、,，;；/|\n]+/)
        .map((x) => x.trim())
        .filter(Boolean)
        .map((cn) => ({ cn, contact: '' }));
      const primaryContact = { name: fields.primaryContactName ?? '', contact: fields.primaryContact ?? '' };
      const auditionUrl = fields.auditionUrl ?? '';
      const note = fields.note ?? '';
      const errors: { field: string; message: string }[] = [];

      const matched = code ? byCode.get(normText(code)) : undefined;
      if (code && !matched) errors.push({ field: 'code', message: `编号「${code}」在本批次中不存在` });
      let durationMin: number | null = null;
      if (rawDur) {
        const d = parseImportDuration(rawDur);
        if (d.error) errors.push({ field: 'durationMin', message: d.error });
        else durationMin = d.value;
      } else if (!matched) {
        errors.push({ field: 'durationMin', message: '新增节目必须填写时长' });
      }
      if (!name && !matched) errors.push({ field: 'name', message: '新增节目必须填写节目名' });

      const emptyFields: string[] = [];
      if (matched) {
        const mapped = Object.values(columnMap);
        for (const [k, v] of [
          ['name', name], ['programType', programType], ['durationMin', rawDur],
          ['participants', fields.participants ?? ''], ['primaryContactName', primaryContact.name],
          ['primaryContact', primaryContact.contact], ['auditionUrl', auditionUrl], ['note', note],
        ] as const) {
          if (mapped.includes(k) && !v) emptyFields.push(k);
        }
      }

      const candidates: StageSignupImportRow['candidates'] = [];
      let classification: StageSignupImportRow['classification'] = 'create';
      if (errors.length > 0) classification = 'invalid';
      else if (matched) classification = 'update';
      else {
        const nk = normText(name);
        const ck = normContact(primaryContact.contact);
        const seen = new Set<string>();
        for (const h of byName.get(nk) ?? []) {
          if (!seen.has(h.id)) {
            seen.add(h.id);
            candidates.push({ itemId: h.id, code: h.code ?? '', name: h.name, reason: '节目名相同' });
          }
        }
        if (ck) {
          for (const h of byContact.get(ck) ?? []) {
            if (!seen.has(h.id)) {
              seen.add(h.id);
              candidates.push({ itemId: h.id, code: h.code ?? '', name: h.name, reason: '对接人联系方式相同' });
            }
          }
        }
        if (nk) {
          const prev = seenBatchNames.get(nk) ?? [];
          if (prev.length > 0) candidates.push({ itemId: '', code: '', name, reason: `与本表第 ${prev.join('、')} 行重名` });
          seenBatchNames.set(nk, [...prev, rowNo]);
        }
        classification = candidates.length > 0 ? 'duplicate_suspect' : 'create';
      }

      rows.push({
        rowNo, raw: cells, code, name, programType, durationMin, participants, primaryContact, auditionUrl,
        constraints: {}, note, classification, errors,
        matchedItemId: matched?.id ?? null, matchedCode: matched?.code ?? null, candidates, emptyFields,
      });
    }

    const previewId = uid();
    demoPreviews.set(previewId, { signupId: s.id, projectId: ctx.params.pid, expiresAt: Date.now() + 30 * 60_000, rows });
    return json({
      previewId,
      expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
      summary: {
        total: rows.length,
        create: rows.filter((r) => r.classification === 'create').length,
        update: rows.filter((r) => r.classification === 'update').length,
        duplicateSuspect: rows.filter((r) => r.classification === 'duplicate_suspect').length,
        invalid: rows.filter((r) => r.classification === 'invalid').length,
      },
      rows,
    });
  }),

  def('POST', '/api/projects/:pid/stage-signups/:sid/import-table/apply', async (ctx) => {
    requireProject(ctx);
    const s = findSignup(ctx);
    const b = bodyObj(ctx);
    const previewId = String(b.previewId ?? '');
    const clientOpId = String(b.clientOpId ?? '');
    const selections = Array.isArray(b.selections) ? b.selections : [];
    const receiptKey = `${ctx.params.pid}:${s.id}:${clientOpId}`;
    const requestHash = JSON.stringify({ previewId, selections });
    const existing = demoReceipts.get(receiptKey);
    if (existing) {
      if (existing.requestHash !== requestHash) throw err(409, 'idempotency_conflict', '同一 clientOpId 的请求内容不一致');
      return json(existing.responseBody);
    }
    const preview = demoPreviews.get(previewId);
    if (!preview || preview.signupId !== s.id || preview.expiresAt <= Date.now()) {
      throw notFound('导入预览不存在或已过期');
    }
    const rowMap = new Map(preview.rows.map((r) => [r.rowNo, r]));
    const creates = selections.filter((x: { action?: string }) => x.action === 'create');
    const codes = nextCodes(s, creates.length);
    let codeIdx = 0;
    const results: { rowNo: number; action: 'create' | 'update' | 'skip'; itemId?: string; code?: string }[] = [];

    for (const sel of selections as { rowNo: number; action: 'create' | 'update' | 'skip'; targetItemId?: string; clearEmptyFields?: string[] }[]) {
      const row = rowMap.get(sel.rowNo);
      if (!row) continue;
      if (sel.action === 'skip') {
        results.push({ rowNo: sel.rowNo, action: 'skip' });
        continue;
      }
      if (row.classification === 'invalid') throw badRequest(`第 ${sel.rowNo} 行存在格式错误`);
      if (sel.action === 'create') {
        const id = uid();
        const code = codes[codeIdx++];
        s.items.push({
          id, code, rev: 1, name: row.name, programType: row.programType, durationMin: row.durationMin!,
          participants: row.participants, primaryContact: row.primaryContact, auditionUrl: row.auditionUrl,
          constraints: { unavailableSlots: [], minChangeoverMin: null, propsNote: '', venueNote: '' },
          completeness: row.auditionUrl ? 'complete' : 'draft_incomplete',
          isWaitlist: false, withdrawnAt: null, withdrawnReason: '', source: 'table_import',
          note: row.note, status: 'pending', reviews: [],
        });
        results.push({ rowNo: sel.rowNo, action: 'create', itemId: id, code });
      } else {
        const target = findItem(s, sel.targetItemId || row.matchedItemId || '');
        const clear = new Set(sel.clearEmptyFields ?? []);
        if (row.name) target.name = row.name;
        if (row.programType) target.programType = row.programType;
        else if (clear.has('programType')) target.programType = '';
        if (row.durationMin !== null) target.durationMin = row.durationMin;
        if (row.participants.length > 0) target.participants = row.participants;
        else if (clear.has('participants')) target.participants = [];
        const pc = { ...(target.primaryContact ?? { name: '', contact: '' }) };
        if (row.primaryContact.name) pc.name = row.primaryContact.name;
        else if (clear.has('primaryContactName')) pc.name = '';
        if (row.primaryContact.contact) pc.contact = row.primaryContact.contact;
        else if (clear.has('primaryContact')) pc.contact = '';
        target.primaryContact = pc;
        if (row.auditionUrl) { target.auditionUrl = row.auditionUrl; target.completeness = 'complete'; }
        else if (clear.has('auditionUrl')) { target.auditionUrl = ''; target.completeness = 'draft_incomplete'; }
        if (row.note) target.note = row.note;
        else if (clear.has('note')) target.note = '';
        target.rev = (target.rev ?? 1) + 1;
        results.push({ rowNo: sel.rowNo, action: 'update', itemId: target.id, code: target.code });
      }
    }
    s.rev = (s.rev ?? 1) + 1;
    s.updatedAt = nowIso();
    const responseBody = {
      createdCount: results.filter((r) => r.action === 'create').length,
      updatedCount: results.filter((r) => r.action === 'update').length,
      skippedCount: results.filter((r) => r.action === 'skip').length,
      results,
      signup: signupJson(ctx.db, s),
    };
    demoReceipts.set(receiptKey, { requestHash, responseBody });
    return json(responseBody);
  }),

  def('POST', '/api/projects/:pid/stage-signups/:sid/items', async (ctx) => {
    requireProject(ctx);
    const s = findSignup(ctx);
    const b = bodyObj(ctx);
    const name = String(b.name ?? '').trim();
    if (!name) throw badRequest('节目名称不能为空');
    const [code] = nextCodes(s, 1);
    const auditionUrl = String(b.auditionUrl ?? '').trim();
    const item: DbStageSignupItem = {
      id: uid(),
      code,
      rev: 1,
      name,
      programType: String(b.programType ?? '').trim(),
      durationMin: assertDurationMin(b.durationMin),
      participants: parseParticipants(b.participants),
      primaryContact: parsePrimaryContact(b.primaryContact),
      auditionUrl,
      constraints: parseConstraints(b.constraints),
      completeness: auditionUrl ? 'complete' : 'draft_incomplete',
      isWaitlist: false,
      withdrawnAt: null,
      withdrawnReason: '',
      source: 'manual',
      note: String(b.note ?? '').trim(),
      status: 'pending',
      reviews: [],
    };
    s.items.push(item);
    s.rev = (s.rev ?? 1) + 1;
    s.updatedAt = nowIso();
    return json({ signup: signupJson(ctx.db, s) }, 201);
  }),

  def('PATCH', '/api/projects/:pid/stage-signups/:sid/items/:itemId', async (ctx) => {
    requireProject(ctx);
    const s = findSignup(ctx);
    const item = findItem(s, ctx.params.itemId);
    const b = bodyObj(ctx);
    const expectedItemRev = b.expectedItemRev !== undefined && b.expectedItemRev !== null ? Number(b.expectedItemRev) : undefined;
    const currentRev = item.rev ?? 1;
    if (expectedItemRev !== undefined && expectedItemRev !== currentRev) {
      return json(
        {
          error: { code: 'item_revision_conflict', message: '该节目已被其他人修改，请核对最新内容后再保存' },
          currentItem: itemJson(ctx.db, item, resolveDemoAccess(ctx.db, s)),
        },
        409,
      );
    }
    if (b.name !== undefined) {
      const name = String(b.name).trim();
      if (!name) throw badRequest('节目名称不能为空');
      item.name = name;
    }
    if (b.programType !== undefined) item.programType = String(b.programType).trim();
    if (b.durationMin !== undefined) item.durationMin = assertDurationMin(b.durationMin);
    if (b.participants !== undefined) item.participants = parseParticipants(b.participants);
    if (b.primaryContact !== undefined) item.primaryContact = parsePrimaryContact(b.primaryContact);
    if (b.auditionUrl !== undefined) {
      item.auditionUrl = String(b.auditionUrl).trim();
      if (b.completeness === undefined) {
        item.completeness = item.auditionUrl ? 'complete' : 'draft_incomplete';
      }
    }
    if (b.constraints !== undefined) item.constraints = parseConstraints(b.constraints);
    if (b.completeness === 'draft_incomplete' || b.completeness === 'complete' || b.completeness === 'need_fix') {
      item.completeness = b.completeness;
    }
    if (b.note !== undefined) item.note = String(b.note).trim();
    item.rev = currentRev + 1;
    s.rev = (s.rev ?? 1) + 1;
    s.updatedAt = nowIso();
    return json({ signup: signupJson(ctx.db, s) });
  }),

  def('DELETE', '/api/projects/:pid/stage-signups/:sid/items/:itemId', async (ctx) => {
    requireProject(ctx);
    const s = findSignup(ctx);
    findItem(s, ctx.params.itemId);
    s.items = s.items.filter((x) => x.id !== ctx.params.itemId);
    s.rev = (s.rev ?? 1) + 1;
    s.updatedAt = nowIso();
    return json({ signup: signupJson(ctx.db, s) });
  }),

  def('PATCH', '/api/projects/:pid/stage-signups/:sid/items/:itemId/status', async (ctx) => {
    requireProject(ctx);
    const s = findSignup(ctx);
    const item = findItem(s, ctx.params.itemId);
    const b = bodyObj(ctx);
    const status = b.status;
    if (status !== 'pending' && status !== 'approved' && status !== 'rejected') throw badRequest('无效的状态');
    item.status = status;
    item.isWaitlist = status === 'pending' && b.isWaitlist === true;
    item.rev = (item.rev ?? 1) + 1;
    s.rev = (s.rev ?? 1) + 1;
    s.updatedAt = nowIso();
    return json({ signup: signupJson(ctx.db, s) });
  }),

  def('POST', '/api/projects/:pid/stage-signups/:sid/items/:itemId/decision', async (ctx) => {
    requireProject(ctx);
    const s = findSignup(ctx);
    const item = findItem(s, ctx.params.itemId);
    const b = bodyObj(ctx);
    const action = String(b.action ?? '') as 'approve' | 'waitlist' | 'reject' | 'revoke_approve' | 'withdraw' | 'reset_pending';
    const reason = String(b.reason ?? '').trim();
    const fromStatus = item.withdrawnAt ? 'withdrawn' : item.isWaitlist ? 'waitlist' : item.status;
    if (action === 'approve') {
      const latest = latestDemoAudition(item.id);
      const hasUsable = (latest && latest.status === 'active') || (!latest && Boolean(item.auditionUrl?.trim()));
      if (!hasUsable && b.forceWithoutAudition !== true) {
        return err(422, 'audition_required', '该节目尚无可用试演视频，无法直接录用');
      }
      item.status = 'approved';
      item.isWaitlist = false;
      item.waitlistOrder = null;
      item.withdrawnAt = null;
      item.withdrawnReason = '';
      item.needsReapproval = false;
    } else if (action === 'waitlist') {
      item.status = 'pending';
      item.isWaitlist = true;
      item.withdrawnAt = null;
      item.needsReapproval = false;
      item.waitlistOrder = b.waitlistOrder ? Number(b.waitlistOrder) : (s.items.filter((x) => x.isWaitlist && x.id !== item.id).length + 1);
    } else if (action === 'reject') {
      item.status = 'rejected';
      item.isWaitlist = false;
      item.waitlistOrder = null;
      item.needsReapproval = false;
    } else if (action === 'revoke_approve') {
      item.status = 'pending';
      item.isWaitlist = false;
      item.waitlistOrder = null;
      item.needsReapproval = false;
    } else if (action === 'withdraw') {
      item.withdrawnAt = nowIso();
      item.withdrawnReason = reason;
      item.isWaitlist = false;
      item.waitlistOrder = null;
      item.needsReapproval = false;
      for (const t of demoItemReceiptTokens.values()) if (t.signupId === s.id && t.itemId === item.id) t.revoked = true;
    } else {
      item.status = 'pending';
      item.isWaitlist = false;
      item.waitlistOrder = null;
      item.withdrawnAt = null;
      item.withdrawnReason = '';
      item.needsReapproval = false;
    }
    const toStatus = item.withdrawnAt ? 'withdrawn' : item.isWaitlist ? 'waitlist' : item.status;
    item.decisionLogs = [...(item.decisionLogs ?? []), { action, fromStatus, toStatus, reason, operatorUserId: currentUser(ctx.db).id, at: nowIso() }];
    item.rev = (item.rev ?? 1) + 1;
    s.rev = (s.rev ?? 1) + 1;
    s.updatedAt = nowIso();
    return json({ signup: signupJson(ctx.db, s) });
  }),

  def('POST', '/api/projects/:pid/stage-signups/:sid/items/:itemId/audition/:ver/mark-broken', async (ctx) => {
    requireProject(ctx);
    const s = findSignup(ctx);
    const item = findItem(s, ctx.params.itemId);
    const ver = Number(ctx.params.ver);
    const reason = String(bodyObj(ctx).reason ?? '').trim();
    if (!reason) throw badRequest('请填写打不开的原因');
    const list = demoAuditions.get(item.id) ?? [];
    let media = list.find((a) => a.version === ver);
    if (!media) {
      media = appendDemoAudition(item.id, {
        kind: 'external_link', fileId: null, filename: '', mime: '', size: 0,
        sha256: '', externalUrl: item.auditionUrl ?? '', externalNote: '', submittedSource: 'manual',
      });
    }
    media.status = 'broken';
    media.brokenReason = reason;
    item.completeness = 'need_fix';
    item.rev = (item.rev ?? 1) + 1;
    s.rev = (s.rev ?? 1) + 1;
    s.updatedAt = nowIso();
    const proj = ctx.db.projects.find((p) => p.id === s.projectId);
    return json({
      signup: signupJson(ctx.db, s),
      brokenMedia: media,
      reminder: {
        projectName: proj?.name ?? '演示项目',
        batchName: s.name,
        itemCode: item.code ?? '',
        itemName: item.name,
        reason,
        deadlineAt: getDemoFormConfig(s).submitDeadlineAt,
        groupNotice: '部分节目审核视频打不开，已私聊对接人，请查收',
      },
    });
  }),

  def('PUT', '/api/projects/:pid/stage-signups/:sid/items/:itemId/review', async (ctx) => {
    requireProject(ctx);
    const s = findSignup(ctx);
    const item = findItem(s, ctx.params.itemId);
    const b = bodyObj(ctx);
    const decision = b.decision;
    if (decision !== 'approve' && decision !== 'reject') throw badRequest('无效的投票');
    const comment = String(b.comment ?? '').trim();
    const currentVer = Math.max(item.currentAuditionVersion ?? 0, latestDemoAudition(item.id)?.version ?? 0, item.auditionUrl?.trim() ? 1 : 0);
    if (b.auditionVersion !== undefined && Number(b.auditionVersion) !== currentVer) {
      return err(409, 'audition_version_stale', `试演视频已更新至 v${currentVer}，请查看最新版本后再投票`);
    }
    const existing = item.reviews.find((r) => !r.archived && r.userId === currentUser(ctx.db).id && (r.auditionVersion ?? currentVer) === currentVer);
    if (existing) {
      existing.decision = decision;
      existing.comment = comment;
      existing.updatedAt = nowIso();
    } else {
      item.reviews.push({ userId: currentUser(ctx.db).id, decision, comment, auditionVersion: currentVer, archived: false, updatedAt: nowIso() });
    }
    item.rev = (item.rev ?? 1) + 1;
    s.rev = (s.rev ?? 1) + 1;
    s.updatedAt = nowIso();
    return json({ signup: signupJson(ctx.db, s) });
  }),

  def('DELETE', '/api/projects/:pid/stage-signups/:sid/items/:itemId/review', async (ctx) => {
    requireProject(ctx);
    const s = findSignup(ctx);
    const item = findItem(s, ctx.params.itemId);
    item.reviews = item.reviews.filter((r) => r.archived || r.userId !== currentUser(ctx.db).id);
    item.rev = (item.rev ?? 1) + 1;
    s.rev = (s.rev ?? 1) + 1;
    s.updatedAt = nowIso();
    return json({ signup: signupJson(ctx.db, s) });
  }),

  def('GET', '/api/projects/:pid/stage-signups/:sid/export', async (ctx) => {
    requireProject(ctx);
    const s = findSignup(ctx);
    const scope = ctx.query.get('scope') === 'internal' ? 'internal' : 'onsite';
    const header = scope === 'internal'
      ? '编号,节目名,类型,时长(分钟),录用结论,主要对接人,主要联系方式'
      : '编号,节目名,类型,时长(分钟),公开演员CN,录用结论';
    const rows = s.items.map((it) => {
      const dec = it.withdrawnAt ? '已退演' : it.status === 'approved' ? '录用' : it.status === 'rejected' ? '不通过' : it.isWaitlist ? `候补 #${it.waitlistOrder ?? ''}` : '待审';
      return scope === 'internal'
        ? `${it.code ?? ''},${it.name},${it.programType ?? ''},${it.durationMin},${dec},${it.primaryContact?.name ?? ''},${it.primaryContact?.contact ?? ''}`
        : `${it.code ?? ''},${it.name},${it.programType ?? ''},${it.durationMin},${it.participants.map((p) => p.cn).join('、')},${dec}`;
    });
    return new Response(`\uFEFF${[header, ...rows].join('\r\n')}\r\n`, {
      status: 200,
      headers: { 'Content-Type': 'text/csv; charset=utf-8' },
    });
  }),

  def('POST', '/api/projects/:pid/stage-signups/:sid/sync/preview', async (ctx) => {
    requireProject(ctx);
    const s = findSignup(ctx);
    const b = bodyObj(ctx);
    const rid = b.rundownId ? String(b.rundownId) : '';
    const r = rid ? ctx.db.stageRundowns.find((x) => x.id === rid && x.projectId === ctx.params.pid) : null;
    if (rid && !r) throw notFound('流程单不存在');
    const reqIds = Array.isArray(b.itemIds) ? [...new Set(b.itemIds.map(String))] : s.items.filter((i) => i.status === 'approved' && !i.withdrawnAt).map((i) => i.id);
    const sourceItemRevs: Record<string, number> = {};
    const adds: unknown[] = [];
    const sourceChanges: unknown[] = [];
    const conflicts: unknown[] = [];
    const lifecycleAlerts: unknown[] = [];
    const unchanged: unknown[] = [];
    const ineligibleItems: unknown[] = [];
    const byId = new Map(s.items.map((i) => [i.id, i]));
    const linkedIds = new Set<string>();
    const pad = (n: number) => String(n).padStart(2, '0');
    const hhmm = (d: Date) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;

    if (r) {
      let cursor = new Date(r.startAt).getTime();
      const bounds = r.items.map((it, idx) => {
        if (idx > 0) cursor += Math.max(0, r.items[idx - 1].changeoverMin ?? 0) * 60_000;
        const start = new Date(cursor);
        const end = new Date(cursor + it.durationMin * 60_000);
        cursor = end.getTime();
        return { start, end };
      });
      r.items.forEach((ri, idx) => {
        if (!ri.origin || ri.origin.signupId !== s.id) return;
        linkedIds.add(ri.origin.signupItemId);
        const si = byId.get(ri.origin.signupItemId);
        if (!si) {
          lifecycleAlerts.push({ rundownItemId: ri.id, rundownIndex: idx, signupItemId: ri.origin.signupItemId, signupCode: ri.origin.signupCode, rundownItemName: ri.name, kind: 'source_deleted', reason: '报名条目已从批次删除', sourceItemRev: null });
          return;
        }
        sourceItemRevs[si.id] = si.rev ?? 1;
        if (si.withdrawnAt) {
          lifecycleAlerts.push({ rundownItemId: ri.id, rundownIndex: idx, signupItemId: si.id, signupCode: si.code ?? '', rundownItemName: ri.name, kind: 'withdrawn', reason: '演员已退演', sourceItemRev: si.rev ?? 1 });
          return;
        }
        if (si.status !== 'approved') {
          lifecycleAlerts.push({ rundownItemId: ri.id, rundownIndex: idx, signupItemId: si.id, signupCode: si.code ?? '', rundownItemName: ri.name, kind: 'revoked', reason: '已撤销录用', sourceItemRev: si.rev ?? 1 });
          return;
        }
        const { diffs, autoMergeBase } = demoDiffLinked(ri, si);
        if (diffs.length === 0) {
          unchanged.push({ rundownItemId: ri.id, signupItemId: si.id, signupCode: si.code ?? '', name: ri.name, autoMergeBase, sourceItemRev: si.rev ?? 1 });
          return;
        }
        const durDiff = diffs.find((d) => d.field === 'durationMin');
        let timeImpact = null;
        if (durDiff) {
          const delta = Number(durDiff.sourceVal) - Number(durDiff.localVal);
          const bd = bounds[idx];
          const samples = r.items.slice(idx + 1, idx + 6).map((f, off) => ({ name: f.name, oldStart: hhmm(bounds[idx + 1 + off].start), newStart: hhmm(new Date(bounds[idx + 1 + off].start.getTime() + delta * 60_000)) }));
          timeImpact = { durationDeltaMin: delta, oldStart: hhmm(bd.start), oldEnd: hhmm(bd.end), newEnd: hhmm(new Date(bd.end.getTime() + delta * 60_000)), affectedFollowingCount: r.items.length - idx - 1, affectedSamples: samples };
        }
        const entry = { rundownItemId: ri.id, rundownIndex: idx, signupItemId: si.id, signupCode: si.code ?? '', rundownItemName: ri.name, sourceItemRev: si.rev ?? 1, fields: diffs, timeImpact };
        if (diffs.some((d) => d.status === 'conflict')) conflicts.push(entry);
        else sourceChanges.push(entry);
      });
    }

    for (const id of reqIds) {
      if (linkedIds.has(id)) continue;
      const si = byId.get(id);
      if (!si) { ineligibleItems.push({ signupItemId: id, signupCode: '', name: '（已删除条目）', reason: '不存在' }); continue; }
      sourceItemRevs[id] = si.rev ?? 1;
      if (si.status !== 'approved' || si.withdrawnAt) {
        ineligibleItems.push({ signupItemId: id, signupCode: si.code ?? '', name: si.name, reason: si.withdrawnAt ? '已退演' : '尚未录用' });
        continue;
      }
      adds.push({ signupItemId: id, signupCode: si.code ?? '', name: si.name, programType: si.programType ?? '', durationMin: si.durationMin, participantCns: si.participants.map((p) => p.cn), sourceItemRev: si.rev ?? 1 });
    }

    return json({
      signupId: s.id, signupName: s.name, rundownId: r?.id ?? null, rundownName: r?.name ?? null,
      rundownRev: r ? (r.rev ?? 1) : null, rundownRunning: r?.execution.status === 'running',
      sourceItemRevs, adds, sourceChanges, conflicts, lifecycleAlerts, unchanged, ineligibleItems,
      summary: {
        addCount: adds.length, sourceChangedCount: sourceChanges.length, conflictCount: conflicts.length,
        lifecycleAlertCount: lifecycleAlerts.length, unchangedCount: unchanged.length,
        autoMergeCount: (unchanged as Array<{ autoMergeBase: boolean }>).filter((u) => u.autoMergeBase).length,
        ineligibleCount: ineligibleItems.length,
      },
    });
  }),

  def('POST', '/api/projects/:pid/stage-signups/:sid/sync/apply', async (ctx) => {
    requireProject(ctx);
    const s = findSignup(ctx);
    const b = bodyObj(ctx);
    const clientOpId = String(b.clientOpId ?? '').trim();
    if (!clientOpId) throw badRequest('缺少 clientOpId 幂等键');
    ctx.db.stageSyncReceipts = ctx.db.stageSyncReceipts ?? [];
    const hit = ctx.db.stageSyncReceipts.find((rc) => rc.projectId === ctx.params.pid && rc.signupId === s.id && rc.clientOpId === clientOpId);
    if (hit) {
      const rd = ctx.db.stageRundowns.find((x) => x.id === hit.rundownId);
      return json({ deduplicated: true, ...hit.resultSummary, rundown: rd ? rundownJson(ctx.db, rd) : null });
    }
    const revs = (b.sourceItemRevs ?? {}) as Record<string, number>;
    for (const [id, exp] of Object.entries(revs)) {
      const si = s.items.find((i) => i.id === id);
      if (!si || (si.rev ?? 1) !== Number(exp)) throw err(409, 'sync_stale', '报名条目已更新，请刷新差异预览');
    }
    const decisions = Array.isArray(b.decisions) ? (b.decisions as Array<{ action: string; signupItemId?: string; rundownItemId?: string; insertAt?: number; fieldChoices?: Record<string, 'use_source' | 'keep_local'> }>) : [];
    const now = nowIso();
    let createdCount = 0; let updatedCount = 0; let removedCount = 0; let unlinkedCount = 0; let skippedCount = 0;
    let r: Db['stageRundowns'][number];
    if (b.createRundown && typeof b.createRundown === 'object') {
      const cr = b.createRundown as Record<string, unknown>;
      r = {
        id: uid(), projectId: ctx.params.pid, name: String(cr.name ?? '').trim() || '新流程单',
        startAt: String(cr.startAt ?? now), note: String(cr.note ?? '').trim(), rev: 1,
        postAssignments: { consoleUserIds: [], stagehandUserIds: [] }, items: [],
        execution: { status: 'idle', currentItemId: null, startedAt: null, finishedAt: null, shiftMin: 0, actuals: [] },
        createdBy: currentUser(ctx.db).id, createdAt: now, updatedAt: now,
      };
      for (const d of decisions) {
        if (d.action !== 'add') { if (d.action === 'skip') skippedCount++; continue; }
        const si = s.items.find((x) => x.id === d.signupItemId);
        if (!si || si.status !== 'approved' || si.withdrawnAt) throw err(409, 'sync_stale', '报名条目已不是已录用状态');
        r.items.push({
          id: uid(), name: si.name, durationMin: si.durationMin, changeoverMin: 0, cueNote: '',
          participants: si.participants.map((p) => ({ cn: p.cn, contact: '' })), attachmentIds: [], note: '',
          origin: { signupId: s.id, signupItemId: si.id, signupCode: si.code ?? '', lastSyncedSource: { name: si.name, durationMin: si.durationMin, participantCns: si.participants.map((p) => p.cn), programType: si.programType ?? '', syncedAt: now, sourceItemRev: si.rev ?? 1 } },
        });
        createdCount++;
      }
      ctx.db.stageRundowns.push(r);
    } else {
      const found = ctx.db.stageRundowns.find((x) => x.id === String(b.rundownId ?? '') && x.projectId === ctx.params.pid);
      if (!found) throw notFound('流程单不存在');
      if (found.execution.status === 'running') throw err(409, 'EXECUTION_RUNNING', '执行中，请先结束或重置执行');
      if (Number(b.rundownRev) !== (found.rev ?? 1)) throw err(409, 'sync_stale', '流程单已被修改，请刷新差异预览');
      r = found;
      for (const d of decisions) {
        if (d.action === 'skip') { skippedCount++; continue; }
        if (d.action === 'add') {
          const si = s.items.find((x) => x.id === d.signupItemId);
          if (!si || si.status !== 'approved' || si.withdrawnAt) throw err(409, 'sync_stale', '报名条目已不是已录用状态');
          if (r.items.some((x) => x.origin?.signupId === s.id && x.origin?.signupItemId === si.id)) { skippedCount++; continue; }
          const ni = {
            id: uid(), name: si.name, durationMin: si.durationMin, changeoverMin: 0, cueNote: '',
            participants: si.participants.map((p) => ({ cn: p.cn, contact: '' })), attachmentIds: [], note: '',
            origin: { signupId: s.id, signupItemId: si.id, signupCode: si.code ?? '', lastSyncedSource: { name: si.name, durationMin: si.durationMin, participantCns: si.participants.map((p) => p.cn), programType: si.programType ?? '', syncedAt: now, sourceItemRev: si.rev ?? 1 } },
          };
          if (d.insertAt !== undefined) r.items.splice(Math.max(0, Math.min(d.insertAt, r.items.length)), 0, ni);
          else r.items.push(ni);
          createdCount++;
          continue;
        }
        const ri = r.items.find((x) => x.id === d.rundownItemId);
        if (!ri) continue;
        if (d.action === 'detach') { ri.origin = null; unlinkedCount++; continue; }
        if (d.action === 'remove') { r.items = r.items.filter((x) => x.id !== d.rundownItemId); removedCount++; continue; }
        const si = ri.origin ? s.items.find((x) => x.id === ri.origin!.signupItemId) : undefined;
        if (!si || !ri.origin) continue;
        if (d.action === 'update') {
          const { diffs } = demoDiffLinked(ri, si);
          const overrides = { ...(ri.origin.acceptedLocalOverrides ?? {}) };
          for (const df of diffs) {
            const ch = d.fieldChoices?.[df.field] ?? (df.status === 'source_changed' ? 'use_source' : undefined);
            if (!ch) throw badRequest(`冲突字段「${df.label}」须明确选择`);
            if (ch === 'use_source') {
              if (df.field === 'name') { ri.name = si.name; delete overrides.name; }
              else if (df.field === 'durationMin') { ri.durationMin = si.durationMin; delete overrides.durationMin; }
              else if (df.field === 'participantCns') { ri.participants = si.participants.map((p) => ({ cn: p.cn, contact: '' })); delete overrides.participantCns; }
            } else {
              if (df.field === 'name') overrides.name = si.name;
              else if (df.field === 'durationMin') overrides.durationMin = si.durationMin;
              else if (df.field === 'participantCns') overrides.participantCns = si.participants.map((p) => p.cn);
            }
          }
          ri.origin.lastSyncedSource = { name: si.name, durationMin: si.durationMin, participantCns: si.participants.map((p) => p.cn), programType: si.programType ?? '', syncedAt: now, sourceItemRev: si.rev ?? 1 };
          ri.origin.acceptedLocalOverrides = Object.keys(overrides).length > 0 ? overrides : undefined;
          updatedCount++;
        } else if (d.action === 'merge_base') {
          ri.origin.lastSyncedSource = { name: si.name, durationMin: si.durationMin, participantCns: si.participants.map((p) => p.cn), programType: si.programType ?? '', syncedAt: now, sourceItemRev: si.rev ?? 1 };
          updatedCount++;
        }
      }
      r.rev = (r.rev ?? 1) + 1;
      r.updatedAt = now;
    }
    const resultSummary = { createdCount, updatedCount, removedCount, unlinkedCount, skippedCount, rundownRev: r.rev ?? 1 };
    ctx.db.stageSyncReceipts.push({ projectId: ctx.params.pid, signupId: s.id, rundownId: r.id, clientOpId, resultSummary });
    if (b.proposalId) {
      const p = (ctx.db.stageSyncProposals ?? []).find((x) => x.id === String(b.proposalId));
      if (p) { p.status = 'applied'; p.resolvedBy = currentUser(ctx.db).id; p.resolvedAt = now; p.appliedRundownId = r.id; }
    }
    return json({ deduplicated: false, ...resultSummary, rundown: rundownJson(ctx.db, r) });
  }),

  def('POST', '/api/projects/:pid/stage-signups/:sid/sync/proposals', async (ctx) => {
    requireProject(ctx);
    const s = findSignup(ctx);
    const b = bodyObj(ctx);
    const itemIds = Array.isArray(b.itemIds) ? [...new Set(b.itemIds.map(String))] : [];
    if (itemIds.length === 0) throw badRequest('请至少选择一个已录用节目');
    ctx.db.stageSyncProposals = ctx.db.stageSyncProposals ?? [];
    const prop = {
      id: uid(), projectId: ctx.params.pid, signupId: s.id, signupName: s.name,
      targetRundownId: b.targetRundownId ? String(b.targetRundownId) : null,
      suggestedRundownName: String(b.suggestedRundownName ?? '').trim(),
      itemIds, note: String(b.note ?? '').trim(), status: 'pending' as const,
      createdBy: currentUser(ctx.db).id, resolvedBy: null, resolvedAt: null, appliedRundownId: null, createdAt: nowIso(),
    };
    ctx.db.stageSyncProposals.unshift(prop);
    return json({ proposal: { ...prop, itemCount: itemIds.length } }, 201);
  }),

  def('POST', '/api/projects/:pid/stage-signups/:sid/import', async (ctx) => {
    requireProject(ctx);
    const s = findSignup(ctx);
    const rundown = ctx.db.stageRundowns.find(
      (x) => x.id === String(bodyObj(ctx).rundownId ?? '') && x.projectId === ctx.params.pid,
    );
    if (!rundown) throw notFound('流程单不存在');
    if (rundown.execution.status === 'running') throw err(409, 'EXECUTION_RUNNING', '执行中，请先结束或重置执行');
    if (s.formConfig?.enabled || rundown.items.some((it) => Boolean(it.origin))) {
      throw err(409, 'use_sync_preview', '该批次或流程单已启用差异同步，请使用「同步到流程单」预览并核对变化');
    }
    const approved = s.items.filter((it) => it.status === 'approved');
    if (approved.length === 0) throw badRequest('没有已通过的节目可导入');
    for (const it of approved) {
      rundown.items.push({
        id: uid(),
        name: it.name,
        durationMin: it.durationMin,
        changeoverMin: 0,
        cueNote: '',
        participants: it.participants.map((p) => ({ cn: p.cn, contact: p.contact })),
        attachmentIds: [],
        note: it.note,
        origin: null,
      });
    }
    rundown.rev = (rundown.rev ?? 1) + 1;
    rundown.updatedAt = nowIso();
    return json({ rundown: rundownJson(ctx.db, rundown), warnings: [] });
  }),

  def('PUT', '/api/projects/:pid/stage-signups/:sid/form-config', async (ctx) => {
    requireProject(ctx);
    const s = findSignup(ctx);
    const b = bodyObj(ctx);
    const cur = getDemoFormConfig(s);
    const enabled = b.enabled !== undefined ? b.enabled === true : cur.enabled;
    s.formConfig = {
      enabled,
      version: cur.version + 1,
      submitDeadlineAt: b.submitDeadlineAt !== undefined ? (b.submitDeadlineAt ? String(b.submitDeadlineAt) : null) : cur.submitDeadlineAt,
      allowedProgramTypes: Array.isArray(b.allowedProgramTypes) ? b.allowedProgramTypes.map(String).filter(Boolean) : cur.allowedProgramTypes,
      fieldVisibility: { ...cur.fieldVisibility, ...((b.fieldVisibility as Record<string, boolean>) ?? {}) },
      auditionMode: (b.auditionMode === 'upload' || b.auditionMode === 'external_link' || b.auditionMode === 'both') ? b.auditionMode : cur.auditionMode,
      privacyNotice: typeof b.privacyNotice === 'string' && b.privacyNotice.trim() ? b.privacyNotice.trim() : cur.privacyNotice,
      retentionDays: typeof b.retentionDays === 'number' ? b.retentionDays : cur.retentionDays,
      maxBatchStorageMb: typeof b.maxBatchStorageMb === 'number' ? b.maxBatchStorageMb : cur.maxBatchStorageMb,
    };
    s.rev = (s.rev ?? 1) + 1;
    s.updatedAt = nowIso();
    let formToken: string | null = null;
    if (enabled) {
      const hasActive = [...demoFormTokens.values()].some((t) => t.signupId === s.id && !t.revoked);
      if (b.rotateToken === true || !hasActive) {
        for (const t of demoFormTokens.values()) if (t.signupId === s.id) t.revoked = true;
        formToken = `demo-form-${uid()}`;
        demoFormTokens.set(formToken, { signupId: s.id, revoked: false });
      }
    } else {
      for (const t of demoFormTokens.values()) if (t.signupId === s.id) t.revoked = true;
    }
    return json({ formToken, signup: signupJson(ctx.db, s) });
  }),

  def('POST', '/api/projects/:pid/stage-signups/:sid/items/:itemId/receipt/reissue', async (ctx) => {
    requireProject(ctx);
    const s = findSignup(ctx);
    const item = findItem(s, ctx.params.itemId);
    const b = bodyObj(ctx);
    if (b.reopenUntil !== undefined) {
      item.reopenUntil = b.reopenUntil ? String(b.reopenUntil) : null;
      item.rev = (item.rev ?? 1) + 1;
      s.rev = (s.rev ?? 1) + 1;
      s.updatedAt = nowIso();
    }
    for (const t of demoItemReceiptTokens.values()) {
      if (t.signupId === s.id && t.itemId === item.id) t.revoked = true;
    }
    const raw = `demo-rec-${uid()}`;
    demoItemReceiptTokens.set(raw, { signupId: s.id, itemId: item.id, revoked: false });
    return json({ receiptToken: raw, reopenUntil: item.reopenUntil ?? null, signup: signupJson(ctx.db, s) });
  }),

  def('GET', '/api/projects/:pid/stage-signups/:sid/items/:itemId/auditions', async (ctx) => {
    requireProject(ctx);
    const s = findSignup(ctx);
    findItem(s, ctx.params.itemId);
    return json({ auditions: demoAuditions.get(ctx.params.itemId) ?? [] });
  }),

  // ---------- 公开免登录自助报名与回执 ----------

  def('GET', '/api/public/stage-forms/:token', async (ctx) => {
    const rec = demoFormTokens.get(ctx.params.token);
    if (!rec) throw notFound('链接不存在');
    if (rec.revoked) return json({ error: { code: 'token_revoked', message: '链接已作废' } }, 410);
    const s = ctx.db.stageSignups.find((x) => x.id === rec.signupId);
    if (!s || !getDemoFormConfig(s).enabled) return json({ error: { code: 'form_closed', message: '本批次自助报名已关闭' } }, 410);
    const cfg = getDemoFormConfig(s);
    const deadlinePassed = Boolean(cfg.submitDeadlineAt && new Date(cfg.submitDeadlineAt).getTime() <= Date.now());
    return json({ ...serializeDemoPublicMeta(ctx.db, s), deadlinePassed });
  }),

  def('POST', '/api/public/stage-forms/:token', async (ctx) => {
    const rec = demoFormTokens.get(ctx.params.token);
    if (!rec) throw notFound('链接不存在');
    if (rec.revoked) return json({ error: { code: 'token_revoked', message: '链接已作废' } }, 410);
    const s = ctx.db.stageSignups.find((x) => x.id === rec.signupId);
    if (!s || !getDemoFormConfig(s).enabled) return json({ error: { code: 'form_closed', message: '本批次自助报名已关闭' } }, 410);
    const b = bodyObj(ctx);
    const cid = typeof b.clientSubmissionId === 'string' ? b.clientSubmissionId.trim() : '';
    if (cid && demoSubmissionsDedup.has(`${s.id}:${cid}`)) {
      const hit = demoSubmissionsDedup.get(`${s.id}:${cid}`)!;
      const existing = s.items.find((x) => x.id === hit.itemId)!;
      return json({ deduplicated: true, code: existing.code ?? '', item: serializeDemoPublicItem(existing), receiptToken: null });
    }
    const name = String(b.name ?? '').trim();
    if (!name) throw badRequest('请填写节目名称');
    const [code] = nextCodes(s, 1);
    const itemId = uid();
    const uploadId = typeof b.auditionUploadId === 'string' ? b.auditionUploadId.trim() : '';
    const externalUrl = String(b.auditionUrl ?? '').trim();
    const newItem: DbStageSignupItem = {
      id: itemId,
      code,
      rev: 1,
      name,
      programType: String(b.programType ?? ''),
      durationMin: assertDurationMin(b.durationMin),
      participants: parseParticipants(b.participants),
      primaryContact: parsePrimaryContact(b.primaryContact),
      auditionUrl: uploadId ? '' : externalUrl,
      constraints: parseConstraints(b.constraints),
      completeness: 'complete',
      isWaitlist: false,
      withdrawnAt: null,
      withdrawnReason: '',
      reopenUntil: null,
      source: 'public_form',
      note: String(b.note ?? '').trim(),
      status: 'pending',
      reviews: [],
    };
    s.items.push(newItem);
    if (uploadId && demoUploads.has(uploadId)) {
      const u = demoUploads.get(uploadId)!;
      appendDemoAudition(itemId, {
        kind: 'file', fileId: null, filename: u.filename, mime: u.mime, size: u.size,
        sha256: 'demo-sha256', externalUrl: '', externalNote: '', submittedSource: 'public_form',
      });
      demoUploads.delete(uploadId);
    } else if (externalUrl) {
      appendDemoAudition(itemId, {
        kind: 'external_link', fileId: null, filename: '', mime: '', size: 0,
        sha256: '', externalUrl, externalNote: String(b.auditionNote ?? ''), submittedSource: 'public_form',
      });
    }
    const receiptToken = `demo-rec-${uid()}`;
    demoItemReceiptTokens.set(receiptToken, { signupId: s.id, itemId, revoked: false });
    if (cid) demoSubmissionsDedup.set(`${s.id}:${cid}`, { itemId, code });
    return json({ deduplicated: false, code, item: serializeDemoPublicItem(newItem), receiptToken }, 201);
  }),

  def('POST', '/api/public/stage-uploads', async (ctx) => {
    const b = bodyObj(ctx);
    const id = uid();
    const size = Number(b.size ?? 0);
    demoUploads.set(id, {
      token: '',
      filename: String(b.filename ?? 'demo.mp4'),
      mime: String(b.mime || 'video/mp4'),
      size,
      received: 0,
    });
    return json({ uploadId: id, chunkSize: 8 * 1024 * 1024, received: 0, maxFileSizeBytes: 200 * 1024 * 1024 }, 201);
  }),

  def('GET', '/api/public/stage-uploads/:uploadId', async (ctx) => {
    const u = demoUploads.get(ctx.params.uploadId);
    if (!u) throw notFound('上传会话不存在');
    return json({ uploadId: ctx.params.uploadId, received: u.received, totalSize: u.size, chunkSize: 8 * 1024 * 1024, completed: u.received >= u.size });
  }),

  def('PUT', '/api/public/stage-uploads/:uploadId', async (ctx) => {
    const u = demoUploads.get(ctx.params.uploadId);
    if (!u) throw notFound('上传会话不存在');
    u.received = u.size;
    return json({ received: u.received, completed: true });
  }),

  def('DELETE', '/api/public/stage-uploads/:uploadId', async (ctx) => {
    demoUploads.delete(ctx.params.uploadId);
    return json({ ok: true });
  }),

  def('GET', '/api/public/stage-submissions/:receiptToken', async (ctx) => {
    const rec = demoItemReceiptTokens.get(ctx.params.receiptToken);
    if (!rec) throw notFound('链接不存在');
    if (rec.revoked) return json({ error: { code: 'token_revoked', message: '该回执链接已作废' } }, 410);
    const s = ctx.db.stageSignups.find((x) => x.id === rec.signupId);
    const item = s?.items.find((x) => x.id === rec.itemId);
    if (!s || !item) throw notFound('报名记录不存在');
    const cfg = getDemoFormConfig(s);
    const deadline = item.reopenUntil ?? cfg.submitDeadlineAt;
    const editable = Boolean(item.reopenUntil && new Date(item.reopenUntil).getTime() > Date.now()) || (cfg.enabled && !item.withdrawnAt && (!cfg.submitDeadlineAt || new Date(cfg.submitDeadlineAt).getTime() > Date.now()));
    return json({ ...serializeDemoPublicMeta(ctx.db, s), editable, editClosedReason: editable ? '' : '已超过修改截止时间', effectiveDeadlineAt: deadline, item: serializeDemoPublicItem(item) });
  }),

  def('PATCH', '/api/public/stage-submissions/:receiptToken', async (ctx) => {
    const rec = demoItemReceiptTokens.get(ctx.params.receiptToken);
    if (!rec) throw notFound('链接不存在');
    if (rec.revoked) return json({ error: { code: 'token_revoked', message: '该回执链接已作废' } }, 410);
    const s = ctx.db.stageSignups.find((x) => x.id === rec.signupId);
    const item = s?.items.find((x) => x.id === rec.itemId);
    if (!s || !item) throw notFound('报名记录不存在');
    const b = bodyObj(ctx);
    if (b.itemId !== undefined && String(b.itemId) !== item.id) return err(403, 'forbidden', '无权修改其他节目');
    if (b.name !== undefined) item.name = String(b.name).trim();
    if (b.programType !== undefined) item.programType = String(b.programType);
    if (b.durationMin !== undefined) item.durationMin = assertDurationMin(b.durationMin);
    if (b.primaryContact !== undefined) item.primaryContact = parsePrimaryContact(b.primaryContact);
    if (b.participants !== undefined) item.participants = parseParticipants(b.participants);
    if (b.note !== undefined) item.note = String(b.note).trim();
    if (typeof b.auditionUploadId === 'string' && demoUploads.has(b.auditionUploadId)) {
      const u = demoUploads.get(b.auditionUploadId)!;
      item.auditionUrl = '';
      appendDemoAudition(item.id, {
        kind: 'file', fileId: null, filename: u.filename, mime: u.mime, size: u.size,
        sha256: 'demo-sha256', externalUrl: '', externalNote: '', submittedSource: 'public_receipt',
      });
      demoUploads.delete(b.auditionUploadId);
    } else if (typeof b.auditionUrl === 'string' && b.auditionUrl.trim()) {
      item.auditionUrl = b.auditionUrl.trim();
      appendDemoAudition(item.id, {
        kind: 'external_link', fileId: null, filename: '', mime: '', size: 0,
        sha256: '', externalUrl: b.auditionUrl.trim(), externalNote: String(b.auditionNote ?? ''), submittedSource: 'public_receipt',
      });
    }
    return json({ editable: true, editClosedReason: '', effectiveDeadlineAt: item.reopenUntil ?? getDemoFormConfig(s).submitDeadlineAt, item: serializeDemoPublicItem(item) });
  }),

  // ---------- 正式交付件管理（A5 演示站镜像） ----------

  def('GET', '/api/projects/:pid/stage-signups/:sid/deliverables/reminders', async (ctx) => {
    requireProject(ctx);
    const s = ctx.db.stageSignups.find((x) => x.id === ctx.params.sid && x.projectId === ctx.params.pid);
    if (!s) throw notFound('报名批次不存在');
    const access = demoDelivAccess(ctx.db, s);
    if (!access.canManage && !access.isConsole) return err(403, 'forbidden', '无权查看催补清单');
    const rows = demoDelivStore(ctx.db).filter((d) => d.signupId === s.id);
    const byContact = new Map<string, { contactKey: string; contactName: string; contactValue: string; entries: Array<{ signupItemId: string; itemCode: string; itemName: string; deliverableId: string; title: string; kind: 'missing' | 'reupload'; reason: string }>; message: string }>();
    const pendingCheck: Array<{ signupItemId: string; itemCode: string; itemName: string; deliverableId: string; title: string; version: number; filename: string; submittedAt: string }> = [];
    for (const it of s.items) {
      if (it.status !== 'approved' || it.withdrawnAt) continue;
      const list = rows.filter((r) => r.signupItemId === it.id);
      const cName = it.primaryContact?.name || it.participants?.[0]?.cn || '未填对接人';
      const cVal = it.primaryContact?.contact || '';
      const cKey = `${cName}|${cVal}`;
      for (const d of list) {
        if (d.status === 'waived' || d.status === 'closed') continue;
        const latest = [...d.versions].sort((a, b) => b.version - a.version)[0];
        if (d.status === 'pending' && d.required) {
          const g = byContact.get(cKey) ?? { contactKey: cKey, contactName: cName, contactValue: cVal, entries: [], message: '' };
          g.entries.push({ signupItemId: it.id, itemCode: it.code ?? '', itemName: it.name, deliverableId: d.id, title: d.title, kind: 'missing', reason: '尚未提交' });
          byContact.set(cKey, g);
        } else if (d.status === 'check_failed' || (latest && latest.checkStatus === 'failed')) {
          const g = byContact.get(cKey) ?? { contactKey: cKey, contactName: cName, contactValue: cVal, entries: [], message: '' };
          g.entries.push({ signupItemId: it.id, itemCode: it.code ?? '', itemName: it.name, deliverableId: d.id, title: d.title, kind: 'reupload', reason: latest?.checkNote || '试播未通过' });
          byContact.set(cKey, g);
        } else if (latest && latest.checkStatus === 'pending') {
          pendingCheck.push({ signupItemId: it.id, itemCode: it.code ?? '', itemName: it.name, deliverableId: d.id, title: d.title, version: latest.version, filename: latest.filename, submittedAt: latest.submittedAt });
        }
      }
    }
    const reminders = [...byContact.values()].map((g) => {
      const lines = g.entries.map((e) => `- ${e.itemCode ? `${e.itemCode} ` : ''}${e.itemName}｜${e.title}：${e.kind === 'missing' ? '缺件未提交' : `需重交（${e.reason}）`}`);
      g.message = `${g.contactName}你好，这里是「${s.name}」正式件催补清单：\n${lines.join('\n')}\n请通过私聊机器人回复「交件」或联系负责人获取专属补交链接提交，感谢配合！`;
      return g;
    });
    return json({ reminders, pendingCheck });
  }),

  def('PATCH', '/api/projects/:pid/stage-signups/:sid/items/:itemId/production-spec', async (ctx) => {
    requireProject(ctx);
    const s = ctx.db.stageSignups.find((x) => x.id === ctx.params.sid && x.projectId === ctx.params.pid);
    if (!s) throw notFound('报名批次不存在');
    const access = demoDelivAccess(ctx.db, s);
    if (!access.canManage && !access.isConsole) return err(403, 'forbidden', '无权编辑规格');
    const item = s.items.find((x) => x.id === ctx.params.itemId);
    if (!item) throw notFound('节目不存在');
    const b = bodyObj(ctx);
    if (b.productionSpec !== undefined) item.productionSpec = demoNormalizeSpec(b.productionSpec);
    if (b.authorizedQqOpenIds !== undefined && access.canManage && Array.isArray(b.authorizedQqOpenIds)) {
      item.authorizedQqOpenIds = [...new Set(b.authorizedQqOpenIds.map((x) => String(x ?? '').trim()).filter(Boolean))].slice(0, 20);
    }
    item.rev = (item.rev ?? 1) + 1;
    s.rev = (s.rev ?? 1) + 1;
    return json({
      productionSpec: item.productionSpec ?? { cueStart: '', fadeOut: '', micCount: null, entryDirection: '', changeoverNote: '' },
      authorizedQqOpenIds: access.canManage ? (item.authorizedQqOpenIds ?? []) : [],
      signup: signupJson(ctx.db, s),
    });
  }),

  def('GET', '/api/projects/:pid/stage-signups/:sid/items/:itemId/deliverables', async (ctx) => {
    requireProject(ctx);
    const s = ctx.db.stageSignups.find((x) => x.id === ctx.params.sid && x.projectId === ctx.params.pid);
    if (!s) throw notFound('报名批次不存在');
    const access = demoDelivAccess(ctx.db, s);
    if (!access.canView) return err(403, 'forbidden', '无权查看正式件');
    const item = s.items.find((x) => x.id === ctx.params.itemId);
    if (!item) throw notFound('节目不存在');
    return json({
      deliverables: serializeDemoDeliverables(ctx.db, s.id, item.id),
      access,
      productionSpec: item.productionSpec ?? { cueStart: '', fadeOut: '', micCount: null, entryDirection: '', changeoverNote: '' },
      authorizedQqOpenIds: access.canManage ? (item.authorizedQqOpenIds ?? []) : [],
    });
  }),

  def('POST', '/api/projects/:pid/stage-signups/:sid/items/:itemId/deliverables', async (ctx) => {
    requireProject(ctx);
    const s = ctx.db.stageSignups.find((x) => x.id === ctx.params.sid && x.projectId === ctx.params.pid);
    if (!s) throw notFound('报名批次不存在');
    const access = demoDelivAccess(ctx.db, s);
    if (!access.canManage) return err(403, 'forbidden', '无权新增交付项');
    const item = s.items.find((x) => x.id === ctx.params.itemId);
    if (!item) throw notFound('节目不存在');
    const b = bodyObj(ctx);
    const title = String(b.title ?? '').trim().slice(0, 80);
    if (!title) throw badRequest('请填写交付项名称');
    const created: DbStageDeliverable = {
      id: `sd-${uid()}`,
      projectId: s.projectId,
      signupId: s.id,
      signupItemId: item.id,
      kind: (['audio_track', 'bg_video', 'lighting_cue', 'stage_plot', 'other'].includes(String(b.kind)) ? b.kind : 'other') as DbStageDeliverable['kind'],
      title,
      required: b.required !== false,
      assigneeUserId: b.assigneeUserId ? String(b.assigneeUserId) : null,
      dueAt: b.dueAt ? String(b.dueAt) : null,
      specNote: String(b.specNote ?? '').trim(),
      status: 'pending',
      adoptedVersion: null,
      adoptedBy: null,
      adoptedAt: null,
      waivedReason: '',
      waivedBy: null,
      waivedAt: null,
      versions: [],
      rev: 1,
    };
    demoDelivStore(ctx.db).push(created);
    const deliverables = serializeDemoDeliverables(ctx.db, s.id, item.id);
    return json({ deliverable: deliverables.find((x) => x.id === created.id) ?? null, deliverables }, 201);
  }),

  def('PATCH', '/api/projects/:pid/stage-signups/:sid/items/:itemId/deliverables/:did', async (ctx) => {
    requireProject(ctx);
    const s = ctx.db.stageSignups.find((x) => x.id === ctx.params.sid && x.projectId === ctx.params.pid);
    if (!s) throw notFound('报名批次不存在');
    const d = demoDelivStore(ctx.db).find((x) => x.id === ctx.params.did && x.signupId === s.id && x.signupItemId === ctx.params.itemId);
    if (!d) throw notFound('交付项不存在');
    const b = bodyObj(ctx);
    if (b.title !== undefined) d.title = String(b.title).trim();
    if (b.required !== undefined) d.required = b.required === true;
    if (b.specNote !== undefined) d.specNote = String(b.specNote).trim();
    d.rev += 1;
    const deliverables = serializeDemoDeliverables(ctx.db, s.id, d.signupItemId);
    return json({ deliverable: deliverables.find((x) => x.id === d.id) ?? null, deliverables });
  }),

  def('POST', '/api/projects/:pid/stage-signups/:sid/items/:itemId/deliverables/:did/versions', async (ctx) => {
    requireProject(ctx);
    const s = ctx.db.stageSignups.find((x) => x.id === ctx.params.sid && x.projectId === ctx.params.pid);
    if (!s) throw notFound('报名批次不存在');
    const d = demoDelivStore(ctx.db).find((x) => x.id === ctx.params.did && x.signupId === s.id && x.signupItemId === ctx.params.itemId);
    if (!d) throw notFound('交付项不存在');
    const fd = await form(ctx);
    const files = formFiles(fd, 'file');
    const file = files[0];
    if (!file) throw badRequest('请上传正式交付文件');
    const allowDup = String(fd.get('allowDuplicate') ?? '') === 'true';
    const sha = `demo-${file.name}-${file.size}`;
    if (!allowDup && d.versions.some((v) => v.sha256 === sha)) {
      return json({ error: { code: 'duplicate_file', message: `检测到与已有文件完全相同的「${file.name}」` }, data: { filename: file.name } }, 409);
    }
    const fileId = await storeUpload(ctx.db, file);
    const stored = ctx.db.files[fileId]!;
    const me = currentUser(ctx.db);
    const nextVer = d.versions.reduce((mx, v) => Math.max(mx, v.version), 0) + 1;
    d.versions.push({
      version: nextVer,
      fileId,
      filename: stored.filename,
      mime: stored.mime,
      size: stored.size,
      sha256: sha,
      durationSec: null,
      source: 'member',
      submittedByUserId: me.id,
      submittedByLabel: me.name,
      submittedAt: nowIso(),
      checkStatus: 'pending',
      checkNote: '',
      checkedBy: null,
      checkedAt: null,
    });
    if (d.adoptedVersion === null) d.status = 'uploaded_pending_check';
    d.rev += 1;
    const deliverables = serializeDemoDeliverables(ctx.db, s.id, d.signupItemId);
    return json({ version: nextVer, deliverable: deliverables.find((x) => x.id === d.id) ?? null, deliverables }, 201);
  }),

  def('POST', '/api/projects/:pid/stage-signups/:sid/items/:itemId/deliverables/:did/check', async (ctx) => {
    requireProject(ctx);
    const s = ctx.db.stageSignups.find((x) => x.id === ctx.params.sid && x.projectId === ctx.params.pid);
    if (!s) throw notFound('报名批次不存在');
    const d = demoDelivStore(ctx.db).find((x) => x.id === ctx.params.did && x.signupId === s.id && x.signupItemId === ctx.params.itemId);
    if (!d) throw notFound('交付项不存在');
    const b = bodyObj(ctx);
    const target = d.versions.find((v) => v.version === Number(b.version));
    if (!target) throw notFound('版本不存在');
    const status = b.checkStatus === 'passed' ? 'passed' : b.checkStatus === 'failed' ? 'failed' : null;
    if (!status) throw badRequest('checkStatus 无效');
    if (status === 'failed' && !String(b.checkNote ?? '').trim()) throw badRequest('试播不通过须填写原因');
    const me = currentUser(ctx.db);
    target.checkStatus = status;
    target.checkNote = String(b.checkNote ?? '').trim();
    target.checkedBy = me.id;
    target.checkedAt = nowIso();
    if (d.adoptedVersion === null) {
      const latest = [...d.versions].sort((a, b) => b.version - a.version)[0];
      if (latest.version === target.version) d.status = status === 'passed' ? 'checked_ok' : 'check_failed';
    }
    d.rev += 1;
    const deliverables = serializeDemoDeliverables(ctx.db, s.id, d.signupItemId);
    return json({ deliverable: deliverables.find((x) => x.id === d.id) ?? null, deliverables });
  }),

  def('POST', '/api/projects/:pid/stage-signups/:sid/items/:itemId/deliverables/:did/adopt', async (ctx) => {
    requireProject(ctx);
    const s = ctx.db.stageSignups.find((x) => x.id === ctx.params.sid && x.projectId === ctx.params.pid);
    if (!s) throw notFound('报名批次不存在');
    const d = demoDelivStore(ctx.db).find((x) => x.id === ctx.params.did && x.signupId === s.id && x.signupItemId === ctx.params.itemId);
    if (!d) throw notFound('交付项不存在');
    const b = bodyObj(ctx);
    const me = currentUser(ctx.db);
    if (b.unwaive) {
      d.status = d.versions.length > 0 ? 'uploaded_pending_check' : 'pending';
      d.waivedReason = '';
      d.waivedBy = null;
      d.waivedAt = null;
    } else if (b.waive) {
      const reason = String(b.reason ?? '').trim();
      if (!reason) throw badRequest('须填写免交原因');
      d.status = 'waived';
      d.adoptedVersion = null;
      d.waivedReason = reason;
      d.waivedBy = me.id;
      d.waivedAt = nowIso();
      for (const t of demoDelivTokens(ctx.db)) if (t.deliverableId === d.id && !t.revokedAt) t.revokedAt = nowIso();
    } else {
      const target = d.versions.find((v) => v.version === Number(b.version));
      if (!target) throw notFound('版本不存在');
      if (target.checkStatus !== 'passed') return err(422, 'check_required', '仅控台试播通过的版本才能采纳为正式版');
      d.adoptedVersion = target.version;
      d.adoptedBy = me.id;
      d.adoptedAt = nowIso();
      d.status = 'adopted';
    }
    d.rev += 1;
    const deliverables = serializeDemoDeliverables(ctx.db, s.id, d.signupItemId);
    return json({ deliverable: deliverables.find((x) => x.id === d.id) ?? null, deliverables });
  }),

  def('POST', '/api/projects/:pid/stage-signups/:sid/items/:itemId/deliverables/:did/token', async (ctx) => {
    requireProject(ctx);
    const s = ctx.db.stageSignups.find((x) => x.id === ctx.params.sid && x.projectId === ctx.params.pid);
    if (!s) throw notFound('报名批次不存在');
    const d = demoDelivStore(ctx.db).find((x) => x.id === ctx.params.did && x.signupId === s.id && x.signupItemId === ctx.params.itemId);
    if (!d) throw notFound('交付项不存在');
    const b = bodyObj(ctx);
    for (const t of demoDelivTokens(ctx.db)) if (t.deliverableId === d.id && !t.revokedAt) t.revokedAt = nowIso();
    const raw = `demo-dlv-${uid()}`;
    const maxUploads = Math.min(50, Math.max(1, Number(b.maxUploads ?? 5) || 5));
    const days = Math.min(60, Math.max(1, Number(b.expiresInDays ?? 7) || 7));
    const expiresAt = new Date(Date.now() + days * 86400_000).toISOString();
    demoDelivTokens(ctx.db).push({
      token: raw, projectId: s.projectId, signupId: s.id, itemId: d.signupItemId, deliverableId: d.id,
      maxUploads, usedUploads: 0, expiresAt, revokedAt: null, createdAt: nowIso(),
    });
    const deliverables = serializeDemoDeliverables(ctx.db, s.id, d.signupItemId);
    return json({ token: raw, expiresAt, maxUploads, usedUploads: 0, deliverable: deliverables.find((x) => x.id === d.id) ?? null, deliverables }, 201);
  }),

  def('DELETE', '/api/projects/:pid/stage-signups/:sid/items/:itemId/deliverables/:did/token', async (ctx) => {
    requireProject(ctx);
    const d = demoDelivStore(ctx.db).find((x) => x.id === ctx.params.did && x.signupItemId === ctx.params.itemId);
    if (!d) throw notFound('交付项不存在');
    for (const t of demoDelivTokens(ctx.db)) if (t.deliverableId === d.id && !t.revokedAt) t.revokedAt = nowIso();
    return json({ ok: true, deliverables: serializeDemoDeliverables(ctx.db, d.signupId, d.signupItemId) });
  }),

  def('GET', '/api/public/stage-deliverables/:token', async (ctx) => {
    const tok = demoDelivTokens(ctx.db).find((t) => t.token === ctx.params.token);
    if (!tok) throw notFound('补交链接不存在');
    if (tok.revokedAt || tok.usedUploads >= tok.maxUploads || (tok.expiresAt && new Date(tok.expiresAt).getTime() <= Date.now())) {
      return json({ error: { code: 'token_exhausted', message: '该补交链接已失效或已达上传上限，请联系负责人重发' } }, 410);
    }
    const s = ctx.db.stageSignups.find((x) => x.id === tok.signupId);
    const item = s?.items.find((x) => x.id === tok.itemId);
    const d = demoDelivStore(ctx.db).find((x) => x.id === tok.deliverableId);
    const proj = ctx.db.projects.find((x) => x.id === tok.projectId);
    if (!s || !item || !d || !proj) throw notFound('补交链接对应内容不存在');
    const latest = [...d.versions].sort((a, b) => b.version - a.version)[0];
    return json({
      projectName: proj.name,
      batchName: s.name,
      itemCode: item.code ?? '',
      itemName: item.name,
      deliverable: {
        id: d.id,
        kind: d.kind,
        title: d.title,
        required: d.required,
        dueAt: d.dueAt,
        specNote: d.specNote,
        status: d.status,
        hasAdoptedVersion: d.adoptedVersion !== null,
        latestFeedback: latest && latest.checkStatus === 'failed'
          ? { version: latest.version, checkNote: latest.checkNote, checkedAt: latest.checkedAt }
          : null,
        versionCount: d.versions.length,
      },
      productionSpec: item.productionSpec ?? { cueStart: '', fadeOut: '', micCount: null, entryDirection: '', changeoverNote: '' },
      tokenMeta: {
        maxUploads: tok.maxUploads,
        usedUploads: tok.usedUploads,
        remainingUploads: Math.max(0, tok.maxUploads - tok.usedUploads),
        expiresAt: tok.expiresAt,
      },
      limits: {
        maxFileSizeBytes: 500 * 1024 * 1024,
        maxFileSizeMb: 500,
        chunkSizeBytes: 8 * 1024 * 1024,
        allowedExtensions: DEMO_DELIV_EXTS,
      },
      purpose: 'deliverable_upload',
    });
  }),

  def('POST', '/api/public/stage-deliverables/:token', async (ctx) => {
    const tok = demoDelivTokens(ctx.db).find((t) => t.token === ctx.params.token);
    if (!tok) throw notFound('补交链接不存在');
    if (tok.revokedAt || tok.usedUploads >= tok.maxUploads) {
      return json({ error: { code: 'token_exhausted', message: '该补交链接已失效或已达上传上限' } }, 410);
    }
    const s = ctx.db.stageSignups.find((x) => x.id === tok.signupId);
    const item = s?.items.find((x) => x.id === tok.itemId);
    const d = demoDelivStore(ctx.db).find((x) => x.id === tok.deliverableId);
    if (!s || !item || !d) throw notFound('补交链接对应内容不存在');
    const b = bodyObj(ctx);
    const upId = String(b.uploadId ?? '');
    const u = demoUploads.get(upId);
    if (!u) throw badRequest('请先上传正式交付文件');
    const sha = `demo-${u.filename}-${u.size}`;
    if (!b.allowDuplicate && d.versions.some((v) => v.sha256 === sha)) {
      return json({ error: { code: 'duplicate_file', message: `检测到与已有文件完全相同的「${u.filename}」` }, data: { filename: u.filename } }, 409);
    }
    const nextVer = d.versions.reduce((mx, v) => Math.max(mx, v.version), 0) + 1;
    d.versions.push({
      version: nextVer,
      fileId: `df-${uid()}`,
      filename: u.filename,
      mime: u.mime,
      size: u.size,
      sha256: sha,
      durationSec: null,
      source: 'public_deliverable',
      submittedByUserId: null,
      submittedByLabel: `补交链 ${item.code || item.name}`,
      submittedAt: nowIso(),
      checkStatus: 'pending',
      checkNote: '',
      checkedBy: null,
      checkedAt: null,
    });
    if (d.adoptedVersion === null) d.status = 'uploaded_pending_check';
    if (b.productionSpec) item.productionSpec = demoNormalizeSpec(b.productionSpec);
    tok.usedUploads += 1;
    demoUploads.delete(upId);
    return json({
      version: nextVer,
      filename: u.filename,
      size: u.size,
      sha256: sha,
      remainingUploads: Math.max(0, tok.maxUploads - tok.usedUploads),
      message: `已提交候选版 v${nextVer}，等待控台试播与舞台负责人采纳`,
    }, 201);
  }),
];
