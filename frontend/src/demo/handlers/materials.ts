import { currentUser, badRequest, bodyObj, deleteDemoFiles, err, fileResponse, form, getFileOr404, json, notFound, nowIso, parseVis, requireProject, storeUpload, uid } from '../helpers';
import { def, type Route } from '../router';
import type { Ctx, Db, DbResource, DbResourceVersion } from '../types';
import type { MaterialBatchCandidate, MaterialBatchClassification, MaterialBatchCommitRowOverride, MaterialBatchItemStatus } from '../../types';
import { MATERIAL_MAX_BYTES } from '../../api/client';

interface DemoUpload {
  projectId: string;
  userId: string;
  filename: string;
  mime: string;
  size: number;
  received: number;
  chunks: Blob[];
  touchedAt: number;
}

interface DemoBatchItem {
  rowId: string;
  uploadId: string;
  filename: string;
  mime: string;
  size: number;
  sha256: string;
  width: number | null;
  height: number | null;
  hasTempPreview: boolean;
  previewBlob: Blob | null;
  externalSourceKey: string;
  specGroup: string;
  specTag: string;
  classification: MaterialBatchClassification;
  duplicateOfResourceId: string | null;
  duplicateOfVersion: number | null;
  matchedResourceId: string | null;
  expectedCurrentVersion: number | null;
  candidates: MaterialBatchCandidate[];
  suggestedTypeId: string | null;
  suggestedName: string;
  status: MaterialBatchItemStatus;
  result: {
    resourceId?: string;
    versionId?: string;
    version?: number;
    sha256?: string;
    latestVersion?: number;
    error?: string;
  } | null;
}

interface DemoMaterialBatch {
  id: string;
  projectId: string;
  createdBy: string;
  source: 'web_batch' | 'qq' | 'api_key';
  status: 'previewing' | 'partial' | 'committed' | 'cancelled';
  defaultNote: string;
  defaultTypeId: string | null;
  committedOpIds: string[];
  items: DemoBatchItem[];
  expiresAt: string;
  createdAt: string;
}

const uploads = new WeakMap<Db, Map<string, DemoUpload>>();
const batches = new WeakMap<Db, Map<string, DemoMaterialBatch>>();
const CHUNK_SIZE = 8 * 1024 * 1024;
const MAX_STAGED_BATCH_UPLOADS = 50;

function uploadSessions(db: Db) {
  let sessions = uploads.get(db);
  if (!sessions) { sessions = new Map(); uploads.set(db, sessions); }
  for (const [id, session] of sessions) if (session.touchedAt < Date.now() - 24 * 60 * 60 * 1000) sessions.delete(id);
  return sessions;
}

function batchStore(db: Db) {
  let store = batches.get(db);
  if (!store) { store = new Map(); batches.set(db, store); }
  return store;
}

function ownUpload(ctx: Ctx, id: string) {
  const session = uploadSessions(ctx.db).get(id);
  if (!session || session.projectId !== ctx.params.pid || session.userId !== currentUser(ctx.db).id) throw notFound('上传会话不存在或已过期，请重新上传');
  return session;
}

function receivedFile(ctx: Ctx, fields: Record<string, unknown>): File | null {
  const file = ctx.body instanceof FormData ? form(ctx).get('file') : null;
  if (fields.uploadId !== undefined) {
    if (file || typeof fields.uploadId !== 'string') throw badRequest('文件与上传会话不能同时提交');
    const session = ownUpload(ctx, fields.uploadId);
    if (session.received !== session.size) throw badRequest('文件尚未上传完整');
    uploadSessions(ctx.db).delete(fields.uploadId);
    return new File(session.chunks, session.filename, { type: session.mime });
  }
  if (file instanceof File && file.size > MATERIAL_MAX_BYTES) throw badRequest('单个物料文件不能超过 1 GB（1024 MB）');
  return file instanceof File ? file : null;
}

