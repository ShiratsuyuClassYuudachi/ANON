import { badRequest, bodyObj, currentUser, err, json, nameOf, notFound, nowIso, requireProject, uid } from '../helpers';
import { assertAssignable, linkedUser, parseRef, requirePeoplePermission } from '../people';
import { def, type Route } from '../router';
import type { Ctx, Db, DbMaterialDelivery, DbPhysicalItem } from '../types';
import type { MaterialDeliveryKind, MaterialDeliveryStatus, PhysicalItemStatus } from '../../types';

const STATUSES: PhysicalItemStatus[] = ['planned', 'in_stock', 'in_use', 'returned', 'disposed'];
const DELIVERY_KINDS: MaterialDeliveryKind[] = ['print_production', 'digital_release'];
const DELIVERY_STATUSES: MaterialDeliveryStatus[] = ['ordered', 'in_production', 'partially_received', 'completed', 'cancelled'];

function deliveriesOf(db: Db): DbMaterialDelivery[] {
  if (!db.materialDeliveries) db.materialDeliveries = [];
  return db.materialDeliveries;
}

function serializeDemoDelivery(db: Db, d: DbMaterialDelivery) {
  const res = db.resources.find((r) => r.id === d.resourceId && r.projectId === d.projectId);
  const vers = db.versions.filter((v) => v.resourceId === d.resourceId).sort((a, b) => b.version - a.version);
  const latestVer = vers[0]?.version ?? d.lockedVersion;
  const lockedFile = d.lockedFileId ? db.files[d.lockedFileId] : null;
  const physical = d.physicalItemId ? db.physicalItems.find((p) => p.id === d.physicalItemId) : null;
  const external = db.externalMembers.find((p) => p.projectId === d.projectId && p.id === d.responsibleExternalMemberId);
  const userId = d.responsibleId || (external ? linkedUser(db, d.projectId, external.id) : null);
  const tx = d.depositTransactionId ? db.transactions.find((t) => t.id === d.depositTransactionId && t.projectId === d.projectId) : null;

  return {
    id: d.id,
    projectId: d.projectId,
    kind: d.kind,
    resourceId: d.resourceId,
    resource: res
      ? { id: res.id, name: res.name, typeId: res.typeId, visible: true, latestVersion: latestVer }
      : { id: d.resourceId, name: '受限资料', typeId: null, visible: false, latestVersion: null },
    resourceVersionId: d.resourceVersionId,
    lockedVersion: d.lockedVersion,
    lockedFile: lockedFile && d.lockedFileId
      ? { id: d.lockedFileId, filename: lockedFile.filename, mime: lockedFile.mime, size: lockedFile.size }
      : null,
    hasNewerVersion: Boolean(res && latestVer > d.lockedVersion),
    physicalItemId: d.physicalItemId,
    physicalItem: physical
      ? { id: physical.id, name: physical.name, unit: physical.unit, plannedQty: physical.plannedQty, onHandQty: physical.onHandQty, status: physical.status }
      : null,
    vendorName: d.vendorName,
    channel: d.channel,
    releaseAt: d.releaseAt,
    specNote: d.specNote,
    orderedQty: d.orderedQty,
    receivedQty: d.receivedQty,
    unit: d.unit || '份',
    promisedAt: d.promisedAt,
    responsible: userId
      ? { kind: 'user', id: userId, userId, name: nameOf(db, userId) }
      : external
        ? { kind: 'external', id: external.id, userId: null, name: external.name }
        : null,
    status: d.status,
    depositTransaction: tx
      ? { id: tx.id, restricted: false, type: tx.type, amountCents: tx.amountCents, note: tx.note, createdAt: tx.createdAt }
      : null,
    note: d.note,
    revisionHistory: (d.revisionHistory ?? []).map((rev) => ({
      ...rev,
      changedByName: nameOf(db, rev.changedBy),
    })),
    parentDeliveryId: d.parentDeliveryId,
    createdBy: d.createdBy,
    createdAt: d.createdAt,
    updatedAt: d.updatedAt,
  };
}

