import { Types } from 'mongoose';
import { File } from '../models/File';
import {
  MaterialDelivery,
  MATERIAL_DELIVERY_KINDS,
  MATERIAL_DELIVERY_STATUSES,
  type IMaterialDelivery,
  type MaterialDeliveryDoc,
  type MaterialDeliveryKind,
  type MaterialDeliveryStatus,
} from '../models/MaterialDelivery';
import { PhysicalCategory } from '../models/PhysicalCategory';
import { PhysicalItem } from '../models/PhysicalItem';
import { Resource } from '../models/Resource';
import { ResourceType } from '../models/ResourceType';
import { ResourceVersion } from '../models/ResourceVersion';
import { Transaction } from '../models/Transaction';
import { logActivity } from './activity';
import { canSeeMaterialResource, indexMaterialCategories } from './materialVisibility';
import { computeDeliveryProgressMap, type DeliveryProgressMetrics } from './materialReceipts';
import { assertAssignablePerson, parsePersonRef } from './personRefs';
import { loadProjectPeople, type ProjectPeople } from './projectPeople';
import type { Viewer } from './visibility';
import { AppError } from '../utils/errors';

export interface DeliveryViewContext {
  viewer: Viewer;
  canViewFinance: boolean;
}

function parseNonNegInt(v: unknown, field: string, fallback = 0): number {
  if (v === undefined || v === null || v === '') return fallback;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0 || Math.floor(n) !== n) {
    throw new AppError(400, 'bad_request', `${field} 必须为非负整数`);
  }
  return n;
}

function parseOptionalDate(v: unknown, field: string): Date | null {
  if (v === undefined || v === null || v === '') return null;
  const d = new Date(String(v));
  if (Number.isNaN(d.getTime())) throw new AppError(400, 'bad_request', `${field} 时间格式无效`);
  return d;
}

async function resolveResponsible(
  projectId: Types.ObjectId,
  body: Record<string, unknown>,
  old?: { responsibleId?: Types.ObjectId | null; responsibleExternalMemberId?: Types.ObjectId | null },
) {
  const { responsible, responsibleId } = body;
  if (responsible !== undefined && responsibleId !== undefined) {
    throw new AppError(400, 'bad_request', '请只提交一种负责人格式');
  }
  const value = responsible !== undefined ? responsible : responsibleId ? { kind: 'user', id: responsibleId } : null;
  if (value === null) return { responsibleId: null, responsibleExternalMemberId: null };
  const ref = parsePersonRef(value);
  const oldId = ref.kind === 'user' ? old?.responsibleId : old?.responsibleExternalMemberId;
  if (!oldId?.equals(ref.id)) await assertAssignablePerson(projectId, ref);
  return {
    responsibleId: ref.kind === 'user' ? ref.id : null,
    responsibleExternalMemberId: ref.kind === 'external' ? ref.id : null,
  };
}

/** 校验资料或指定版本是否被未取消的送印/交付批次引用；命中抛出 409 referenced_by_delivery */
export async function assertNoActiveDeliveriesForResource(projectId: Types.ObjectId, resourceId: Types.ObjectId) {
  const active = await MaterialDelivery.findOne({
    projectId,
    resourceId,
    status: { $ne: 'cancelled' },
  }).lean();
  if (active) {
    throw new AppError(
      409,
      'referenced_by_delivery',
      `该资料已被送印/交付批次（锁定 v${active.lockedVersion}）引用，无法删除；请先取消关联交付批次`,
    );
  }
}

export async function assertNoActiveDeliveriesForVersion(
  projectId: Types.ObjectId,
  resourceId: Types.ObjectId,
  version: number,
) {
  const active = await MaterialDelivery.findOne({
    projectId,
    resourceId,
    lockedVersion: version,
    status: { $ne: 'cancelled' },
  }).lean();
  if (active) {
    throw new AppError(
      409,
      'referenced_by_delivery',
      `版本 v${version} 已被未取消的送印/交付批次引用，无法删除；请先取消或改版关联交付批次`,
    );
  }
}

