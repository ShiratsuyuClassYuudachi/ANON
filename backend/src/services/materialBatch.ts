import crypto from 'crypto';
import path from 'path';
import sharp from 'sharp';
import { Types } from 'mongoose';
import { File, type FileDoc } from '../models/File';
import {
  MaterialBatch,
  type IMaterialBatch,
  type IMaterialBatchCandidate,
  type IMaterialBatchItem,
  type MaterialBatchClassification,
  type MaterialBatchDoc,
  type MaterialBatchSource,
} from '../models/MaterialBatch';
import { Resource } from '../models/Resource';
import { ResourceType, type ResourceTypeDoc } from '../models/ResourceType';
import { ResourceVersion, type ResourceVersionDoc } from '../models/ResourceVersion';
import { logActivity } from './activity';
import { computeFileSha256 } from './chunkUploads';
import { canSeeMaterialCategory, canSeeMaterialResource, indexMaterialCategories } from './materialVisibility';
import {
  discardMaterialUploadIfPresent,
  inspectCompletedMaterialUpload,
  MAX_STAGED_BATCH_UPLOADS,
  takeMaterialUpload,
} from './materialUploads';
import { generatePreview } from './preview';
import { deleteStored, persistUploads } from './storage';
import type { Viewer } from './visibility';
import { AppError } from '../utils/errors';

const BITMAP_MIMES: Record<string, true> = {
  'image/png': true,
  'image/jpeg': true,
  'image/webp': true,
  'image/gif': true,
};
const BATCH_TTL_MS = 24 * 60 * 60 * 1000;

/** 剥离扩展名与常见改版尾缀（_v2/_终稿/_修改版/(1)/日期等），用于改名旧稿归一化匹配 */
export function normalizeMaterialStem(rawName: string): string {
  const base = path.basename(rawName).replace(/\.[^.]+$/, '').trim();
  let cleaned = base;
  const suffixRe =
    /(?:[\s._-]*(?:v\d+(?:\.\d+)?|ver\d+|final|draft|new|copy|终稿|定稿|正式版|修改版|修订版|最新版|新版|改\d*|稿\d*|副本|\(\d+\)|（\d+）|20\d{6}|\d{4}[-_.]\d{2}[-_.]\d{2}))+$/i;
  for (let i = 0; i < 4; i++) {
    const next = cleaned.replace(suffixRe, '').trim();
    if (!next || next === cleaned) break;
    cleaned = next;
  }
  return cleaned.toLowerCase().replace(/[\s._-]+/g, '');
}

export function cleanSuggestedResourceName(rawName: string): string {
  const base = path.basename(rawName).replace(/\.[^.]+$/, '').trim();
  return (base || path.basename(rawName) || '未命名资料').slice(0, 200);
}

export async function extractBitmapDimensions(
  filePath: string,
  mime: string,
): Promise<{ width: number | null; height: number | null }> {
  if (!Object.hasOwn(BITMAP_MIMES, mime)) return { width: null, height: null };
  try {
    const meta = await sharp(filePath).metadata();
    return {
      width: typeof meta.width === 'number' && meta.width > 0 ? meta.width : null,
      height: typeof meta.height === 'number' && meta.height > 0 ? meta.height : null,
    };
  } catch {
    return { width: null, height: null };
  }
}

interface VisibleContext {
  types: ResourceTypeDoc[];
  typeMap: ReturnType<typeof indexMaterialCategories>;
  visibleTypes: ResourceTypeDoc[];
  visibleTypeIds: Set<string>;
  visibleResources: {
    id: string;
    typeId: string;
    name: string;
    specGroup: string;
    specTag: string;
    externalSourceKey: string;
    latestVersion: number;
    latestSha256: string;
    latestWidth: number | null;
    latestHeight: number | null;
    hasPreview: boolean;
  }[];
}

