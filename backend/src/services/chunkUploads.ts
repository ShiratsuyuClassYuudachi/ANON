import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { pipeline } from 'stream/promises';
import { Types } from 'mongoose';
import { config } from '../config';
import { MATERIAL_CHUNK_BYTES } from '../middleware/upload';
import { File } from '../models/File';
import { AppError } from '../utils/errors';

export const STAGE_CHUNK_SIZE = MATERIAL_CHUNK_BYTES; // 8 MB，与 nginx / Worker 单请求上限对齐

// 扩展名 → 规范 MIME（仅允许常见音视频；禁止 HTML/SVG/JS/压缩包/可执行文件）
export const STAGE_MEDIA_EXT_TO_MIME: Record<string, string> = {
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.m4v': 'video/x-m4v',
  '.3gp': 'video/3gpp',
  '.mkv': 'video/x-matroska',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.flac': 'audio/flac',
};

const ALLOWED_MIMES: Record<string, true> = {
  'video/mp4': true,
  'video/quicktime': true,
  'video/webm': true,
  'video/x-m4v': true,
  'video/3gpp': true,
  'video/x-matroska': true,
  'audio/mpeg': true,
  'audio/mp3': true,
  'audio/wav': true,
  'audio/x-wav': true,
  'audio/ogg': true,
  'audio/mp4': true,
  'audio/x-m4a': true,
  'audio/aac': true,
  'audio/flac': true,
  'audio/x-flac': true,
};

// 正式交付件扩展名 → 规范 MIME（音视频 + PDF + 位图 + 纯文本，严禁 HTML/SVG/JS/压缩包/可执行文件）
export const STAGE_DELIVERABLE_EXT_TO_MIME: Record<string, string> = {
  ...STAGE_MEDIA_EXT_TO_MIME,
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.txt': 'text/plain',
};

const ALLOWED_DELIVERABLE_MIMES: Record<string, true> = {
  ...ALLOWED_MIMES,
  'application/pdf': true,
  'image/png': true,
  'image/jpeg': true,
  'image/webp': true,
  'text/plain': true,
};

export interface StageUploadSession {
  id: string;
  tokenId: string;
  projectId: string;
  signupId: string;
  itemId: string | null;
  purpose: 'stage_audition' | 'stage_deliverable';
  ip: string;
  filename: string;
  mime: string;
  totalSize: number;
  received: number;
  path: string;
  createdAt: number;
  touchedAt: number;
  expiresAt: number;
  busy: boolean;
}

const dir = path.resolve(config.uploadDir, '.stage-uploads');
const sessions = new Map<string, StageUploadSession>();
const SESSION_TTL = 24 * 60 * 60 * 1000;
const MAX_CONCURRENT_PER_IP = 3;
const MAX_CONCURRENT_PER_TOKEN = 2;
fs.mkdirSync(dir, { recursive: true });

export function stageAuditionMaxBytes(): number {
  return config.stageAuditionMaxMb * 1024 * 1024;
}

export function stageDeliverableMaxBytes(): number {
  return config.stageDeliverableMaxMb * 1024 * 1024;
}

/** 校验并规范化正式交付件文件名与 MIME（音视频 + PDF + 位图 + txt） */
export function resolveStageDeliverableMime(filename: string, rawMime: unknown): string {
  const base = path.basename(filename.trim());
  if (!base || base.length > 255) {
    throw new AppError(400, 'bad_request', '文件名无效');
  }
  const ext = path.extname(base).toLowerCase();
  if (!Object.hasOwn(STAGE_DELIVERABLE_EXT_TO_MIME, ext)) {
    throw new AppError(
      400,
      'unsupported_media_type',
      '仅支持常见音视频、PDF、图片（png/jpg/webp）或纯文本（txt）格式',
    );
  }
  const mimeStr = typeof rawMime === 'string' ? rawMime.split(';')[0].trim().toLowerCase() : '';
  if (!mimeStr || mimeStr === 'application/octet-stream') {
    return STAGE_DELIVERABLE_EXT_TO_MIME[ext];
  }
  if (!Object.hasOwn(ALLOWED_DELIVERABLE_MIMES, mimeStr)) {
    throw new AppError(400, 'unsupported_media_type', '检测到不支持的文件 MIME 类型');
  }
  return mimeStr;
}

/** 校验并规范化音视频文件名与 MIME（用 Object.hasOwn 堵死原型链绕过） */
export function resolveStageMediaMime(filename: string, rawMime: unknown): string {
  const base = path.basename(filename.trim());
  if (!base || base.length > 255) {
    throw new AppError(400, 'bad_request', '文件名无效');
  }
  const ext = path.extname(base).toLowerCase();
  if (!Object.hasOwn(STAGE_MEDIA_EXT_TO_MIME, ext)) {
    throw new AppError(400, 'unsupported_media_type', '仅支持常见音视频格式（mp4/mov/webm/m4v/3gp/mkv/mp3/wav/ogg/m4a/aac/flac）');
  }
  const mimeStr = typeof rawMime === 'string' ? rawMime.split(';')[0].trim().toLowerCase() : '';
  if (!mimeStr || mimeStr === 'application/octet-stream') {
    return STAGE_MEDIA_EXT_TO_MIME[ext];
  }
  if (!Object.hasOwn(ALLOWED_MIMES, mimeStr)) {
    throw new AppError(400, 'unsupported_media_type', '检测到不支持的媒体 MIME 类型，仅允许音视频文件');
  }
  return mimeStr;
}

