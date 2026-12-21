import crypto from 'crypto';
import { Types } from 'mongoose';
import { config } from '../config';
import { File } from '../models/File';
import { STAGE_MEDIA_EXT_TO_MIME } from './chunkUploads';
import { StageAuditionMedia, type StageAuditionMediaDoc } from '../models/StageAuditionMedia';
import { StagePublicToken, type StagePublicTokenDoc, type StagePublicTokenKind } from '../models/StagePublicToken';
import {
  DEFAULT_PRIVACY_NOTICE,
  DEFAULT_PROGRAM_TYPES,
  defaultFormConfig,
  type IStageFormConfig,
  type IStageSignupItem,
  type StageSignupDoc,
} from '../models/StageSignup';
import { AppError } from '../utils/errors';

export function generatePublicToken(): { raw: string; hash: string } {
  const raw = crypto.randomBytes(24).toString('base64url'); // 192-bit
  return { raw, hash: hashPublicToken(raw) };
}

export function hashPublicToken(raw: string): string {
  return crypto.createHash('sha256').update(raw).digest('hex');
}

export function normalizeFormConfig(raw?: Partial<IStageFormConfig> | null): IStageFormConfig {
  const base = defaultFormConfig();
  if (!raw || typeof raw !== 'object') return base;
  const fv = raw.fieldVisibility ?? base.fieldVisibility;
  return {
    enabled: raw.enabled === true,
    version: typeof raw.version === 'number' && Number.isFinite(raw.version) && raw.version >= 1 ? raw.version : 1,
    submitDeadlineAt: raw.submitDeadlineAt ? new Date(raw.submitDeadlineAt) : null,
    allowedProgramTypes:
      Array.isArray(raw.allowedProgramTypes) && raw.allowedProgramTypes.length > 0
        ? raw.allowedProgramTypes.map((s) => String(s).trim()).filter(Boolean)
        : [...DEFAULT_PROGRAM_TYPES],
    fieldVisibility: {
      showUnavailableSlots: fv.showUnavailableSlots !== false,
      showMinChangeover: fv.showMinChangeover !== false,
      showPropsNote: fv.showPropsNote !== false,
      showVenueNote: fv.showVenueNote !== false,
      showNote: fv.showNote !== false,
    },
    auditionMode:
      raw.auditionMode === 'upload' || raw.auditionMode === 'external_link' || raw.auditionMode === 'both'
        ? raw.auditionMode
        : 'both',
    privacyNotice: typeof raw.privacyNotice === 'string' && raw.privacyNotice.trim() ? raw.privacyNotice.trim() : DEFAULT_PRIVACY_NOTICE,
    retentionDays:
      typeof raw.retentionDays === 'number' && Number.isFinite(raw.retentionDays) && raw.retentionDays >= 1
        ? Math.min(365, Math.round(raw.retentionDays))
        : 30,
    maxBatchStorageMb:
      typeof raw.maxBatchStorageMb === 'number' && Number.isFinite(raw.maxBatchStorageMb) && raw.maxBatchStorageMb >= 50
        ? Math.min(51200, Math.round(raw.maxBatchStorageMb))
        : 2048,
  };
}

export async function createOrRotateBatchFormToken(
  signup: StageSignupDoc,
  userId: string | Types.ObjectId | null,
  rotate = false,
): Promise<{ tokenDoc: StagePublicTokenDoc; rawToken: string | null }> {
  const now = new Date();
  if (!rotate) {
    const existing = await StagePublicToken.findOne({
      signupId: signup._id,
      kind: 'batch_form',
      revokedAt: null,
    }).sort({ createdAt: -1 });
    if (existing && (!existing.expiresAt || existing.expiresAt > now)) {
      return { tokenDoc: existing, rawToken: null };
    }
  }
  const oldTokens = await StagePublicToken.find({
    signupId: signup._id,
    kind: 'batch_form',
    revokedAt: null,
  });
  for (const t of oldTokens) {
    t.revokedAt = now;
    await t.save();
  }
  const { raw, hash } = generatePublicToken();
  const created = await StagePublicToken.create({
    projectId: signup.projectId,
    signupId: signup._id,
    itemId: null,
    kind: 'batch_form',
    tokenHash: hash,
    deliverableId: null,
    maxUploads: 5000,
    usedUploads: 0,
    expiresAt: null,
    revokedAt: null,
    createdBy: userId ? new Types.ObjectId(String(userId)) : null,
  });
  return { tokenDoc: created, rawToken: raw };
}

export async function revokeBatchFormTokens(signupId: Types.ObjectId): Promise<string[]> {
  const now = new Date();
  const oldTokens = await StagePublicToken.find({ signupId, kind: 'batch_form', revokedAt: null });
  const ids: string[] = [];
  for (const t of oldTokens) {
    t.revokedAt = now;
    await t.save();
    ids.push(t._id.toString());
  }
  return ids;
}

