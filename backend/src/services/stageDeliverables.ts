import { Types } from 'mongoose';
import type { Request } from 'express';
import { File } from '../models/File';
import {
  StageDeliverable,
  type IStageDeliverable,
  type StageDeliverableCheckStatus,
  type StageDeliverableDoc,
  type StageDeliverableKind,
  type StageDeliverableVersionSource,
} from '../models/StageDeliverable';
import { StagePublicToken } from '../models/StagePublicToken';
import { StageRundown } from '../models/StageRundown';
import type { IStageProductionSpec, IStageSignupItem, StageSignupDoc } from '../models/StageSignup';
import { ACTIVE_USER_FILTER, User } from '../models/User';
import { abortUploadsByToken } from './chunkUploads';
import { resolveSignupAccess } from './stageAccess';
import { generatePublicToken } from './stagePublic';
import { findProtectedReleaseFileIds } from './stageReleases';
import { deleteStored } from './storage';
import { AppError } from '../utils/errors';

export const DELIVERABLE_KIND_LABEL: Record<StageDeliverableKind, string> = {
  audio_track: '伴奏 / 音频',
  bg_video: '背景视频',
  lighting_cue: '灯光方案',
  stage_plot: '舞台平面图',
  other: '其他正式件',
};

export interface StageDeliverableAccess {
  isStageAdmin: boolean;
  isBatchManager: boolean;
  isConsole: boolean;
  canView: boolean;
  canManage: boolean;
  canCheck: boolean;
  canAdopt: boolean;
}

export async function resolveDeliverableAccess(
  req: Request,
  signup: StageSignupDoc,
): Promise<StageDeliverableAccess> {
  const base = resolveSignupAccess(req, signup);
  const isStageAdmin = base.isStageAdmin;
  const isBatchManager = base.canManageBatch;
  const isConsole = isStageAdmin
    ? true
    : Boolean(
        await StageRundown.exists({
          projectId: signup.projectId,
          'postAssignments.consoleUserIds': req.userId,
        }),
      );
  return {
    isStageAdmin,
    isBatchManager,
    isConsole,
    canView: isStageAdmin || isBatchManager || isConsole,
    canManage: isStageAdmin || isBatchManager,
    canCheck: isConsole,
    canAdopt: isStageAdmin,
  };
}

