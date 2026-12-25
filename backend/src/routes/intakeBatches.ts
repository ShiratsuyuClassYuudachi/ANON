import fs from 'node:fs/promises';
import path from 'node:path';
import { Router, type Request } from 'express';
import { Types } from 'mongoose';
import { authRequired, rejectApiKey } from '../middleware/auth';
import { loadMembership } from '../middleware/projectAccess';
import { fixFilename, upload } from '../middleware/upload';
import { File } from '../models/File';
import { IntakeBatch, type IIntakeBatch, type IIntakeBatchItem, type IntakeBatchDoc } from '../models/IntakeBatch';
import { ACTIVE_MEMBERSHIP_FILTER, Membership } from '../models/Membership';
import { Project, type ProjectStatus } from '../models/Project';
import { Resource } from '../models/Resource';
import { ResourceType } from '../models/ResourceType';
import { ResourceVersion } from '../models/ResourceVersion';
import { StageDeliverable } from '../models/StageDeliverable';
import { StageSignup } from '../models/StageSignup';
import { Todo } from '../models/Todo';
import { Transaction, type PersonRef, type TransactionAllocation } from '../models/Transaction';
import { logActivity } from '../services/activity';
import { computeFileSha256 } from '../services/chunkUploads';
import { createFinanceEntry, parseFinanceAmount } from '../services/financeEntries';
import { saveFinanceFiles } from '../services/financeFiles';
import { canSeeMaterialCategory, canSeeMaterialResource, indexMaterialCategories } from '../services/materialVisibility';
import { loadProjectPeople } from '../services/projectPeople';
import { generatePreview } from '../services/preview';
import {
  claimBatchItemAtomically,
  finalizeBatchItemAtomically,
} from '../services/qqIntakeBatch';
import { addDeliverableCandidateVersion, DuplicateDeliverableFileError, resolveDeliverableAccess } from '../services/stageDeliverables';
import { deleteStored, persistUploads, storeFile } from '../services/storage';
import { createTodo } from '../services/todos';
import type { Viewer } from '../services/visibility';
import { ah } from '../utils/async';
import { AppError } from '../utils/errors';

const ACTIVE_PROJECT_STATUSES: readonly ProjectStatus[] = ['preparing', 'active', 'settling'];
const BITMAP_MIMES: Record<string, true> = { 'image/png': true, 'image/jpeg': true, 'image/webp': true, 'image/gif': true };

interface RosterEntry {
  kind: 'user' | 'external';
  id: string;
  name: string;
}

export const intakeBatchesRouter = Router({ mergeParams: true });
intakeBatchesRouter.use(authRequired, rejectApiKey, loadMembership);

function viewerOf(req: Request): Viewer {
  return {
    userId: req.userId!,
    roleName: req.membership?.roleName ?? null,
    isSuperAdmin: req.user?.isSuperAdmin ?? false,
  };
}

function canCreateTodo(req: Request): boolean {
  const p = req.myPermissions!;
  return Boolean(req.user?.isSuperAdmin) || p.has('project:manage') || p.has('todo:manage') || p.has('todo:create');
}

function canManageFinance(req: Request): boolean {
  const p = req.myPermissions!;
  return Boolean(req.user?.isSuperAdmin) || p.has('project:manage') || p.has('finance:manage');
}

function canAddFinance(req: Request): boolean {
  return canManageFinance(req) || req.myPermissions!.has('finance:add');
}

function canManageMaterials(req: Request): boolean {
  const p = req.myPermissions!;
  return Boolean(req.user?.isSuperAdmin) || p.has('project:manage') || p.has('materials:manage');
}

function isValidRosterEntry(v: unknown): v is RosterEntry {
  if (!v || typeof v !== 'object') return false;
  const o = v as Record<string, unknown>;
  return (
    (o.kind === 'user' || o.kind === 'external') &&
    typeof o.id === 'string' &&
    Types.ObjectId.isValid(o.id) &&
    typeof o.name === 'string'
  );
}

function parseIsoDate(v: unknown): Date | undefined {
  if (typeof v !== 'string' || !v.trim()) return undefined;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? undefined : d;
}

async function buildRoster(projectId: Types.ObjectId): Promise<RosterEntry[]> {
  const people = await loadProjectPeople(projectId);
  const out: RosterEntry[] = [];
  for (const [uid, name] of people.entries()) {
    out.push({ kind: 'user', id: uid, name });
  }
  for (const ext of people.externals.values()) {
    if (!ext.archivedAt && !ext.linkedUserId) {
      out.push({ kind: 'external', id: String(ext._id), name: ext.name });
    }
  }
  return out;
}

function matchByName(hint: string, roster: RosterEntry[]): RosterEntry | null {
  const target = hint.trim();
  if (!target) return null;
  const hits = roster.filter((r) => r.name === target);
  return hits.length === 1 ? hits[0] : null;
}

function plainItem(x: IIntakeBatchItem): IIntakeBatchItem {
  const maybe = x as unknown as { toObject?: () => IIntakeBatchItem };
  const raw = typeof maybe.toObject === 'function' ? maybe.toObject() : x;
  return { ...raw };
}

function serializeBatch(b: (IIntakeBatch & { _id: Types.ObjectId }) | IntakeBatchDoc, projectName: string) {
  return {
    id: String(b._id),
    batchNo: b.batchNo,
    projectId: b.projectId ? String(b.projectId) : null,
    projectName,
    sourceExportFileId: b.sourceExportFileId ? String(b.sourceExportFileId) : null,
    status: b.status,
    truncated: Boolean(b.truncated),
    truncateReason: b.truncateReason ?? '',
    rev: b.rev ?? 1,
    sourceMessages: (b.sourceMessages ?? []).map((m) => ({
      index: m.index,
      author: m.author,
      authorReliable: Boolean(m.authorReliable),
      timestamp: m.timestamp ?? null,
      text: m.text,
      attachmentMetas: m.attachmentMetas ?? [],
    })),
    items: (b.items ?? []).map((it) => ({
      seq: it.seq,
      kind: it.kind,
      sourceIndices: it.sourceIndices ?? [],
      excerpt: it.excerpt ?? '',
      uncertainties: it.uncertainties ?? [],
      draftPayload: it.draftPayload ?? {},
      confirmVersion: it.confirmVersion ?? 1,
      status: it.status,
      targetRef: it.targetRef ?? null,
      lastError: it.lastError ?? null,
    })),
    expiresAt: b.expiresAt,
    createdAt: b.createdAt,
    updatedAt: b.updatedAt,
  };
}