export async function issueItemReceiptToken(
  signup: StageSignupDoc,
  itemId: Types.ObjectId,
  createdBy: string | Types.ObjectId | null,
): Promise<{ tokenDoc: StagePublicTokenDoc; rawToken: string; revokedTokenIds: string[] }> {
  const now = new Date();
  const oldTokens = await StagePublicToken.find({
    signupId: signup._id,
    itemId,
    kind: 'item_receipt',
    revokedAt: null,
  });
  const revokedTokenIds: string[] = [];
  for (const t of oldTokens) {
    t.revokedAt = now;
    await t.save();
    revokedTokenIds.push(t._id.toString());
  }
  const { raw, hash } = generatePublicToken();
  const tokenDoc = await StagePublicToken.create({
    projectId: signup.projectId,
    signupId: signup._id,
    itemId,
    kind: 'item_receipt',
    tokenHash: hash,
    deliverableId: null,
    maxUploads: 50,
    usedUploads: 0,
    expiresAt: null,
    revokedAt: null,
    createdBy: createdBy ? new Types.ObjectId(String(createdBy)) : null,
  });
  return { tokenDoc, rawToken: raw, revokedTokenIds };
}

export async function verifyPublicToken(
  rawToken: string | undefined | null,
  expectedKinds: StagePublicTokenKind[],
): Promise<StagePublicTokenDoc> {
  const raw = String(rawToken ?? '').trim();
  if (!raw || raw.length > 256) {
    throw new AppError(404, 'not_found', '链接不存在');
  }
  const tokenDoc = await StagePublicToken.findOne({ tokenHash: hashPublicToken(raw) });
  if (!tokenDoc || !expectedKinds.includes(tokenDoc.kind)) {
    throw new AppError(404, 'not_found', '链接不存在');
  }
  const now = new Date();
  if (tokenDoc.revokedAt || (tokenDoc.expiresAt && tokenDoc.expiresAt <= now)) {
    throw new AppError(410, 'token_revoked', '链接已作废或已过期，请联系活动负责人获取最新链接');
  }
  return tokenDoc;
}

export function computeReceiptEditability(
  signup: StageSignupDoc,
  item: IStageSignupItem,
  now = new Date(),
): { editable: boolean; reason: string; effectiveDeadlineAt: Date | null } {
  const cfg = normalizeFormConfig(signup.formConfig);
  if (item.reopenUntil && new Date(item.reopenUntil) > now) {
    return { editable: true, reason: '', effectiveDeadlineAt: new Date(item.reopenUntil) };
  }
  if (item.withdrawnAt) {
    return { editable: false, reason: '该节目已退演，无法继续修改', effectiveDeadlineAt: null };
  }
  if (cfg.submitDeadlineAt && cfg.submitDeadlineAt <= now) {
    return { editable: false, reason: '已超过本批次报名修改截止时间', effectiveDeadlineAt: cfg.submitDeadlineAt };
  }
  if (!cfg.enabled) {
    return { editable: false, reason: '本批次自助报名已关闭', effectiveDeadlineAt: cfg.submitDeadlineAt };
  }
  return { editable: true, reason: '', effectiveDeadlineAt: cfg.submitDeadlineAt };
}

export interface SerializedAuditionMedia {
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
  createdAt: Date;
}

export async function serializeAuditionMediaList(
  docs: Array<Pick<StageAuditionMediaDoc, '_id' | 'version' | 'kind' | 'fileId' | 'externalUrl' | 'externalNote' | 'status' | 'brokenReason' | 'submittedSource' | 'createdAt'>>,
): Promise<SerializedAuditionMedia[]> {
  const fileIds = docs.filter((d) => d.fileId).map((d) => d.fileId!);
  const files = fileIds.length ? await File.find({ _id: { $in: fileIds } }).lean() : [];
  const fileMap = new Map(files.map((f) => [f._id.toString(), f]));
  return docs.map((d) => {
    const f = d.fileId ? fileMap.get(d.fileId.toString()) : null;
    return {
      id: d._id.toString(),
      version: d.version,
      kind: d.kind,
      fileId: d.fileId ? d.fileId.toString() : null,
      filename: f?.filename ?? '',
      mime: f?.mime ?? '',
      size: f?.size ?? 0,
      sha256: f?.sha256 ?? '',
      externalUrl: d.externalUrl ?? '',
      externalNote: d.externalNote ?? '',
      status: d.status,
      brokenReason: d.brokenReason ?? '',
      submittedSource: d.submittedSource ?? 'public_form',
      createdAt: d.createdAt,
    };
  });
}