/** 严格按调用者当前可见范围加载分类与资料，绝不向低权限用户暴露不可见资料的存在 */
async function loadVisibleContext(projectId: Types.ObjectId, viewer: Viewer): Promise<VisibleContext> {
  const [types, allResources] = await Promise.all([
    ResourceType.find({ projectId }).sort({ createdAt: 1 }),
    Resource.find({ projectId }).sort({ createdAt: -1 }),
  ]);
  const typeMap = indexMaterialCategories(types);
  const visibleTypes = types.filter((t) => canSeeMaterialCategory(viewer, t, typeMap));
  const visibleTypeIds = new Set(visibleTypes.map((t) => String(t._id)));

  const visResDocs = allResources.filter((r) =>
    canSeeMaterialResource(viewer, r.visibility, typeMap.get(String(r.typeId)) ?? null, typeMap),
  );
  const versions = visResDocs.length
    ? await ResourceVersion.find({ resourceId: { $in: visResDocs.map((r) => r._id) } })
        .sort({ version: -1 })
        .lean()
    : [];
  const latestMap = new Map<string, ResourceVersionDoc>();
  for (const v of versions) {
    const k = String(v.resourceId);
    if (!latestMap.has(k)) latestMap.set(k, v as unknown as ResourceVersionDoc);
  }

  const visibleResources = visResDocs.map((r) => {
    const latest = latestMap.get(String(r._id));
    return {
      id: String(r._id),
      typeId: String(r.typeId),
      name: r.name,
      specGroup: r.specGroup ?? '',
      specTag: r.specTag ?? '',
      externalSourceKey: r.externalSourceKey ?? '',
      latestVersion: latest?.version ?? 0,
      latestSha256: latest?.sha256 ?? '',
      latestWidth: latest?.width ?? null,
      latestHeight: latest?.height ?? null,
      hasPreview: Boolean(latest?.previewPath),
    };
  });

  return { types, typeMap, visibleTypes, visibleTypeIds, visibleResources };
}

export interface BatchPreviewFileInput {
  uploadId: string;
  resourceId?: string;
  typeId?: string;
  externalSourceKey?: string;
  specGroup?: string;
  specTag?: string;
  name?: string;
}

export function serializeMaterialBatch(b: (IMaterialBatch & { _id: Types.ObjectId }) | MaterialBatchDoc) {
  const counts = {
    create: 0,
    append_version: 0,
    skip_duplicate: 0,
    ambiguous: 0,
    committed: 0,
    skipped: 0,
    version_conflict: 0,
    failed: 0,
  };
  for (const it of b.items) {
    counts[it.classification] += 1;
    if (it.status === 'committed') counts.committed += 1;
    if (it.status === 'skipped') counts.skipped += 1;
    if (it.status === 'version_conflict') counts.version_conflict += 1;
    if (it.status === 'failed') counts.failed += 1;
  }

  return {
    id: String(b._id),
    projectId: String(b.projectId),
    source: b.source,
    status: b.status,
    defaultNote: b.defaultNote,
    defaultTypeId: b.defaultTypeId ? String(b.defaultTypeId) : null,
    summary: counts,
    items: b.items.map((it) => ({
      rowId: it.rowId,
      uploadId: it.uploadId,
      filename: it.filename,
      mime: it.mime,
      size: it.size,
      sha256: it.sha256,
      width: it.width,
      height: it.height,
      hasTempPreview: Boolean(it.tempPreviewPath),
      externalSourceKey: it.externalSourceKey,
      specGroup: it.specGroup,
      specTag: it.specTag,
      classification: it.classification,
      duplicateOfResourceId: it.duplicateOfResourceId ? String(it.duplicateOfResourceId) : null,
      duplicateOfVersion: it.duplicateOfVersion,
      matchedResourceId: it.matchedResourceId ? String(it.matchedResourceId) : null,
      expectedCurrentVersion: it.expectedCurrentVersion,
      candidates: it.candidates,
      suggestedTypeId: it.suggestedTypeId ? String(it.suggestedTypeId) : null,
      suggestedName: it.suggestedName,
      status: it.status,
      result: it.result,
    })),
    expiresAt: b.expiresAt,
    createdAt: b.createdAt,
  };
}