export interface ResourceActiveDeliverySummary {
  id: string;
  kind: MaterialDeliveryKind;
  lockedVersion: number;
  orderedQty: number;
  unit: string;
  status: MaterialDeliveryStatus;
  vendorName: string;
  channel: string;
  physicalItemId: string | null;
  promisedAt: Date | null;
  hasNewerVersion: boolean;
}

/** 批量汇总资料列表的活跃送印/交付摘要，供资料卡并列展示「最新 v4 / 已送印 v3」与更新提醒 */
export async function getActiveDeliveriesByResource(
  projectId: Types.ObjectId,
  resourceIds: Types.ObjectId[],
  latestVersionByResource: Map<string, number>,
): Promise<Map<string, ResourceActiveDeliverySummary[]>> {
  const map = new Map<string, ResourceActiveDeliverySummary[]>();
  if (resourceIds.length === 0) return map;
  const docs = await MaterialDelivery.find({
    projectId,
    resourceId: { $in: resourceIds },
    status: { $ne: 'cancelled' },
  })
    .sort({ createdAt: -1 })
    .lean();

  for (const d of docs) {
    const rid = String(d.resourceId);
    const latestVer = latestVersionByResource.get(rid) ?? d.lockedVersion;
    const list = map.get(rid) ?? [];
    list.push({
      id: String(d._id),
      kind: d.kind,
      lockedVersion: d.lockedVersion,
      orderedQty: d.orderedQty,
      unit: d.unit || '份',
      status: d.status,
      vendorName: d.vendorName,
      channel: d.channel,
      physicalItemId: d.physicalItemId ? String(d.physicalItemId) : null,
      promisedAt: d.promisedAt ?? null,
      hasNewerVersion: latestVer > d.lockedVersion,
    });
    map.set(rid, list);
  }
  return map;
}

/** 批量序列化送印/交付单：严格执行资料可见性隔离与财务定金脱敏（绝不暴露账目凭证或越权文件） */
export async function serializeDeliveries(
  projectId: Types.ObjectId,
  docs: Array<(IMaterialDelivery & { _id: Types.ObjectId }) | MaterialDeliveryDoc>,
  ctx: DeliveryViewContext,
) {
  if (docs.length === 0) return [];

  const resourceIds = [...new Set(docs.map((d) => String(d.resourceId)))];
  const physicalIds = [...new Set(docs.map((d) => (d.physicalItemId ? String(d.physicalItemId) : '')).filter(Boolean))];
  const txIds = [...new Set(docs.map((d) => (d.depositTransactionId ? String(d.depositTransactionId) : '')).filter(Boolean))];
  const fileIds = [...new Set(docs.map((d) => (d.lockedFileId ? String(d.lockedFileId) : '')).filter(Boolean))];

  const [types, resources, versions, physicalItems, files, transactions, people, progressMap] = await Promise.all([
    ResourceType.find({ projectId }),
    Resource.find({ _id: { $in: resourceIds }, projectId }),
    ResourceVersion.find({ resourceId: { $in: resourceIds } }).sort({ version: -1 }).lean(),
    physicalIds.length ? PhysicalItem.find({ _id: { $in: physicalIds }, projectId }).lean() : Promise.resolve([]),
    fileIds.length ? File.find({ _id: { $in: fileIds }, projectId }).lean() : Promise.resolve([]),
    ctx.canViewFinance && txIds.length
      ? Transaction.find({ _id: { $in: txIds }, projectId })
          .select('_id type amountCents note createdAt')
          .lean()
      : Promise.resolve([]),
    loadProjectPeople(projectId),
    computeDeliveryProgressMap(projectId, docs),
  ]);

  const typeMap = indexMaterialCategories(types);
  const resMap = new Map(resources.map((r) => [String(r._id), r]));
  const latestVerMap = new Map<string, number>();
  for (const v of versions) {
    const rid = String(v.resourceId);
    if (!latestVerMap.has(rid)) latestVerMap.set(rid, v.version);
  }
  const physicalMap = new Map(physicalItems.map((p) => [String(p._id), p]));
  const fileMap = new Map(files.map((f) => [String(f._id), f]));
  const txMap = new Map(transactions.map((t) => [String(t._id), t]));

  return docs.map((d) =>
    formatDelivery(d, { ctx, typeMap, resMap, latestVerMap, physicalMap, fileMap, txMap, people, progress: progressMap.get(String(d._id)) }),
  );
}

