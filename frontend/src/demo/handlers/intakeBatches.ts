import type { IntakeBatchItem, IntakeRosterPerson } from '../../types';
import { canSee, err, json, myPermissions, notFound, nowIso, requireProject, uid } from '../helpers';
import { def, type Route } from '../router';
import type { Ctx, DbIntakeBatch } from '../types';

function loadOwnedBatch(ctx: Ctx) {
  const { project, membership } = requireProject(ctx);
  const perms = myPermissions(ctx.db, project, membership);
  const batches = ctx.db.intakeBatches ?? [];
  const batch = batches.find((b) => b.id === ctx.params.batchId);
  if (!batch) throw notFound('整理批次不存在');
  if (batch.ownerUserId !== ctx.db.currentUserId) throw err(403, 'forbidden', '仅发起人本人可查看或操作该整理草稿');
  if (batch.projectId !== project.id) throw err(403, 'forbidden', '该整理草稿不属于当前活动');
  return { project, membership, batch, perms };
}

function projectRoster(ctx: Ctx, projectId: string): IntakeRosterPerson[] {
  const out: IntakeRosterPerson[] = [];
  for (const m of ctx.db.memberships) {
    if (m.projectId !== projectId) continue;
    const u = ctx.db.users.find((x) => x.id === m.userId);
    if (u) out.push({ kind: 'user', id: u.id, name: u.name });
  }
  for (const e of ctx.db.externalMembers ?? []) {
    if (e.projectId === projectId && !e.archivedAt && !e.linkedUserId) {
      out.push({ kind: 'external', id: e.id, name: e.name });
    }
  }
  return out;
}

function serializeBatch(b: DbIntakeBatch, projectName: string) {
  return {
    id: b.id,
    batchNo: b.batchNo,
    projectId: b.projectId,
    projectName,
    sourceExportFileId: b.sourceExportFileId,
    status: b.status,
    truncated: b.truncated,
    truncateReason: b.truncateReason,
    rev: b.rev,
    sourceMessages: b.sourceMessages,
    items: b.items,
    expiresAt: b.expiresAt,
    createdAt: b.createdAt,
    updatedAt: b.updatedAt,
  };
}

function buildContext(ctx: Ctx, projectId: string, perms: Set<string>, roleName: string | null) {
  const me = ctx.db.users.find((u) => u.id === ctx.db.currentUserId)!;
  const isAdmin = me.isSuperAdmin;
  const canCreateTodo = isAdmin || perms.has('project:manage') || perms.has('todo:manage') || perms.has('todo:create');
  const canManageFinance = isAdmin || perms.has('project:manage') || perms.has('finance:manage');
  const canAddFinance = canManageFinance || perms.has('finance:add');
  const canManageMaterials = isAdmin || perms.has('project:manage') || perms.has('materials:manage');

  const eligibleProjects = ctx.db.projects
    .filter((p) => ctx.db.memberships.some((m) => m.projectId === p.id && m.userId === me.id))
    .map((p) => ({ id: p.id, name: p.name }));

  const openTodos = ctx.db.todos
    .filter((t) => t.projectId === projectId && t.status === 'open')
    .map((t) => ({ id: t.id, title: t.title, dueAt: t.dueAt }));

  const transactions = canAddFinance
    ? ctx.db.transactions
        .filter((t) => t.projectId === projectId && (canManageFinance || t.createdBy === me.id))
        .map((t) => ({ id: t.id, type: t.type, amountCents: t.amountCents, note: t.note, createdAt: t.createdAt }))
    : [];

  const materialTypes = canManageMaterials
    ? ctx.db.resourceTypes
        .filter((t) => t.projectId === projectId && (isAdmin || canSee(t.visibility, me.id, roleName)))
        .map((t) => ({ id: t.id, name: t.name }))
    : [];

  const visibleTypeIds = new Set(materialTypes.map((t) => t.id));
  const resources = canManageMaterials
    ? ctx.db.resources
        .filter(
          (r) =>
            r.projectId === projectId &&
            visibleTypeIds.has(r.typeId) &&
            (isAdmin || canSee(r.visibility, me.id, roleName)),
        )
        .map((r) => {
          const latest = ctx.db.versions
            .filter((v) => v.resourceId === r.id)
            .reduce((mx, v) => Math.max(mx, v.version), 0);
          return { id: r.id, typeId: r.typeId, name: r.name, latestVersion: latest };
        })
    : [];

  const stageDeliverables = (ctx.db.stageDeliverables ?? [])
    .filter((d) => d.projectId === projectId && d.status !== 'closed' && d.status !== 'waived')
    .map((d) => {
      const s = ctx.db.stageSignups.find((x) => x.id === d.signupId);
      const it = s?.items.find((x) => x.id === d.signupItemId);
      return {
        id: d.id,
        signupId: d.signupId,
        signupTitle: s?.name ?? '舞台报名',
        itemId: d.signupItemId,
        itemCode: it?.code ?? '',
        itemTitle: it?.name ?? '未命名节目',
        kind: d.kind,
        label: d.title,
        status: d.status,
        adoptedVersion: d.adoptedVersion,
      };
    });

  return {
    myPermissions: [...perms],
    canCreateTodo,
    canAddFinance,
    canManageFinance,
    canManageMaterials,
    people: projectRoster(ctx, projectId),
    eligibleProjects,
    openTodos,
    transactions,
    materialTypes,
    resources,
    stageDeliverables,
  };
}