function normalizeMaterialStem(rawName: string): string {
  const base = rawName.replace(/^.*[/\\]/, '').replace(/\.[^.]+$/, '').trim();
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

async function sha256Blob(blob: Blob): Promise<string> {
  const buf = await blob.arrayBuffer();
  if (typeof crypto !== 'undefined' && crypto.subtle) {
    const digest = await crypto.subtle.digest('SHA-256', buf);
    return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
  }
  // 非安全上下文兜底简易指纹
  const bytes = new Uint8Array(buf);
  let h = 2166136261;
  for (let i = 0; i < bytes.length; i++) {
    h ^= bytes[i];
    h = Math.imul(h, 16777619);
  }
  return `${bytes.length.toString(16)}-${(h >>> 0).toString(16)}`.padStart(64, '0');
}

function latestVersionOf(db: Db, resourceId: string): DbResourceVersion | null {
  const vs = db.versions.filter((v) => v.resourceId === resourceId).sort((a, b) => b.version - a.version);
  return vs[0] ?? null;
}

function resourceJson(db: Db, r: DbResource) {
  const latest = latestVersionOf(db, r.id);
  const latestVer = latest?.version ?? 0;
  const activeDeliveries = (db.materialDeliveries ?? [])
    .filter((d) => d.projectId === r.projectId && d.resourceId === r.id && d.status !== 'cancelled')
    .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
    .map((d) => ({
      id: d.id,
      kind: d.kind,
      lockedVersion: d.lockedVersion,
      orderedQty: d.orderedQty,
      unit: d.unit || '份',
      status: d.status,
      vendorName: d.vendorName,
      channel: d.channel,
      physicalItemId: d.physicalItemId,
      promisedAt: d.promisedAt,
      hasNewerVersion: latestVer > d.lockedVersion,
    }));
  return {
    id: r.id,
    typeId: r.typeId,
    name: r.name,
    description: r.description,
    specGroup: r.specGroup ?? '',
    specTag: r.specTag ?? '',
    externalSourceKey: r.externalSourceKey ?? '',
    visibility: r.visibility,
    latestVersion: latestVer,
    hasPreview: !!latest?.hasPreview,
    activeDeliveries,
    createdAt: r.createdAt,
  };
}

function versionJson(db: Db, v: DbResourceVersion) {
  const f = db.files[v.fileId];
  return {
    version: v.version,
    note: v.note,
    sha256: v.sha256 ?? '',
    width: v.width ?? null,
    height: v.height ?? null,
    source: v.source ?? 'web',
    hasPreview: v.hasPreview,
    createdBy: v.createdBy,
    createdAt: v.createdAt,
    file: f ? { id: v.fileId, filename: f.filename, mime: f.mime, size: f.size } : null,
  };
}

function serializeBatch(b: DemoMaterialBatch) {
  const summary = {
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
    summary[it.classification] += 1;
    if (it.status === 'committed') summary.committed += 1;
    if (it.status === 'skipped') summary.skipped += 1;
    if (it.status === 'version_conflict') summary.version_conflict += 1;
    if (it.status === 'failed') summary.failed += 1;
  }
  return {
    id: b.id,
    projectId: b.projectId,
    source: b.source,
    status: b.status,
    defaultNote: b.defaultNote,
    defaultTypeId: b.defaultTypeId,
    summary,
    items: b.items.map(({ previewBlob: _blob, ...rest }) => rest),
    expiresAt: b.expiresAt,
    createdAt: b.createdAt,
  };
}

function findResource(ctx: Ctx): DbResource {
  const { db, params } = ctx;
  const r = db.resources.find((x) => x.id === params.rid && x.projectId === params.pid);
  if (!r) throw notFound('资料不存在');
  return r;
}

function findVersion(db: Db, resourceId: string, v: number): DbResourceVersion {
  const version = db.versions.find((x) => x.resourceId === resourceId && x.version === v);
  if (!version) throw notFound('版本不存在');
  return version;
}

/** 预览：版本有预览（图片 mime）则直接给文件内容；否则 404（对应后端 previewPath/image 回退） */
async function previewOf(ctx: Ctx, v: DbResourceVersion): Promise<Response> {
  if (!v.hasPreview) return notFound('该版本没有预览图');
  const f = getFileOr404(ctx.db, v.fileId);
  return fileResponse(f, ctx.origFetch);
}

const VIS_EMPTY = { userIds: [], roleNames: [] };

/** 对齐后端内联白名单语义；演示资产可信，image/* 放宽保留（SVG 种子资产照常可预览） */
const previewable = (mime: string, filename?: string) =>
  mime.startsWith('image/') || mime === 'application/pdf' || mime === 'text/markdown' ||
  mime.startsWith('video/') || mime.startsWith('audio/') ||
  (filename != null && /\.(md|markdown)$/i.test(filename) && (!mime || mime.startsWith('text/')));

function commitDemoBatch(
  ctx: Ctx,
  batch: DemoMaterialBatch,
  retryOnly: boolean,
) {
  const { db, params } = ctx;
  const b = bodyObj(ctx);
  if (batch.status === 'cancelled') return err(409, 'batch_cancelled', '该批处理会话已取消');
  const opId = typeof b.clientOpId === 'string' && b.clientOpId.trim() ? b.clientOpId.trim() : '';
  if (opId && batch.committedOpIds.includes(opId)) {
    return json({
      deduplicated: true,
      batch: serializeBatch(batch),
      results: batch.items.map((it) => ({ rowId: it.rowId, status: it.status, ...(it.result ?? {}) })),
    });
  }
  const defaultNote = typeof b.defaultNote === 'string' ? b.defaultNote.trim() : batch.defaultNote;
  if (typeof b.defaultNote === 'string') batch.defaultNote = defaultNote;
  const onlyUnambiguous = Boolean(b.onlyUnambiguous);
  const rows = Array.isArray(b.rows) ? (b.rows as MaterialBatchCommitRowOverride[]) : [];
  const ovMap = new Map(rows.map((r) => [r.rowId, r]));
  const sessions = uploadSessions(db);
  const results: Array<Record<string, unknown>> = [];

  return (async () => {
    for (const item of batch.items) {
      if (item.status === 'committed') {
        results.push({ rowId: item.rowId, status: 'committed', ...(item.result ?? {}) });
        continue;
      }
      if (retryOnly && item.status !== 'failed' && item.status !== 'version_conflict' && !ovMap.has(item.rowId)) {
        results.push({ rowId: item.rowId, status: item.status, ...(item.result ?? {}) });
        continue;
      }
      const ov = ovMap.get(item.rowId);
      const action =
        ov?.action ??
        (item.classification === 'create'
          ? 'create'
          : item.classification === 'append_version'
            ? 'append_version'
            : item.classification === 'skip_duplicate'
              ? 'skip'
              : undefined);
      if (!action) {
        results.push({
          rowId: item.rowId,
          status: 'pending',
          error: onlyUnambiguous ? '已暂留待人工选定目标' : '存在多个重名候选，请人工选定目标或改为新建',
        });
        continue;
      }
      if (action === 'skip') {
        item.status = 'skipped';
        item.result = { sha256: item.sha256 };
        sessions.delete(item.uploadId);
        results.push({ rowId: item.rowId, status: 'skipped', sha256: item.sha256 });
        continue;
      }

      const rowNote = (typeof ov?.note === 'string' ? ov.note : defaultNote).trim();
      const rowSpecGroup = (typeof ov?.specGroup === 'string' ? ov.specGroup : item.specGroup).trim();
      const rowSpecTag = (typeof ov?.specTag === 'string' ? ov.specTag : item.specTag).trim();
      const rowExtKey = (typeof ov?.externalSourceKey === 'string' ? ov.externalSourceKey : item.externalSourceKey).trim();

      if (action === 'create') {
        const typeId = ov?.typeId ?? item.suggestedTypeId ?? batch.defaultTypeId ?? '';
        if (!db.resourceTypes.some((t) => t.id === typeId && t.projectId === params.pid)) {
          item.status = 'failed';
          item.result = { error: '目标资料分类不存在' };
          results.push({ rowId: item.rowId, status: 'failed', error: item.result.error });
          continue;
        }
        const session = sessions.get(item.uploadId);
        if (!session) {
          item.status = 'failed';
          item.result = { error: '暂存文件已失效，请重新上传' };
          results.push({ rowId: item.rowId, status: 'failed', error: item.result.error });
          continue;
        }
        const file = new File(session.chunks, session.filename, { type: session.mime });
        const fileId = await storeUpload(db, file);
        sessions.delete(item.uploadId);
        const resDoc: DbResource = {
          id: uid(),
          projectId: params.pid,
          typeId,
          name: (typeof ov?.name === 'string' && ov.name.trim() ? ov.name.trim() : item.suggestedName).slice(0, 200),
          description: '',
          specGroup: rowSpecGroup,
          specTag: rowSpecTag,
          externalSourceKey: rowExtKey,
          visibility: { ...VIS_EMPTY },
          createdAt: nowIso(),
        };
        const verDoc: DbResourceVersion = {
          id: uid(),
          resourceId: resDoc.id,
          version: 1,
          note: rowNote,
          fileId,
          hasPreview: previewable(file.type || '', file.name),
          sha256: item.sha256,
          width: item.width,
          height: item.height,
          source: batch.source,
          createdBy: currentUser(db).id,
          createdAt: nowIso(),
        };
        db.resources.push(resDoc);
        db.versions.push(verDoc);
        item.status = 'committed';
        item.result = { resourceId: resDoc.id, versionId: verDoc.id, version: 1, sha256: item.sha256 };
        results.push({ rowId: item.rowId, status: 'committed', ...item.result });
        continue;
      }

      if (action === 'append_version') {
        const targetId = ov?.resourceId ?? item.matchedResourceId ?? '';
        const target = db.resources.find((r) => r.id === targetId && r.projectId === params.pid);
        if (!target) {
          item.status = 'failed';
          item.result = { error: '目标资料不存在' };
          results.push({ rowId: item.rowId, status: 'failed', error: item.result.error });
          continue;
        }
        const currentVer = latestVersionOf(db, target.id)?.version ?? 0;
        const expectedVer = ov?.expectedCurrentVersion !== undefined ? ov.expectedCurrentVersion : item.expectedCurrentVersion;
        if (expectedVer !== null && expectedVer !== undefined && currentVer !== expectedVer) {
          item.status = 'version_conflict';
          item.matchedResourceId = target.id;
          item.expectedCurrentVersion = currentVer;
          item.result = {
            resourceId: target.id,
            latestVersion: currentVer,
            error: `目标资料已被更新至 v${currentVer}（预期 v${expectedVer}），请核对后重试`,
          };
          results.push({ rowId: item.rowId, status: 'version_conflict', ...item.result });
          continue;
        }
        const session = sessions.get(item.uploadId);
        if (!session) {
          item.status = 'failed';
          item.result = { error: '暂存文件已失效，请重新上传' };
          results.push({ rowId: item.rowId, status: 'failed', error: item.result.error });
          continue;
        }
        const file = new File(session.chunks, session.filename, { type: session.mime });
        const fileId = await storeUpload(db, file);
        sessions.delete(item.uploadId);
        const nextVer = currentVer + 1;
        const verDoc: DbResourceVersion = {
          id: uid(),
          resourceId: target.id,
          version: nextVer,
          note: rowNote,
          fileId,
          hasPreview: previewable(file.type || '', file.name),
          sha256: item.sha256,
          width: item.width,
          height: item.height,
          source: batch.source,
          createdBy: currentUser(db).id,
          createdAt: nowIso(),
        };
        db.versions.push(verDoc);
        if (rowSpecGroup) target.specGroup = rowSpecGroup;
        if (rowSpecTag) target.specTag = rowSpecTag;
        if (rowExtKey) target.externalSourceKey = rowExtKey;
        item.status = 'committed';
        item.result = { resourceId: target.id, versionId: verDoc.id, version: nextVer, sha256: item.sha256 };
        results.push({ rowId: item.rowId, status: 'committed', ...item.result });
      }
    }

    if (opId) batch.committedOpIds.push(opId);
    const unresolved = batch.items.some(
      (it) => it.status === 'pending' || it.status === 'version_conflict' || it.status === 'failed',
    );
    batch.status = unresolved ? 'partial' : 'committed';
    return json({ deduplicated: false, batch: serializeBatch(batch), results });
  })();
}

export const materialRoutes: Route[] = [
  def('POST', '/api/projects/:pid/materials/uploads', async (ctx) => {
    requireProject(ctx);
    const b = bodyObj(ctx);
    if (typeof b.filename !== 'string' || !b.filename.trim() || b.filename.length > 255) return badRequest('文件名无效');
    if (typeof b.size !== 'number' || !Number.isSafeInteger(b.size) || b.size <= 0) return badRequest('文件大小无效');
    if (b.size > MATERIAL_MAX_BYTES) return err(413, 'file_too_large', '单个物料文件不能超过 1 GB（1024 MB）');
    const sessions = uploadSessions(ctx.db);
    let inProgress = 0;
    let completed = 0;
    for (const s of sessions.values()) {
      if (s.received < s.size) inProgress += 1;
      else completed += 1;
    }
    if (inProgress >= 3) return err(429, 'upload_limit', '同时上传的文件过多，请完成或取消其他上传后重试');
    if (completed >= MAX_STAGED_BATCH_UPLOADS) return err(429, 'upload_limit', `单批最多暂存 ${MAX_STAGED_BATCH_UPLOADS} 个待确认文件`);
    const uploadId = uid();
    sessions.set(uploadId, { projectId: ctx.params.pid, userId: currentUser(ctx.db).id, filename: b.filename, mime: typeof b.mime === 'string' ? b.mime : 'application/octet-stream', size: b.size, received: 0, chunks: [], touchedAt: Date.now() });
    return json({ uploadId, chunkSize: CHUNK_SIZE }, 201);
  }),
  def('PUT', '/api/projects/:pid/materials/uploads/:uploadId', async (ctx) => {
    requireProject(ctx);
    const session = ownUpload(ctx, ctx.params.uploadId);
    const fd = form(ctx);
    const file = fd.get('file');
    if (Number(fd.get('offset')) !== session.received) return err(409, 'upload_offset', '文件分片顺序不正确，请重新上传');
    const expected = Math.min(CHUNK_SIZE, session.size - session.received);
    if (!(file instanceof Blob) || expected === 0 || file.size !== expected) return badRequest('文件分片大小不正确');
    session.chunks.push(file);
    session.received += file.size;
    session.touchedAt = Date.now();
    return json({ received: session.received });
  }),
  def('DELETE', '/api/projects/:pid/materials/uploads/:uploadId', async (ctx) => {
    requireProject(ctx);
    ownUpload(ctx, ctx.params.uploadId);
    uploadSessions(ctx.db).delete(ctx.params.uploadId);
    return json({ ok: true });
  }),

  // ---------- 统一批量上传预览与提交（M1，须先于 /materials/:rid 注册） ----------
  def('POST', '/api/projects/:pid/materials/batches/preview', async (ctx) => {
    const { db, params } = ctx;
    requireProject(ctx);
    const b = bodyObj(ctx);
    const files = Array.isArray(b.files) ? (b.files as Array<Record<string, unknown>>) : [];
    if (files.length === 0) return badRequest('请至少提供一个已完成上传的暂存文件');
    if (files.length > MAX_STAGED_BATCH_UPLOADS) return badRequest(`单批最多预览 ${MAX_STAGED_BATCH_UPLOADS} 个文件`);

    const projTypes = db.resourceTypes.filter((t) => t.projectId === params.pid);
    const defaultTypeId =
      typeof b.defaultTypeId === 'string' && projTypes.some((t) => t.id === b.defaultTypeId)
        ? b.defaultTypeId
        : (projTypes[0]?.id ?? null);
    const projResources = db.resources.filter((r) => r.projectId === params.pid);

    const items: DemoBatchItem[] = [];
    for (let i = 0; i < files.length; i++) {
      const f = files[i];
      const uploadId = typeof f.uploadId === 'string' ? f.uploadId : '';
      const session = ownUpload(ctx, uploadId);
      if (session.received !== session.size) return badRequest('文件尚未上传完整');
      const fullBlob = new Blob(session.chunks, { type: session.mime });
      const sha256 = await sha256Blob(fullBlob);
      const isImg = session.mime.startsWith('image/');
      const extKey = typeof f.externalSourceKey === 'string' ? f.externalSourceKey.trim() : '';
      const specGroup = typeof f.specGroup === 'string' ? f.specGroup.trim() : '';
      const specTag = typeof f.specTag === 'string' ? f.specTag.trim() : '';
      const rowTypeId = typeof f.typeId === 'string' && projTypes.some((t) => t.id === f.typeId) ? f.typeId : defaultTypeId;
      const suggestedName =
        typeof f.name === 'string' && f.name.trim()
          ? f.name.trim()
          : (session.filename.replace(/\.[^.]+$/, '').trim() || session.filename);

      let classification: MaterialBatchClassification = 'create';
      let duplicateOfResourceId: string | null = null;
      let duplicateOfVersion: number | null = null;
      let matchedResourceId: string | null = null;
      let expectedCurrentVersion: number | null = null;
      let candidates: MaterialBatchCandidate[] = [];

      const toCand = (r: DbResource, score: number): MaterialBatchCandidate => {
        const latest = latestVersionOf(db, r.id);
        return {
          resourceId: r.id,
          name: r.name,
          typeId: r.typeId,
          latestVersion: latest?.version ?? 0,
          hasPreview: Boolean(latest?.hasPreview),
          width: latest?.width ?? null,
          height: latest?.height ?? null,
          specGroup: r.specGroup ?? '',
          specTag: r.specTag ?? '',
          score,
        };
      };

      const dupRes = projResources.find((r) => {
        const lv = latestVersionOf(db, r.id);
        return Boolean(lv?.sha256 && lv.sha256 === sha256);
      });
      if (dupRes) {
        const lv = latestVersionOf(db, dupRes.id);
        classification = 'skip_duplicate';
        duplicateOfResourceId = dupRes.id;
        duplicateOfVersion = lv?.version ?? 0;
        matchedResourceId = dupRes.id;
        expectedCurrentVersion = lv?.version ?? 0;
        candidates = [toCand(dupRes, 100)];
      } else if (typeof f.resourceId === 'string') {
        const hit = projResources.find((r) => r.id === f.resourceId);
        if (hit) {
          const lv = latestVersionOf(db, hit.id);
          classification = 'append_version';
          matchedResourceId = hit.id;
          expectedCurrentVersion = lv?.version ?? 0;
          candidates = [toCand(hit, 100)];
        }
      } else if (extKey) {
        const hits = projResources.filter((r) => r.externalSourceKey && r.externalSourceKey === extKey);
        if (hits.length === 1) {
          const lv = latestVersionOf(db, hits[0].id);
          classification = 'append_version';
          matchedResourceId = hits[0].id;
          expectedCurrentVersion = lv?.version ?? 0;
          candidates = [toCand(hits[0], 95)];
        } else if (hits.length > 1) {
          classification = 'ambiguous';
          candidates = hits.map((h) => toCand(h, 90));
        }
      }

      if (classification === 'create' && candidates.length === 0) {
        const stem = normalizeMaterialStem(session.filename);
        const nameHits = projResources.filter((r) => {
          const rStem = normalizeMaterialStem(r.name);
          return Boolean(stem && rStem && stem === rStem);
        });
        if (nameHits.length === 1) {
          const lv = latestVersionOf(db, nameHits[0].id);
          classification = 'append_version';
          matchedResourceId = nameHits[0].id;
          expectedCurrentVersion = lv?.version ?? 0;
          candidates = [toCand(nameHits[0], 85)];
        } else if (nameHits.length >= 2) {
          const explicitTypeHits = typeof f.typeId === 'string' ? nameHits.filter((h) => h.typeId === f.typeId) : [];
          if (typeof f.typeId === 'string' && explicitTypeHits.length === 1) {
            const lv = latestVersionOf(db, explicitTypeHits[0].id);
            classification = 'append_version';
            matchedResourceId = explicitTypeHits[0].id;
            expectedCurrentVersion = lv?.version ?? 0;
            candidates = nameHits.map((h) => toCand(h, h.id === explicitTypeHits[0].id ? 90 : 75));
          } else {
            classification = 'ambiguous';
            candidates = nameHits.map((h) => toCand(h, 75));
          }
        }
      }

      items.push({
        rowId: `row-${i + 1}-${uid().slice(-4)}`,
        uploadId,
        filename: session.filename,
        mime: session.mime,
        size: session.size,
        sha256,
        width: null,
        height: null,
        hasTempPreview: isImg,
        previewBlob: isImg ? fullBlob : null,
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

    const batch: DemoMaterialBatch = {
      id: `mb-${uid()}`,
      projectId: params.pid,
      createdBy: currentUser(db).id,
      source: 'web_batch',
      status: 'previewing',
      defaultNote: typeof b.defaultNote === 'string' ? b.defaultNote.trim() : '',
      defaultTypeId,
      committedOpIds: [],
      items,
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
      createdAt: nowIso(),
    };
    batchStore(db).set(batch.id, batch);
    return json({ batch: serializeBatch(batch) }, 201);
  }),

  def('GET', '/api/projects/:pid/materials/batches/:batchId', async (ctx) => {
    requireProject(ctx);
    const batch = batchStore(ctx.db).get(ctx.params.batchId);
    if (!batch || batch.projectId !== ctx.params.pid) return notFound('批处理会话不存在');
    return json({ batch: serializeBatch(batch) });
  }),

  def('GET', '/api/projects/:pid/materials/batches/:batchId/rows/:rowId/preview', async (ctx) => {
    requireProject(ctx);
    const batch = batchStore(ctx.db).get(ctx.params.batchId);
    if (!batch || batch.projectId !== ctx.params.pid) return notFound('批处理会话不存在');
    const item = batch.items.find((it) => it.rowId === ctx.params.rowId);
    if (!item || !item.previewBlob) return notFound('该暂存稿件没有缩略预览');
    return new Response(item.previewBlob, { status: 200, headers: { 'Content-Type': item.mime } });
  }),

  def('POST', '/api/projects/:pid/materials/batches/:batchId/commit', async (ctx) => {
    requireProject(ctx);
    const batch = batchStore(ctx.db).get(ctx.params.batchId);
    if (!batch || batch.projectId !== ctx.params.pid) return notFound('批处理会话不存在');
    return commitDemoBatch(ctx, batch, false);
  }),

  def('POST', '/api/projects/:pid/materials/batches/:batchId/retry', async (ctx) => {
    requireProject(ctx);
    const batch = batchStore(ctx.db).get(ctx.params.batchId);
    if (!batch || batch.projectId !== ctx.params.pid) return notFound('批处理会话不存在');
    return commitDemoBatch(ctx, batch, true);
  }),

  def('DELETE', '/api/projects/:pid/materials/batches/:batchId', async (ctx) => {
    requireProject(ctx);
    const batch = batchStore(ctx.db).get(ctx.params.batchId);
    if (!batch || batch.projectId !== ctx.params.pid) return notFound('批处理会话不存在');
    const sessions = uploadSessions(ctx.db);
    for (const it of batch.items) {
      if (it.status !== 'committed') {
        sessions.delete(it.uploadId);
        if (it.status === 'pending' || it.status === 'version_conflict' || it.status === 'failed') {
          it.status = 'skipped';
        }
      }
    }
    batch.status = 'cancelled';
    return json({ ok: true, batch: serializeBatch(batch) });
  }),

  // ---------- 类型（须先于 /materials/:rid 注册） ----------
  def('GET', '/api/projects/:pid/materials/types', async (ctx) => {
    const { db, params } = ctx;
    requireProject(ctx);
    const types = db.resourceTypes
      .filter((t) => t.projectId === params.pid)
      .sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());
    return json({ types: types.map((t) => ({ id: t.id, name: t.name, parentId: t.parentId ?? null, visibility: t.visibility })) });
  }),

  def('POST', '/api/projects/:pid/materials/types', async (ctx) => {
    const { db, params } = ctx;
    requireProject(ctx);
    const b = bodyObj(ctx);
    if (!b.name || !String(b.name).trim()) return badRequest('分类名称必填');
    const parentId = b.parentId === undefined || b.parentId === null ? null : String(b.parentId);
    const parent = parentId ? db.resourceTypes.find((x) => x.id === parentId && x.projectId === params.pid) : null;
    if (parentId && !parent) return badRequest('上级分类不存在');
    if (parent?.parentId) return badRequest('分类最多支持两层');
    const t = { id: uid(), projectId: params.pid, name: String(b.name).trim(), parentId, visibility: parseVis(b.visibility), createdAt: nowIso() };
    db.resourceTypes.push(t);
    return json({ type: { id: t.id, name: t.name, parentId: t.parentId, visibility: t.visibility } }, 201);
  }),

  def('PATCH', '/api/projects/:pid/materials/types/:typeId', async (ctx) => {
    const { db, params } = ctx;
    requireProject(ctx);
    const t = db.resourceTypes.find((x) => x.id === params.typeId && x.projectId === params.pid);
    if (!t) return notFound('资料分类不存在');
    const b = bodyObj(ctx);
    if (b.name !== undefined) {
      const name = String(b.name).trim();
      if (!name) return badRequest('分类名称必填');
      t.name = name;
    }
    if (b.parentId !== undefined) {
      const oldParentId = t.parentId ?? null;
      const parentId = b.parentId === null ? null : String(b.parentId);
      const parent = parentId ? db.resourceTypes.find((x) => x.id === parentId && x.projectId === params.pid) : null;
      if (parentId && !parent) return badRequest('上级分类不存在');
      if (parent?.parentId) return badRequest('分类最多支持两层');
      if (parent?.id === t.id) return badRequest('不能将分类设为自己的上级');
      if (oldParentId !== parentId && db.resourceTypes.some((x) => x.parentId === t.id)) return badRequest('含有子分类的一级分类不能调整为二级');
      t.parentId = parentId;
    }
    if (b.visibility !== undefined) t.visibility = parseVis(b.visibility);
    return json({ type: { id: t.id, name: t.name, parentId: t.parentId ?? null, visibility: t.visibility } });
  }),

  def('DELETE', '/api/projects/:pid/materials/types/:typeId', async (ctx) => {
    const { db, params } = ctx;
    requireProject(ctx);
    const t = db.resourceTypes.find((x) => x.id === params.typeId && x.projectId === params.pid);
    if (!t) return notFound('资料分类不存在');
    if (db.resources.some((r) => r.typeId === t.id)) return badRequest('分类下仍有资料，无法删除');
    if (db.resourceTypes.some((x) => x.parentId === t.id)) return badRequest('分类下仍有子分类，无法删除');
    db.resourceTypes.splice(db.resourceTypes.indexOf(t), 1);
    return json({ ok: true });
  }),

  // ---------- 资源 ----------
  def('GET', '/api/projects/:pid/materials', async (ctx) => {
    const { db, params, query } = ctx;
    requireProject(ctx);
    const typeId = query.get('typeId');
    const includeChildren = query.get('includeChildren') === 'true';
    const matchingTypeIds = includeChildren
      ? db.resourceTypes.filter((t) => t.id === typeId || t.parentId === typeId).map((t) => t.id)
      : null;
    const resources = db.resources
      .filter((r) => r.projectId === params.pid)
      .filter((r) => !typeId || (includeChildren ? matchingTypeIds?.includes(r.typeId) : r.typeId === typeId))
      .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
    return json({ resources: resources.map((r) => resourceJson(db, r)) });
  }),

  def('POST', '/api/projects/:pid/materials', async (ctx) => {
    const { db, params } = ctx;
    requireProject(ctx);
    const isForm = ctx.body instanceof FormData;
    const fields = isForm ? Object.fromEntries([...form(ctx).entries()].map(([k, v]) => [k, typeof v === 'string' ? v : ''])) : bodyObj(ctx);
    const name = String(fields.name ?? '').trim();
    if (!name) return badRequest('资料名称必填');
    const typeId = String(fields.typeId ?? '');
    if (!db.resourceTypes.some((t) => t.id === typeId && t.projectId === params.pid)) return badRequest('资料分类不存在');
    const resource: DbResource = {
      id: uid(),
      projectId: params.pid,
      typeId,
      name,
      description: String(fields.description ?? ''),
      specGroup: typeof fields.specGroup === 'string' ? fields.specGroup.trim() : '',
      specTag: typeof fields.specTag === 'string' ? fields.specTag.trim() : '',
      externalSourceKey: typeof fields.externalSourceKey === 'string' ? fields.externalSourceKey.trim() : '',
      visibility: isForm ? { ...VIS_EMPTY } : parseVis(fields.visibility),
      createdAt: nowIso(),
    };
    const file = receivedFile(ctx, fields);
    if (file instanceof File && file.size > 0) {
      const sha256 = await sha256Blob(file);
      const fileId = await storeUpload(db, file);
      db.versions.push({
        id: uid(),
        resourceId: resource.id,
        version: 1,
        note: String(fields.note ?? ''),
        fileId,
        hasPreview: previewable(file.type || '', file.name),
        sha256,
        source: 'web',
        createdBy: currentUser(db).id,
        createdAt: nowIso(),
      });
    }
    db.resources.push(resource);
    return json({ resource: resourceJson(db, resource) }, 201);
  }),

  def('GET', '/api/projects/:pid/materials/:rid', async (ctx) => {
    const { db } = ctx;
    requireProject(ctx);
    return json({ resource: resourceJson(db, findResource(ctx)) });
  }),

  def('PATCH', '/api/projects/:pid/materials/:rid', async (ctx) => {
    const { db, params } = ctx;
    requireProject(ctx);
    const resource = findResource(ctx);
    const b = bodyObj(ctx);
    if (b.name !== undefined) resource.name = String(b.name).trim();
    if (b.description !== undefined) resource.description = String(b.description);
    if (b.specGroup !== undefined) resource.specGroup = String(b.specGroup).trim();
    if (b.specTag !== undefined) resource.specTag = String(b.specTag).trim();
    if (b.externalSourceKey !== undefined) resource.externalSourceKey = String(b.externalSourceKey).trim();
    if (b.typeId !== undefined) {
      if (!db.resourceTypes.some((t) => t.id === b.typeId && t.projectId === params.pid)) return badRequest('资料分类不存在');
      resource.typeId = String(b.typeId);
    }
    if (b.visibility !== undefined) resource.visibility = parseVis(b.visibility);
    return json({ resource: resourceJson(db, resource) });
  }),

  def('DELETE', '/api/projects/:pid/materials/:rid', async (ctx) => {
    const { db } = ctx;
    requireProject(ctx);
    const resource = findResource(ctx);
    const active = (db.materialDeliveries ?? []).find(
      (d) => d.projectId === resource.projectId && d.resourceId === resource.id && d.status !== 'cancelled',
    );
    if (active) {
      return err(409, 'referenced_by_delivery', `该资料已被送印/交付批次（锁定 v${active.lockedVersion}）引用，无法删除；请先取消关联交付批次`);
    }
    const fileIds = db.versions.filter((v) => v.resourceId === resource.id).map((v) => v.fileId);
    await deleteDemoFiles(db, fileIds);
    db.versions = db.versions.filter((v) => v.resourceId !== resource.id);
    db.resources.splice(db.resources.indexOf(resource), 1);
    return json({ ok: true });
  }),

  // ---------- 版本 ----------
  def('GET', '/api/projects/:pid/materials/:rid/versions', async (ctx) => {
    const { db } = ctx;
    requireProject(ctx);
    const resource = findResource(ctx);
    const versions = db.versions
      .filter((v) => v.resourceId === resource.id)
      .sort((a, b) => b.version - a.version);
    return json({ versions: versions.map((v) => versionJson(db, v)) });
  }),

  def('DELETE', '/api/projects/:pid/materials/:rid/versions/:v', async (ctx) => {
    const { db } = ctx;
    requireProject(ctx);
    const resource = findResource(ctx);
    const verNum = Number(ctx.params.v);
    const version = findVersion(db, resource.id, verNum);
    const active = (db.materialDeliveries ?? []).find(
      (d) => d.projectId === resource.projectId && d.resourceId === resource.id && d.lockedVersion === verNum && d.status !== 'cancelled',
    );
    if (active) {
      return err(409, 'referenced_by_delivery', `版本 v${verNum} 已被未取消的送印/交付批次引用，无法删除；请先取消或改版关联交付批次`);
    }
    await deleteDemoFiles(db, [version.fileId]);
    db.versions.splice(db.versions.indexOf(version), 1);
    return json({ ok: true });
  }),

  def('POST', '/api/projects/:pid/materials/:rid/versions', async (ctx) => {
    const { db } = ctx;
    requireProject(ctx);
    const resource = findResource(ctx);
    const fields = ctx.body instanceof FormData ? Object.fromEntries(form(ctx).entries()) : bodyObj(ctx);
    const file = receivedFile(ctx, fields);
    if (!(file instanceof File) || file.size === 0) return badRequest('缺少文件');
    const sha256 = await sha256Blob(file);
    const fileId = await storeUpload(db, file);
    const version: DbResourceVersion = {
      id: uid(),
      resourceId: resource.id,
      version: (latestVersionOf(db, resource.id)?.version ?? 0) + 1,
      note: String(fields.note ?? ''),
      fileId,
      hasPreview: previewable(file.type || '', file.name),
      sha256,
      source: 'web',
      createdBy: currentUser(db).id,
      createdAt: nowIso(),
    };
    db.versions.push(version);
    return json({ version: versionJson(db, version) }, 201);
  }),

  def('GET', '/api/projects/:pid/materials/:rid/versions/:v/download', async (ctx) => {
    requireProject(ctx);
    const resource = findResource(ctx);
    const version = findVersion(ctx.db, resource.id, Number(ctx.params.v));
    const f = getFileOr404(ctx.db, version.fileId);
    return fileResponse(f, ctx.origFetch, { download: true });
  }),

  def('GET', '/api/projects/:pid/materials/:rid/versions/:v/preview', async (ctx) => {
    requireProject(ctx);
    const resource = findResource(ctx);
    const version = findVersion(ctx.db, resource.id, Number(ctx.params.v));
    return previewOf(ctx, version);
  }),

  def('GET', '/api/projects/:pid/materials/:rid/preview', async (ctx) => {
    requireProject(ctx);
    const resource = findResource(ctx);
    const latest = latestVersionOf(ctx.db, resource.id);
    if (!latest) return notFound('资料尚无版本');
    return previewOf(ctx, latest);
  }),
];
