import { Router, type Request } from 'express';
import { Types, isValidObjectId } from 'mongoose';
import { authRequired } from '../middleware/auth';
import { loadMembership, requirePermission } from '../middleware/projectAccess';
import { MaterialDelivery, MATERIAL_DELIVERY_KINDS, MATERIAL_DELIVERY_STATUSES, type MaterialDeliveryKind, type MaterialDeliveryStatus } from '../models/MaterialDelivery';
import { MaterialReceipt } from '../models/MaterialReceipt';
import { PhysicalCategory, DEFAULT_PHYSICAL_CATEGORIES } from '../models/PhysicalCategory';
import { PhysicalItem, PHYSICAL_ITEM_STATUSES, type PhysicalItemStatus } from '../models/PhysicalItem';
import { PhysicalItemLog } from '../models/PhysicalItemLog';
import { ACTIVE_USER_FILTER, User } from '../models/User';
import {
  createMaterialDelivery,
  serializeDeliveries,
  updateMaterialDelivery,
  upgradeMaterialDelivery,
  type DeliveryViewContext,
} from '../services/materialDeliveries';
import {
  computeDeliveryProgressMap,
  createBatchMaterialReceipts,
  createMaterialReceipt,
  resolveReceiptDefect,
  reverseMaterialReceipt,
  serializeReceipts,
} from '../services/materialReceipts';
import { loadProjectPeople, type ProjectPeople } from '../services/projectPeople';
import { assertAssignablePerson, parsePersonRef } from '../services/personRefs';
import { ah } from '../utils/async';
import { AppError } from '../utils/errors';

export const physicalRouter = Router({ mergeParams: true });
physicalRouter.use(authRequired, loadMembership);

// ---------- helpers ----------

function categoryJson(c: { _id: { toString(): string }; name: string; order: number }) {
  return { id: c._id.toString(), name: c.name, order: c.order };
}

function itemJson(it: { _id: { toString(): string }; categoryId: { toString(): string }; name: string; spec: string; unit: string; plannedQty: number; onHandQty: number; usedQty: number; lostQty: number; status: string; responsibleId?: Types.ObjectId | null; responsibleExternalMemberId?: Types.ObjectId | null; location: string; tags: string[]; note: string; createdBy: { toString(): string }; createdAt?: Date; updatedAt?: Date }, people: ProjectPeople) {
  const externalId = String(it.responsibleExternalMemberId ?? '');
  const external = people.externals.get(externalId);
  const userId = it.responsibleId ? String(it.responsibleId) : people.links.get(externalId);
  return {
    id: it._id.toString(),
    categoryId: it.categoryId.toString(),
    name: it.name,
    spec: it.spec,
    unit: it.unit,
    plannedQty: it.plannedQty,
    onHandQty: it.onHandQty,
    usedQty: it.usedQty,
    lostQty: it.lostQty,
    status: it.status,
    responsible: userId
      ? { kind: 'user', id: userId, userId, name: people.get(userId) ?? '未知人员' }
      : external ? { kind: 'external', id: externalId, userId: null, name: external.name } : null,
    location: it.location,
    tags: it.tags,
    note: it.note,
    createdBy: it.createdBy.toString(),
    createdAt: it.createdAt,
    updatedAt: it.updatedAt,
  };
}

async function memberNameMap(projectId: unknown, userIds: (Types.ObjectId | string)[]) {
  const ids = [...new Set(userIds.map((u) => u.toString()))];
  if (ids.length === 0) return new Map<string, string>();
  const users = await User.find({ ...ACTIVE_USER_FILTER, _id: { $in: ids } }).lean();
  return new Map(users.map((u) => [u._id.toString(), u.name]));
}

function assertNonNegInt(v: unknown, field: string): number {
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0 || Math.floor(n) !== n) {
    throw new AppError(400, 'bad_request', `${field} 必须为非负整数`);
  }
  return n;
}

// ---------- 分类 ----------

/** 首次访问时若项目无任何分类，自动填充默认分类（懒初始化） */
async function ensureDefaultCategories(projectId: Types.ObjectId) {
  const count = await PhysicalCategory.countDocuments({ projectId });
  if (count > 0) return;
  await PhysicalCategory.insertMany(
    DEFAULT_PHYSICAL_CATEGORIES.map((name, i) => ({ projectId, name, order: i })),
  );
}