/** 清理过期暂存文件与会话（24 小时 TTL）；导出供 index.ts 启动与定时任务调用 */
export async function sweepStaleStageUploads(now = Date.now()): Promise<void> {
  for (const [id, s] of sessions) {
    if (!s.busy && s.expiresAt <= now) {
      await fs.promises.unlink(s.path).catch(() => {});
      sessions.delete(id);
    }
  }
  const names = await fs.promises.readdir(dir).catch(() => [] as string[]);
  const cutoff = now - SESSION_TTL;
  for (const name of names) {
    const filePath = path.join(dir, name);
    const stat = await fs.promises.stat(filePath).catch(() => null);
    if (!stat) continue;
    const stillActive = [...sessions.values()].some((s) => s.path === filePath && (s.busy || s.expiresAt > now));
    if (!stillActive && stat.mtimeMs < cutoff) {
      await fs.promises.unlink(filePath).catch(() => {});
    }
  }
}

void sweepStaleStageUploads().catch(() => {});

function activeSessions(now = Date.now()): StageUploadSession[] {
  return [...sessions.values()].filter((s) => s.expiresAt > now);
}

async function computeBatchUsedBytes(
  projectId: string,
  signupId: string,
  purpose: 'stage_audition' | 'stage_deliverable' = 'stage_audition',
): Promise<number> {
  const agg = await File.aggregate<{ total: number }>([
    {
      $match: {
        projectId: new Types.ObjectId(projectId),
        purpose,
        ownerEntityId: new Types.ObjectId(signupId),
        pendingDeleteAt: null,
      },
    },
    { $group: { _id: null, total: { $sum: '$size' } } },
  ]);
  const stored = agg[0]?.total ?? 0;
  const inflight = activeSessions()
    .filter((s) => s.projectId === projectId && s.signupId === signupId && s.purpose === purpose)
    .reduce((sum, s) => sum + s.totalSize, 0);
  return stored + inflight;
}

function getOwnedSession(uploadId: string, tokenId: string): StageUploadSession {
  const session = sessions.get(uploadId);
  if (!session || session.tokenId !== tokenId || session.expiresAt <= Date.now()) {
    throw new AppError(404, 'not_found', '上传会话不存在或已过期，请重新上传');
  }
  if (session.busy) {
    throw new AppError(409, 'upload_busy', '文件分片正在处理，请稍后重试');
  }
  return session;
}

export async function startStageUpload(opts: {
  tokenId: string;
  projectId: string;
  signupId: string;
  itemId: string | null;
  purpose?: 'stage_audition' | 'stage_deliverable';
  ip: string;
  filename: unknown;
  mime: unknown;
  size: unknown;
  maxBatchStorageMb: number;
}): Promise<{ uploadId: string; chunkSize: number; received: number; maxFileSizeBytes: number }> {
  const purpose = opts.purpose ?? 'stage_audition';
  if (typeof opts.filename !== 'string' || !opts.filename.trim()) {
    throw new AppError(400, 'bad_request', '文件名必填');
  }
  const mime =
    purpose === 'stage_deliverable'
      ? resolveStageDeliverableMime(opts.filename, opts.mime)
      : resolveStageMediaMime(opts.filename, opts.mime);
  const size = Number(opts.size);
  if (!Number.isSafeInteger(size) || size <= 0) {
    throw new AppError(400, 'bad_request', '文件大小无效');
  }
  const maxFileSizeBytes = purpose === 'stage_deliverable' ? stageDeliverableMaxBytes() : stageAuditionMaxBytes();
  const limitMb = purpose === 'stage_deliverable' ? config.stageDeliverableMaxMb : config.stageAuditionMaxMb;
  if (size > maxFileSizeBytes) {
    throw new AppError(
      413,
      'file_too_large',
      `单个${purpose === 'stage_deliverable' ? '正式件' : '试演文件'}不能超过 ${limitMb} MB`,
    );
  }
  const current = activeSessions();
  if (current.filter((s) => s.tokenId === opts.tokenId).length >= MAX_CONCURRENT_PER_TOKEN) {
    throw new AppError(429, 'rate_limited', '当前链接同时上传的文件过多，请先完成或取消已有上传');
  }
  if (current.filter((s) => s.ip === opts.ip).length >= MAX_CONCURRENT_PER_IP) {
    throw new AppError(429, 'rate_limited', '当前网络同时上传的文件过多，请稍后再试');
  }
  const baseBatchMb = purpose === 'stage_deliverable' ? Math.max(opts.maxBatchStorageMb || 2048, limitMb * 4) : (opts.maxBatchStorageMb || 2048);
  const maxBatchBytes = Math.max(limitMb, baseBatchMb) * 1024 * 1024;
  const used = await computeBatchUsedBytes(opts.projectId, opts.signupId, purpose);
  if (used + size > maxBatchBytes) {
    throw new AppError(
      413,
      'batch_quota_exceeded',
      purpose === 'stage_deliverable'
        ? '本批次正式交付件存储空间已满，请联系活动负责人'
        : '本批次试演视频存储空间已满，请联系活动负责人或改用外链',
    );
  }

  const now = Date.now();
  const id = crypto.randomUUID();
  const filePath = path.join(dir, id);
  const session: StageUploadSession = {
    id,
    tokenId: opts.tokenId,
    projectId: opts.projectId,
    signupId: opts.signupId,
    itemId: opts.itemId,
    purpose,
    ip: opts.ip,
    filename: path.basename(opts.filename.trim()),
    mime,
    totalSize: size,
    received: 0,
    path: filePath,
    createdAt: now,
    touchedAt: now,
    expiresAt: now + SESSION_TTL,
    busy: false,
  };
  sessions.set(id, session);
  try {
    await fs.promises.writeFile(filePath, '', { flag: 'wx' });
  } catch (err) {
    sessions.delete(id);
    throw err;
  }
  return { uploadId: id, chunkSize: STAGE_CHUNK_SIZE, received: 0, maxFileSizeBytes };
}