function updateBatchStatus(b: DbIntakeBatch) {
  if (b.status === 'cancelled' || b.status === 'expired') return;
  const hasPending = b.items.some((x) => x.status === 'pending' || x.status === 'confirming' || x.status === 'failed');
  b.status = hasPending ? 'ready' : 'completed';
  b.rev += 1;
  b.updatedAt = nowIso();
}

export const intakeBatchRoutes: Route[] = [
  def('GET', '/api/projects/:pid/intake-batches', async (ctx) => {
    const { project } = requireProject(ctx);
    const list = (ctx.db.intakeBatches ?? [])
      .filter((b) => b.projectId === project.id && b.ownerUserId === ctx.db.currentUserId)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    let pendingItemCount = 0;
    const batches = list.map((b) => {
      const pending = b.items.filter((x) => x.status === 'pending' || x.status === 'failed').length;
      const confirmed = b.items.filter((x) => x.status === 'confirmed').length;
      if (b.status === 'ready') pendingItemCount += pending;
      return {
        id: b.id,
        batchNo: b.batchNo,
        status: b.status,
        totalItems: b.items.length,
        pendingItems: pending,
        confirmedItems: confirmed,
        truncated: b.truncated,
        createdAt: b.createdAt,
        updatedAt: b.updatedAt,
        expiresAt: b.expiresAt,
      };
    });
    return json({ batches, pendingItemCount });
  }),

  def('GET', '/api/projects/:pid/intake-batches/:batchId', async (ctx) => {
    const { project, membership, batch, perms } = loadOwnedBatch(ctx);
    return json({
      batch: serializeBatch(batch, project.name),
      context: buildContext(ctx, project.id, perms, membership.roleName),
    });
  }),

  def('PATCH', '/api/projects/:pid/intake-batches/:batchId/items/:seq', async (ctx) => {
    const { project, batch } = loadOwnedBatch(ctx);
    const seq = Number(ctx.params.seq);
    const item = batch.items.find((x) => x.seq === seq);
    if (!item) return notFound('候选项不存在');
    if (item.status === 'confirmed') return err(409, 'already_confirmed', '已确认条目不可编辑');
    const body = (ctx.body ?? {}) as Record<string, unknown>;
    const roster = projectRoster(ctx, project.id);
    const byKey = new Map(roster.map((r) => [`${r.kind}:${r.id}`, r]));
    const dp = { ...(item.draftPayload ?? {}) };
    const unc = new Set(item.uncertainties);

    if (item.kind === 'todo') {
      if (typeof body.title === 'string') dp.title = body.title.trim();
      if (typeof body.note === 'string') dp.note = body.note.trim();
      if (body.dueAt !== undefined) {
        dp.dueAt = body.dueAt || null;
        if (body.dueAt) unc.delete('date_unanchored');
      }
      if (body.mode === 'create' || body.mode === 'append_update') dp.mode = body.mode;
      if (body.targetTodoId !== undefined) dp.targetTodoId = body.targetTodoId || null;
      if (Array.isArray(body.assignees)) {
        const res = body.assignees
          .map((a: { kind?: string; id?: string }) => byKey.get(`${a.kind}:${a.id}`))
          .filter((x): x is IntakeRosterPerson => Boolean(x));
        dp.resolvedAssignees = res;
        if (res.length) unc.delete('assignee_ambiguous');
      }
    } else if (item.kind === 'finance') {
      if (body.type === 'income' || body.type === 'expense') dp.type = body.type;
      if (body.amount !== undefined) dp.amount = String(body.amount).trim();
      if (typeof body.note === 'string') dp.note = body.note.trim();
      if (body.payer !== undefined) {
        if (body.payer === null) {
          dp.resolvedPayer = null;
          unc.add('payer_ambiguous');
        } else {
          const p = body.payer as { kind?: string; id?: string };
          const hit = byKey.get(`${p.kind}:${p.id}`);
          if (hit) {
            dp.resolvedPayer = hit;
            dp.payerHint = hit.name;
            unc.delete('payer_ambiguous');
          }
        }
      }
      if (Array.isArray(body.splits)) {
        dp.resolvedSplits = body.splits
          .map((s: { kind?: string; id?: string }) => byKey.get(`${s.kind}:${s.id}`))
          .filter((x): x is IntakeRosterPerson => Boolean(x));
        unc.delete('split_ambiguous');
      }
    }

    item.draftPayload = dp;
    item.uncertainties = [...unc];
    item.confirmVersion += 1;
    if (item.status === 'failed') item.status = 'pending';
    item.lastError = null;
    batch.rev += 1;
    batch.updatedAt = nowIso();
    return json({ batch: serializeBatch(batch, project.name) });
  }),

  def('POST', '/api/projects/:pid/intake-batches/:batchId/items/:seq/confirm', async (ctx) => {
    const { project, batch, perms } = loadOwnedBatch(ctx);
    const seq = Number(ctx.params.seq);
    const item = batch.items.find((x) => x.seq === seq);
    if (!item) return notFound('候选项不存在');
    if (item.status === 'confirmed') {
      return json({ deduplicated: true, targetRef: item.targetRef, batch: serializeBatch(batch, project.name) });
    }
    const body = (ctx.body ?? {}) as Record<string, unknown>;
    const dp = item.draftPayload ?? {};
    const me = ctx.db.currentUserId!;

    if (item.kind === 'todo') {
      const mode = body.mode === 'append_update' || dp.mode === 'append_update' ? 'append_update' : 'create';
      if (mode === 'append_update') {
        const tid = String(body.targetTodoId ?? dp.targetTodoId ?? '');
        const todo = ctx.db.todos.find((t) => t.id === tid && t.projectId === project.id);
        if (!todo) return notFound('目标待办不存在');
        todo.updates.push({
          note: String(body.updateNote ?? dp.note ?? dp.title ?? item.excerpt),
          createdBy: me,
          createdAt: nowIso(),
          attachments: [],
        });
        item.status = 'confirmed';
        item.targetRef = { kind: 'todo_update', id: todo.id };
        updateBatchStatus(batch);
        return json({ deduplicated: false, targetRef: item.targetRef, batch: serializeBatch(batch, project.name) });
      }
      if (!perms.has('project:manage') && !perms.has('todo:create') && !perms.has('todo:manage')) {
        return err(403, 'forbidden', '没有创建待办权限');
      }
      const assignees = Array.isArray(dp.resolvedAssignees) ? (dp.resolvedAssignees as IntakeRosterPerson[]) : [];
      const tdId = `td-${uid().slice(0, 8)}`;
      ctx.db.todos.unshift({
        id: tdId,
        projectId: project.id,
        title: String(dp.title ?? item.excerpt),
        category: '',
        assigneeIds: assignees.filter((a) => a.kind === 'user').map((a) => a.id),
        externalAssigneeIds: assignees.filter((a) => a.kind === 'external').map((a) => a.id),
        nodeAt: null,
        dueAt: typeof dp.dueAt === 'string' ? dp.dueAt : null,
        remindAt: null,
        status: 'open',
        note: String(dp.note ?? ''),
        createdBy: me,
        createdAt: nowIso(),
        completedAt: null,
        completedBy: null,
        completionNote: null,
        attachments: [],
        updates: [],
      });
      item.status = 'confirmed';
      item.targetRef = { kind: 'todo', id: tdId };
      updateBatchStatus(batch);
      return json({ deduplicated: false, targetRef: item.targetRef, batch: serializeBatch(batch, project.name) }, 201);
    }

    if (item.kind === 'finance') {
      if (!perms.has('project:manage') && !perms.has('finance:manage') && !perms.has('finance:add')) {
        return err(403, 'forbidden', '没有财务录入权限');
      }
      const payer = dp.resolvedPayer as IntakeRosterPerson | null;
      if (!payer) return err(400, 'payer_required', '请先选定付款/收款人后再确认入账');
      const amt = Math.round(Number(dp.amount ?? 0) * 100);
      if (!Number.isFinite(amt) || amt <= 0) return err(400, 'bad_request', '金额无效');
      const txId = `tx-${uid().slice(0, 8)}`;
      ctx.db.transactions.unshift({
        id: txId,
        projectId: project.id,
        type: dp.type === 'income' ? 'income' : 'expense',
        amountCents: amt,
        note: String(dp.note ?? ''),
        payerUserId: payer.kind === 'user' ? payer.id : '',
        payerExternalMemberId: payer.kind === 'external' ? payer.id : undefined,
        splitAmong: [],
        createdBy: me,
        createdAt: nowIso(),
        attachments: [],
      });
      item.status = 'confirmed';
      item.targetRef = { kind: 'transaction', id: txId };
      updateBatchStatus(batch);
      return json({ deduplicated: false, targetRef: item.targetRef, batch: serializeBatch(batch, project.name) }, 201);
    }

    return err(400, 'bad_request', '不支持该类型确认');
  }),

  def('POST', '/api/projects/:pid/intake-batches/:batchId/items/:seq/skip', async (ctx) => {
    const { project, batch } = loadOwnedBatch(ctx);
    const seq = Number(ctx.params.seq);
    const item = batch.items.find((x) => x.seq === seq);
    if (!item) return notFound('候选项不存在');
    if (item.status === 'confirmed') return err(409, 'already_confirmed', '已确认条目不能跳过');
    item.status = 'skipped';
    updateBatchStatus(batch);
    return json({ batch: serializeBatch(batch, project.name) });
  }),

  def('POST', '/api/projects/:pid/intake-batches/:batchId/items/:seq/attach', async (ctx) => {
    const { project, batch, perms } = loadOwnedBatch(ctx);
    const seq = Number(ctx.params.seq);
    const item = batch.items.find((x) => x.seq === seq);
    if (!item) return notFound('候选项不存在');
    const fd = ctx.body instanceof FormData ? ctx.body : null;
    if (!fd) return err(400, 'bad_request', '请上传文件');
    const file = fd.get('file');
    if (!(file instanceof File)) return err(400, 'bad_request', '请先选择要上传的原件文件');
    const destination = String(fd.get('destination') ?? '');
    const me = ctx.db.currentUserId!;
    const buf = await file.arrayBuffer();
    const sig = `${file.name}:${file.size}:${new Uint8Array(buf).slice(0, 16).join(',')}`;
    const fid = `f-${uid().slice(0, 8)}`;

    if (destination === 'material_append') {
      if (!perms.has('project:manage') && !perms.has('materials:manage')) return err(403, 'forbidden', '缺少物料管理权限');
      const rid = String(fd.get('resourceId') ?? '');
      const resDoc = ctx.db.resources.find((r) => r.id === rid && r.projectId === project.id);
      if (!resDoc) return notFound('目标资料不存在');
      const nextVer = ctx.db.versions.filter((v) => v.resourceId === rid).reduce((mx, v) => Math.max(mx, v.version), 0) + 1;
      ctx.db.files[fid] = { projectId: project.id, filename: file.name, mime: file.type || 'application/octet-stream', size: file.size };
      ctx.db.versions.push({
        id: `rv-${uid().slice(0, 8)}`,
        resourceId: rid,
        version: nextVer,
        fileId: fid,
        hasPreview: file.type.startsWith('image/') || file.type === 'application/pdf',
        note: String(fd.get('note') ?? '整理补件'),
        createdBy: me,
        createdAt: nowIso(),
      });
      item.status = 'confirmed';
      item.targetRef = { kind: 'resource_version', id: `${rid}:v${nextVer}` };
      item.draftPayload = { ...(item.draftPayload ?? {}), uploadedFilename: file.name, uploadedVersion: nextVer };
      updateBatchStatus(batch);
      return json({ deduplicated: false, destination, resourceId: rid, version: nextVer, fileId: fid, batch: serializeBatch(batch, project.name) }, 201);
    }

    if (destination === 'material_create') {
      if (!perms.has('project:manage') && !perms.has('materials:manage')) return err(403, 'forbidden', '缺少物料管理权限');
      const typeId = String(fd.get('typeId') ?? '');
      const name = String(fd.get('name') ?? '').trim();
      if (!typeId || !name) return err(400, 'bad_request', '请填写资料分类与名称');
      const rid = `res-${uid().slice(0, 8)}`;
      ctx.db.files[fid] = { projectId: project.id, filename: file.name, mime: file.type || 'application/octet-stream', size: file.size };
      ctx.db.resources.unshift({ id: rid, projectId: project.id, typeId, name, description: String(fd.get('description') ?? ''), visibility: { userIds: [], roleNames: [] }, createdAt: nowIso() });
      ctx.db.versions.push({
        id: `rv-${uid().slice(0, 8)}`,
        resourceId: rid,
        version: 1,
        fileId: fid,
        hasPreview: file.type.startsWith('image/') || file.type === 'application/pdf',
        note: String(fd.get('note') ?? '整理补件'),
        createdBy: me,
        createdAt: nowIso(),
      });
      item.status = 'confirmed';
      item.targetRef = { kind: 'resource_version', id: `${rid}:v1` };
      updateBatchStatus(batch);
      return json({ deduplicated: false, destination, resourceId: rid, version: 1, fileId: fid, batch: serializeBatch(batch, project.name) }, 201);
    }

    if (destination === 'finance_receipt') {
      const txId = String(fd.get('transactionId') ?? '') || (item.targetRef?.kind === 'transaction' ? item.targetRef.id : '');
      const tx = ctx.db.transactions.find((t) => t.id === txId && t.projectId === project.id);
      if (!tx) return notFound('目标账目不存在');
      const canEdit = perms.has('project:manage') || perms.has('finance:manage') || (perms.has('finance:add') && tx.createdBy === me);
      if (!canEdit) return err(403, 'forbidden', '没有权限编辑该账目凭证');
      const hashes = Array.isArray(item.draftPayload?.attachedReceiptHashes) ? (item.draftPayload.attachedReceiptHashes as string[]) : [];
      const key = `${tx.id}:${sig}`;
      if (hashes.includes(key)) {
        return json({ deduplicated: true, destination, transactionId: tx.id, attachmentCount: tx.attachments.length, batch: serializeBatch(batch, project.name) });
      }
      ctx.db.files[fid] = { purpose: 'finance_attachment', projectId: project.id, ownerEntityId: tx.id, filename: file.name, mime: file.type || 'application/octet-stream', size: file.size };
      tx.attachments.push(fid);
      item.draftPayload = { ...(item.draftPayload ?? {}), attachedReceiptHashes: [...hashes, key], lastAttachedReceiptName: file.name };
      if (item.kind !== 'finance') {
        item.status = 'confirmed';
        item.targetRef = { kind: 'transaction_receipt', id: tx.id };
      }
      updateBatchStatus(batch);
      return json({ deduplicated: false, destination, transactionId: tx.id, fileId: fid, attachmentCount: tx.attachments.length, batch: serializeBatch(batch, project.name) }, 201);
    }

    if (destination === 'stage_deliverable') {
      const did = String(fd.get('deliverableId') ?? '');
      const deliv = (ctx.db.stageDeliverables ?? []).find((d) => d.id === did && d.projectId === project.id);
      if (!deliv) return notFound('舞台交付项不存在');
      const nextVer = (deliv.versions ?? []).reduce((mx, v) => Math.max(mx, v.version), 0) + 1;
      ctx.db.files[fid] = { projectId: project.id, filename: file.name, mime: file.type || 'application/octet-stream', size: file.size };
      deliv.versions.push({
        version: nextVer,
        fileId: fid,
        filename: file.name,
        mime: file.type || 'application/octet-stream',
        size: file.size,
        sha256: sig,
        durationSec: null,
        source: 'member',
        submittedByUserId: me,
        submittedByLabel: ctx.db.users.find((u) => u.id === me)?.name ?? '成员',
        submittedAt: nowIso(),
        checkStatus: 'pending',
        checkNote: '',
        checkedBy: null,
        checkedAt: null,
      });
      if (deliv.adoptedVersion === null) deliv.status = 'uploaded_pending_check';
      item.status = 'confirmed';
      item.targetRef = { kind: 'stage_deliverable', id: `${deliv.id}:v${nextVer}` };
      updateBatchStatus(batch);
      return json({ deduplicated: false, destination, deliverableId: deliv.id, version: nextVer, fileId: fid, batch: serializeBatch(batch, project.name) }, 201);
    }

    return err(400, 'bad_request', '请选择文件归属位置');
  }),

  def('POST', '/api/projects/:pid/intake-batches/:batchId/switch-project', async (ctx) => {
    const { batch } = loadOwnedBatch(ctx);
    if (batch.items.some((x) => x.status === 'confirmed')) {
      return err(409, 'has_confirmed_items', '本批已有确认落库的正式记录，不支持直接切换活动');
    }
    const targetId = String((ctx.body as { targetProjectId?: string } | undefined)?.targetProjectId ?? '');
    const target = ctx.db.projects.find((p) => p.id === targetId);
    if (!target) return notFound('目标活动不存在');
    const membership = ctx.db.memberships.find((m) => m.projectId === target.id && m.userId === ctx.db.currentUserId);
    if (!membership) return err(403, 'forbidden', '你不是目标活动的成员');
    batch.projectId = target.id;
    batch.items = batch.items.map((it): IntakeBatchItem => {
      const dp = { ...(it.draftPayload ?? {}) };
      delete dp.targetTodoId;
      delete dp.mode;
      delete dp.targetResourceId;
      delete dp.targetDeliverableId;
      const unc = new Set(it.uncertainties);
      if (it.kind === 'todo') {
        dp.resolvedAssignees = [];
        unc.add('assignee_ambiguous');
      } else if (it.kind === 'finance') {
        dp.resolvedPayer = null;
        dp.resolvedSplits = [];
        unc.add('payer_ambiguous');
      }
      return { ...it, draftPayload: dp, uncertainties: [...unc], confirmVersion: it.confirmVersion + 1, targetRef: null };
    });
    batch.rev += 1;
    batch.updatedAt = nowIso();
    return json({ projectId: target.id, projectName: target.name, batch: serializeBatch(batch, target.name) });
  }),

  def('POST', '/api/projects/:pid/intake-batches/:batchId/cancel', async (ctx) => {
    const { project, batch } = loadOwnedBatch(ctx);
    batch.items = batch.items.map((it) => (it.status === 'pending' || it.status === 'failed' ? { ...it, status: 'skipped' } : it));
    batch.status = 'cancelled';
    batch.rev += 1;
    batch.updatedAt = nowIso();
    return json({ batch: serializeBatch(batch, project.name) });
  }),
];