function itemJson(db: Db, it: DbPhysicalItem) {
  const external = db.externalMembers.find((p) => p.projectId === it.projectId && p.id === it.responsibleExternalMemberId);
  const userId = it.responsibleId || (external ? linkedUser(db, it.projectId, external.id) : null);
  return {
    id: it.id,
    categoryId: it.categoryId,
    name: it.name,
    spec: it.spec,
    unit: it.unit,
    plannedQty: it.plannedQty,
    onHandQty: it.onHandQty,
    usedQty: it.usedQty,
    lostQty: it.lostQty,
    status: it.status,
    responsible: userId ? { kind: 'user', id: userId, userId, name: nameOf(db, userId) }
      : external ? { kind: 'external', id: external.id, userId: null, name: external.name } : null,
    location: it.location,
    tags: it.tags,
    note: it.note,
    createdBy: it.createdBy,
    createdAt: it.createdAt,
    updatedAt: it.updatedAt,
  };
}

function findItem(ctx: Ctx): DbPhysicalItem {
  const { db, params } = ctx;
  const it = db.physicalItems.find((x) => x.id === params.iid && x.projectId === params.pid);
  if (!it) throw notFound('物资不存在');
  return it;
}

function nonNegInt(v: unknown, field: string): number {
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0 || Math.floor(n) !== n) throw badRequest(`${field} 必须为非负整数`);
  return n;
}

function parseResponsible(ctx: Ctx, body: Record<string, unknown>, old?: DbPhysicalItem) {
  if (body.responsible !== undefined && body.responsibleId !== undefined) throw badRequest('请只提交一种负责人格式');
  const value = body.responsible !== undefined ? body.responsible : body.responsibleId ? { kind: 'user', id: body.responsibleId } : null;
  if (value === null) return { responsibleId: null, responsibleExternalMemberId: null };
  const ref = parseRef(value);
  if ((ref.kind === 'user' ? old?.responsibleId : old?.responsibleExternalMemberId) !== ref.id) assertAssignable(ctx, ref);
  return { responsibleId: ref.kind === 'user' ? ref.id : null, responsibleExternalMemberId: ref.kind === 'external' ? ref.id : null };
}