export function normalizeProductionSpec(raw?: Partial<IStageProductionSpec> | null): IStageProductionSpec {
  const o = raw && typeof raw === 'object' ? raw : {};
  let micCount: number | null = null;
  if (o.micCount !== undefined && o.micCount !== null && String(o.micCount).trim() !== '') {
    const n = Number(o.micCount);
    if (!Number.isInteger(n) || n < 0 || n > 64) {
      throw new AppError(400, 'bad_request', '麦克风数量须为 0–64 的整数');
    }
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

interface DeliverableTemplateItem {
  kind: StageDeliverableKind;
  title: string;
  required: boolean;
  specNote: string;
}

function templatesForProgramType(programType: string): DeliverableTemplateItem[] {
  const t = (programType ?? '').trim();
  if (/唱|歌|vocal|live/i.test(t) && !/乐队|band/i.test(t)) {
    return [
      { kind: 'audio_track', title: '正式伴奏音频', required: true, specNote: '建议 WAV/FLAC 或 ≥320kbps MP3，标注起播点' },
    ];
  }
  if (/舞|dance/i.test(t)) {
    return [
      { kind: 'audio_track', title: '正式舞曲音频', required: true, specNote: '建议 WAV 或 ≥320kbps MP3，确认剪辑总时长' },
      { kind: 'bg_video', title: '背景视频（可选）', required: false, specNote: '1080p MP4（H.264），无音轨或静音' },
    ];
  }
  if (/乐队|band/i.test(t)) {
    return [
      { kind: 'stage_plot', title: '舞台平面图 / 器乐清单', required: true, specNote: 'PDF 或高清图片，标明鼓组/返听/麦位' },
      { kind: 'audio_track', title: 'PGM 垫音（可选）', required: false, specNote: '如有电子垫音请提交立体声 WAV/MP3' },
    ];
  }
  if (/舞台剧|剧|话剧|朗诵|脱口秀|语言/i.test(t)) {
    return [
      { kind: 'audio_track', title: '配乐 / 音效（可选）', required: false, specNote: '如无配乐请由负责人标记免交' },
    ];
  }
  return [
    { kind: 'audio_track', title: '正式配乐 / 音频', required: true, specNote: '建议 WAV 或 ≥320kbps MP3，标注起播点' },
  ];
}

/** 录用时按节目类型幂等生成默认正式交付清单（候补严禁调用） */
export async function ensureDefaultDeliverablesForApprovedItem(
  signup: StageSignupDoc,
  item: IStageSignupItem,
): Promise<void> {
  if (item.status !== 'approved' || item.withdrawnAt) return;
  const existing = await StageDeliverable.countDocuments({
    projectId: signup.projectId,
    signupItemId: item._id,
  });
  if (existing > 0) return;

  const templates = templatesForProgramType(item.programType);
  await StageDeliverable.insertMany(
    templates.map((tpl) => ({
      projectId: signup.projectId,
      signupId: signup._id,
      signupItemId: item._id,
      kind: tpl.kind,
      title: tpl.title,
      required: tpl.required,
      assigneeUserId: null,
      dueAt: null,
      specNote: tpl.specNote,
      status: 'pending',
      adoptedVersion: null,
      adoptedBy: null,
      adoptedAt: null,
      waivedReason: '',
      waivedBy: null,
      waivedAt: null,
      versions: [],
      rev: 1,
    })),
  );
}

/** 退演或撤销录用时关闭未锁定交付项并立刻吊销全部活跃补交令牌 */
export async function closeDeliverablesForItem(
  projectId: Types.ObjectId,
  signupId: Types.ObjectId,
  signupItemId: Types.ObjectId,
): Promise<void> {
  const docs = await StageDeliverable.find({ projectId, signupId, signupItemId });
  for (const d of docs) {
    if (d.status !== 'adopted' && d.status !== 'waived' && d.status !== 'closed') {
      d.status = 'closed';
      d.rev = (d.rev ?? 1) + 1;
      await d.save();
    }
  }
  const tokens = await StagePublicToken.find({
    projectId,
    signupId,
    itemId: signupItemId,
    kind: 'deliverable_upload',
    revokedAt: null,
  });
  const now = new Date();
  for (const t of tokens) {
    t.revokedAt = now;
    await t.save();
    await abortUploadsByToken(t._id.toString());
  }
}

/** 删除报名条目或批次时级联清理交付项与补交令牌（注意：正式件文件仅在未落库/非引用场景按需清，这里保守清理未受发布锁定的关联令牌与文档） */
export async function deleteDeliverablesForItems(
  projectId: Types.ObjectId,
  signupId: Types.ObjectId,
  itemIds?: Types.ObjectId[],
): Promise<void> {
  const filter: Record<string, unknown> = { projectId, signupId };
  if (itemIds) filter.signupItemId = { $in: itemIds };
  const docs = await StageDeliverable.find(filter).lean();
  const fileIds = docs.flatMap((d) => (d.versions ?? []).map((v) => v.fileId));
  const tokenFilter: Record<string, unknown> = { projectId, signupId, kind: 'deliverable_upload' };
  if (itemIds) tokenFilter.itemId = { $in: itemIds };
  const tokens = await StagePublicToken.find(tokenFilter).lean();
  for (const t of tokens) await abortUploadsByToken(t._id.toString());
  await StagePublicToken.deleteMany(tokenFilter);
  await StageDeliverable.deleteMany(filter);
  if (fileIds.length > 0) {
    const protectedSet = await findProtectedReleaseFileIds(fileIds);
    const deletableIds = fileIds.filter((fid) => !protectedSet.has(fid.toString()));
    if (deletableIds.length > 0) {
      const files = await File.find({ _id: { $in: deletableIds }, purpose: 'stage_deliverable' });
      for (const f of files) await deleteStored(f.path).catch(() => {});
      await File.deleteMany({ _id: { $in: files.map((f) => f._id) } });
    }
  }
}

export class DuplicateDeliverableFileError extends AppError {
  constructor(existingVersion: number, filename: string) {
    super(
      409,
      'duplicate_file',
      `检测到与已有版本 v${existingVersion}（${filename}）完全相同的文件，确认是否重复提交`,
    );
    this.data = { existingVersion, filename };
  }
  data: { existingVersion: number; filename: string };
}

/** 追加候选版 v(N+1)；若已有采纳版则绝不自动顶替 */
export async function addDeliverableCandidateVersion(params: {
  deliverable: StageDeliverableDoc;
  fileId: Types.ObjectId;
  filename: string;
  mime: string;
  size: number;
  sha256: string;
  source: StageDeliverableVersionSource;
  submittedByUserId: string | Types.ObjectId | null;
  submittedByLabel: string;
  durationSec?: number | null;
  allowDuplicate?: boolean;
}) {
  const { deliverable, sha256, allowDuplicate } = params;
  if (deliverable.status === 'closed') {
    throw new AppError(410, 'deliverable_closed', '该节目已退演或撤销录用，不再接收正式件');
  }
  if (deliverable.status === 'waived') {
    throw new AppError(409, 'deliverable_waived', '该交付项已标记免交，如需接收请先取消免交');
  }
  if (sha256 && !allowDuplicate) {
    const dup = (deliverable.versions ?? []).find((v) => v.sha256 && v.sha256 === sha256);
    if (dup) {
      throw new DuplicateDeliverableFileError(dup.version, dup.filename);
    }
  }
  const nextVersion = (deliverable.versions ?? []).reduce((mx, v) => Math.max(mx, v.version), 0) + 1;
  deliverable.versions.push({
    version: nextVersion,
    fileId: params.fileId,
    filename: params.filename,
    mime: params.mime,
    size: params.size,
    sha256: sha256 ?? '',
    durationSec: params.durationSec ?? null,
    source: params.source,
    submittedByUserId: params.submittedByUserId ? new Types.ObjectId(String(params.submittedByUserId)) : null,
    submittedByLabel: params.submittedByLabel,
    submittedAt: new Date(),
    checkStatus: 'pending',
    checkNote: '',
    checkedBy: null,
    checkedAt: null,
  });
  // 核心不变量：已有采纳版时保持 adopted 状态与 adoptedVersion 不变，等待新候选版试播通过并再次采纳
  if (deliverable.adoptedVersion === null) {
    deliverable.status = 'uploaded_pending_check';
  }
  deliverable.rev = (deliverable.rev ?? 1) + 1;
  await deliverable.save();
  return nextVersion;
}

export async function checkDeliverableVersion(params: {
  deliverable: StageDeliverableDoc;
  version: number;
  checkStatus: 'passed' | 'failed';
  checkNote: string;
  checkedBy: string;
  durationSec?: number | null;
}) {
  const { deliverable, version, checkStatus, checkNote, checkedBy } = params;
  const target = (deliverable.versions ?? []).find((v) => v.version === version);
  if (!target) throw new AppError(404, 'not_found', '指定版本不存在');
  if (checkStatus === 'failed' && !checkNote.trim()) {
    throw new AppError(400, 'bad_request', '试播不通过时须填写原因');
  }
  target.checkStatus = checkStatus;
  target.checkNote = checkNote.trim().slice(0, 300);
  target.checkedBy = new Types.ObjectId(checkedBy);
  target.checkedAt = new Date();
  if (params.durationSec !== undefined && params.durationSec !== null) {
    target.durationSec = Number(params.durationSec);
  }
  if (deliverable.adoptedVersion === null) {
    const latest = (deliverable.versions ?? []).reduce((a, b) => (a.version > b.version ? a : b));
    if (latest.version === version) {
      deliverable.status = checkStatus === 'passed' ? 'checked_ok' : 'check_failed';
    }
  }
  deliverable.rev = (deliverable.rev ?? 1) + 1;
  await deliverable.save();
}

export async function adoptDeliverableVersion(params: {
  deliverable: StageDeliverableDoc;
  userId: string;
  version?: number;
  waive?: boolean;
  unwaive?: boolean;
  reason?: string;
}) {
  const { deliverable, userId } = params;
  if (params.unwaive) {
    if (deliverable.status !== 'waived') throw new AppError(400, 'bad_request', '该交付项当前不是免交状态');
    deliverable.status = (deliverable.versions ?? []).length > 0 ? 'uploaded_pending_check' : 'pending';
    deliverable.waivedReason = '';
    deliverable.waivedBy = null;
    deliverable.waivedAt = null;
    deliverable.rev = (deliverable.rev ?? 1) + 1;
    await deliverable.save();
    return;
  }
  if (params.waive) {
    const reason = String(params.reason ?? '').trim().slice(0, 300);
    if (!reason) throw new AppError(400, 'bad_request', '标记免交须填写原因');
    deliverable.status = 'waived';
    deliverable.adoptedVersion = null;
    deliverable.waivedReason = reason;
    deliverable.waivedBy = new Types.ObjectId(userId);
    deliverable.waivedAt = new Date();
    deliverable.rev = (deliverable.rev ?? 1) + 1;
    await deliverable.save();
    await revokeDeliverableTokens(deliverable._id);
    return;
  }
  const ver = Number(params.version);
  if (!Number.isInteger(ver) || ver < 1) throw new AppError(400, 'bad_request', '请指定要采纳的版本号');
  const target = (deliverable.versions ?? []).find((v) => v.version === ver);
  if (!target) throw new AppError(404, 'not_found', '指定版本不存在');
  if (target.checkStatus !== 'passed') {
    throw new AppError(422, 'check_required', '仅控台试播通过的版本才能采纳为正式版');
  }
  deliverable.adoptedVersion = ver;
  deliverable.adoptedBy = new Types.ObjectId(userId);
  deliverable.adoptedAt = new Date();
  deliverable.status = 'adopted';
  deliverable.waivedReason = '';
  deliverable.rev = (deliverable.rev ?? 1) + 1;
  await deliverable.save();
}

export async function issueDeliverableToken(params: {
  deliverable: StageDeliverableDoc;
  createdBy: string;
  maxUploads?: number;
  expiresInDays?: number;
}) {
  const { deliverable, createdBy } = params;
  if (deliverable.status === 'closed' || deliverable.status === 'waived') {
    throw new AppError(400, 'bad_request', '已关闭或已免交的交付项不可签发补交链接');
  }
  await revokeDeliverableTokens(deliverable._id);
  const maxUploads = Math.min(50, Math.max(1, Math.round(Number(params.maxUploads ?? 5) || 5)));
  const expiresInDays = Math.min(60, Math.max(1, Math.round(Number(params.expiresInDays ?? 7) || 7)));
  const expiresAt = new Date(Date.now() + expiresInDays * 86400 * 1000);
  const { raw, hash } = generatePublicToken();
  const doc = await StagePublicToken.create({
    projectId: deliverable.projectId,
    signupId: deliverable.signupId,
    itemId: deliverable.signupItemId,
    kind: 'deliverable_upload',
    tokenHash: hash,
    deliverableId: deliverable._id,
    maxUploads,
    usedUploads: 0,
    expiresAt,
    revokedAt: null,
    createdBy: new Types.ObjectId(createdBy),
  });
  return { rawToken: raw, tokenDoc: doc };
}

export async function revokeDeliverableTokens(deliverableId: Types.ObjectId): Promise<void> {
  const now = new Date();
  const active = await StagePublicToken.find({
    deliverableId,
    kind: 'deliverable_upload',
    revokedAt: null,
  });
  for (const t of active) {
    t.revokedAt = now;
    await t.save();
    await abortUploadsByToken(t._id.toString());
  }
}

export async function serializeDeliverableList(docs: StageDeliverableDoc[] | IStageDeliverable[]) {
  const userIds = new Set<string>();
  const delivIds: Types.ObjectId[] = [];
  for (const d of docs) {
    delivIds.push((d as StageDeliverableDoc)._id);
    if (d.assigneeUserId) userIds.add(d.assigneeUserId.toString());
    if (d.adoptedBy) userIds.add(d.adoptedBy.toString());
    if (d.waivedBy) userIds.add(d.waivedBy.toString());
    for (const v of d.versions ?? []) {
      if (v.submittedByUserId) userIds.add(v.submittedByUserId.toString());
      if (v.checkedBy) userIds.add(v.checkedBy.toString());
    }
  }
  const [users, tokens] = await Promise.all([
    userIds.size ? User.find({ ...ACTIVE_USER_FILTER, _id: { $in: [...userIds] } }, { name: 1 }).lean() : Promise.resolve([]),
    delivIds.length
      ? StagePublicToken.find({ deliverableId: { $in: delivIds }, kind: 'deliverable_upload', revokedAt: null }).sort({ createdAt: -1 }).lean()
      : Promise.resolve([]),
  ]);
  const userMap = new Map(users.map((u) => [u._id.toString(), u.name]));
  const tokenMap = new Map<string, { maxUploads: number; usedUploads: number; expiresAt: Date | null; createdAt: Date }>();
  for (const t of tokens) {
    const key = t.deliverableId?.toString() ?? '';
    if (key && !tokenMap.has(key)) {
      tokenMap.set(key, {
        maxUploads: t.maxUploads,
        usedUploads: t.usedUploads,
        expiresAt: t.expiresAt ?? null,
        createdAt: t.createdAt,
      });
    }
  }

  return docs.map((d) => {
    const id = (d as StageDeliverableDoc)._id.toString();
    const activeToken = tokenMap.get(id) ?? null;
    const versions = [...(d.versions ?? [])]
      .sort((a, b) => b.version - a.version)
      .map((v) => ({
        version: v.version,
        fileId: v.fileId.toString(),
        filename: v.filename,
        mime: v.mime,
        size: v.size,
        sha256: v.sha256,
        durationSec: v.durationSec ?? null,
        source: v.source,
        submittedByLabel: v.submittedByLabel || (v.submittedByUserId ? userMap.get(v.submittedByUserId.toString()) ?? '未知用户' : '匿名补交'),
        submittedAt: v.submittedAt,
        checkStatus: v.checkStatus as StageDeliverableCheckStatus,
        checkNote: v.checkNote ?? '',
        checkedByName: v.checkedBy ? userMap.get(v.checkedBy.toString()) ?? '未知用户' : null,
        checkedAt: v.checkedAt ?? null,
      }));
    return {
      id,
      signupId: d.signupId.toString(),
      signupItemId: d.signupItemId.toString(),
      kind: d.kind,
      title: d.title,
      required: d.required,
      assigneeUserId: d.assigneeUserId ? d.assigneeUserId.toString() : null,
      assigneeName: d.assigneeUserId ? userMap.get(d.assigneeUserId.toString()) ?? null : null,
      dueAt: d.dueAt ?? null,
      specNote: d.specNote ?? '',
      status: d.status,
      adoptedVersion: d.adoptedVersion ?? null,
      adoptedByName: d.adoptedBy ? userMap.get(d.adoptedBy.toString()) ?? null : null,
      adoptedAt: d.adoptedAt ?? null,
      waivedReason: d.waivedReason ?? '',
      waivedByName: d.waivedBy ? userMap.get(d.waivedBy.toString()) ?? null : null,
      waivedAt: d.waivedAt ?? null,
      activeToken: activeToken && (!activeToken.expiresAt || activeToken.expiresAt > new Date())
        ? {
            maxUploads: activeToken.maxUploads,
            usedUploads: activeToken.usedUploads,
            remainingUploads: Math.max(0, activeToken.maxUploads - activeToken.usedUploads),
            expiresAt: activeToken.expiresAt,
            createdAt: activeToken.createdAt,
          }
        : null,
      versions,
      rev: d.rev ?? 1,
    };
  });
}

export interface StageDeliverableSummaryView {
  state: 'locked' | 'collecting' | 'ready' | 'closed';
  totalCount: number;
  requiredCount: number;
  readyCount: number;
  pendingCheckCount: number;
  missingCount: number;
  failedCount: number;
}

/** 维度 3：报名表各节目的正式件进度摘要 */
export async function buildSignupDeliverableSummaryMap(
  projectId: Types.ObjectId,
  signup: StageSignupDoc,
): Promise<Map<string, StageDeliverableSummaryView>> {
  const rows = await StageDeliverable.find({ projectId, signupId: signup._id }).lean();
  const byItem = new Map<string, typeof rows>();
  for (const r of rows) {
    const k = r.signupItemId.toString();
    const list = byItem.get(k) ?? [];
    list.push(r);
    byItem.set(k, list);
  }
  const result = new Map<string, StageDeliverableSummaryView>();
  for (const it of signup.items) {
    const key = it._id.toString();
    if (it.withdrawnAt) {
      const list = byItem.get(key) ?? [];
      result.set(key, {
        state: 'closed',
        totalCount: list.length,
        requiredCount: list.filter((x) => x.required).length,
        readyCount: list.filter((x) => x.status === 'adopted' || x.status === 'waived').length,
        pendingCheckCount: 0,
        missingCount: 0,
        failedCount: 0,
      });
      continue;
    }
    if (it.status !== 'approved') {
      result.set(key, {
        state: 'locked',
        totalCount: 0,
        requiredCount: 0,
        readyCount: 0,
        pendingCheckCount: 0,
        missingCount: 0,
        failedCount: 0,
      });
      continue;
    }
    const list = byItem.get(key) ?? [];
    const reqList = list.filter((x) => x.required);
    const readyReq = reqList.filter((x) => x.status === 'adopted' || x.status === 'waived').length;
    let pendingCheckCount = 0;
    let missingCount = 0;
    let failedCount = 0;
    for (const d of list) {
      const latest = (d.versions ?? []).reduce<(typeof d.versions)[number] | null>(
        (best, v) => (!best || v.version > best.version ? v : best),
        null,
      );
      if (d.status === 'pending') {
        if (d.required) missingCount += 1;
      } else if (d.status === 'check_failed' || (latest && latest.checkStatus === 'failed')) {
        failedCount += 1;
      } else if (latest && latest.checkStatus === 'pending') {
        pendingCheckCount += 1;
      }
    }
    const allReady = reqList.length > 0 && readyReq === reqList.length && failedCount === 0;
    result.set(key, {
      state: allReady ? 'ready' : 'collecting',
      totalCount: list.length,
      requiredCount: reqList.length,
      readyCount: list.filter((x) => x.status === 'adopted' || x.status === 'waived').length,
      pendingCheckCount,
      missingCount,
      failedCount,
    });
  }
  return result;
}

/** 聚合催补清单（按主要对接人合并缺件/试播失败项；待试播项单列转控台） */
export async function buildDeliverableReminders(projectId: Types.ObjectId, signup: StageSignupDoc) {
  const rows = await StageDeliverable.find({ projectId, signupId: signup._id }).lean();
  const byItem = new Map<string, typeof rows>();
  for (const r of rows) {
    const k = r.signupItemId.toString();
    const list = byItem.get(k) ?? [];
    list.push(r);
    byItem.set(k, list);
  }

  const byContact = new Map<
    string,
    {
      contactKey: string;
      contactName: string;
      contactValue: string;
      entries: Array<{
        signupItemId: string;
        itemCode: string;
        itemName: string;
        deliverableId: string;
        title: string;
        kind: 'missing' | 'reupload';
        reason: string;
      }>;
      message: string;
    }
  >();

  const pendingCheck: Array<{
    signupItemId: string;
    itemCode: string;
    itemName: string;
    deliverableId: string;
    title: string;
    version: number;
    filename: string;
    submittedAt: Date;
  }> = [];

  for (const it of signup.items) {
    if (it.status !== 'approved' || it.withdrawnAt) continue;
    const list = byItem.get(it._id.toString()) ?? [];
    const cName = it.primaryContact?.name || it.participants?.[0]?.cn || '未填对接人';
    const cVal = it.primaryContact?.contact || '';
    const cKey = `${cName}|${cVal}`;

    for (const d of list) {
      if (d.status === 'waived' || d.status === 'closed') continue;
      const latest = (d.versions ?? []).reduce<(typeof d.versions)[number] | null>(
        (best, v) => (!best || v.version > best.version ? v : best),
        null,
      );
      if (d.status === 'pending' && d.required) {
        const g = byContact.get(cKey) ?? { contactKey: cKey, contactName: cName, contactValue: cVal, entries: [], message: '' };
        g.entries.push({
          signupItemId: it._id.toString(),
          itemCode: it.code ?? '',
          itemName: it.name,
          deliverableId: d._id.toString(),
          title: d.title,
          kind: 'missing',
          reason: '尚未提交',
        });
        byContact.set(cKey, g);
      } else if (d.status === 'check_failed' || (latest && latest.checkStatus === 'failed')) {
        const g = byContact.get(cKey) ?? { contactKey: cKey, contactName: cName, contactValue: cVal, entries: [], message: '' };
        g.entries.push({
          signupItemId: it._id.toString(),
          itemCode: it.code ?? '',
          itemName: it.name,
          deliverableId: d._id.toString(),
          title: d.title,
          kind: 'reupload',
          reason: latest?.checkNote || '试播未通过，请重新提交',
        });
        byContact.set(cKey, g);
      } else if (latest && latest.checkStatus === 'pending') {
        pendingCheck.push({
          signupItemId: it._id.toString(),
          itemCode: it.code ?? '',
          itemName: it.name,
          deliverableId: d._id.toString(),
          title: d.title,
          version: latest.version,
          filename: latest.filename,
          submittedAt: latest.submittedAt,
        });
      }
    }
  }

  const reminders = [...byContact.values()].map((g) => {
    const lines = g.entries.map((e) => {
      const prefix = e.itemCode ? `${e.itemCode} ` : '';
      return `- ${prefix}${e.itemName}｜${e.title}：${e.kind === 'missing' ? '缺件未提交' : `需重交（${e.reason}）`}`;
    });
    g.message = `${g.contactName}你好，这里是「${signup.name}」正式件催补清单：\n${lines.join('\n')}\n请通过私聊机器人回复「交件」或联系负责人获取专属补交链接提交，感谢配合！`;
    return g;
  });

  return { reminders, pendingCheck };
}

export interface RundownAdoptedDeliverableView {
  deliverableId: string;
  kind: StageDeliverableKind;
  title: string;
  adoptedVersion: number;
  fileId: string;
  filename: string;
  size: number;
  sha256: string;
  mime: string;
}

/** 供流程单 rundownJson 读取每个已关联报名条目的「已采纳正式件」（绝不含试演视频） */
export async function buildRundownAdoptedDeliverablesMap(
  projectId: Types.ObjectId,
  signupItemIds: Types.ObjectId[],
): Promise<Map<string, RundownAdoptedDeliverableView[]>> {
  const map = new Map<string, RundownAdoptedDeliverableView[]>();
  if (signupItemIds.length === 0) return map;
  const rows = await StageDeliverable.find({
    projectId,
    signupItemId: { $in: signupItemIds },
    status: 'adopted',
    adoptedVersion: { $ne: null },
  }).lean();
  for (const d of rows) {
    const ver = (d.versions ?? []).find((v) => v.version === d.adoptedVersion);
    if (!ver) continue;
    const key = d.signupItemId.toString();
    const list = map.get(key) ?? [];
    list.push({
      deliverableId: d._id.toString(),
      kind: d.kind,
      title: d.title,
      adoptedVersion: ver.version,
      fileId: ver.fileId.toString(),
      filename: ver.filename,
      size: ver.size,
      sha256: ver.sha256,
      mime: ver.mime,
    });
    map.set(key, list);
  }
  return map;
}