function formatDelivery(
  d: (IMaterialDelivery & { _id: Types.ObjectId }) | MaterialDeliveryDoc,
  bag: {
    ctx: DeliveryViewContext;
    typeMap: ReturnType<typeof indexMaterialCategories>;
    resMap: Map<string, InstanceType<typeof Resource>>;
    latestVerMap: Map<string, number>;
    physicalMap: Map<string, { _id: Types.ObjectId; name: string; unit: string; plannedQty: number; onHandQty: number; status: string }>;
    fileMap: Map<string, { _id: Types.ObjectId; filename: string; mime: string; size: number }>;
    txMap: Map<string, { _id: Types.ObjectId; type: string; amountCents: number; note: string; createdAt?: Date }>;
    people: ProjectPeople;
    progress?: DeliveryProgressMetrics;
  },
) {
  const { ctx, typeMap, resMap, latestVerMap, physicalMap, fileMap, txMap, people, progress } = bag;
  const rid = String(d.resourceId);
  const resDoc = resMap.get(rid) ?? null;
  const canSeeResource = resDoc
    ? canSeeMaterialResource(ctx.viewer, resDoc.visibility, typeMap.get(String(resDoc.typeId)) ?? null, typeMap)
    : false;
  const latestVersion = canSeeResource ? (latestVerMap.get(rid) ?? d.lockedVersion) : null;
  const hasNewerVersion = canSeeResource && latestVersion !== null && latestVersion > d.lockedVersion;

  const lockedFile = canSeeResource && d.lockedFileId ? fileMap.get(String(d.lockedFileId)) ?? null : null;
  const physical = d.physicalItemId ? physicalMap.get(String(d.physicalItemId)) ?? null : null;

  const extId = String(d.responsibleExternalMemberId ?? '');
  const external = people.externals.get(extId);
  const userId = d.responsibleId ? String(d.responsibleId) : people.links.get(extId);
  const responsible = userId
    ? { kind: 'user' as const, id: userId, userId, name: people.get(userId) ?? '未知人员' }
    : external
      ? { kind: 'external' as const, id: extId, userId: null, name: external.name }
      : null;

  // 定金账目仅返回非敏感摘要，绝不返回 attachments/凭证文件；无财务权限仅提示已关联且隐藏金额与备注
  let depositTransaction:
    | { id: string; restricted: false; type: string; amountCents: number; note: string; createdAt?: Date }
    | { id: null; restricted: true; summary: string }
    | null = null;
  if (d.depositTransactionId) {
    if (ctx.canViewFinance) {
      const tx = txMap.get(String(d.depositTransactionId));
      if (tx) {
        depositTransaction = {
          id: String(tx._id),
          restricted: false,
          type: tx.type,
          amountCents: tx.amountCents,
          note: tx.note,
          createdAt: tx.createdAt,
        };
      }
    } else {
      depositTransaction = {
        id: null,
        restricted: true,
        summary: '已关联定金账目（需财务权限查看）',
      };
    }
  }

  return {
    id: String(d._id),
    projectId: String(d.projectId),
    kind: d.kind,
    resourceId: rid,
    resource: canSeeResource && resDoc
      ? {
          id: rid,
          name: resDoc.name,
          typeId: String(resDoc.typeId),
          visible: true,
          latestVersion: latestVersion ?? d.lockedVersion,
        }
      : {
          id: rid,
          name: '受限资料',
          typeId: null,
          visible: false,
          latestVersion: null,
        },
    resourceVersionId: String(d.resourceVersionId),
    lockedVersion: d.lockedVersion,
    lockedFile: lockedFile
      ? { id: String(lockedFile._id), filename: lockedFile.filename, mime: lockedFile.mime, size: lockedFile.size }
      : null,
    hasNewerVersion,
    physicalItemId: d.physicalItemId ? String(d.physicalItemId) : null,
    physicalItem: physical
      ? {
          id: String(physical._id),
          name: physical.name,
          unit: physical.unit,
          plannedQty: physical.plannedQty,
          onHandQty: physical.onHandQty,
          status: physical.status,
        }
      : null,
    vendorName: d.vendorName,
    channel: d.channel,
    releaseAt: d.releaseAt,
    specNote: d.specNote,
    orderedQty: d.orderedQty,
    receivedQty: d.receivedQty,
    unit: d.unit || '份',
    promisedAt: d.promisedAt,
    responsible,
    status: d.status,
    depositTransaction,
    note: d.note,
    revisionHistory: (d.revisionHistory ?? []).map((rev) => ({
      fromVersion: rev.fromVersion,
      toVersion: rev.toVersion,
      reason: rev.reason,
      changedBy: String(rev.changedBy),
      changedByName: people.get(String(rev.changedBy)) ?? '未知成员',
      changedAt: rev.changedAt,
    })),
    parentDeliveryId: d.parentDeliveryId ? String(d.parentDeliveryId) : null,
    progress: progress ?? null,
    createdBy: String(d.createdBy),
    createdAt: d.createdAt,
    updatedAt: d.updatedAt,
  };
}