/** 严格所有权与活动归属校验：仅发起人本人可见可操作，错活动或他人草稿统一 403 */
async function loadOwnedBatch(req: Request): Promise<IntakeBatchDoc> {
  const { batchId } = req.params;
  if (!Types.ObjectId.isValid(batchId)) throw new AppError(404, 'not_found', '整理批次不存在');
  const batch = await IntakeBatch.findById(batchId);
  if (!batch) throw new AppError(404, 'not_found', '整理批次不存在');
  if (String(batch.ownerUserId) !== req.userId) {
    throw new AppError(403, 'forbidden', '仅发起人本人可查看或操作该整理草稿');
  }
  if (!batch.projectId || String(batch.projectId) !== String(req.project!._id)) {
    throw new AppError(403, 'forbidden', '该整理草稿不属于当前活动');
  }
  return batch;
}

async function buildWorkbenchContext(req: Request) {
  const project = req.project!;
  const viewer = viewerOf(req);
  const roster = await buildRoster(project._id);

  // 可切换的其他活跃活动
  const memberships = await Membership.find({ ...ACTIVE_MEMBERSHIP_FILTER, userId: req.userId }).lean();
  const eligibleProjects = memberships.length
    ? await Project.find({
        _id: { $in: memberships.map((m) => m.projectId) },
        status: { $in: ACTIVE_PROJECT_STATUSES },
      })
        .select('_id name')
        .sort({ name: 1 })
        .lean()
    : [];

  // 可追加进度的未完成待办
  const openTodos = await Todo.find({ projectId: project._id, status: 'open' })
    .select('_id title dueAt assigneeIds externalAssigneeIds')
    .sort({ updatedAt: -1 })
    .limit(50)
    .lean();

  // 按实时权限裁剪可选账目（仅允许挂凭证的账目）
  let transactions: { id: string; type: string; amountCents: number; note: string; createdAt: Date }[] = [];
  if (canAddFinance(req)) {
    const txFilter: Record<string, unknown> = { projectId: project._id };
    if (!canManageFinance(req)) txFilter.createdBy = new Types.ObjectId(req.userId!);
    const txDocs = await Transaction.find(txFilter)
      .select('_id type amountCents note createdAt')
      .sort({ createdAt: -1 })
      .limit(50)
      .lean();
    transactions = txDocs.map((t) => ({
      id: String(t._id),
      type: t.type,
      amountCents: t.amountCents,
      note: t.note,
      createdAt: (t as unknown as { createdAt: Date }).createdAt,
    }));
  }

  // 按实时权限 + 可见范围裁剪可选物料分类与资料（绝不暴露不可见资料）
  let materialTypes: { id: string; name: string }[] = [];
  let resources: { id: string; typeId: string; name: string; latestVersion: number }[] = [];
  if (canManageMaterials(req)) {
    const types = await ResourceType.find({ projectId: project._id }).sort({ createdAt: 1 });
    const typeMap = indexMaterialCategories(types);
    materialTypes = types
      .filter((t) => canSeeMaterialCategory(viewer, t, typeMap))
      .map((t) => ({ id: String(t._id), name: t.name }));

    const allRes = await Resource.find({ projectId: project._id }).sort({ createdAt: -1 }).limit(100);
    const visibleRes = allRes.filter((r) =>
      canSeeMaterialResource(viewer, r.visibility, typeMap.get(String(r.typeId)) ?? null, typeMap),
    );
    const versions = visibleRes.length
      ? await ResourceVersion.find({ resourceId: { $in: visibleRes.map((r) => r._id) } }).sort({ version: -1 }).lean()
      : [];
    const latestVerMap = new Map<string, number>();
    for (const v of versions) {
      const k = String(v.resourceId);
      if (!latestVerMap.has(k)) latestVerMap.set(k, v.version);
    }
    resources = visibleRes.map((r) => ({
      id: String(r._id),
      typeId: String(r.typeId),
      name: r.name,
      latestVersion: latestVerMap.get(String(r._id)) ?? 0,
    }));
  }

  // 按实时权限裁剪可选舞台正式件交付项
  const stageDeliverables: {
    id: string;
    signupId: string;
    signupTitle: string;
    itemId: string;
    itemCode: string;
    itemTitle: string;
    kind: string;
    label: string;
    status: string;
    adoptedVersion: number | null;
  }[] = [];
  const delivs = await StageDeliverable.find({
    projectId: project._id,
    status: { $nin: ['closed', 'waived'] },
  })
    .sort({ updatedAt: -1 })
    .limit(50)
    .lean();
  if (delivs.length > 0) {
    const signupIds = [...new Set(delivs.map((d) => String(d.signupId)))];
    const signups = await StageSignup.find({ _id: { $in: signupIds }, projectId: project._id }).lean();
    const signupMap = new Map(signups.map((s) => [String(s._id), s]));
    const accessCache = new Map<string, boolean>();
    for (const d of delivs) {
      const sid = String(d.signupId);
      const s = signupMap.get(sid);
      if (!s) continue;
      let allowed = accessCache.get(sid);
      if (allowed === undefined) {
        const access = await resolveDeliverableAccess(req, s as never);
        allowed = access.canManage;
        accessCache.set(sid, allowed);
      }
      if (!allowed) continue;
      const item = (s.items ?? []).find((x) => String(x._id) === String(d.signupItemId));
      stageDeliverables.push({
        id: String(d._id),
        signupId: sid,
        signupTitle: s.name,
        itemId: String(d.signupItemId),
        itemCode: item?.code ?? '',
        itemTitle: item?.name ?? '未命名节目',
        kind: d.kind,
        label: d.title,
        status: d.status,
        adoptedVersion: d.adoptedVersion ?? null,
      });
    }
  }

  return {
    myPermissions: [...req.myPermissions!],
    canCreateTodo: canCreateTodo(req),
    canAddFinance: canAddFinance(req),
    canManageFinance: canManageFinance(req),
    canManageMaterials: canManageMaterials(req),
    people: roster,
    eligibleProjects: eligibleProjects.map((p) => ({ id: String(p._id), name: p.name })),
    openTodos: openTodos.map((t) => ({ id: String(t._id), title: t.title, dueAt: t.dueAt ?? null })),
    transactions,
    materialTypes,
    resources,
    stageDeliverables,
  };
}