export const physicalRoutes: Route[] = [
  // /categories/reorder 须先于 /categories/:cid
  def('GET', '/api/projects/:pid/physical/categories', async (ctx) => {
    const { db, params } = ctx;
    requireProject(ctx);
    const categories = db.physicalCategories
      .filter((c) => c.projectId === params.pid)
      .sort((a, b) => a.order - b.order || new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime())
      .map((c) => ({ id: c.id, name: c.name, order: c.order }));
    return json({ categories });
  }),

  def('POST', '/api/projects/:pid/physical/categories', async (ctx) => {
    const { db, params } = ctx;
    requireProject(ctx);
    const name = String(bodyObj(ctx).name ?? '').trim();
    if (!name) return badRequest('分类名称不能为空');
    const maxOrder = db.physicalCategories.filter((c) => c.projectId === params.pid).reduce((m, c) => Math.max(m, c.order), -1);
    const c = { id: uid(), projectId: params.pid, name, order: maxOrder + 1, createdAt: nowIso() };
    db.physicalCategories.push(c);
    return json({ category: { id: c.id, name: c.name, order: c.order } }, 201);
  }),

  def('PATCH', '/api/projects/:pid/physical/categories/reorder', async (ctx) => {
    const { db, params } = ctx;
    requireProject(ctx);
    const order = bodyObj(ctx).order;
    if (!Array.isArray(order) || !order.every((x) => typeof x === 'string')) return badRequest('order 必须为分类 id 数组');
    for (const [i, id] of (order as string[]).entries()) {
      const c = db.physicalCategories.find((x) => x.id === id && x.projectId === params.pid);
      if (c) c.order = i;
    }
    const categories = db.physicalCategories
      .filter((c) => c.projectId === params.pid)
      .sort((a, b) => a.order - b.order)
      .map((c) => ({ id: c.id, name: c.name, order: c.order }));
    return json({ categories });
  }),

  def('PATCH', '/api/projects/:pid/physical/categories/:cid', async (ctx) => {
    const { db, params } = ctx;
    requireProject(ctx);
    const c = db.physicalCategories.find((x) => x.id === params.cid && x.projectId === params.pid);
    if (!c) return notFound('分类不存在');
    const name = bodyObj(ctx).name;
    if (typeof name === 'string' && name.trim()) c.name = name.trim();
    return json({ category: { id: c.id, name: c.name, order: c.order } });
  }),

  def('DELETE', '/api/projects/:pid/physical/categories/:cid', async (ctx) => {
    const { db, params } = ctx;
    requireProject(ctx);
    const c = db.physicalCategories.find((x) => x.id === params.cid && x.projectId === params.pid);
    if (!c) return notFound('分类不存在');
    if (db.physicalItems.some((it) => it.categoryId === c.id)) return badRequest('该分类下仍有物资，无法删除');
    db.physicalCategories.splice(db.physicalCategories.indexOf(c), 1);
    return json({ ok: true });
  }),

  def('GET', '/api/projects/:pid/physical/items', async (ctx) => {
    const { db, params, query } = ctx;
    requireProject(ctx);
    const categoryId = query.get('categoryId');
    const status = query.get('status');
    const responsibleId = query.get('responsibleId') ?? query.get('responsibleTargetId');
    const kind = query.get('responsibleKind') ?? 'user';
    const tag = query.get('tag');
    const sortField = query.get('sort') === 'status' ? 'status' : query.get('sort') === 'plannedQty' ? 'plannedQty' : 'name';
    const dir = query.get('order') === 'desc' ? -1 : 1;
    const items = db.physicalItems
      .filter((it) => it.projectId === params.pid)
      .filter((it) => !categoryId || it.categoryId === categoryId)
      .filter((it) => !status || it.status === status)
      .filter((it) => !responsibleId || (kind === 'external' ? it.responsibleExternalMemberId === responsibleId : itemJson(db, it).responsible?.userId === responsibleId))
      .filter((it) => !tag || it.tags.includes(tag))
      .sort((a, b) => {
        const av = a[sortField];
        const bv = b[sortField];
        const cmp = typeof av === 'number' && typeof bv === 'number' ? av - bv : String(av).localeCompare(String(bv));
        return cmp * dir || new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
      });
    return json({ items: items.map((it) => itemJson(db, it)) });
  }),

  def('POST', '/api/projects/:pid/physical/items', async (ctx) => {
    const { db, params } = ctx;
    requirePeoplePermission(ctx, 'materials:manage');
    const b = bodyObj(ctx);
    const name = String(b.name ?? '').trim();
    if (!name) return badRequest('物资名称不能为空');
    const categoryId = String(b.categoryId ?? '');
    if (!db.physicalCategories.some((c) => c.id === categoryId && c.projectId === params.pid)) return badRequest('分类不存在');
    const responsible = parseResponsible(ctx, b);
    const it: DbPhysicalItem = {
      id: uid(),
      projectId: params.pid,
      categoryId,
      name,
      spec: String(b.spec ?? '').trim(),
      unit: String(b.unit ?? '个').trim() || '个',
      plannedQty: nonNegInt(b.plannedQty ?? 0, '计划数量'),
      onHandQty: nonNegInt(b.onHandQty ?? 0, '在库数量'),
      usedQty: nonNegInt(b.usedQty ?? 0, '使用数量'),
      lostQty: nonNegInt(b.lostQty ?? 0, '损耗数量'),
      status: STATUSES.includes(b.status as PhysicalItemStatus) ? (b.status as PhysicalItemStatus) : 'planned',
      ...responsible,
      location: String(b.location ?? '').trim(),
      tags: Array.isArray(b.tags) ? b.tags.map((t: unknown) => String(t).trim()).filter(Boolean) : [],
      note: String(b.note ?? '').trim(),
      createdBy: currentUser(db).id,
      createdAt: nowIso(),
      updatedAt: nowIso(),
    };
    db.physicalItems.push(it);
    return json({ item: itemJson(db, it) }, 201);
  }),

  def('GET', '/api/projects/:pid/physical/items/:iid', async (ctx) => {
    requireProject(ctx);
    return json({ item: itemJson(ctx.db, findItem(ctx)) });
  }),

  def('PATCH', '/api/projects/:pid/physical/items/:iid', async (ctx) => {
    const { db, params } = ctx;
    requirePeoplePermission(ctx, 'materials:manage');
    const it = findItem(ctx);
    const b = bodyObj(ctx);
    const responsible = b.responsible !== undefined || b.responsibleId !== undefined ? parseResponsible(ctx, b, it) : {};
    if (typeof b.name === 'string' && b.name.trim()) it.name = b.name.trim();
    if (typeof b.spec === 'string') it.spec = b.spec.trim();
    if (typeof b.unit === 'string' && b.unit.trim()) it.unit = b.unit.trim();
    if (b.plannedQty !== undefined) it.plannedQty = nonNegInt(b.plannedQty, '计划数量');
    if (b.onHandQty !== undefined) it.onHandQty = nonNegInt(b.onHandQty, '在库数量');
    if (b.usedQty !== undefined) it.usedQty = nonNegInt(b.usedQty, '使用数量');
    if (b.lostQty !== undefined) it.lostQty = nonNegInt(b.lostQty, '损耗数量');
    if (b.status !== undefined) {
      if (!STATUSES.includes(b.status as PhysicalItemStatus)) return badRequest('状态无效');
      it.status = b.status as PhysicalItemStatus;
    }
    if (b.location !== undefined) it.location = String(b.location).trim();
    if (b.note !== undefined) it.note = String(b.note).trim();
    if (Array.isArray(b.tags)) it.tags = b.tags.map((t: unknown) => String(t).trim()).filter(Boolean);
    Object.assign(it, responsible);
    if (b.categoryId !== undefined) {
      if (!db.physicalCategories.some((c) => c.id === b.categoryId && c.projectId === params.pid)) return badRequest('分类不存在');
      it.categoryId = String(b.categoryId);
    }
    it.updatedAt = nowIso();
    return json({ item: itemJson(db, it) });
  }),

  def('DELETE', '/api/projects/:pid/physical/items/:iid', async (ctx) => {
    const { db } = ctx;
    requirePeoplePermission(ctx, 'materials:manage');
    const it = findItem(ctx);
    db.physicalLogs = db.physicalLogs.filter((l) => l.itemId !== it.id);
    for (const d of deliveriesOf(db)) {
      if (d.projectId === it.projectId && d.physicalItemId === it.id) d.physicalItemId = null;
    }
    db.physicalItems.splice(db.physicalItems.indexOf(it), 1);
    return json({ ok: true });
  }),

  def('POST', '/api/projects/:pid/physical/items/:iid/log', async (ctx) => {
    const { db, params } = ctx;
    requirePeoplePermission(ctx, 'materials:manage');
    const it = findItem(ctx);
    const b = bodyObj(ctx);
    const type = String(b.type ?? '');
    const note = String(b.note ?? '').trim();
    if (!['adjust_on_hand', 'adjust_used', 'adjust_lost', 'status_change'].includes(type)) return badRequest('日志类型无效');
    if (type === 'status_change') {
      const status = b.status as PhysicalItemStatus;
      if (!STATUSES.includes(status)) return badRequest('状态无效');
      it.status = status;
      it.updatedAt = nowIso();
      db.physicalLogs.push({ id: uid(), projectId: params.pid, itemId: it.id, type, qty: 0, status, note, operatorId: currentUser(db).id, createdAt: nowIso() });
    } else {
      const delta = Number(b.delta);
      if (!Number.isFinite(delta) || Math.floor(delta) !== delta) return badRequest('变动量必须为整数');
      const field = type === 'adjust_on_hand' ? 'onHandQty' : type === 'adjust_used' ? 'usedQty' : 'lostQty';
      if (it[field] + delta < 0) return badRequest('数量不能为负');
      it[field] += delta;
      it.updatedAt = nowIso();
      db.physicalLogs.push({ id: uid(), projectId: params.pid, itemId: it.id, type, qty: delta, status: null, note, operatorId: currentUser(db).id, createdAt: nowIso() });
    }
    return json({ item: itemJson(db, it) });
  }),

  def('GET', '/api/projects/:pid/physical/items/:iid/logs', async (ctx) => {
    const { db } = ctx;
    requireProject(ctx);
    const it = findItem(ctx);
    const logs = db.physicalLogs
      .filter((l) => l.itemId === it.id)
      .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
      .slice(0, 100)
      .map((l) => ({
        id: l.id,
        type: l.type,
        qty: l.qty,
        status: l.status,
        note: l.note,
        operator: { userId: l.operatorId, name: nameOf(db, l.operatorId) },
        createdAt: l.createdAt,
      }));
    return json({ logs });
  }),

  // 不带信封的 PhysicalSummary（与后端一致）
  def('GET', '/api/projects/:pid/physical/summary', async (ctx) => {
    const { db, params } = ctx;
    requireProject(ctx);
    const items = db.physicalItems.filter((it) => it.projectId === params.pid);
    const total = { planned: 0, onHand: 0, used: 0, lost: 0, count: items.length };
    const byCategory = new Map<string, { planned: number; onHand: number; used: number; lost: number; count: number }>();
    for (const it of items) {
      total.planned += it.plannedQty;
      total.onHand += it.onHandQty;
      total.used += it.usedQty;
      total.lost += it.lostQty;
      const c = byCategory.get(it.categoryId) ?? { planned: 0, onHand: 0, used: 0, lost: 0, count: 0 };
      c.planned += it.plannedQty;
      c.onHand += it.onHandQty;
      c.used += it.usedQty;
      c.lost += it.lostQty;
      c.count += 1;
      byCategory.set(it.categoryId, c);
    }
    return json({ total, byCategory: [...byCategory.entries()].map(([categoryId, v]) => ({ categoryId, ...v })) });
  }),

  // ---------- 送印 / 交付批次追踪（M2） ----------
  def('GET', '/api/projects/:pid/physical/deliveries', async (ctx) => {
    const { db, params, query } = ctx;
    requireProject(ctx);
    const rid = query.get('resourceId');
    const pid = query.get('physicalItemId');
    const kind = query.get('kind');
    const status = query.get('status');
    const list = deliveriesOf(db)
      .filter((d) => d.projectId === params.pid)
      .filter((d) => !rid || d.resourceId === rid)
      .filter((d) => !pid || d.physicalItemId === pid)
      .filter((d) => !kind || d.kind === kind)
      .filter((d) => !status || d.status === status)
      .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
    return json({ deliveries: list.map((d) => serializeDemoDelivery(db, d)) });
  }),

  def('POST', '/api/projects/:pid/physical/deliveries', async (ctx) => {
    const { db, params } = ctx;
    requirePeoplePermission(ctx, 'materials:manage');
    const b = bodyObj(ctx);
    const kind: MaterialDeliveryKind = DELIVERY_KINDS.includes(b.kind as MaterialDeliveryKind)
      ? (b.kind as MaterialDeliveryKind)
      : 'print_production';
    const resource = db.resources.find((r) => r.id === b.resourceId && r.projectId === params.pid);
    if (!resource) return notFound('资料不存在');
    const versionNum = Number(b.version ?? b.lockedVersion);
    const verDoc = db.versions.find((v) => v.resourceId === resource.id && v.version === versionNum);
    if (!verDoc) return notFound(`资料不存在 v${versionNum} 版本`);
    const orderedQty = kind === 'print_production' ? nonNegInt(b.orderedQty ?? 0, '送印数量') : 0;
    const receivedQty = kind === 'print_production' ? nonNegInt(b.receivedQty ?? 0, '已收数量') : 0;
    const unit = String(b.unit ?? '份').trim() || '份';
    const responsible = parseResponsible(ctx, b);
    let physicalItemId: string | null = null;
    if (kind === 'print_production') {
      if (b.physicalItemId) {
        if (!db.physicalItems.some((p) => p.id === b.physicalItemId && p.projectId === params.pid)) return notFound('关联的实物条目不存在');
        physicalItemId = String(b.physicalItemId);
      } else if (b.createPhysicalItem && typeof b.createPhysicalItem === 'object') {
        const c = b.createPhysicalItem as Record<string, unknown>;
        const catId = String(c.categoryId ?? db.physicalCategories.find((x) => x.projectId === params.pid)?.id ?? '');
        if (!db.physicalCategories.some((x) => x.id === catId && x.projectId === params.pid)) return badRequest('实物分类不存在');
        const createdItem: DbPhysicalItem = {
          id: uid(),
          projectId: params.pid,
          categoryId: catId,
          name: String(c.name ?? resource.name).trim() || resource.name,
          spec: String(c.spec ?? b.specNote ?? '').trim(),
          unit: String(c.unit ?? unit).trim() || unit,
          plannedQty: nonNegInt(c.plannedQty ?? orderedQty, '计划数量'),
          onHandQty: receivedQty,
          usedQty: 0,
          lostQty: 0,
          status: receivedQty > 0 ? 'in_stock' : 'planned',
          ...responsible,
          location: String(c.location ?? '').trim(),
          tags: ['送印交付'],
          note: String(c.note ?? b.note ?? '').trim(),
          createdBy: currentUser(db).id,
          createdAt: nowIso(),
          updatedAt: nowIso(),
        };
        db.physicalItems.push(createdItem);
        physicalItemId = createdItem.id;
      }
    }
    const txId = b.depositTransactionId ? String(b.depositTransactionId) : null;
    if (txId && !db.transactions.some((t) => t.id === txId && t.projectId === params.pid)) return notFound('定金账目不存在');
    const now = nowIso();
    const doc: DbMaterialDelivery = {
      id: `md-${uid()}`,
      projectId: params.pid,
      kind,
      resourceId: resource.id,
      resourceVersionId: verDoc.id,
      lockedVersion: verDoc.version,
      lockedFileId: verDoc.fileId,
      physicalItemId,
      vendorName: String(b.vendorName ?? '').trim(),
      channel: String(b.channel ?? '').trim(),
      releaseAt: b.releaseAt ? String(b.releaseAt) : null,
      specNote: String(b.specNote ?? '').trim(),
      orderedQty,
      receivedQty,
      unit,
      promisedAt: b.promisedAt ? String(b.promisedAt) : null,
      ...responsible,
      status: DELIVERY_STATUSES.includes(b.status as MaterialDeliveryStatus) ? (b.status as MaterialDeliveryStatus) : 'ordered',
      depositTransactionId: txId,
      note: String(b.note ?? '').trim(),
      revisionHistory: [],
      parentDeliveryId: null,
      createdBy: currentUser(db).id,
      createdAt: now,
      updatedAt: now,
    };
    deliveriesOf(db).push(doc);
    return json({ delivery: serializeDemoDelivery(db, doc) }, 201);
  }),

  def('GET', '/api/projects/:pid/physical/deliveries/:did', async (ctx) => {
    requireProject(ctx);
    const d = deliveriesOf(ctx.db).find((x) => x.id === ctx.params.did && x.projectId === ctx.params.pid);
    if (!d) return notFound('送印/交付批次不存在');
    return json({ delivery: serializeDemoDelivery(ctx.db, d) });
  }),

  def('PATCH', '/api/projects/:pid/physical/deliveries/:did', async (ctx) => {
    const { db, params } = ctx;
    requirePeoplePermission(ctx, 'materials:manage');
    const d = deliveriesOf(db).find((x) => x.id === params.did && x.projectId === params.pid);
    if (!d) return notFound('送印/交付批次不存在');
    const b = bodyObj(ctx);
    if (b.status !== undefined) {
      if (!DELIVERY_STATUSES.includes(b.status as MaterialDeliveryStatus)) return badRequest('交付状态无效');
      d.status = b.status as MaterialDeliveryStatus;
    }
    if (b.vendorName !== undefined) d.vendorName = String(b.vendorName).trim();
    if (b.channel !== undefined) d.channel = String(b.channel).trim();
    if (b.specNote !== undefined) d.specNote = String(b.specNote).trim();
    if (b.note !== undefined) d.note = String(b.note).trim();
    if (b.unit !== undefined) d.unit = String(b.unit).trim() || '份';
    if (b.orderedQty !== undefined) d.orderedQty = nonNegInt(b.orderedQty, '送印数量');
    if (b.receivedQty !== undefined) d.receivedQty = nonNegInt(b.receivedQty, '已收数量');
    if (b.promisedAt !== undefined) d.promisedAt = b.promisedAt ? String(b.promisedAt) : null;
    if (b.releaseAt !== undefined) d.releaseAt = b.releaseAt ? String(b.releaseAt) : null;
    if (b.responsible !== undefined || b.responsibleId !== undefined) Object.assign(d, parseResponsible(ctx, b));
    if (b.physicalItemId !== undefined) d.physicalItemId = b.physicalItemId ? String(b.physicalItemId) : null;
    if (b.depositTransactionId !== undefined) d.depositTransactionId = b.depositTransactionId ? String(b.depositTransactionId) : null;
    d.updatedAt = nowIso();
    return json({ delivery: serializeDemoDelivery(db, d) });
  }),

  def('POST', '/api/projects/:pid/physical/deliveries/:did/upgrade', async (ctx) => {
    const { db, params } = ctx;
    requirePeoplePermission(ctx, 'materials:manage');
    const orig = deliveriesOf(db).find((x) => x.id === params.did && x.projectId === params.pid);
    if (!orig) return notFound('送印/交付批次不存在');
    if (orig.status === 'cancelled') return err(409, 'delivery_cancelled', '已取消的交付批次不能执行改版或加印');
    const b = bodyObj(ctx);
    const mode = b.mode;
    if (mode !== 'revise_in_place' && mode !== 'reprint_batch') return badRequest('请选择原单改版或另开加印批次');
    const targetVer = db.versions.find((v) => v.resourceId === orig.resourceId && v.version === Number(b.targetVersion));
    if (!targetVer) return notFound('目标版本不存在');
    const reason = String(b.reason ?? '').trim();
    const now = nowIso();

    if (mode === 'revise_in_place') {
      if (orig.status === 'completed') return err(409, 'delivery_completed', '已完成交付的原单不支持原单改版');
      orig.revisionHistory.push({
        fromVersion: orig.lockedVersion,
        toVersion: targetVer.version,
        reason,
        changedBy: currentUser(db).id,
        changedAt: now,
      });
      orig.resourceVersionId = targetVer.id;
      orig.lockedVersion = targetVer.version;
      orig.lockedFileId = targetVer.fileId;
      orig.updatedAt = now;
      const serialized = serializeDemoDelivery(db, orig);
      return json({ mode, delivery: serialized, originalDelivery: serialized });
    }

    const orderedQty = orig.kind === 'print_production' ? nonNegInt(b.orderedQty ?? orig.orderedQty, '加印数量') : 0;
    const created: DbMaterialDelivery = {
      id: `md-${uid()}`,
      projectId: params.pid,
      kind: orig.kind,
      resourceId: orig.resourceId,
      resourceVersionId: targetVer.id,
      lockedVersion: targetVer.version,
      lockedFileId: targetVer.fileId,
      physicalItemId: orig.physicalItemId,
      vendorName: b.vendorName !== undefined ? String(b.vendorName).trim() : orig.vendorName,
      channel: b.channel !== undefined ? String(b.channel).trim() : orig.channel,
      releaseAt: b.releaseAt !== undefined ? (b.releaseAt ? String(b.releaseAt) : null) : null,
      specNote: b.specNote !== undefined ? String(b.specNote).trim() : orig.specNote,
      orderedQty,
      receivedQty: 0,
      unit: b.unit !== undefined ? String(b.unit).trim() || orig.unit : orig.unit,
      promisedAt: b.promisedAt !== undefined ? (b.promisedAt ? String(b.promisedAt) : null) : null,
      responsibleId: orig.responsibleId,
      responsibleExternalMemberId: orig.responsibleExternalMemberId,
      status: 'ordered',
      depositTransactionId: null,
      note: String(b.note ?? (reason ? `基于原单 v${orig.lockedVersion} 加印：${reason}` : `基于原单 v${orig.lockedVersion} 另开加印批次`)).trim(),
      revisionHistory: [],
      parentDeliveryId: orig.id,
      createdBy: currentUser(db).id,
      createdAt: now,
      updatedAt: now,
    };
    deliveriesOf(db).push(created);
    return json({ mode, delivery: serializeDemoDelivery(db, created), originalDelivery: serializeDemoDelivery(db, orig) }, 201);
  }),

  def('DELETE', '/api/projects/:pid/physical/deliveries/:did', async (ctx) => {
    const { db, params } = ctx;
    requirePeoplePermission(ctx, 'materials:manage');
    const list = deliveriesOf(db);
    const idx = list.findIndex((x) => x.id === params.did && x.projectId === params.pid);
    if (idx === -1) return notFound('送印/交付批次不存在');
    if (list[idx].status !== 'cancelled') return err(409, 'delivery_not_cancelled', '仅已取消的交付批次可彻底删除');
    list.splice(idx, 1);
    return json({ ok: true });
  }),
];