export async function previewMaterialBatch(params: {
  projectId: Types.ObjectId;
  userId: string;
  viewer: Viewer;
  source: MaterialBatchSource;
  defaultTypeId?: string;
  defaultNote?: string;
  files: BatchPreviewFileInput[];
}) {
  const { projectId, userId, viewer, source, defaultNote = '', files } = params;
  if (!Array.isArray(files) || files.length === 0) {
    throw new AppError(400, 'bad_request', '请至少提供一个已完成上传的暂存文件');
  }
  if (files.length > MAX_STAGED_BATCH_UPLOADS) {
    throw new AppError(400, 'bad_request', `单批最多预览 ${MAX_STAGED_BATCH_UPLOADS} 个文件`);
  }

  const ctx = await loadVisibleContext(projectId, viewer);
  const visibleById = new Map(ctx.visibleResources.map((r) => [r.id, r]));

  let resolvedDefaultTypeId: Types.ObjectId | null = null;
  if (params.defaultTypeId) {
    if (!ctx.visibleTypeIds.has(params.defaultTypeId)) {
      throw new AppError(403, 'forbidden', '默认资料分类不存在或对你不可见');
    }
    resolvedDefaultTypeId = new Types.ObjectId(params.defaultTypeId);
  } else if (ctx.visibleTypes[0]) {
    resolvedDefaultTypeId = ctx.visibleTypes[0]._id;
  }

  const items: IMaterialBatchItem[] = [];
  const seenUploadIds = new Set<string>();

  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    if (!f || typeof f.uploadId !== 'string' || !f.uploadId.trim()) {
      throw new AppError(400, 'bad_request', `第 ${i + 1} 行缺少有效的 uploadId`);
    }
    if (seenUploadIds.has(f.uploadId)) {
      throw new AppError(400, 'bad_request', `重复提交了相同的 uploadId: ${f.uploadId}`);
    }
    seenUploadIds.add(f.uploadId);

    const staged = inspectCompletedMaterialUpload(f.uploadId, String(projectId), userId);
    const sha256 = await computeFileSha256(staged.path);
    const dims = await extractBitmapDimensions(staged.path, staged.mime);
    const tempPreviewPath = Object.hasOwn(BITMAP_MIMES, staged.mime)
      ? await generatePreview(staged.path).catch(() => null)
      : null;

    const extKey = typeof f.externalSourceKey === 'string' ? f.externalSourceKey.trim().slice(0, 300) : '';
    const specGroup = typeof f.specGroup === 'string' ? f.specGroup.trim().slice(0, 100) : '';
    const specTag = typeof f.specTag === 'string' ? f.specTag.trim().slice(0, 80) : '';
    const rowTypeId =
      typeof f.typeId === 'string' && ctx.visibleTypeIds.has(f.typeId)
        ? new Types.ObjectId(f.typeId)
        : resolvedDefaultTypeId;
    const suggestedName =
      typeof f.name === 'string' && f.name.trim()
        ? f.name.trim().slice(0, 200)
        : cleanSuggestedResourceName(staged.filename);

    let classification: MaterialBatchClassification = 'create';
    let duplicateOfResourceId: Types.ObjectId | null = null;
    let duplicateOfVersion: number | null = null;
    let matchedResourceId: Types.ObjectId | null = null;
    let expectedCurrentVersion: number | null = null;
    let candidates: IMaterialBatchCandidate[] = [];

    // 1. 先检查可见范围内是否与已有最新版本 sha256 完全一致（内容重复默认跳过，可手动改保留新建）
    const dupHit = sha256 ? ctx.visibleResources.find((r) => r.latestSha256 && r.latestSha256 === sha256) : undefined;
    if (dupHit) {
      classification = 'skip_duplicate';
      duplicateOfResourceId = new Types.ObjectId(dupHit.id);
      duplicateOfVersion = dupHit.latestVersion;
      matchedResourceId = new Types.ObjectId(dupHit.id);
      expectedCurrentVersion = dupHit.latestVersion;
      candidates = [
        {
          resourceId: dupHit.id,
          name: dupHit.name,
          typeId: dupHit.typeId,
          latestVersion: dupHit.latestVersion,
          hasPreview: dupHit.hasPreview,
          width: dupHit.latestWidth,
          height: dupHit.latestHeight,
          specGroup: dupHit.specGroup,
          specTag: dupHit.specTag,
          score: 100,
        },
      ];
    } else if (typeof f.resourceId === 'string' && visibleById.has(f.resourceId)) {
      // 2. 优先级 ①：显式传入的可见 resourceId（脚本/MCP 首选）
      const hit = visibleById.get(f.resourceId)!;
      classification = 'append_version';
      matchedResourceId = new Types.ObjectId(hit.id);
      expectedCurrentVersion = hit.latestVersion;
      candidates = [
        {
          resourceId: hit.id,
          name: hit.name,
          typeId: hit.typeId,
          latestVersion: hit.latestVersion,
          hasPreview: hit.hasPreview,
          width: hit.latestWidth,
          height: hit.latestHeight,
          specGroup: hit.specGroup,
          specTag: hit.specTag,
          score: 100,
        },
      ];
    } else if (extKey) {
      // 3. 优先级 ②：上次已确认的外部来源键 externalSourceKey
      const keyHits = ctx.visibleResources.filter((r) => r.externalSourceKey && r.externalSourceKey === extKey);
      if (keyHits.length === 1) {
        const hit = keyHits[0];
        classification = 'append_version';
        matchedResourceId = new Types.ObjectId(hit.id);
        expectedCurrentVersion = hit.latestVersion;
        candidates = [
          {
            resourceId: hit.id,
            name: hit.name,
            typeId: hit.typeId,
            latestVersion: hit.latestVersion,
            hasPreview: hit.hasPreview,
            width: hit.latestWidth,
            height: hit.latestHeight,
            specGroup: hit.specGroup,
            specTag: hit.specTag,
            score: 95,
          },
        ];
      } else if (keyHits.length > 1) {
        classification = 'ambiguous';
        candidates = keyHits.map((hit) => ({
          resourceId: hit.id,
          name: hit.name,
          typeId: hit.typeId,
          latestVersion: hit.latestVersion,
          hasPreview: hit.hasPreview,
          width: hit.latestWidth,
          height: hit.latestHeight,
          specGroup: hit.specGroup,
          specTag: hit.specTag,
          score: 90,
        }));
      }
    }

    // 4. 优先级 ③：仅在当前可见范围内按「分类 + 归一化名称 + 图片尺寸规格」计算候选
    if (classification === 'create' && candidates.length === 0) {
      const stem = normalizeMaterialStem(staged.filename);
      const nameScored: IMaterialBatchCandidate[] = [];
      const specOnlyScored: IMaterialBatchCandidate[] = [];
      for (const r of ctx.visibleResources) {
        const rStem = normalizeMaterialStem(r.name);
        const nameExact = Boolean(stem && rStem && stem === rStem);
        const specExact = Boolean(specGroup && specTag && r.specGroup === specGroup && r.specTag === specTag);
        if (!nameExact && !specExact) continue;

        let score = nameExact ? 70 : 65;
        if (rowTypeId && r.typeId === String(rowTypeId)) score += 15;
        if (dims.width && dims.height && r.latestWidth === dims.width && r.latestHeight === dims.height) {
          score += 10;
        }
        if (specExact) score += 10;
        const cand: IMaterialBatchCandidate = {
          resourceId: r.id,
          name: r.name,
          typeId: r.typeId,
          latestVersion: r.latestVersion,
          hasPreview: r.hasPreview,
          width: r.latestWidth,
          height: r.latestHeight,
          specGroup: r.specGroup,
          specTag: r.specTag,
          score,
        };
        if (nameExact) nameScored.push(cand);
        else specOnlyScored.push(cand);
      }

      // 归一化名称精确命中优先于纯规格组标签召回，避免同规格组不同稿件互相干扰成多候选
      const scored = nameScored.length > 0 ? nameScored : specOnlyScored;
      scored.sort((a, b) => b.score - a.score || b.latestVersion - a.latestVersion);
      if (scored.length === 1) {
        classification = 'append_version';
        matchedResourceId = new Types.ObjectId(scored[0].resourceId);
        expectedCurrentVersion = scored[0].latestVersion;
        candidates = scored;
      } else if (scored.length >= 2) {
        // 仅当调用方明确指定了行级 typeId 且该分类下恰有唯一命中时自动收束；否则跨分类重名一律标 ambiguous 绝不自动覆盖
        const explicitTypeHits = f.typeId ? scored.filter((c) => c.typeId === f.typeId) : [];
        if (f.typeId && explicitTypeHits.length === 1) {
          classification = 'append_version';
          matchedResourceId = new Types.ObjectId(explicitTypeHits[0].resourceId);
          expectedCurrentVersion = explicitTypeHits[0].latestVersion;
          candidates = scored;
        } else {
          classification = 'ambiguous';
          candidates = scored;
        }
      }
    }

    items.push({
      rowId: `row-${i + 1}-${crypto.randomBytes(3).toString('hex')}`,
      uploadId: staged.uploadId,
      filename: staged.filename,
      mime: staged.mime,
      size: staged.size,
      sha256,
      width: dims.width,
      height: dims.height,
      tempPreviewPath,
      externalSourceKey: extKey,
      specGroup,
      specTag,
      classification,
      duplicateOfResourceId,
      duplicateOfVersion,
      matchedResourceId,
      expectedCurrentVersion,
      candidates,
      suggestedTypeId: rowTypeId,
      suggestedName,
      status: 'pending',
      result: null,
    });
  }

  const batch = await MaterialBatch.create({
    projectId,
    createdBy: new Types.ObjectId(userId),
    source,
    status: 'previewing',
    defaultNote: defaultNote.trim().slice(0, 300),
    defaultTypeId: resolvedDefaultTypeId,
    committedOpIds: [],
    items,
    expiresAt: new Date(Date.now() + BATCH_TTL_MS),
  });

  return serializeMaterialBatch(batch);
}