export async function createMaterialDelivery(params: {
  projectId: Types.ObjectId;
  userId: string;
  userName: string;
  ctx: DeliveryViewContext;
  body: Record<string, unknown>;
}) {
  const { projectId, userId, userName, ctx, body } = params;
  const kind: MaterialDeliveryKind = MATERIAL_DELIVERY_KINDS.includes(body.kind as MaterialDeliveryKind)
    ? (body.kind as MaterialDeliveryKind)
    : 'print_production';

  const resourceId = typeof body.resourceId === 'string' ? body.resourceId : '';
  if (!Types.ObjectId.isValid(resourceId)) throw new AppError(400, 'bad_request', '资料 ID 无效');

  const [resource, types] = await Promise.all([
    Resource.findOne({ _id: resourceId, projectId }),
    ResourceType.find({ projectId }),
  ]);
  if (!resource) throw new AppError(404, 'not_found', '资料不存在');
  const typeMap = indexMaterialCategories(types);
  if (!canSeeMaterialResource(ctx.viewer, resource.visibility, typeMap.get(String(resource.typeId)) ?? null, typeMap)) {
    throw new AppError(403, 'forbidden', '该资料对你不可见');
  }

  const versionNum = Number(body.version ?? body.lockedVersion);
  if (!Number.isSafeInteger(versionNum) || versionNum < 1) {
    throw new AppError(400, 'bad_request', '请指定要锁定的有效版本号');
  }
  const versionDoc = await ResourceVersion.findOne({ resourceId: resource._id, version: versionNum });
  if (!versionDoc) throw new AppError(404, 'not_found', `资料不存在 v${versionNum} 版本`);

  const orderedQty = kind === 'print_production' ? parseNonNegInt(body.orderedQty, '送印数量', 0) : 0;
  const receivedQty = kind === 'print_production' ? parseNonNegInt(body.receivedQty, '已收数量', 0) : 0;
  const unit = String(body.unit ?? '份').trim().slice(0, 20) || '份';
  const vendorName = String(body.vendorName ?? '').trim().slice(0, 120);
  const channel = String(body.channel ?? '').trim().slice(0, 120);
  const specNote = String(body.specNote ?? '').trim().slice(0, 500);
  const note = String(body.note ?? '').trim().slice(0, 1000);
  const promisedAt = parseOptionalDate(body.promisedAt, '承诺交付日');
  const releaseAt = parseOptionalDate(body.releaseAt, '发布时间');
  const status: MaterialDeliveryStatus = MATERIAL_DELIVERY_STATUSES.includes(body.status as MaterialDeliveryStatus)
    ? (body.status as MaterialDeliveryStatus)
    : 'ordered';

  const responsible = await resolveResponsible(projectId, body);

  // 关联或新建实物条目（仅 print_production）
  let physicalItemId: Types.ObjectId | null = null;
  if (kind === 'print_production') {
    if (body.physicalItemId && body.createPhysicalItem) {
      throw new AppError(400, 'bad_request', '不能同时指定已有实物与新建实物');
    }
    if (body.physicalItemId) {
      const pidStr = String(body.physicalItemId);
      if (!Types.ObjectId.isValid(pidStr)) throw new AppError(400, 'bad_request', '实物条目 ID 无效');
      const existingItem = await PhysicalItem.findOne({ _id: pidStr, projectId });
      if (!existingItem) throw new AppError(404, 'not_found', '关联的实物条目不存在');
      physicalItemId = existingItem._id;
    } else if (body.createPhysicalItem && typeof body.createPhysicalItem === 'object') {
      const c = body.createPhysicalItem as Record<string, unknown>;
      const catId = String(c.categoryId ?? '');
      if (!Types.ObjectId.isValid(catId)) throw new AppError(400, 'bad_request', '新建实物需指定有效分类');
      const cat = await PhysicalCategory.findOne({ _id: catId, projectId });
      if (!cat) throw new AppError(404, 'not_found', '实物分类不存在');
      const itemName = String(c.name ?? resource.name).trim() || resource.name;
      const createdItem = await PhysicalItem.create({
        projectId,
        categoryId: cat._id,
        name: itemName.slice(0, 100),
        spec: String(c.spec ?? specNote).trim(),
        unit: String(c.unit ?? unit).trim() || unit,
        plannedQty: parseNonNegInt(c.plannedQty, '计划数量', orderedQty),
        onHandQty: receivedQty,
        usedQty: 0,
        lostQty: 0,
        status: receivedQty > 0 ? 'in_stock' : 'planned',
        ...responsible,
        location: String(c.location ?? '').trim(),
        tags: ['送印交付'],
        note: String(c.note ?? note).trim(),
        createdBy: new Types.ObjectId(userId),
      });
      physicalItemId = createdItem._id;
    }
  }

  // 可选关联定金账目：仅具财务权限时可绑定（防越权探测账目 ID）
  let depositTransactionId: Types.ObjectId | null = null;
  if (body.depositTransactionId) {
    if (!ctx.canViewFinance) throw new AppError(403, 'forbidden', '仅具备财务管理权限才可关联定金账目');
    const txId = String(body.depositTransactionId);
    if (!Types.ObjectId.isValid(txId)) throw new AppError(400, 'bad_request', '定金账目 ID 无效');
    const tx = await Transaction.findOne({ _id: txId, projectId });
    if (!tx) throw new AppError(404, 'not_found', '定金账目不存在');
    depositTransactionId = tx._id;
  }

  const doc = await MaterialDelivery.create({
    projectId,
    kind,
    resourceId: resource._id,
    resourceVersionId: versionDoc._id,
    lockedVersion: versionDoc.version,
    lockedFileId: versionDoc.fileId ?? null,
    physicalItemId,
    vendorName,
    channel,
    releaseAt,
    specNote,
    orderedQty,
    receivedQty,
    unit,
    promisedAt,
    ...responsible,
    status,
    depositTransactionId,
    note,
    revisionHistory: [],
    parentDeliveryId: null,
    createdBy: new Types.ObjectId(userId),
  });

  logActivity({
    projectId,
    actorId: userId,
    type: 'material:delivery_create',
    message: `${userName}锁定了「${resource.name}」v${versionDoc.version}（${kind === 'print_production' ? `送印 ${orderedQty} ${unit}` : `线上交付${channel ? ` · ${channel}` : ''}`}）`,
    sourceType: 'material',
    sourceId: resource._id,
  });

  const [serialized] = await serializeDeliveries(projectId, [doc], ctx);
  return serialized;
}