export function serializePublicFormMeta(projectName: string, signup: StageSignupDoc) {
  const cfg = normalizeFormConfig(signup.formConfig);
  return {
    projectName,
    signupId: signup._id.toString(),
    batchName: signup.name,
    startAt: signup.startAt,
    endAt: signup.endAt,
    note: signup.note,
    formConfig: {
      enabled: cfg.enabled,
      version: cfg.version,
      submitDeadlineAt: cfg.submitDeadlineAt,
      allowedProgramTypes: cfg.allowedProgramTypes,
      fieldVisibility: cfg.fieldVisibility,
      auditionMode: cfg.auditionMode,
      privacyNotice: cfg.privacyNotice,
      retentionDays: cfg.retentionDays,
      maxBatchStorageMb: cfg.maxBatchStorageMb,
    },
    limits: {
      maxFileMb: config.stageAuditionMaxMb,
      maxFileBytes: config.stageAuditionMaxMb * 1024 * 1024,
      chunkSizeBytes: 8 * 1024 * 1024,
      allowedExtensions: Object.keys(STAGE_MEDIA_EXT_TO_MIME),
    },
  };
}

/** 仅返回报名人可见白名单字段：绝不暴露 reviews、isWaitlist 或任何其他节目 */
export function serializePublicItem(item: IStageSignupItem, auditions: SerializedAuditionMedia[]) {
  const primaryContact = item.primaryContact ?? { name: '', contact: '' };
  const constraints = item.constraints ?? { unavailableSlots: [], minChangeoverMin: null, propsNote: '', venueNote: '' };
  return {
    id: item._id.toString(),
    code: item.code ?? '',
    name: item.name,
    programType: item.programType ?? '',
    durationMin: item.durationMin,
    participants: (item.participants ?? []).map((p) => ({ cn: p.cn, contact: p.contact })),
    primaryContact: { name: primaryContact.name ?? '', contact: primaryContact.contact ?? '' },
    auditionUrl: item.auditionUrl ?? '',
    constraints: {
      unavailableSlots: Array.isArray(constraints.unavailableSlots) ? constraints.unavailableSlots : [],
      minChangeoverMin: constraints.minChangeoverMin ?? null,
      propsNote: constraints.propsNote ?? '',
      venueNote: constraints.venueNote ?? '',
    },
    note: item.note ?? '',
    status: item.status,
    withdrawnAt: item.withdrawnAt ?? null,
    reopenUntil: item.reopenUntil ?? null,
    completeness: item.completeness ?? (item.auditionUrl || auditions.some((a) => a.status === 'active') ? 'complete' : 'draft_incomplete'),
    auditions,
  };
}

export async function listItemAuditions(signupId: Types.ObjectId, itemId: Types.ObjectId) {
  const rows = await StageAuditionMedia.find({ signupId, itemId }).sort({ version: -1 }).lean();
  return serializeAuditionMediaList(rows);
}

/** 新增试演媒体版本（并将旧 active 标记为 superseded；避开 FerretDB 复杂更新） */
export async function appendAuditionMediaVersion(opts: {
  projectId: Types.ObjectId;
  signupId: Types.ObjectId;
  itemId: Types.ObjectId;
  kind: 'file' | 'external_link';
  fileId?: Types.ObjectId | null;
  externalUrl?: string;
  externalNote?: string;
  submittedSource: 'public_form' | 'public_receipt' | 'manual' | 'table_import' | 'qq';
}): Promise<StageAuditionMediaDoc> {
  const existing = await StageAuditionMedia.find({ signupId: opts.signupId, itemId: opts.itemId }).sort({ version: -1 });
  const nextVersion = (existing[0]?.version ?? 0) + 1;
  for (const row of existing) {
    if (row.status === 'active') {
      row.status = 'superseded';
      await row.save();
    }
  }
  return StageAuditionMedia.create({
    projectId: opts.projectId,
    signupId: opts.signupId,
    itemId: opts.itemId,
    version: nextVersion,
    kind: opts.kind,
    fileId: opts.fileId ?? null,
    externalUrl: opts.externalUrl ?? '',
    externalNote: opts.externalNote ?? '',
    status: 'active',
    brokenReason: '',
    reportedBy: null,
    reportedAt: null,
    submittedSource: opts.submittedSource,
  });
}

export function validateExternalAuditionUrl(raw: unknown): string {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  if (s.length > 1000) throw new AppError(400, 'bad_request', '试演视频外链过长');
  let parsed: URL;
  try {
    parsed = new URL(s);
  } catch {
    throw new AppError(400, 'bad_request', '试演视频外链须为完整的 http(s) 地址');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new AppError(400, 'bad_request', '试演视频外链仅支持 http 或 https 协议');
  }
  return s;
}