export interface CommitRowOverride {
  rowId: string;
  action?: 'create' | 'append_version' | 'skip';
  typeId?: string;
  resourceId?: string;
  expectedCurrentVersion?: number;
  name?: string;
  note?: string;
  specGroup?: string;
  specTag?: string;
  externalSourceKey?: string;
}

export async function commitMaterialBatch(params: {
  projectId: Types.ObjectId;
  batchId: string;
  userId: string;
  userName: string;
  viewer: Viewer;
  clientOpId?: string;
  defaultNote?: string;
  onlyUnambiguous?: boolean;
  rows?: CommitRowOverride[];
  retryOnly?: boolean;
}) {
  const { projectId, batchId, userId, userName, viewer, onlyUnambiguous = false, retryOnly = false } = params;
  if (!Types.ObjectId.isValid(batchId)) throw new AppError(404, 'not_found', '批处理会话不存在');
  const batch = await MaterialBatch.findOne({ _id: batchId, projectId });
  if (!batch) throw new AppError(404, 'not_found', '批处理会话不存在');
  if (String(batch.createdBy) !== userId) throw new AppError(403, 'forbidden', '仅发起人可操作该批处理会话');
  if (batch.status === 'cancelled') throw new AppError(409, 'batch_cancelled', '该批处理会话已取消');

  const opId = typeof params.clientOpId === 'string' && params.clientOpId.trim() ? params.clientOpId.trim().slice(0, 120) : '';
  if (opId && batch.committedOpIds.includes(opId)) {
    return {
      deduplicated: true,
      batch: serializeMaterialBatch(batch),
      results: batch.items.map((it) => ({
        rowId: it.rowId,
        status: it.status,
        ...(it.result ?? {}),
      })),
    };
  }

  const defaultNote =
    typeof params.defaultNote === 'string' ? params.defaultNote.trim().slice(0, 300) : batch.defaultNote;
  if (typeof params.defaultNote === 'string') batch.defaultNote = defaultNote;

  const overrideMap = new Map<string, CommitRowOverride>();
  for (const r of params.rows ?? []) {
    if (r && typeof r.rowId === 'string') overrideMap.set(r.rowId, r);
  }

  const allTypes = await ResourceType.find({ projectId });
  const typeMap = indexMaterialCategories(allTypes);
  const results: Array<{
    rowId: string;
    status: string;
    resourceId?: string;
    versionId?: string;
    version?: number;
    sha256?: string;
    latestVersion?: number;
    error?: string;
  }> = [];

  for (const item of batch.items) {
    // 已提交行保持幂等只读，绝不重复入库
    if (item.status === 'committed') {
      results.push({ rowId: item.rowId, status: 'committed', ...(item.result ?? {}) });
      continue;
    }
    if (retryOnly && item.status !== 'failed' && item.status !== 'version_conflict' && !overrideMap.has(item.rowId)) {
      results.push({ rowId: item.rowId, status: item.status, ...(item.result ?? {}) });
      continue;
    }

    const ov = overrideMap.get(item.rowId);
    const effectiveAction =
      ov?.action ??
      (item.classification === 'create'
        ? 'create'
        : item.classification === 'append_version'
          ? 'append_version'
          : item.classification === 'skip_duplicate'
            ? 'skip'
            : undefined);

    if (!effectiveAction) {
      // ambiguous 未经人工明确选择 → 绝不自动覆盖，保留 pending 待选
      results.push({
        rowId: item.rowId,
        status: 'pending',
        error: onlyUnambiguous ? '已暂留待人工选定目标' : '存在多个重名候选，请人工选定目标或改为新建',
      });
      continue;
    }

    if (effectiveAction === 'skip') {
      item.status = 'skipped';
      item.result = { sha256: item.sha256 };
      await discardMaterialUploadIfPresent(item.uploadId, String(projectId), userId);
      if (item.tempPreviewPath) {
        await deleteStored(item.tempPreviewPath).catch(() => {});
        item.tempPreviewPath = null;
      }
      results.push({ rowId: item.rowId, status: 'skipped', sha256: item.sha256 });
      continue;
    }

    const rowNote = (typeof ov?.note === 'string' ? ov.note : defaultNote).trim().slice(0, 300);
    const rowSpecGroup = (typeof ov?.specGroup === 'string' ? ov.specGroup : item.specGroup).trim().slice(0, 100);
    const rowSpecTag = (typeof ov?.specTag === 'string' ? ov.specTag : item.specTag).trim().slice(0, 80);
    const rowExtKey = (typeof ov?.externalSourceKey === 'string' ? ov.externalSourceKey : item.externalSourceKey)
      .trim()
      .slice(0, 300);

    if (effectiveAction === 'create') {
      const targetTypeId = ov?.typeId ?? (item.suggestedTypeId ? String(item.suggestedTypeId) : batch.defaultTypeId ? String(batch.defaultTypeId) : '');
      const cat = targetTypeId ? typeMap.get(targetTypeId) ?? null : null;
      if (!cat || !canSeeMaterialCategory(viewer, cat, typeMap)) {
        item.status = 'failed';
        item.result = { error: '目标资料分类不存在或对你不可见' };
        results.push({ rowId: item.rowId, status: 'failed', error: item.result.error });
        continue;
      }

      let takenFile: Express.Multer.File | null = null;
      let fileDoc: FileDoc | null = null;
      let previewRef: string | null = null;
      try {
        takenFile = await takeMaterialUpload(item.uploadId, String(projectId), userId);
        previewRef = Object.hasOwn(BITMAP_MIMES, takenFile.mimetype)
          ? await generatePreview(takenFile.path)
          : null;
        [fileDoc] = await persistUploads([takenFile], projectId, userId);
        const name = (typeof ov?.name === 'string' && ov.name.trim() ? ov.name.trim() : item.suggestedName).slice(0, 200);
        const resource = await Resource.create({
          projectId,
          typeId: cat._id,
          name,
          description: '',
          visibility: { userIds: [], roleNames: [] },
          specGroup: rowSpecGroup,
          specTag: rowSpecTag,
          externalSourceKey: rowExtKey,
        });
        const verDoc = await ResourceVersion.create({
          resourceId: resource._id,
          version: 1,
          fileId: fileDoc._id,
          previewPath: previewRef,
          note: rowNote,
          sha256: item.sha256,
          width: item.width,
          height: item.height,
          source: batch.source,
          createdBy: new Types.ObjectId(userId),
        });
        if (item.tempPreviewPath) {
          await deleteStored(item.tempPreviewPath).catch(() => {});
          item.tempPreviewPath = null;
        }
        logActivity({
          projectId,
          actorId: userId,
          type: 'material:create',
          message: `${userName}批量创建了资料「${resource.name}」`,
          sourceType: 'material',
          sourceId: resource._id,
        });
        item.status = 'committed';
        item.result = {
          resourceId: String(resource._id),
          versionId: String(verDoc._id),
          version: 1,
          sha256: item.sha256,
        };
        results.push({ rowId: item.rowId, status: 'committed', ...item.result });
      } catch (err) {
        if (previewRef) await deleteStored(previewRef).catch(() => {});
        if (fileDoc) {
          await deleteStored(fileDoc.path).catch(() => {});
          await fileDoc.deleteOne().catch(() => {});
        } else if (takenFile) {
          await deleteStored(takenFile.path).catch(() => {});
        }
        const msg = err instanceof Error ? err.message : '新建资料失败';
        item.status = 'failed';
        item.result = { error: msg };
        results.push({ rowId: item.rowId, status: 'failed', error: msg });
      }
      continue;
    }

    if (effectiveAction === 'append_version') {
      const targetResId = ov?.resourceId ?? (item.matchedResourceId ? String(item.matchedResourceId) : '');
      if (!Types.ObjectId.isValid(targetResId)) {
        item.status = 'failed';
        item.result = { error: '缺少目标资料 ID' };
        results.push({ rowId: item.rowId, status: 'failed', error: item.result.error });
        continue;
      }
      const resource = await Resource.findOne({ _id: targetResId, projectId });
      if (!resource || !canSeeMaterialResource(viewer, resource.visibility, typeMap.get(String(resource.typeId)) ?? null, typeMap)) {
        item.status = 'failed';
        item.result = { error: '目标资料不存在或对你不可见' };
        results.push({ rowId: item.rowId, status: 'failed', error: item.result.error });
        continue;
      }

      const latest = await ResourceVersion.findOne({ resourceId: resource._id }).sort({ version: -1 }).lean();
      const currentVer = latest?.version ?? 0;
      const expectedVer =
        ov?.expectedCurrentVersion !== undefined ? ov.expectedCurrentVersion : item.expectedCurrentVersion;
      if (expectedVer !== null && expectedVer !== undefined && currentVer !== expectedVer) {
        // 仅冲突行退回 version_conflict 并保留暂存文件，其余无争议行正常落库
        item.status = 'version_conflict';
        item.matchedResourceId = resource._id;
        item.expectedCurrentVersion = currentVer;
        item.result = {
          resourceId: String(resource._id),
          latestVersion: currentVer,
          error: `目标资料已被他人更新至 v${currentVer}（预期 v${expectedVer}），请核对后重试`,
        };
        results.push({ rowId: item.rowId, status: 'version_conflict', ...item.result });
        continue;
      }

      let takenFile: Express.Multer.File | null = null;
      let fileDoc: FileDoc | null = null;
      let previewRef: string | null = null;
      try {
        takenFile = await takeMaterialUpload(item.uploadId, String(projectId), userId);
        previewRef = Object.hasOwn(BITMAP_MIMES, takenFile.mimetype)
          ? await generatePreview(takenFile.path)
          : null;
        [fileDoc] = await persistUploads([takenFile], projectId, userId);
        const nextVer = currentVer + 1;
        const verDoc = await ResourceVersion.create({
          resourceId: resource._id,
          version: nextVer,
          fileId: fileDoc._id,
          previewPath: previewRef,
          note: rowNote,
          sha256: item.sha256,
          width: item.width,
          height: item.height,
          source: batch.source,
          createdBy: new Types.ObjectId(userId),
        });
        if (rowSpecGroup || rowSpecTag || rowExtKey) {
          if (rowSpecGroup) resource.specGroup = rowSpecGroup;
          if (rowSpecTag) resource.specTag = rowSpecTag;
          if (rowExtKey) resource.externalSourceKey = rowExtKey;
          await resource.save();
        }
        if (item.tempPreviewPath) {
          await deleteStored(item.tempPreviewPath).catch(() => {});
          item.tempPreviewPath = null;
        }
        logActivity({
          projectId,
          actorId: userId,
          type: 'material:upload_version',
          message: `${userName}批量更新了「${resource.name}」至 v${nextVer}`,
          sourceType: 'material',
          sourceId: resource._id,
        });
        item.status = 'committed';
        item.result = {
          resourceId: String(resource._id),
          versionId: String(verDoc._id),
          version: nextVer,
          sha256: item.sha256,
        };
        results.push({ rowId: item.rowId, status: 'committed', ...item.result });
      } catch (err) {
        if (previewRef) await deleteStored(previewRef).catch(() => {});
        if (fileDoc) {
          await deleteStored(fileDoc.path).catch(() => {});
          await fileDoc.deleteOne().catch(() => {});
        } else if (takenFile) {
          await deleteStored(takenFile.path).catch(() => {});
        }
        const isDupVer = (err as { code?: number }).code === 11000;
        const latestNow = isDupVer ? (await ResourceVersion.findOne({ resourceId: resource._id }).sort({ version: -1 }).lean())?.version ?? currentVer : currentVer;
        item.status = isDupVer ? 'version_conflict' : 'failed';
        item.expectedCurrentVersion = latestNow;
        item.result = isDupVer
          ? { resourceId: String(resource._id), latestVersion: latestNow, error: `并发追加版本冲突（现已 v${latestNow}），请核对后重试` }
          : { error: err instanceof Error ? err.message : '追加版本失败' };
        results.push({ rowId: item.rowId, status: item.status, ...item.result });
      }
    }
  }

  if (opId) batch.committedOpIds.push(opId);
  const hasUnresolved = batch.items.some(
    (it) => it.status === 'pending' || it.status === 'version_conflict' || it.status === 'failed',
  );
  batch.status = hasUnresolved ? 'partial' : 'committed';
  await batch.save();

  return {
    deduplicated: false,
    batch: serializeMaterialBatch(batch),
    results,
  };
}

export async function cancelMaterialBatch(projectId: Types.ObjectId, batchId: string, userId: string) {
  if (!Types.ObjectId.isValid(batchId)) throw new AppError(404, 'not_found', '批处理会话不存在');
  const batch = await MaterialBatch.findOne({ _id: batchId, projectId });
  if (!batch) throw new AppError(404, 'not_found', '批处理会话不存在');
  if (String(batch.createdBy) !== userId) throw new AppError(403, 'forbidden', '仅发起人可取消该批处理会话');
  for (const it of batch.items) {
    if (it.status !== 'committed') {
      await discardMaterialUploadIfPresent(it.uploadId, String(projectId), userId);
      if (it.tempPreviewPath) {
        await deleteStored(it.tempPreviewPath).catch(() => {});
        it.tempPreviewPath = null;
      }
      if (it.status === 'pending' || it.status === 'version_conflict' || it.status === 'failed') {
        it.status = 'skipped';
      }
    }
  }
  batch.status = 'cancelled';
  await batch.save();
  return serializeMaterialBatch(batch);
}