export async function updateMaterialDelivery(params: {
  projectId: Types.ObjectId;
  deliveryId: string;
  ctx: DeliveryViewContext;
  body: Record<string, unknown>;
}) {
  const { projectId, deliveryId, ctx, body } = params;
  if (!Types.ObjectId.isValid(deliveryId)) throw new AppError(404, 'not_found', '送印/交付批次不存在');
  const doc = await MaterialDelivery.findOne({ _id: deliveryId, projectId });
  if (!doc) throw new AppError(404, 'not_found', '送印/交付批次不存在');

  if (body.status !== undefined) {
    if (!MATERIAL_DELIVERY_STATUSES.includes(body.status as MaterialDeliveryStatus)) {
      throw new AppError(400, 'bad_request', '交付状态无效');
    }
    doc.status = body.status as MaterialDeliveryStatus;
  }
  if (body.vendorName !== undefined) doc.vendorName = String(body.vendorName).trim().slice(0, 120);
  if (body.channel !== undefined) doc.channel = String(body.channel).trim().slice(0, 120);
  if (body.specNote !== undefined) doc.specNote = String(body.specNote).trim().slice(0, 500);
  if (body.note !== undefined) doc.note = String(body.note).trim().slice(0, 1000);
  if (body.unit !== undefined) doc.unit = String(body.unit).trim().slice(0, 20) || '份';
  if (body.orderedQty !== undefined) doc.orderedQty = parseNonNegInt(body.orderedQty, '送印数量');
  if (body.receivedQty !== undefined) doc.receivedQty = parseNonNegInt(body.receivedQty, '已收数量');
  if (body.promisedAt !== undefined) doc.promisedAt = parseOptionalDate(body.promisedAt, '承诺交付日');
  if (body.releaseAt !== undefined) doc.releaseAt = parseOptionalDate(body.releaseAt, '发布时间');
  if (body.responsible !== undefined || body.responsibleId !== undefined) {
    doc.set(await resolveResponsible(projectId, body, doc));
  }
  if (body.physicalItemId !== undefined) {
    if (body.physicalItemId === null || body.physicalItemId === '') {
      doc.physicalItemId = null;
    } else {
      const pidStr = String(body.physicalItemId);
      if (!Types.ObjectId.isValid(pidStr)) throw new AppError(400, 'bad_request', '实物条目 ID 无效');
      const existingItem = await PhysicalItem.findOne({ _id: pidStr, projectId });
      if (!existingItem) throw new AppError(404, 'not_found', '关联的实物条目不存在');
      doc.physicalItemId = existingItem._id;
    }
  }
  if (body.depositTransactionId !== undefined) {
    if (!ctx.canViewFinance) throw new AppError(403, 'forbidden', '仅具备财务管理权限才可修改定金账目关联');
    if (body.depositTransactionId === null || body.depositTransactionId === '') {
      doc.depositTransactionId = null;
    } else {
      const txId = String(body.depositTransactionId);
      if (!Types.ObjectId.isValid(txId)) throw new AppError(400, 'bad_request', '定金账目 ID 无效');
      const tx = await Transaction.findOne({ _id: txId, projectId });
      if (!tx) throw new AppError(404, 'not_found', '定金账目不存在');
      doc.depositTransactionId = tx._id;
    }
  }

  await doc.save();
  const [serialized] = await serializeDeliveries(projectId, [doc], ctx);
  return serialized;
}