physicalRouter.get(
  '/categories',
  ah(async (req, res) => {
    await ensureDefaultCategories(req.project!._id);
    const docs = await PhysicalCategory.find({ projectId: req.project!._id }).sort({ order: 1, createdAt: 1 }).lean();
    res.json({ categories: docs.map(categoryJson) });
  }),
);

physicalRouter.post(
  '/categories',
  ...requirePermission('materials:manage'),
  ah(async (req, res) => {
    const name = String(req.body?.name ?? '').trim();
    if (!name) throw new AppError(400, 'bad_request', '分类名称不能为空');
    const maxOrder = await PhysicalCategory.findOne({ projectId: req.project!._id }).sort({ order: -1 }).lean();
    const doc = await PhysicalCategory.create({
      projectId: req.project!._id,
      name,
      order: (maxOrder?.order ?? -1) + 1,
    });
    res.status(201).json({ category: categoryJson(doc) });
  }),
);

// 注意：/categories/reorder 必须注册在 /categories/:catId 之前，否则会被 :catId 捕获
physicalRouter.patch(
  '/categories/reorder',
  ...requirePermission('materials:manage'),
  ah(async (req, res) => {
    const order = req.body?.order;
    if (!Array.isArray(order) || !order.every((x) => typeof x === 'string')) {
      throw new AppError(400, 'bad_request', 'order 必须为分类 id 数组');
    }
    const ids = order as string[];
    await Promise.all(
      ids.map((id, i) =>
        PhysicalCategory.updateOne({ _id: id, projectId: req.project!._id }, { $set: { order: i } }),
      ),
    );
    const docs = await PhysicalCategory.find({ projectId: req.project!._id }).sort({ order: 1 }).lean();
    res.json({ categories: docs.map(categoryJson) });
  }),
);

physicalRouter.patch(
  '/categories/:catId',
  ...requirePermission('materials:manage'),
  ah(async (req, res) => {
    const doc = await PhysicalCategory.findOne({ _id: req.params.catId, projectId: req.project!._id });
    if (!doc) throw new AppError(404, 'not_found', '分类不存在');
    if (typeof req.body?.name === 'string' && req.body.name.trim()) doc.name = req.body.name.trim();
    await doc.save();
    res.json({ category: categoryJson(doc) });
  }),
);

physicalRouter.delete(
  '/categories/:catId',
  ...requirePermission('materials:manage'),
  ah(async (req, res) => {
    const doc = await PhysicalCategory.findOne({ _id: req.params.catId, projectId: req.project!._id });
    if (!doc) throw new AppError(404, 'not_found', '分类不存在');
    const used = await PhysicalItem.countDocuments({ projectId: req.project!._id, categoryId: doc._id });
    if (used > 0) throw new AppError(400, 'bad_request', '该分类下仍有物资，无法删除');
    await doc.deleteOne();
    res.json({ ok: true });
  }),
);

// ---------- 物资条目 ----------

physicalRouter.get(
  '/items',
  ah(async (req, res) => {
    const { categoryId, status, responsibleId, responsibleKind, responsibleTargetId, tag, sort, order } = req.query;
    const filter: Record<string, unknown> = { projectId: req.project!._id };
    if (categoryId) {
      const cid = String(categoryId);
      // 原值进 Mongo filter 可注入操作符（qs 可传 {$ne:...}）；先校验 ObjectId
      if (!isValidObjectId(cid)) throw new AppError(400, 'bad_request', '筛选参数无效');
      filter.categoryId = cid;
    }
    if (status && PHYSICAL_ITEM_STATUSES.includes(status as PhysicalItemStatus)) filter.status = status;
    const people = await loadProjectPeople(req.project!._id);
    if (responsibleId !== undefined || responsibleKind !== undefined || responsibleTargetId !== undefined) {
      const ref = parsePersonRef(responsibleId !== undefined
        ? { kind: 'user', id: responsibleId } : { kind: responsibleKind, id: responsibleTargetId });
      if (ref.kind === 'user') filter.$or = [{ responsibleId: ref.id },
        { responsibleExternalMemberId: { $in: people.externalIdsFor(String(ref.id)) } }];
      else filter.responsibleExternalMemberId = ref.id;
    }
    if (tag) filter.tags = String(tag);

    const sortField = sort === 'status' ? 'status' : sort === 'plannedQty' ? 'plannedQty' : 'name';
    const sortDir = order === 'desc' ? -1 : 1;

    const docs = await PhysicalItem.find(filter).sort({ [sortField]: sortDir, createdAt: -1 }).lean();

    res.json({ items: docs.map((d) => itemJson(d, people)) });
  }),
);