// 1. 列出本人在当前活动的整理草稿批次
intakeBatchesRouter.get(
  '/',
  ah(async (req, res) => {
    const batches = await IntakeBatch.find({
      ownerUserId: req.userId,
      projectId: req.project!._id,
    })
      .sort({ updatedAt: -1 })
      .limit(30)
      .lean();
    let pendingItemCount = 0;
    const list = batches.map((b) => {
      const pending = (b.items ?? []).filter((x) => x.status === 'pending' || x.status === 'failed').length;
      const confirmed = (b.items ?? []).filter((x) => x.status === 'confirmed').length;
      if (b.status === 'ready') pendingItemCount += pending;
      return {
        id: String(b._id),
        batchNo: b.batchNo,
        status: b.status,
        totalItems: (b.items ?? []).length,
        pendingItems: pending,
        confirmedItems: confirmed,
        truncated: Boolean(b.truncated),
        createdAt: b.createdAt,
        updatedAt: b.updatedAt,
        expiresAt: b.expiresAt,
      };
    });
    res.json({ batches: list, pendingItemCount });
  }),
);

// 2. 获取单批次详情与权限裁剪后的工作台上下文
intakeBatchesRouter.get(
  '/:batchId',
  ah(async (req, res) => {
    const batch = await loadOwnedBatch(req);
    const context = await buildWorkbenchContext(req);
    res.json({
      batch: serializeBatch(batch, req.project!.name),
      context,
    });
  }),
);

// 3. 编辑单条待核对草稿（修改后 confirmVersion++ 立即作废旧 QQ 确认码）
intakeBatchesRouter.patch(
  '/:batchId/items/:seq',
  ah(async (req, res) => {
    const batch = await loadOwnedBatch(req);
    const seq = Number(req.params.seq);
    if (!Number.isInteger(seq) || seq < 1) throw new AppError(400, 'bad_request', '条目编号无效');
    const item = batch.items.find((x) => x.seq === seq);
    if (!item) throw new AppError(404, 'not_found', '候选项不存在');
    if (item.status === 'confirmed') throw new AppError(409, 'already_confirmed', '已确认生效的条目为只读，无法编辑');
    if (item.status === 'confirming') throw new AppError(409, 'in_progress', '条目正在提交中，请稍候');

    const roster = await buildRoster(req.project!._id);
    const rosterByKey = new Map(roster.map((r) => [`${r.kind}:${r.id}`, r]));
    const body = (req.body ?? {}) as Record<string, unknown>;
    const nextPayload: Record<string, unknown> = { ...(item.draftPayload ?? {}) };
    const nextUncertainties = new Set(item.uncertainties ?? []);

    if (item.kind === 'todo') {
      if (typeof body.title === 'string') nextPayload.title = body.title.trim().slice(0, 200);
      if (typeof body.note === 'string') nextPayload.note = body.note.trim().slice(0, 1000);
      if (body.dueAt !== undefined) {
        if (body.dueAt === null || body.dueAt === '') {
          nextPayload.dueAt = null;
        } else if (parseIsoDate(body.dueAt)) {
          nextPayload.dueAt = String(body.dueAt);
          nextUncertainties.delete('date_unanchored');
        } else {
          throw new AppError(400, 'bad_request', '截止时间格式无效');
        }
      }
      if (body.mode !== undefined) {
        if (body.mode !== 'create' && body.mode !== 'append_update') {
          throw new AppError(400, 'bad_request', '待办处理方式无效');
        }
        nextPayload.mode = body.mode;
      }
      if (body.targetTodoId !== undefined) {
        if (body.targetTodoId === null || body.targetTodoId === '') {
          nextPayload.targetTodoId = null;
        } else {
          const tid = String(body.targetTodoId);
          if (!Types.ObjectId.isValid(tid) || !(await Todo.exists({ _id: tid, projectId: req.project!._id }))) {
            throw new AppError(400, 'bad_request', '目标待办不存在');
          }
          nextPayload.targetTodoId = tid;
        }
      }
      if (Array.isArray(body.assignees)) {
        const resolved: RosterEntry[] = [];
        for (const a of body.assignees) {
          if (!a || typeof a !== 'object') throw new AppError(400, 'bad_request', '负责人格式无效');
          const o = a as { kind?: unknown; id?: unknown };
          const hit = rosterByKey.get(`${String(o.kind)}:${String(o.id)}`);
          if (!hit) throw new AppError(400, 'bad_request', '所选负责人不属于当前活动');
          if (!resolved.some((r) => r.kind === hit.kind && r.id === hit.id)) resolved.push(hit);
        }
        nextPayload.resolvedAssignees = resolved;
        if (resolved.length > 0) nextUncertainties.delete('assignee_ambiguous');
      }
    } else if (item.kind === 'finance') {
      if (body.type !== undefined) {
        if (body.type !== 'income' && body.type !== 'expense') throw new AppError(400, 'bad_request', '收支方向无效');
        nextPayload.type = body.type;
      }
      if (body.amount !== undefined) {
        parseFinanceAmount(body.amount);
        nextPayload.amount = String(body.amount).trim();
      }
      if (typeof body.note === 'string') nextPayload.note = body.note.trim().slice(0, 500);
      if (body.payer !== undefined) {
        if (body.payer === null) {
          nextPayload.resolvedPayer = null;
          nextUncertainties.add('payer_ambiguous');
        } else if (typeof body.payer === 'object') {
          const o = body.payer as { kind?: unknown; id?: unknown };
          const hit = rosterByKey.get(`${String(o.kind)}:${String(o.id)}`);
          if (!hit) throw new AppError(400, 'bad_request', '所选付款/收款人不属于当前活动');
          nextPayload.resolvedPayer = hit;
          nextPayload.payerHint = hit.name;
          nextUncertainties.delete('payer_ambiguous');
        } else {
          throw new AppError(400, 'bad_request', '付款/收款人格式无效');
        }
      }
      if (Array.isArray(body.splits)) {
        const resolvedSplits: RosterEntry[] = [];
        for (const s of body.splits) {
          if (!s || typeof s !== 'object') throw new AppError(400, 'bad_request', '分摊人格式无效');
          const o = s as { kind?: unknown; id?: unknown };
          const hit = rosterByKey.get(`${String(o.kind)}:${String(o.id)}`);
          if (!hit) throw new AppError(400, 'bad_request', '所选分摊人不属于当前活动');
          if (!resolvedSplits.some((r) => r.kind === hit.kind && r.id === hit.id)) resolvedSplits.push(hit);
        }
        nextPayload.resolvedSplits = resolvedSplits;
        nextUncertainties.delete('split_ambiguous');
      }
    } else if (item.kind === 'attachment_pending') {
      if (typeof body.filename === 'string' && body.filename.trim()) nextPayload.filename = body.filename.trim().slice(0, 200);
      if (typeof body.purposeHint === 'string') nextPayload.purposeHint = body.purposeHint.trim().slice(0, 200);
    }

    const nextItems = batch.items.map((x) =>
      x.seq === seq
        ? {
            ...plainItem(x),
            draftPayload: nextPayload,
            uncertainties: [...nextUncertainties],
            confirmVersion: (x.confirmVersion ?? 1) + 1,
            status: x.status === 'failed' ? ('pending' as const) : x.status,
            lastError: null,
          }
        : plainItem(x),
    );
    const updated = await IntakeBatch.findOneAndUpdate(
      { _id: batch._id, ownerUserId: req.userId, rev: batch.rev },
      { $set: { items: nextItems, rev: (batch.rev ?? 1) + 1 } },
      { returnDocument: 'after' },
    ).lean();
    if (!updated) throw new AppError(409, 'conflict', '批次状态已更新，请刷新后重试');
    res.json({ batch: serializeBatch(updated as IIntakeBatch & { _id: Types.ObjectId }, req.project!.name) });
  }),
);

