import { currentUser, badRequest, bodyObj, err, json, nameOf, notFound, nowIso, requireProject, uid } from '../helpers';
import { def, type Route } from '../router';
import type { Ctx, Db, DbStageRundown, DbStageSignup, DbStageSignupItem } from '../types';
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

function itemJson(db: Db, it: DbStageSignupItem, access: StageSignupBatchAccess) {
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
  };
}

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
    items: s.items.map((it) => itemJson(db, it, access)),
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

  def('POST', '/api/projects/:pid/stage-signups/:sid/import', async (ctx) => {
    requireProject(ctx);
    const s = findSignup(ctx);
    const rundown = ctx.db.stageRundowns.find(
      (x) => x.id === String(bodyObj(ctx).rundownId ?? '') && x.projectId === ctx.params.pid,
    );
    if (!rundown) throw notFound('流程单不存在');
    const approved = s.items.filter((it) => it.status === 'approved');
    if (approved.length === 0) throw badRequest('没有已通过的节目可导入');
    for (const it of approved) {
      rundown.items.push({
        id: uid(),
        name: it.name,
        durationMin: it.durationMin,
        participants: it.participants.map((p) => ({ cn: p.cn, contact: p.contact })),
        attachmentIds: [],
        note: it.note,
      });
    }
    rundown.updatedAt = nowIso();
    return json({ rundown: rundownJson(ctx.db, rundown) });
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
];