physicalRouter.post(
  '/items',
  ...requirePermission('materials:manage'),
  ah(async (req, res) => {
    const b = req.body ?? {};
    const name = String(b.name ?? '').trim();
    if (!name) throw new AppError(400, 'bad_request', '物资名称不能为空');
    const categoryId = b.categoryId;
    if (!categoryId || !Types.ObjectId.isValid(categoryId)) {
      throw new AppError(400, 'bad_request', '分类无效');
    }
    const cat = await PhysicalCategory.findOne({ _id: categoryId, projectId: req.project!._id });
    if (!cat) throw new AppError(400, 'bad_request', '分类不存在');

    const responsible = await parseResponsible(req);
    const doc = await PhysicalItem.create({
      projectId: req.project!._id,
      categoryId,
      name,
      spec: String(b.spec ?? '').trim(),
      unit: String(b.unit ?? '个').trim() || '个',
      plannedQty: assertNonNegInt(b.plannedQty ?? 0, '计划数量'),
      onHandQty: assertNonNegInt(b.onHandQty ?? 0, '在库数量'),
      usedQty: assertNonNegInt(b.usedQty ?? 0, '使用数量'),
      lostQty: assertNonNegInt(b.lostQty ?? 0, '损耗数量'),
      status: PHYSICAL_ITEM_STATUSES.includes(b.status) ? b.status : 'planned',
      ...responsible,
      location: String(b.location ?? '').trim(),
      tags: Array.isArray(b.tags) ? b.tags.map((t: unknown) => String(t).trim()).filter(Boolean) : [],
      note: String(b.note ?? '').trim(),
      createdBy: req.userId,
    });

    res.status(201).json({ item: itemJson(doc, await loadProjectPeople(req.project!._id)) });
  }),
);

async function parseResponsible(req: Request, old?: { responsibleId?: Types.ObjectId | null; responsibleExternalMemberId?: Types.ObjectId | null }) {
  const { responsible, responsibleId } = req.body ?? {};
  if (responsible !== undefined && responsibleId !== undefined) throw new AppError(400, 'bad_request', '请只提交一种负责人格式');
  const value = responsible !== undefined ? responsible : responsibleId ? { kind: 'user', id: responsibleId } : null;
  if (value === null) return { responsibleId: null, responsibleExternalMemberId: null };
  const ref = parsePersonRef(value);
  const oldId = ref.kind === 'user' ? old?.responsibleId : old?.responsibleExternalMemberId;
  if (!oldId?.equals(ref.id)) await assertAssignablePerson(req.project!._id, ref);
  return { responsibleId: ref.kind === 'user' ? ref.id : null, responsibleExternalMemberId: ref.kind === 'external' ? ref.id : null };
}

async function loadItem(req: Request) {
  const it = await PhysicalItem.findOne({ _id: req.params.itemId, projectId: req.project!._id });
  if (!it) throw new AppError(404, 'not_found', '物资不存在');
  return it;
}

physicalRouter.get(
  '/items/:itemId',
  ah(async (req, res) => {
    const it = await loadItem(req);
    res.json({ item: itemJson(it, await loadProjectPeople(req.project!._id)) });
  }),
);