// 4. 确认单条待办（新建或追加到已有待办进度）或账目（严格复核实时权限与版本）
intakeBatchesRouter.post(
  '/:batchId/items/:seq/confirm',
  ah(async (req, res) => {
    const batch = await loadOwnedBatch(req);
    const seq = Number(req.params.seq);
    if (!Number.isInteger(seq) || seq < 1) throw new AppError(400, 'bad_request', '条目编号无效');
    const item = batch.items.find((x) => x.seq === seq);
    if (!item) throw new AppError(404, 'not_found', '候选项不存在');
    if (item.status === 'confirmed') {
      res.json({ deduplicated: true, targetRef: item.targetRef, batch: serializeBatch(batch, req.project!.name) });
      return;
    }
    if (item.status === 'skipped') throw new AppError(409, 'item_skipped', '该项已跳过，无法直接确认');
    if (item.kind !== 'todo' && item.kind !== 'finance') {
      throw new AppError(400, 'bad_request', '该类型候选项请使用上传归属或跳过操作');
    }

    const body = (req.body ?? {}) as Record<string, unknown>;
    if (body.expectedConfirmVersion !== undefined && Number(body.expectedConfirmVersion) !== item.confirmVersion) {
      throw new AppError(409, 'stale_confirm_version', '该草稿内容已更新，请刷新核对后再确认');
    }

    const dp = (item.draftPayload ?? {}) as Record<string, unknown>;
    const ownerObjId = new Types.ObjectId(req.userId!);

    if (item.kind === 'todo') {
      const mode = body.mode === 'append_update' || dp.mode === 'append_update' ? 'append_update' : 'create';
      const targetTodoId =
        typeof body.targetTodoId === 'string' && body.targetTodoId
          ? body.targetTodoId
          : typeof dp.targetTodoId === 'string' && dp.targetTodoId
            ? dp.targetTodoId
            : null;

      if (mode === 'append_update') {
        if (!targetTodoId || !Types.ObjectId.isValid(targetTodoId)) {
          throw new AppError(400, 'bad_request', '请选择要追加进度的已有待办');
        }
        const targetTodo = await Todo.findOne({ _id: targetTodoId, projectId: req.project!._id });
        if (!targetTodo) throw new AppError(404, 'not_found', '目标待办不存在');
        if (targetTodo.status === 'done') throw new AppError(409, 'already_done', '目标待办已完成，无法追加进度');
        const people = await loadProjectPeople(req.project!._id);
        const isAssignee = people.todoUserIds(targetTodo).includes(req.userId!);
        const allowed =
          Boolean(req.user?.isSuperAdmin) ||
          req.myPermissions!.has('project:manage') ||
          req.myPermissions!.has('todo:manage') ||
          (isAssignee && req.myPermissions!.has('todo:complete'));
        if (!allowed) throw new AppError(403, 'forbidden', '没有权限为该待办追加进度');

        const claimed = await claimBatchItemAtomically(batch._id, ownerObjId, seq, item.confirmVersion);
        if (claimed.outcome === 'already_confirmed') {
          const fresh = await IntakeBatch.findById(batch._id).lean();
          res.json({ deduplicated: true, targetRef: claimed.targetRef, batch: serializeBatch(fresh as IIntakeBatch & { _id: Types.ObjectId }, req.project!.name) });
          return;
        }
        if (claimed.outcome !== 'claimed') throw new AppError(409, 'conflict', '该项状态已变化，请刷新后重试');

        try {
          const updateNote = String(body.updateNote ?? dp.note ?? dp.title ?? item.excerpt ?? '').trim().slice(0, 1000);
          targetTodo.updates.push({
            note: updateNote || `来自整理第 ${batch.batchNo} 批第 ${seq} 项`,
            attachments: [],
            createdBy: ownerObjId,
            createdAt: new Date(),
          });
          await targetTodo.save();
          logActivity({
            projectId: req.project!._id,
            actorId: ownerObjId,
            type: 'todo:update',
            message: `${req.user!.name}为待办「${targetTodo.title}」追加了整理进度`,
            sourceType: 'todo',
            sourceId: targetTodo._id,
          });
          const updated = await finalizeBatchItemAtomically(batch._id, ownerObjId, seq, {
            status: 'confirmed',
            targetRef: { kind: 'todo_update', id: String(targetTodo._id) },
            lastError: null,
          });
          res.json({
            deduplicated: false,
            targetRef: { kind: 'todo_update', id: String(targetTodo._id) },
            batch: serializeBatch(updated!, req.project!.name),
          });
          return;
        } catch (err) {
          const msg = err instanceof Error ? err.message : '追加待办进度失败';
          await finalizeBatchItemAtomically(batch._id, ownerObjId, seq, { status: 'failed', lastError: msg });
          throw err;
        }
      }

      // 新建待办：实时复核 todo:create / todo:manage / project:manage
      if (!canCreateTodo(req)) throw new AppError(403, 'forbidden', '没有创建待办权限');

      const claimed = await claimBatchItemAtomically(batch._id, ownerObjId, seq, item.confirmVersion);
      if (claimed.outcome === 'already_confirmed') {
        const fresh = await IntakeBatch.findById(batch._id).lean();
        res.json({ deduplicated: true, targetRef: claimed.targetRef, batch: serializeBatch(fresh as IIntakeBatch & { _id: Types.ObjectId }, req.project!.name) });
        return;
      }
      if (claimed.outcome !== 'claimed') throw new AppError(409, 'conflict', '该项状态已变化，请刷新后重试');

      try {
        const roster = await buildRoster(req.project!._id);
        const validUsers = new Set(roster.filter((r) => r.kind === 'user').map((r) => r.id));
        const validExts = new Set(roster.filter((r) => r.kind === 'external').map((r) => r.id));
        const rawAssignees = Array.isArray(dp.resolvedAssignees) ? dp.resolvedAssignees.filter(isValidRosterEntry) : [];
        const assigneeIds = rawAssignees.filter((a) => a.kind === 'user' && validUsers.has(a.id)).map((a) => a.id);
        const externalAssigneeIds = rawAssignees.filter((a) => a.kind === 'external' && validExts.has(a.id)).map((a) => a.id);

        const todo = await createTodo({
          projectId: req.project!._id,
          title: String(dp.title ?? item.excerpt ?? '').trim().slice(0, 200) || `整理待办 #${seq}`,
          note: String(dp.note ?? '').trim().slice(0, 1000),
          dueAt: parseIsoDate(dp.dueAt),
          nodeAt: parseIsoDate(dp.nodeAt),
          remindAt: parseIsoDate(dp.remindAt),
          assigneeIds,
          externalAssigneeIds,
          createdBy: ownerObjId,
          actorName: req.user!.name,
        });
        const updated = await finalizeBatchItemAtomically(batch._id, ownerObjId, seq, {
          status: 'confirmed',
          targetRef: { kind: 'todo', id: String(todo._id) },
          lastError: null,
        });
        res.status(201).json({
          deduplicated: false,
          targetRef: { kind: 'todo', id: String(todo._id) },
          batch: serializeBatch(updated!, req.project!.name),
        });
        return;
      } catch (err) {
        const msg = err instanceof Error ? err.message : '创建待办失败';
        await finalizeBatchItemAtomically(batch._id, ownerObjId, seq, { status: 'failed', lastError: msg });
        throw err;
      }
    }

    // 账目确认：实时复核财务权限（权限被收回立即 403）
    if (!canAddFinance(req)) throw new AppError(403, 'forbidden', '没有财务录入权限');

    const payer = isValidRosterEntry(dp.resolvedPayer) ? dp.resolvedPayer : null;
    if (!payer || item.uncertainties.includes('payer_ambiguous')) {
      throw new AppError(400, 'payer_required', '请先选定付款/收款人后再确认入账');
    }
    if (item.uncertainties.includes('split_ambiguous')) {
      throw new AppError(400, 'split_required', '请先核对分摊人员后再确认入账');
    }
    const fType = dp.type === 'income' ? 'income' : 'expense';
    const amountCents = parseFinanceAmount(dp.amount);
    const splits = Array.isArray(dp.resolvedSplits) ? dp.resolvedSplits.filter(isValidRosterEntry) : [];
    const allocation: TransactionAllocation | undefined =
      fType === 'expense'
        ? splits.length > 0
          ? { mode: 'equal', entries: splits.map((s) => ({ person: { kind: s.kind, id: new Types.ObjectId(s.id) } as PersonRef })) }
          : { mode: 'pool', entries: [] }
        : undefined;

    const claimed = await claimBatchItemAtomically(batch._id, ownerObjId, seq, item.confirmVersion);
    if (claimed.outcome === 'already_confirmed') {
      const fresh = await IntakeBatch.findById(batch._id).lean();
      res.json({ deduplicated: true, targetRef: claimed.targetRef, batch: serializeBatch(fresh as IIntakeBatch & { _id: Types.ObjectId }, req.project!.name) });
      return;
    }
    if (claimed.outcome !== 'claimed') throw new AppError(409, 'conflict', '该项状态已变化，请刷新后重试');

    try {
      const tx = await createFinanceEntry({
        projectId: req.project!._id,
        userId: req.userId!,
        userName: req.user!.name,
        type: fType,
        amountCents,
        note: String(dp.note ?? '').trim() || `整理第 ${batch.batchNo} 批第 ${seq} 项`,
        payer: { kind: payer.kind, id: new Types.ObjectId(payer.id) },
        allocation,
      });
      const updated = await finalizeBatchItemAtomically(batch._id, ownerObjId, seq, {
        status: 'confirmed',
        targetRef: { kind: 'transaction', id: String(tx._id) },
        lastError: null,
      });
      res.status(201).json({
        deduplicated: false,
        targetRef: { kind: 'transaction', id: String(tx._id) },
        batch: serializeBatch(updated!, req.project!.name),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : '入账失败';
      await finalizeBatchItemAtomically(batch._id, ownerObjId, seq, { status: 'failed', lastError: msg });
      throw err;
    }
  }),
);

// 5. 跳过单条待核对项（绝不级联删除已生效记录）
intakeBatchesRouter.post(
  '/:batchId/items/:seq/skip',
  ah(async (req, res) => {
    const batch = await loadOwnedBatch(req);
    const seq = Number(req.params.seq);
    const item = batch.items.find((x) => x.seq === seq);
    if (!item) throw new AppError(404, 'not_found', '候选项不存在');
    if (item.status === 'confirmed') throw new AppError(409, 'already_confirmed', '已确认条目不能跳过');

    const nextItems = batch.items.map((x) =>
      x.seq === seq ? { ...plainItem(x), status: 'skipped' as const } : plainItem(x),
    );
    const hasPending = nextItems.some((x) => x.status === 'pending' || x.status === 'confirming' || x.status === 'failed');
    const updated = await IntakeBatch.findOneAndUpdate(
      { _id: batch._id, ownerUserId: req.userId, rev: batch.rev },
      { $set: { items: nextItems, status: hasPending ? 'ready' : 'completed', rev: (batch.rev ?? 1) + 1 } },
      { returnDocument: 'after' },
    ).lean();
    if (!updated) throw new AppError(409, 'conflict', '批次状态已更新，请刷新后重试');
    res.json({ batch: serializeBatch(updated as IIntakeBatch & { _id: Types.ObjectId }, req.project!.name) });
  }),
);

// 6. 后发文件回挂原记录：4 类归属（追加资料版本 / 新建资料 / 挂已有账目凭证 / 交舞台正式件候选版），严禁无权降级为公开文件
intakeBatchesRouter.post(
  '/:batchId/items/:seq/attach',
  upload.single('file'),
  ah(async (req, res) => {
    const uploadedFile = req.file;
    const batch = await loadOwnedBatch(req);
    const seq = Number(req.params.seq);
    const item = batch.items.find((x) => x.seq === seq);

    try {
      if (!item) throw new AppError(404, 'not_found', '候选项不存在');
      if (!uploadedFile) throw new AppError(400, 'bad_request', '请先选择要上传的原件文件（未收到文件不会创建空版本）');
      const body = (req.body ?? {}) as Record<string, unknown>;
      const destination = String(body.destination ?? '');
      const ownerObjId = new Types.ObjectId(req.userId!);
      const viewer = viewerOf(req);
      const sha256 = await computeFileSha256(uploadedFile.path);
      const cleanName = fixFilename(uploadedFile.originalname);

      // 归属 A：追加到已有资料为新版本
      if (destination === 'material_append') {
        if (!canManageMaterials(req)) {
          throw new AppError(403, 'forbidden', '缺少物料管理权限（materials:manage），不会降级存为普通文件');
        }
        const resourceId = String(body.resourceId ?? '');
        if (!Types.ObjectId.isValid(resourceId)) throw new AppError(400, 'bad_request', '请选择目标资料');
        const resource = await Resource.findOne({ _id: resourceId, projectId: req.project!._id });
        if (!resource) throw new AppError(404, 'not_found', '目标资料不存在');
        const categories = await ResourceType.find({ projectId: req.project!._id });
        const typeMap = indexMaterialCategories(categories);
        if (!canSeeMaterialResource(viewer, resource.visibility, typeMap.get(String(resource.typeId)) ?? null, typeMap)) {
          throw new AppError(403, 'forbidden', '该资料对你不可见');
        }

        let previewRef: string | null = null;
        if (Object.hasOwn(BITMAP_MIMES, uploadedFile.mimetype)) {
          previewRef = await generatePreview(uploadedFile.path);
        }
        const [fileDoc] = await persistUploads([uploadedFile], req.project!._id, req.userId!);
        const latest = await ResourceVersion.findOne({ resourceId: resource._id }).sort({ version: -1 }).lean();
        const nextVersion = (latest?.version ?? 0) + 1;
        await ResourceVersion.create({
          resourceId: resource._id,
          version: nextVersion,
          fileId: fileDoc._id,
          previewPath: previewRef,
          note: String(body.note ?? '').trim().slice(0, 300) || `来自整理第 ${batch.batchNo} 批第 ${seq} 项补件`,
          createdBy: ownerObjId,
        });
        logActivity({
          projectId: req.project!._id,
          actorId: ownerObjId,
          type: 'material:version',
          message: `${req.user!.name}通过整理补件为资料「${resource.name}」上传了 v${nextVersion}`,
          sourceType: 'material',
          sourceId: resource._id,
        });

        const nextItems = batch.items.map((x) =>
          x.seq === seq
            ? {
                ...plainItem(x),
                status: 'confirmed' as const,
                targetRef: { kind: 'resource_version', id: `${resource._id}:v${nextVersion}` },
                lastError: null,
                draftPayload: { ...(x.draftPayload ?? {}), uploadedFilename: cleanName, uploadedVersion: nextVersion, targetResourceId: String(resource._id) },
              }
            : plainItem(x),
        );
        const hasPending = nextItems.some((x) => x.status === 'pending' || x.status === 'confirming' || x.status === 'failed');
        const updated = await IntakeBatch.findOneAndUpdate(
          { _id: batch._id, ownerUserId: req.userId, rev: batch.rev },
          { $set: { items: nextItems, status: hasPending ? 'ready' : 'completed', rev: (batch.rev ?? 1) + 1 } },
          { returnDocument: 'after' },
        ).lean();
        res.status(201).json({
          deduplicated: false,
          destination,
          resourceId: String(resource._id),
          version: nextVersion,
          fileId: String(fileDoc._id),
          batch: serializeBatch((updated ?? batch) as IIntakeBatch & { _id: Types.ObjectId }, req.project!.name),
        });
        return;
      }

      // 归属 B：新建资料及 v1
      if (destination === 'material_create') {
        if (!canManageMaterials(req)) {
          throw new AppError(403, 'forbidden', '缺少物料管理权限（materials:manage），不会降级存为普通文件');
        }
        const typeId = String(body.typeId ?? '');
        const name = String(body.name ?? '').trim().slice(0, 200);
        if (!Types.ObjectId.isValid(typeId) || !name) throw new AppError(400, 'bad_request', '请填写资料分类与名称');
        const categories = await ResourceType.find({ projectId: req.project!._id });
        const typeMap = indexMaterialCategories(categories);
        const cat = typeMap.get(typeId);
        if (!cat) throw new AppError(404, 'not_found', '资料分类不存在');
        if (!canSeeMaterialCategory(viewer, cat, typeMap)) {
          throw new AppError(403, 'forbidden', '该资料分类对你不可见');
        }

        let previewRef: string | null = null;
        if (Object.hasOwn(BITMAP_MIMES, uploadedFile.mimetype)) {
          previewRef = await generatePreview(uploadedFile.path);
        }
        const [fileDoc] = await persistUploads([uploadedFile], req.project!._id, req.userId!);
        const resource = await Resource.create({
          projectId: req.project!._id,
          typeId: cat._id,
          name,
          description: String(body.description ?? '').trim().slice(0, 500),
          visibility: { userIds: [], roleNames: [] },
        });
        await ResourceVersion.create({
          resourceId: resource._id,
          version: 1,
          fileId: fileDoc._id,
          previewPath: previewRef,
          note: String(body.note ?? '').trim().slice(0, 300) || `来自整理第 ${batch.batchNo} 批第 ${seq} 项补件`,
          createdBy: ownerObjId,
        });
        logActivity({
          projectId: req.project!._id,
          actorId: ownerObjId,
          type: 'material:create',
          message: `${req.user!.name}通过整理补件创建了资料「${resource.name}」`,
          sourceType: 'material',
          sourceId: resource._id,
        });

        const nextItems = batch.items.map((x) =>
          x.seq === seq
            ? {
                ...plainItem(x),
                status: 'confirmed' as const,
                targetRef: { kind: 'resource_version', id: `${resource._id}:v1` },
                lastError: null,
                draftPayload: { ...(x.draftPayload ?? {}), uploadedFilename: cleanName, uploadedVersion: 1, targetResourceId: String(resource._id) },
              }
            : plainItem(x),
        );
        const hasPending = nextItems.some((x) => x.status === 'pending' || x.status === 'confirming' || x.status === 'failed');
        const updated = await IntakeBatch.findOneAndUpdate(
          { _id: batch._id, ownerUserId: req.userId, rev: batch.rev },
          { $set: { items: nextItems, status: hasPending ? 'ready' : 'completed', rev: (batch.rev ?? 1) + 1 } },
          { returnDocument: 'after' },
        ).lean();
        res.status(201).json({
          deduplicated: false,
          destination,
          resourceId: String(resource._id),
          version: 1,
          fileId: String(fileDoc._id),
          batch: serializeBatch((updated ?? batch) as IIntakeBatch & { _id: Types.ObjectId }, req.project!.name),
        });
        return;
      }

      // 归属 C：作为已有账目凭证（允许对 attachment_pending 或已确认的 finance 行补传；按 sha256 去重绝不新增账目）
      if (destination === 'finance_receipt') {
        const txId =
          String(body.transactionId ?? '') ||
          (item.targetRef?.kind === 'transaction' ? item.targetRef.id : '');
        if (!Types.ObjectId.isValid(txId)) throw new AppError(400, 'bad_request', '请选择要挂载凭证的目标账目');
        const tx = await Transaction.findOne({ _id: txId, projectId: req.project!._id });
        if (!tx) throw new AppError(404, 'not_found', '目标账目不存在');
        const canEditTx = canManageFinance(req) || (req.myPermissions!.has('finance:add') && String(tx.createdBy) === req.userId);
        if (!canEditTx) {
          throw new AppError(403, 'forbidden', '没有权限编辑该账目凭证，不会降级存为普通文件');
        }

        // 重传同一截图去重：校验本行已挂载哈希或同账目已有同尺寸/同名记录，不新增支出且不重复挂载
        const dp = (item.draftPayload ?? {}) as Record<string, unknown>;
        const existingHashes = Array.isArray(dp.attachedReceiptHashes)
          ? dp.attachedReceiptHashes.filter((h): h is string => typeof h === 'string')
          : [];
        const hashKey = `${tx._id}:${sha256}`;
        if (existingHashes.includes(hashKey)) {
          res.json({
            deduplicated: true,
            destination,
            transactionId: String(tx._id),
            attachmentCount: tx.attachments.length,
            batch: serializeBatch(batch, req.project!.name),
          });
          return;
        }

        const [fileId] = await saveFinanceFiles([uploadedFile], req.project!._id, ownerObjId, tx._id);
        tx.attachments.push(fileId);
        await tx.save();
        logActivity({
          projectId: req.project!._id,
          actorId: ownerObjId,
          type: 'finance:update',
          message: `${req.user!.name}通过整理补件为账目补充了凭证「${cleanName}」`,
          sourceType: 'finance',
          sourceId: tx._id,
          permissionGate: 'finance:manage',
        });

        const nextHashes = [...existingHashes, hashKey];
        const nextItems = batch.items.map((x) => {
          if (x.seq !== seq) return plainItem(x);
          const base = plainItem(x);
          const keepFinanceRef = base.kind === 'finance' && base.targetRef?.kind === 'transaction';
          return {
            ...base,
            status: 'confirmed' as const,
            targetRef: keepFinanceRef ? base.targetRef : { kind: 'transaction_receipt', id: String(tx._id) },
            lastError: null,
            draftPayload: {
              ...(base.draftPayload ?? {}),
              attachedReceiptHashes: nextHashes,
              lastAttachedReceiptFileId: String(fileId),
              lastAttachedReceiptName: cleanName,
            },
          };
        });
        const hasPending = nextItems.some((x) => x.status === 'pending' || x.status === 'confirming' || x.status === 'failed');
        const updated = await IntakeBatch.findOneAndUpdate(
          { _id: batch._id, ownerUserId: req.userId, rev: batch.rev },
          { $set: { items: nextItems, status: hasPending ? 'ready' : 'completed', rev: (batch.rev ?? 1) + 1 } },
          { returnDocument: 'after' },
        ).lean();
        res.status(201).json({
          deduplicated: false,
          destination,
          transactionId: String(tx._id),
          fileId: String(fileId),
          attachmentCount: tx.attachments.length,
          batch: serializeBatch((updated ?? batch) as IIntakeBatch & { _id: Types.ObjectId }, req.project!.name),
        });
        return;
      }

      // 归属 D：交给舞台节目正式件候选版（复核批次/舞台权限，绝不覆盖已采纳正式版）
      if (destination === 'stage_deliverable') {
        const deliverableId = String(body.deliverableId ?? '');
        if (!Types.ObjectId.isValid(deliverableId)) throw new AppError(400, 'bad_request', '请选择目标舞台交付项');
        const deliverable = await StageDeliverable.findOne({ _id: deliverableId, projectId: req.project!._id });
        if (!deliverable) throw new AppError(404, 'not_found', '舞台交付项不存在');
        const signup = await StageSignup.findOne({ _id: deliverable.signupId, projectId: req.project!._id });
        if (!signup) throw new AppError(404, 'not_found', '所属舞台报名批次不存在');
        if (!(await resolveDeliverableAccess(req, signup)).canManage) {
          throw new AppError(403, 'forbidden', '没有权限提交该舞台节目正式件，不会降级存为普通文件');
        }

        const ref = await storeFile(
          uploadedFile.path,
          `${req.project!._id}/${path.basename(uploadedFile.path)}`,
          uploadedFile.mimetype,
        );
        const fileDoc = await File.create({
          projectId: req.project!._id,
          uploadedBy: ownerObjId,
          ownerEntityId: signup._id,
          purpose: 'stage_deliverable',
          filename: cleanName,
          path: ref,
          mime: uploadedFile.mimetype,
          size: uploadedFile.size,
        });
        let ver: number;
        try {
          ver = await addDeliverableCandidateVersion({
            deliverable,
            fileId: fileDoc._id,
            filename: cleanName,
            mime: uploadedFile.mimetype,
            size: uploadedFile.size,
            sha256,
            source: 'member',
            submittedByUserId: ownerObjId,
            submittedByLabel: req.user!.name,
            allowDuplicate: body.allowDuplicate === 'true' || body.allowDuplicate === true,
          });
        } catch (err) {
          await deleteStored(ref, true).catch(() => {});
          await File.deleteOne({ _id: fileDoc._id }).catch(() => {});
          if (err instanceof DuplicateDeliverableFileError) {
            throw new AppError(409, 'duplicate_file', err.message);
          }
          throw err;
        }

        const nextItems = batch.items.map((x) =>
          x.seq === seq
            ? {
                ...plainItem(x),
                status: 'confirmed' as const,
                targetRef: { kind: 'stage_deliverable', id: `${deliverable._id}:v${ver}` },
                lastError: null,
                draftPayload: { ...(x.draftPayload ?? {}), uploadedFilename: cleanName, uploadedVersion: ver, targetDeliverableId: String(deliverable._id) },
              }
            : plainItem(x),
        );
        const hasPending = nextItems.some((x) => x.status === 'pending' || x.status === 'confirming' || x.status === 'failed');
        const updated = await IntakeBatch.findOneAndUpdate(
          { _id: batch._id, ownerUserId: req.userId, rev: batch.rev },
          { $set: { items: nextItems, status: hasPending ? 'ready' : 'completed', rev: (batch.rev ?? 1) + 1 } },
          { returnDocument: 'after' },
        ).lean();
        res.status(201).json({
          deduplicated: false,
          destination,
          deliverableId: String(deliverable._id),
          version: ver,
          fileId: String(fileDoc._id),
          batch: serializeBatch((updated ?? batch) as IIntakeBatch & { _id: Types.ObjectId }, req.project!.name),
        });
        return;
      }

      throw new AppError(400, 'bad_request', '请明确选择文件归属位置（追加资料/新建资料/账目凭证/舞台正式件）');
    } finally {
      // 仅清理未被 File 记录接管的本地临时上传文件
      if (uploadedFile) {
        const kept = await File.exists({ path: uploadedFile.path }).catch(() => null);
        if (!kept) await fs.unlink(uploadedFile.path).catch(() => {});
      }
    }
  }),
);

// 7. 安全切换目标活动：仅允许无已确认项时切换，瞬间清空所有已选人员、已关联旧记录与文件目标并按新活动花名册重匹配
intakeBatchesRouter.post(
  '/:batchId/switch-project',
  ah(async (req, res) => {
    const batch = await loadOwnedBatch(req);
    if (batch.items.some((x) => x.status === 'confirmed')) {
      throw new AppError(409, 'has_confirmed_items', '本批已有确认落库的正式记录，不支持直接切换活动');
    }
    const targetProjectId = String(req.body?.targetProjectId ?? '');
    if (!Types.ObjectId.isValid(targetProjectId)) throw new AppError(400, 'bad_request', '目标活动 ID 无效');
    if (targetProjectId === String(req.project!._id)) {
      res.json({ batch: serializeBatch(batch, req.project!.name) });
      return;
    }

    const targetProject = await Project.findOne({ _id: targetProjectId, status: { $in: ACTIVE_PROJECT_STATUSES } });
    if (!targetProject) throw new AppError(404, 'not_found', '目标活动不存在或已归档');
    if (!req.user?.isSuperAdmin) {
      const mem = await Membership.findOne({
        ...ACTIVE_MEMBERSHIP_FILTER,
        projectId: targetProject._id,
        userId: req.userId,
      }).lean();
      if (!mem) throw new AppError(403, 'forbidden', '你不是目标活动的成员');
    }

    // 切换瞬间清空所有已选人员、旧记录关联与文件目标，绝不将原活动人员带入新活动
    const newRoster = await buildRoster(targetProject._id);
    const nextItems: IIntakeBatchItem[] = batch.items.map((x) => {
      const base = plainItem(x);
      const dp: Record<string, unknown> = { ...(base.draftPayload ?? {}) };
      const unc = new Set(base.uncertainties ?? []);

      // 清理一切跨项目引用
      delete dp.targetTodoId;
      delete dp.mode;
      delete dp.targetResourceId;
      delete dp.targetDeliverableId;
      delete dp.attachedReceiptHashes;
      delete dp.lastAttachedReceiptFileId;

      if (base.kind === 'todo') {
        dp.resolvedAssignees = [];
        unc.add('assignee_ambiguous');
      } else if (base.kind === 'finance') {
        dp.resolvedPayer = null;
        dp.resolvedSplits = [];
        unc.add('payer_ambiguous');
        if (Array.isArray(dp.splitHints) && dp.splitHints.length > 0) unc.add('split_ambiguous');
        // 仅记录提示文本，要求人工在目标活动花名册重新核对（防同名串写）
        if (typeof dp.payerHint === 'string' && !matchByName(dp.payerHint, newRoster)) {
          dp.resolvedPayer = null;
        }
      }

      return {
        ...base,
        draftPayload: dp,
        uncertainties: [...unc],
        confirmVersion: (base.confirmVersion ?? 1) + 1,
        targetRef: null,
        lastError: null,
      };
    });

    const updated = await IntakeBatch.findOneAndUpdate(
      { _id: batch._id, ownerUserId: req.userId, rev: batch.rev },
      {
        $set: {
          projectId: targetProject._id,
          items: nextItems,
          rev: (batch.rev ?? 1) + 1,
        },
      },
      { returnDocument: 'after' },
    ).lean();
    if (!updated) throw new AppError(409, 'conflict', '批次状态已更新，请刷新后重试');

    res.json({
      projectId: String(targetProject._id),
      projectName: targetProject.name,
      batch: serializeBatch(updated as IIntakeBatch & { _id: Types.ObjectId }, targetProject.name),
    });
  }),
);

// 8. 取消本批剩余待处理草稿（绝不删除已确认生效记录）
intakeBatchesRouter.post(
  '/:batchId/cancel',
  ah(async (req, res) => {
    const batch = await loadOwnedBatch(req);
    const nextItems = batch.items.map((x) => {
      const base = plainItem(x);
      if (base.status === 'pending' || base.status === 'failed') {
        return { ...base, status: 'skipped' as const };
      }
      return base;
    });
    const updated = await IntakeBatch.findOneAndUpdate(
      { _id: batch._id, ownerUserId: req.userId, rev: batch.rev },
      { $set: { items: nextItems, status: 'cancelled', rev: (batch.rev ?? 1) + 1 } },
      { returnDocument: 'after' },
    ).lean();
    if (!updated) throw new AppError(409, 'conflict', '批次状态已更新，请刷新后重试');
    res.json({ batch: serializeBatch(updated as IIntakeBatch & { _id: Types.ObjectId }, req.project!.name) });
  }),
);