/** 交付后有更新（v3 → v4）决策：① 原单改版（尚未开机）；② 保留原单并另开加印/补印批次（已开机） */
export async function upgradeMaterialDelivery(params: {
  projectId: Types.ObjectId;
  deliveryId: string;
  userId: string;
  userName: string;
  ctx: DeliveryViewContext;
  body: Record<string, unknown>;
}) {
  const { projectId, deliveryId, userId, userName, ctx, body } = params;
  if (!Types.ObjectId.isValid(deliveryId)) throw new AppError(404, 'not_found', '送印/交付批次不存在');
  const orig = await MaterialDelivery.findOne({ _id: deliveryId, projectId });
  if (!orig) throw new AppError(404, 'not_found', '送印/交付批次不存在');
  if (orig.status === 'cancelled') throw new AppError(409, 'delivery_cancelled', '已取消的交付批次不能执行改版或加印');

  const mode = body.mode;
  if (mode !== 'revise_in_place' && mode !== 'reprint_batch') {
    throw new AppError(400, 'bad_request', '请明确选择「原单改版（revise_in_place）」或「另开加印批次（reprint_batch）」');
  }

  const [resource, types] = await Promise.all([
    Resource.findOne({ _id: orig.resourceId, projectId }),
    ResourceType.find({ projectId }),
  ]);
  if (!resource) throw new AppError(404, 'not_found', '关联资料不存在');
  const typeMap = indexMaterialCategories(types);
  if (!canSeeMaterialResource(ctx.viewer, resource.visibility, typeMap.get(String(resource.typeId)) ?? null, typeMap)) {
    throw new AppError(403, 'forbidden', '该资料对你不可见');
  }

  const targetVersionNum = Number(body.targetVersion);
  if (!Number.isSafeInteger(targetVersionNum) || targetVersionNum < 1) {
    throw new AppError(400, 'bad_request', '目标版本号无效');
  }
  const targetVer = await ResourceVersion.findOne({ resourceId: resource._id, version: targetVersionNum });
  if (!targetVer) throw new AppError(404, 'not_found', `资料不存在 v${targetVersionNum} 版本`);

  const reason = String(body.reason ?? '').trim().slice(0, 300);

  if (mode === 'revise_in_place') {
    if (orig.status === 'completed') {
      throw new AppError(409, 'delivery_completed', '已完成交付的原单不支持原单改版，请改选「另开加印/补印批次」');
    }
    if (targetVer.version === orig.lockedVersion) {
      throw new AppError(400, 'bad_request', `当前批次已锁定 v${orig.lockedVersion}，无需原单改版`);
    }
    orig.revisionHistory.push({
      fromVersion: orig.lockedVersion,
      toVersion: targetVer.version,
      fromVersionId: orig.resourceVersionId,
      toVersionId: targetVer._id,
      fromFileId: orig.lockedFileId ?? null,
      toFileId: targetVer.fileId ?? null,
      reason,
      changedBy: new Types.ObjectId(userId),
      changedAt: new Date(),
    });
    orig.resourceVersionId = targetVer._id;
    orig.lockedVersion = targetVer.version;
    orig.lockedFileId = targetVer.fileId ?? null;
    await orig.save();

    logActivity({
      projectId,
      actorId: userId,
      type: 'material:delivery_revise',
      message: `${userName}将「${resource.name}」送印单原单改版至 v${targetVer.version}`,
      sourceType: 'material',
      sourceId: resource._id,
    });

    const [serialized] = await serializeDeliveries(projectId, [orig], ctx);
    return { mode, delivery: serialized, originalDelivery: serialized };
  }

  // mode === 'reprint_batch'：原单数量、锁定版本、定金关联完全不动，另开独立加印/补印批次
  const orderedQty =
    orig.kind === 'print_production'
      ? parseNonNegInt(body.orderedQty, '加印数量', orig.orderedQty)
      : 0;
  const newDelivery = await MaterialDelivery.create({
    projectId,
    kind: orig.kind,
    resourceId: orig.resourceId,
    resourceVersionId: targetVer._id,
    lockedVersion: targetVer.version,
    lockedFileId: targetVer.fileId ?? null,
    physicalItemId: orig.physicalItemId,
    vendorName: body.vendorName !== undefined ? String(body.vendorName).trim().slice(0, 120) : orig.vendorName,
    channel: body.channel !== undefined ? String(body.channel).trim().slice(0, 120) : orig.channel,
    releaseAt: body.releaseAt !== undefined ? parseOptionalDate(body.releaseAt, '发布时间') : null,
    specNote: body.specNote !== undefined ? String(body.specNote).trim().slice(0, 500) : orig.specNote,
    orderedQty,
    receivedQty: 0,
    unit: body.unit !== undefined ? String(body.unit).trim().slice(0, 20) || orig.unit : orig.unit,
    promisedAt: body.promisedAt !== undefined ? parseOptionalDate(body.promisedAt, '承诺交付日') : null,
    responsibleId: orig.responsibleId,
    responsibleExternalMemberId: orig.responsibleExternalMemberId,
    status: 'ordered',
    depositTransactionId: null, // 不改动也不复用原单定金关联
    note: String(body.note ?? (reason ? `基于原单 v${orig.lockedVersion} 加印：${reason}` : `基于原单 v${orig.lockedVersion} 另开加印批次`)).trim().slice(0, 1000),
    revisionHistory: [],
    parentDeliveryId: orig._id,
    createdBy: new Types.ObjectId(userId),
  });

  logActivity({
    projectId,
    actorId: userId,
    type: 'material:delivery_reprint',
    message: `${userName}为「${resource.name}」基于 v${targetVer.version} 另开加印批次（${orderedQty} ${newDelivery.unit}）`,
    sourceType: 'material',
    sourceId: resource._id,
  });

  const [origSerialized, newSerialized] = await serializeDeliveries(projectId, [orig, newDelivery], ctx);
  return { mode, delivery: newSerialized, originalDelivery: origSerialized };
}