physicalRouter.patch(
  '/items/:itemId',
  ...requirePermission('materials:manage'),
  ah(async (req, res) => {
    const it = await loadItem(req);
    const b = req.body ?? {};
    if (typeof b.name === 'string' && b.name.trim()) it.name = b.name.trim();
    if (typeof b.spec === 'string') it.spec = b.spec.trim();
    if (typeof b.unit === 'string' && b.unit.trim()) it.unit = b.unit.trim();
    if (b.plannedQty !== undefined) it.plannedQty = assertNonNegInt(b.plannedQty, '计划数量');
    if (b.onHandQty !== undefined) it.onHandQty = assertNonNegInt(b.onHandQty, '在库数量');
    if (b.usedQty !== undefined) it.usedQty = assertNonNegInt(b.usedQty, '使用数量');
    if (b.lostQty !== undefined) it.lostQty = assertNonNegInt(b.lostQty, '损耗数量');
    if (b.status !== undefined) {
      if (!PHYSICAL_ITEM_STATUSES.includes(b.status)) throw new AppError(400, 'bad_request', '状态无效');
      it.status = b.status;
    }
    if (b.location !== undefined) it.location = String(b.location).trim();
    if (b.note !== undefined) it.note = String(b.note).trim();
    if (Array.isArray(b.tags)) it.tags = b.tags.map((t: unknown) => String(t).trim()).filter(Boolean);
    if (b.responsibleId !== undefined || b.responsible !== undefined) it.set(await parseResponsible(req, it));
    if (b.categoryId !== undefined) {
      const cat = await PhysicalCategory.findOne({ _id: b.categoryId, projectId: req.project!._id });
      if (!cat) throw new AppError(400, 'bad_request', '分类不存在');
      it.categoryId = cat._id;
    }
    await it.save();
    res.json({ item: itemJson(it, await loadProjectPeople(req.project!._id)) });
  }),
);

physicalRouter.delete(
  '/items/:itemId',
  ...requirePermission('materials:manage'),
  ah(async (req, res) => {
    const it = await loadItem(req);
    await PhysicalItemLog.deleteMany({ itemId: it._id });
    // 解除交付单对该实物的引用但不删除交付追溯记录
    await MaterialDelivery.updateMany({ projectId: req.project!._id, physicalItemId: it._id }, { $set: { physicalItemId: null } });
    await it.deleteOne();
    res.json({ ok: true });
  }),
);

// ---------- 数量变动 / 日志 ----------

physicalRouter.post(
  '/items/:itemId/log',
  ...requirePermission('materials:manage'),
  ah(async (req, res) => {
    const it = await loadItem(req);
    const b = req.body ?? {};
    const type = String(b.type ?? '');
    const note = String(b.note ?? '').trim();
    if (type !== 'adjust_on_hand' && type !== 'adjust_used' && type !== 'adjust_lost' && type !== 'status_change') {
      throw new AppError(400, 'bad_request', '日志类型无效');
    }

    if (type === 'status_change') {
      const newStatus = b.status;
      if (!PHYSICAL_ITEM_STATUSES.includes(newStatus)) throw new AppError(400, 'bad_request', '状态无效');
      it.status = newStatus;
      await it.save();
      await PhysicalItemLog.create({ itemId: it._id, projectId: req.project!._id, type, qty: 0, status: newStatus, note, operatorId: req.userId });
    } else {
      const delta = Number(b.delta);
      if (!Number.isFinite(delta) || Math.floor(delta) !== delta) {
        throw new AppError(400, 'bad_request', '变动量必须为整数');
      }
      const field = type === 'adjust_on_hand' ? 'onHandQty' : type === 'adjust_used' ? 'usedQty' : 'lostQty';
      const next = it[field] + delta;
      if (next < 0) throw new AppError(400, 'bad_request', '数量不能为负');
      it[field] = next;
      await it.save();
      await PhysicalItemLog.create({ itemId: it._id, projectId: req.project!._id, type, qty: delta, note, operatorId: req.userId });
    }

    res.json({ item: itemJson(it, await loadProjectPeople(req.project!._id)) });
  }),
);

physicalRouter.get(
  '/items/:itemId/logs',
  ah(async (req, res) => {
    const it = await loadItem(req);
    const docs = await PhysicalItemLog.find({ itemId: it._id }).sort({ createdAt: -1 }).limit(100).lean();
    const nameMap = await memberNameMap(req.project!._id, docs.map((d) => d.operatorId));
    res.json({
      logs: docs.map((d) => {
        // lean() 的返回类型不含 timestamps 字段，运行时实际存在
        const createdAt = (d as unknown as { createdAt: Date }).createdAt;
        return {
          id: d._id.toString(),
          type: d.type,
          qty: d.qty,
          status: d.status ?? null,
          note: d.note,
          operator: { userId: d.operatorId.toString(), name: nameMap.get(d.operatorId.toString()) ?? '未知' },
          createdAt,
        };
      }),
    });
  }),
);

// ---------- 汇总 ----------