export function getStageUploadStatus(uploadId: string, tokenId: string) {
  const session = sessions.get(uploadId);
  if (!session || session.tokenId !== tokenId || session.expiresAt <= Date.now()) {
    throw new AppError(404, 'not_found', '上传会话不存在或已过期，请重新上传');
  }
  return {
    uploadId: session.id,
    received: session.received,
    totalSize: session.totalSize,
    chunkSize: STAGE_CHUNK_SIZE,
    completed: session.received === session.totalSize,
  };
}

export class StageUploadOffsetError extends AppError {
  constructor(public received: number) {
    super(409, 'upload_offset', '分片偏移量与服务端已接收字节不匹配，请从最新位置续传');
  }
}

export async function appendStageChunk(
  uploadId: string,
  tokenId: string,
  offset: number,
  file: Express.Multer.File,
): Promise<{ received: number; completed: boolean }> {
  const session = getOwnedSession(uploadId, tokenId);
  if (!Number.isSafeInteger(offset) || offset !== session.received) {
    throw new StageUploadOffsetError(session.received);
  }
  const expectedMax = Math.min(STAGE_CHUNK_SIZE, session.totalSize - session.received);
  if (file.size <= 0 || file.size > expectedMax) {
    throw new AppError(400, 'bad_request', '分片大小超出允许范围');
  }
  session.busy = true;
  try {
    await pipeline(fs.createReadStream(file.path), fs.createWriteStream(session.path, { flags: 'a' }));
    session.received += file.size;
    session.touchedAt = Date.now();
    session.expiresAt = session.touchedAt + SESSION_TTL;
    return { received: session.received, completed: session.received === session.totalSize };
  } catch (err) {
    await fs.promises.truncate(session.path, session.received).catch(() => {});
    throw err;
  } finally {
    session.busy = false;
  }
}

export async function computeFileSha256(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });
}

/** 消费已传完的会话，计算 sha256 并移交暂存文件给 persistUploads */
export async function takeStageUpload(
  uploadId: string,
  tokenId: string,
): Promise<{ file: Express.Multer.File; sha256: string }> {
  const session = getOwnedSession(uploadId, tokenId);
  if (session.received !== session.totalSize) {
    throw new AppError(400, 'upload_incomplete', '试演视频尚未上传完整，请继续上传后再提交');
  }
  session.busy = true;
  try {
    const ext = path.extname(session.filename).toLowerCase();
    const filename = crypto.randomUUID() + ext;
    const destination = path.resolve(config.uploadDir);
    await fs.promises.mkdir(destination, { recursive: true });
    const target = path.join(destination, filename);
    await fs.promises.rename(session.path, target);
    sessions.delete(uploadId);
    const sha256 = await computeFileSha256(target);
    return {
      file: {
        fieldname: 'file',
        originalname: Buffer.from(session.filename, 'utf8').toString('latin1'),
        encoding: '7bit',
        mimetype: session.mime,
        size: session.totalSize,
        destination,
        filename,
        path: target,
      } as Express.Multer.File,
      sha256,
    };
  } finally {
    session.busy = false;
  }
}

export async function cancelStageUpload(uploadId: string, tokenId: string): Promise<void> {
  const session = getOwnedSession(uploadId, tokenId);
  session.busy = true;
  try {
    await fs.promises.unlink(session.path).catch(() => {});
    sessions.delete(uploadId);
  } finally {
    session.busy = false;
  }
}

/** 令牌被作废或关闭时立即清理关联的全部未完成分片会话 */
export async function abortUploadsByToken(tokenId: string): Promise<void> {
  const targets = [...sessions.values()].filter((s) => s.tokenId === tokenId);
  for (const s of targets) {
    sessions.delete(s.id);
    await fs.promises.unlink(s.path).catch(() => {});
  }
}