physicalRouter.get(
  '/summary',
  ah(async (req, res) => {
    const items = await PhysicalItem.find({ projectId: req.project!._id }).lean();
    const total = { planned: 0, onHand: 0, used: 0, lost: 0, count: items.length };
    const byCategory = new Map<string, { planned: number; onHand: number; used: number; lost: number; count: number }>();
    for (const it of items) {
      total.planned += it.plannedQty;
      total.onHand += it.onHandQty;
      total.used += it.usedQty;
      total.lost += it.lostQty;
      const key = it.categoryId.toString();
      const c = byCategory.get(key) ?? { planned: 0, onHand: 0, used: 0, lost: 0, count: 0 };
      c.planned += it.plannedQty;
      c.onHand += it.onHandQty;
      c.used += it.usedQty;
      c.lost += it.lostQty;
      c.count += 1;
      byCategory.set(key, c);
    }
    res.json({
      total,
      byCategory: [...byCategory.entries()].map(([categoryId, v]) => ({ categoryId, ...v })),
    });
  }),
);

// ---------- 送印 / 交付批次追踪（M2） ----------

function deliveryViewCtx(req: Request): DeliveryViewContext {
  const perms = req.myPermissions;
  const canViewFinance =
    Boolean(req.user?.isSuperAdmin) ||
    Boolean(perms?.has('project:manage')) ||
    Boolean(perms?.has('finance:manage'));
  return {
    viewer: {
      userId: req.userId!,
      roleName: req.membership?.roleName ?? null,
      isSuperAdmin: req.user?.isSuperAdmin ?? false,
    },
    canViewFinance,
  };
}

physicalRouter.get(
  '/deliveries',
  ah(async (req, res) => {
    const filter: Record<string, unknown> = { projectId: req.project!._id };
    if (req.query.resourceId) {
      const rid = String(req.query.resourceId);
      if (!isValidObjectId(rid)) throw new AppError(400, 'bad_request', '筛选参数无效');
      filter.resourceId = rid;
    }
    if (req.query.physicalItemId) {
      const pid = String(req.query.physicalItemId);
      if (!isValidObjectId(pid)) throw new AppError(400, 'bad_request', '筛选参数无效');
      filter.physicalItemId = pid;
    }
    if (req.query.kind && MATERIAL_DELIVERY_KINDS.includes(req.query.kind as MaterialDeliveryKind)) {
      filter.kind = req.query.kind;
    }
    if (req.query.status && MATERIAL_DELIVERY_STATUSES.includes(req.query.status as MaterialDeliveryStatus)) {
      filter.status = req.query.status;
    }
    const docs = await MaterialDelivery.find(filter).sort({ createdAt: -1 }).lean();
    let serialized = await serializeDeliveries(req.project!._id, docs, deliveryViewCtx(req));
    if (req.query.needsAttention === 'true') {
      serialized = serialized.filter((d) => Boolean(d.progress?.needsAttention));
    }
    res.json({ deliveries: serialized });
  }),
);

// ---------- 分批验收与差异结案（M3） ----------

physicalRouter.post(
  '/receipts/batch',
  ...requirePermission('materials:manage'),
  ah(async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const out = await createBatchMaterialReceipts({
      projectId: req.project!._id,
      userId: req.userId!,
      userName: req.user!.name,
      clientOpId: typeof body.clientOpId === 'string' ? body.clientOpId : undefined,
      entries: Array.isArray(body.entries) ? (body.entries as Array<Record<string, unknown>>) : [],
    });
    res.status(201).json(out);
  }),
);

physicalRouter.get(
  '/deliveries/:deliveryId/receipts',
  ah(async (req, res) => {
    if (!isValidObjectId(req.params.deliveryId)) throw new AppError(404, 'not_found', '送印/交付批次不存在');
    const delivery = await MaterialDelivery.findOne({ _id: req.params.deliveryId, projectId: req.project!._id }).lean();
    if (!delivery) throw new AppError(404, 'not_found', '送印/交付批次不存在');
    const [docs, progressMap] = await Promise.all([
      MaterialReceipt.find({ projectId: req.project!._id, deliveryId: delivery._id }).sort({ createdAt: -1 }).lean(),
      computeDeliveryProgressMap(req.project!._id, [delivery]),
    ]);
    res.json({
      receipts: await serializeReceipts(req.project!._id, docs),
      progress: progressMap.get(String(delivery._id))!,
    });
  }),
);

physicalRouter.post(
  '/deliveries/:deliveryId/receipts',
  ...requirePermission('materials:manage'),
  ah(async (req, res) => {
    const out = await createMaterialReceipt({
      projectId: req.project!._id,
      deliveryId: req.params.deliveryId,
      userId: req.userId!,
      userName: req.user!.name,
      body: (req.body ?? {}) as Record<string, unknown>,
    });
    res.status(out.deduplicated ? 200 : 201).json(out);
  }),
);

physicalRouter.post(
  '/deliveries/:deliveryId/receipts/:receiptId/reverse',
  ...requirePermission('materials:manage'),
  ah(async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const out = await reverseMaterialReceipt({
      projectId: req.project!._id,
      deliveryId: req.params.deliveryId,
      receiptId: req.params.receiptId,
      userId: req.userId!,
      userName: req.user!.name,
      reason: String(body.reason ?? ''),
      clientOpId: typeof body.clientOpId === 'string' ? body.clientOpId : undefined,
    });
    res.status(out.deduplicated ? 200 : 201).json(out);
  }),
);

physicalRouter.post(
  '/deliveries/:deliveryId/defects/:defectId/resolve',
  ...requirePermission('materials:manage'),
  ah(async (req, res) => {
    const out = await resolveReceiptDefect({
      projectId: req.project!._id,
      deliveryId: req.params.deliveryId,
      defectId: req.params.defectId,
      userId: req.userId!,
      userName: req.user!.name,
      body: (req.body ?? {}) as Record<string, unknown>,
    });
    res.json(out);
  }),
);

physicalRouter.post(
  '/deliveries',
  ...requirePermission('materials:manage'),
  ah(async (req, res) => {
    const delivery = await createMaterialDelivery({
      projectId: req.project!._id,
      userId: req.userId!,
      userName: req.user!.name,
      ctx: deliveryViewCtx(req),
      body: (req.body ?? {}) as Record<string, unknown>,
    });
    res.status(201).json({ delivery });
  }),
);

physicalRouter.get(
  '/deliveries/:deliveryId',
  ah(async (req, res) => {
    if (!isValidObjectId(req.params.deliveryId)) throw new AppError(404, 'not_found', '送印/交付批次不存在');
    const doc = await MaterialDelivery.findOne({ _id: req.params.deliveryId, projectId: req.project!._id }).lean();
    if (!doc) throw new AppError(404, 'not_found', '送印/交付批次不存在');
    const [delivery] = await serializeDeliveries(req.project!._id, [doc], deliveryViewCtx(req));
    res.json({ delivery });
  }),
);

physicalRouter.patch(
  '/deliveries/:deliveryId',
  ...requirePermission('materials:manage'),
  ah(async (req, res) => {
    const delivery = await updateMaterialDelivery({
      projectId: req.project!._id,
      deliveryId: req.params.deliveryId,
      ctx: deliveryViewCtx(req),
      body: (req.body ?? {}) as Record<string, unknown>,
    });
    res.json({ delivery });
  }),
);

physicalRouter.post(
  '/deliveries/:deliveryId/upgrade',
  ...requirePermission('materials:manage'),
  ah(async (req, res) => {
    const out = await upgradeMaterialDelivery({
      projectId: req.project!._id,
      deliveryId: req.params.deliveryId,
      userId: req.userId!,
      userName: req.user!.name,
      ctx: deliveryViewCtx(req),
      body: (req.body ?? {}) as Record<string, unknown>,
    });
    res.status(out.mode === 'reprint_batch' ? 201 : 200).json(out);
  }),
);

physicalRouter.delete(
  '/deliveries/:deliveryId',
  ...requirePermission('materials:manage'),
  ah(async (req, res) => {
    if (!isValidObjectId(req.params.deliveryId)) throw new AppError(404, 'not_found', '送印/交付批次不存在');
    const doc = await MaterialDelivery.findOne({ _id: req.params.deliveryId, projectId: req.project!._id });
    if (!doc) throw new AppError(404, 'not_found', '送印/交付批次不存在');
    if (doc.status !== 'cancelled') {
      throw new AppError(409, 'delivery_not_cancelled', '仅已取消的交付批次可彻底删除，请先将状态改为已取消');
    }
    await doc.deleteOne();
    res.json({ ok: true });
  }),
);
