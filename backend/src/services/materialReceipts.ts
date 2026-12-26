import crypto from 'crypto';
import { Types } from 'mongoose';
import { File } from '../models/File';
import { MaterialDelivery, type IMaterialDelivery } from '../models/MaterialDelivery';
import {
  MaterialReceipt,
  MATERIAL_DEFECT_RESOLUTIONS,
  type IMaterialReceipt,
  type IMaterialReceiptDefect,
  type MaterialDefectCategory,
  type MaterialDefectResolution,
  type MaterialReceiptDoc,
} from '../models/MaterialReceipt';
import { PhysicalItem } from '../models/PhysicalItem';
import { PhysicalItemLog } from '../models/PhysicalItemLog';
import { logActivity } from './activity';
import { loadProjectPeople } from './projectPeople';
import { AppError } from '../utils/errors';

export interface ReceiptSyncHooks {
  /** 仅用于测试：模拟「加完库存后写日志前抛出异常」验证 FerretDB 跨集合幂等补偿 */
  beforeLogWrite?: (receiptId: string) => Promise<void> | void;
}

export interface DeliveryProgressMetrics {
  /** 本批次订购总量 */
  orderedQty: number;
  /** 本单累计送到（含冲销净值） */
  deliveredQty: number;
  /** 本单累计合格（含冲销净值） */
  ownQualifiedQty: number;
  /** 累计有效合格数（含归属本主单的补印子单合格数；退款/接受差异结案绝不计入） */
  effectiveQualifiedQty: number;
  /** 原单未到 = max(0, orderedQty - 本单累计送到) */
  undeliveredQty: number;
  /** 破损/不合格待处理总数（open 状态 defectItems 之和） */
  openDefectQty: number;
  /** 距计划可用量还差 = max(0, orderedQty - effectiveQualifiedQty) */
  shortageQty: number;
  /** 已按退款结案的残次数量（不增加库存/合格数） */
  refundClosedQty: number;
  /** 已按接受差异结案的残次数量（不增加库存/合格数） */
  acceptedShortageQty: number;
  /** 已按补印结案的残次数量 */
  reprintClosedQty: number;
  /** 累计退回供应方数量（严格绑定在 defectItems 上，<= damaged + otherDefect） */
  returnedQty: number;
  /** 关联实物当前的即时可用库存（与备齐进度分开列示，现场领用不影响备齐进度） */
  currentOnHandQty: number | null;
  /** 是否所有原单货品已到且无未结案差异（提示「可核对尾款」，不自动记账） */
  readyForFinalPaymentCheck: boolean;
  /** 存在缺口或待处理差异，便于筛选「有缺口/待处理」 */
  needsAttention: boolean;
}

function parseNonNegInt(v: unknown, field: string, fallback = 0): number {
  if (v === undefined || v === null || v === '') return fallback;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0 || Math.floor(n) !== n) {
    throw new AppError(400, 'bad_request', `${field} 必须为非负整数`);
  }
  return n;
}

function parseOptionalDate(v: unknown, field: string): Date {
  if (v === undefined || v === null || v === '') return new Date();
  const d = new Date(String(v));
  if (Number.isNaN(d.getTime())) throw new AppError(400, 'bad_request', `${field} 时间格式无效`);
  return d;
}

async function validatePhotoIds(projectId: Types.ObjectId, raw: unknown): Promise<Types.ObjectId[]> {
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const ids = raw.map(String).filter((id) => Types.ObjectId.isValid(id));
  if (ids.length === 0) return [];
  const found = await File.find({ _id: { $in: ids }, projectId }).select('_id').lean();
  return found.map((f) => f._id);
}

/**
 * FerretDB 无多文档事务下的幂等入库协议：
 * 1. PhysicalItem 条件原子更新 { _id, appliedReceiptIds: { $ne: receipt._id } } 保证绝不重复加库存；
 * 2. 幂等补齐绑定 receiptId 的 PhysicalItemLog；
 * 3. 更新 MaterialReceipt.stockSyncState = 'synced' 并刷新交付单 receivedQty/status。
 */
export async function syncReceiptToStock(
  receipt: MaterialReceiptDoc,
  operatorId: string,
  hooks?: ReceiptSyncHooks,
): Promise<void> {
  if (receipt.stockSyncState === 'synced') return;

  if (receipt.physicalItemId && receipt.qualifiedQty !== 0) {
    // 第 1 步：原子条件更新库存（以 appliedReceiptIds 去重，重试绝对只加/扣一次）
    const incRes = await PhysicalItem.updateOne(
      {
        _id: receipt.physicalItemId,
        projectId: receipt.projectId,
        appliedReceiptIds: { $ne: receipt._id },
      },
      {
        $inc: { onHandQty: receipt.qualifiedQty },
        $push: { appliedReceiptIds: receipt._id },
      },
    );
    if (incRes.modifiedCount > 0 && receipt.qualifiedQty > 0) {
      // 原状态为 planned 时自动转为 in_stock
      await PhysicalItem.updateOne(
        { _id: receipt.physicalItemId, projectId: receipt.projectId, status: 'planned' },
        { $set: { status: 'in_stock' } },
      );
    }

    // 测试注入点：模拟加完库存后、写日志前断线或抛错
    if (hooks?.beforeLogWrite) {
      await hooks.beforeLogWrite(String(receipt._id));
    }

    // 第 2 步：幂等补齐缺失的 PhysicalItemLog（按 receiptId 防重）
    const existingLog = await PhysicalItemLog.exists({
      projectId: receipt.projectId,
      receiptId: receipt._id,
    });
    if (!existingLog) {
      const logNote =
        receipt.kind === 'reversal'
          ? `验收冲销纠错：${receipt.reversalReason || receipt.note || '反向冲销'}`
          : `分批到货验收（送到 ${receipt.deliveredQty}，合格 ${receipt.qualifiedQty}${receipt.damagedQty > 0 ? `，破损 ${receipt.damagedQty}` : ''}${receipt.otherDefectQty > 0 ? `，其他不合格 ${receipt.otherDefectQty}` : ''}）${receipt.note ? ` · ${receipt.note}` : ''}`;
      await PhysicalItemLog.create({
        itemId: receipt.physicalItemId,
        projectId: receipt.projectId,
        type: 'adjust_on_hand',
        qty: receipt.qualifiedQty,
        note: logNote,
        receiptId: receipt._id,
        deliveryId: receipt.deliveryId,
        operatorId: new Types.ObjectId(operatorId),
      });
    }
  }

  // 第 3 步：落盘 synced 状态并更新交付单收货进度
  receipt.stockSyncState = 'synced';
  await receipt.save();

  await refreshDeliveryReceivingSummary(receipt.projectId, receipt.deliveryId);
}

async function refreshDeliveryReceivingSummary(projectId: Types.ObjectId, deliveryId: Types.ObjectId) {
  const delivery = await MaterialDelivery.findOne({ _id: deliveryId, projectId });
  if (!delivery || delivery.status === 'cancelled') return;

  const receipts = await MaterialReceipt.find({ projectId, deliveryId }).lean();
  const netDelivered = Math.max(0, receipts.reduce((s, r) => s + r.deliveredQty, 0));
  const netQualified = Math.max(0, receipts.reduce((s, r) => s + r.qualifiedQty, 0));
  const reversedIds = new Set(
    receipts.map((r) => (r.reversalOfReceiptId ? String(r.reversalOfReceiptId) : '')).filter(Boolean),
  );
  let openDefects = 0;
  for (const r of receipts) {
    if (r.kind === 'reversal' || reversedIds.has(String(r._id))) continue;
    for (const d of r.defectItems ?? []) {
      if (d.resolution === 'open') openDefects += d.qty;
    }
  }

  delivery.receivedQty = netQualified;
  if (delivery.orderedQty > 0) {
    if (netDelivered >= delivery.orderedQty && openDefects === 0) {
      delivery.status = 'completed';
    } else if (netDelivered > 0) {
      delivery.status = 'partially_received';
    }
  }
  await delivery.save();
}

/**
 * 批量计算每个交付单的五口径指标：
 * - 主单关联其所有补印子单（通过 defectItems.reprintDeliveryId 或 parentDeliveryId），累计有效合格数同时包含主单与补印单；
 * - 退款结案 / 接受差异关闭破损时，绝不增加 effectiveQualifiedQty 或 onHandQty；
 * - 即时可用库存（PhysicalItem.onHandQty）单独列示。
 */
export async function computeDeliveryProgressMap(
  projectId: Types.ObjectId,
  deliveries: Array<(IMaterialDelivery & { _id: Types.ObjectId })>,
): Promise<Map<string, DeliveryProgressMetrics>> {
  const result = new Map<string, DeliveryProgressMetrics>();
  if (deliveries.length === 0) return result;

  // 拉取本项目所有非取消交付单与验收单，以便完整聚合主单 + 关联补印子单
  const [allDeliveries, allReceipts, allPhysical] = await Promise.all([
    MaterialDelivery.find({ projectId }).lean(),
    MaterialReceipt.find({ projectId }).lean(),
    PhysicalItem.find({ projectId }).select('_id onHandQty').lean(),
  ]);

  const physicalOnHand = new Map(allPhysical.map((p) => [String(p._id), p.onHandQty]));
  const receiptsByDelivery = new Map<string, typeof allReceipts>();
  for (const r of allReceipts) {
    const key = String(r.deliveryId);
    const arr = receiptsByDelivery.get(key) ?? [];
    arr.push(r);
    receiptsByDelivery.set(key, arr);
  }

  // 统计「补印子单」映射：哪些交付单是因为某主单的 defect 补印而开出的
  // 注意：M2 中「改版加印（另开加印批次）」也有 parentDeliveryId，而只有绑定在 defectItems.reprintDeliveryId 上的子单才是填补原单破损缺口的补印单！
  const defectReprintChildrenByParent = new Map<string, Set<string>>();
  for (const r of allReceipts) {
    for (const d of r.defectItems ?? []) {
      if (d.reprintDeliveryId) {
        const parentKey = String(r.deliveryId);
        const set = defectReprintChildrenByParent.get(parentKey) ?? new Set<string>();
        set.add(String(d.reprintDeliveryId));
        defectReprintChildrenByParent.set(parentKey, set);
      }
    }
  }

  const deliveryById = new Map(allDeliveries.map((d) => [String(d._id), d]));

  for (const d of deliveries) {
    const did = String(d._id);
    const ownReceipts = receiptsByDelivery.get(did) ?? [];
    const reversedIds = new Set(
      ownReceipts.map((r) => (r.reversalOfReceiptId ? String(r.reversalOfReceiptId) : '')).filter(Boolean),
    );

    const deliveredQty = Math.max(0, ownReceipts.reduce((s, r) => s + r.deliveredQty, 0));
    const ownQualifiedQty = Math.max(0, ownReceipts.reduce((s, r) => s + r.qualifiedQty, 0));

    let openDefectQty = 0;
    let refundClosedQty = 0;
    let acceptedShortageQty = 0;
    let reprintClosedQty = 0;
    let returnedQty = 0;

    for (const r of ownReceipts) {
      if (r.kind === 'reversal' || reversedIds.has(String(r._id))) continue;
      for (const df of r.defectItems ?? []) {
        returnedQty += df.returnedQty ?? 0;
        if (df.resolution === 'open') openDefectQty += df.qty;
        else if (df.resolution === 'refund') refundClosedQty += df.qty;
        else if (df.resolution === 'accept_shortage') acceptedShortageQty += df.qty;
        else if (df.resolution === 'reprint') reprintClosedQty += df.qty;
      }
    }

    // 累加因破损而开出的补印子单合格数（同时包含子单自身的未结案破损）
    let childQualifiedQty = 0;
    const childIds = defectReprintChildrenByParent.get(did);
    if (childIds) {
      for (const cid of childIds) {
        const childDeliv = deliveryById.get(cid);
        if (!childDeliv || childDeliv.status === 'cancelled') continue;
        const cReceipts = receiptsByDelivery.get(cid) ?? [];
        const cReversed = new Set(
          cReceipts.map((r) => (r.reversalOfReceiptId ? String(r.reversalOfReceiptId) : '')).filter(Boolean),
        );
        childQualifiedQty += Math.max(0, cReceipts.reduce((s, r) => s + r.qualifiedQty, 0));
        for (const r of cReceipts) {
          if (r.kind === 'reversal' || cReversed.has(String(r._id))) continue;
          for (const df of r.defectItems ?? []) {
            if (df.resolution === 'open') openDefectQty += df.qty;
          }
        }
      }
    }

    const effectiveQualifiedQty = ownQualifiedQty + childQualifiedQty;
    const undeliveredQty = Math.max(0, d.orderedQty - deliveredQty);
    const shortageQty = Math.max(0, d.orderedQty - effectiveQualifiedQty);
    const currentOnHandQty = d.physicalItemId ? (physicalOnHand.get(String(d.physicalItemId)) ?? null) : null;
    const readyForFinalPaymentCheck =
      d.kind === 'print_production' &&
      d.status !== 'cancelled' &&
      d.orderedQty > 0 &&
      undeliveredQty === 0 &&
      openDefectQty === 0 &&
      deliveredQty > 0;
    const needsAttention =
      d.status !== 'cancelled' && (undeliveredQty > 0 || openDefectQty > 0 || (shortageQty > 0 && refundClosedQty + acceptedShortageQty < shortageQty));

    result.set(did, {
      orderedQty: d.orderedQty,
      deliveredQty,
      ownQualifiedQty,
      effectiveQualifiedQty,
      undeliveredQty,
      openDefectQty,
      shortageQty,
      refundClosedQty,
      acceptedShortageQty,
      reprintClosedQty,
      returnedQty,
      currentOnHandQty,
      readyForFinalPaymentCheck,
      needsAttention,
    });
  }

  return result;
}

export async function serializeReceipts(
  projectId: Types.ObjectId,
  docs: Array<(IMaterialReceipt & { _id: Types.ObjectId }) | MaterialReceiptDoc>,
) {
  if (docs.length === 0) return [];
  const people = await loadProjectPeople(projectId);
  const allFileIds = new Set<string>();
  for (const r of docs) {
    for (const fid of r.photoFileIds ?? []) allFileIds.add(String(fid));
    for (const d of r.defectItems ?? []) {
      for (const fid of d.photoFileIds ?? []) allFileIds.add(String(fid));
    }
  }
  const files = allFileIds.size
    ? await File.find({ _id: { $in: [...allFileIds] }, projectId }).lean()
    : [];
  const fileMap = new Map(files.map((f) => [String(f._id), { id: String(f._id), filename: f.filename, mime: f.mime, size: f.size }]));

  const reversedIds = new Set(
    docs.map((r) => (r.reversalOfReceiptId ? String(r.reversalOfReceiptId) : '')).filter(Boolean),
  );

  return docs.map((r) => ({
    id: String(r._id),
    projectId: String(r.projectId),
    deliveryId: String(r.deliveryId),
    physicalItemId: r.physicalItemId ? String(r.physicalItemId) : null,
    clientOpId: r.clientOpId,
    kind: r.kind,
    isReversed: reversedIds.has(String(r._id)),
    deliveredQty: r.deliveredQty,
    qualifiedQty: r.qualifiedQty,
    damagedQty: r.damagedQty,
    otherDefectQty: r.otherDefectQty,
    defectItems: (r.defectItems ?? []).map((d) => ({
      id: String(d._id),
      category: d.category,
      qty: d.qty,
      returnedQty: d.returnedQty,
      reason: d.reason,
      photos: (d.photoFileIds ?? []).map((fid) => fileMap.get(String(fid))).filter(Boolean),
      resolution: d.resolution,
      resolutionNote: d.resolutionNote,
      reprintDeliveryId: d.reprintDeliveryId ? String(d.reprintDeliveryId) : null,
      resolvedBy: d.resolvedBy ? String(d.resolvedBy) : null,
      resolvedByName: d.resolvedBy ? (people.get(String(d.resolvedBy)) ?? '未知成员') : null,
      resolvedAt: d.resolvedAt,
    })),
    photos: (r.photoFileIds ?? []).map((fid) => fileMap.get(String(fid))).filter(Boolean),
    note: r.note,
    receivedAt: r.receivedAt,
    receivedBy: String(r.receivedBy),
    receivedByName: people.get(String(r.receivedBy)) ?? '未知成员',
    stockSyncState: r.stockSyncState,
    reversalOfReceiptId: r.reversalOfReceiptId ? String(r.reversalOfReceiptId) : null,
    reversalReason: r.reversalReason,
    createdAt: r.createdAt,
  }));
}

export async function createMaterialReceipt(params: {
  projectId: Types.ObjectId;
  deliveryId: string;
  userId: string;
  userName: string;
  body: Record<string, unknown>;
  hooks?: ReceiptSyncHooks;
}) {
  const { projectId, deliveryId, userId, userName, body, hooks } = params;
  if (!Types.ObjectId.isValid(deliveryId)) throw new AppError(404, 'not_found', '送印/交付批次不存在');
  const delivery = await MaterialDelivery.findOne({ _id: deliveryId, projectId });
  if (!delivery) throw new AppError(404, 'not_found', '送印/交付批次不存在');
  if (delivery.status === 'cancelled') throw new AppError(409, 'delivery_cancelled', '已取消的交付批次无法录入到货验收');

  const clientOpId =
    typeof body.clientOpId === 'string' && body.clientOpId.trim()
      ? body.clientOpId.trim().slice(0, 160)
      : `rcpt-${crypto.randomUUID()}`;

  // 幂等查重 & 断线补偿自愈
  const existing = await MaterialReceipt.findOne({ projectId, clientOpId });
  if (existing) {
    if (String(existing.deliveryId) !== deliveryId) {
      throw new AppError(409, 'client_op_conflict', '该幂等操作号已被其他交付批次使用');
    }
    const wasPending = existing.stockSyncState === 'pending';
    if (wasPending) {
      await syncReceiptToStock(existing, userId, hooks);
    }
    const freshDeliv = (await MaterialDelivery.findById(delivery._id).lean())!;
    const progressMap = await computeDeliveryProgressMap(projectId, [freshDeliv]);
    const [serialized] = await serializeReceipts(projectId, [existing]);
    return {
      deduplicated: !wasPending,
      recovered: wasPending,
      receipt: serialized,
      progress: progressMap.get(String(delivery._id))!,
    };
  }

  const deliveredQty = parseNonNegInt(body.deliveredQty, '本次送到数量');
  const qualifiedQty = parseNonNegInt(body.qualifiedQty, '本次合格数量');
  const damagedQty = parseNonNegInt(body.damagedQty, '破损数量', 0);
  const otherDefectQty = parseNonNegInt(body.otherDefectQty, '其他不合格数量', 0);

  if (deliveredQty <= 0) {
    throw new AppError(400, 'bad_request', '本次送到数量必须大于 0');
  }
  if (deliveredQty !== qualifiedQty + damagedQty + otherDefectQty) {
    throw new AppError(
      400,
      'qty_conservation_violation',
      `数量不守恒：本次送到 (${deliveredQty}) 必须等于 本次合格 (${qualifiedQty}) + 破损 (${damagedQty}) + 其他不合格 (${otherDefectQty})`,
    );
  }

  const photoFileIds = await validatePhotoIds(projectId, body.photoFileIds);

  // 构建并校验 defectItems（强制 returnedQty <= qty 且与汇总数严格一致）
  const defectItems: IMaterialReceiptDefect[] = [];
  if (Array.isArray(body.defectItems) && body.defectItems.length > 0) {
    let sumDamaged = 0;
    let sumOther = 0;
    for (const raw of body.defectItems as Array<Record<string, unknown>>) {
      const cat: MaterialDefectCategory = raw.category === 'other' ? 'other' : 'damaged';
      const qty = parseNonNegInt(raw.qty, '不合格数量');
      if (qty <= 0) throw new AppError(400, 'bad_request', '不合格明细数量必须大于 0');
      const returnedQty = parseNonNegInt(raw.returnedQty, '退回数量', 0);
      if (returnedQty > qty) {
        throw new AppError(400, 'invalid_returned_qty', `退回数量 (${returnedQty}) 不能大于该不合格记录数量 (${qty})`);
      }
      const dPhotos = await validatePhotoIds(projectId, raw.photoFileIds);
      if (cat === 'damaged') sumDamaged += qty;
      else sumOther += qty;
      defectItems.push({
        _id: new Types.ObjectId(),
        category: cat,
        qty,
        returnedQty,
        reason: String(raw.reason ?? '').trim().slice(0, 300),
        photoFileIds: dPhotos,
        resolution: 'open',
        resolutionNote: '',
        reprintDeliveryId: null,
        resolvedBy: null,
        resolvedAt: null,
      });
    }
    if (sumDamaged !== damagedQty || sumOther !== otherDefectQty) {
      throw new AppError(
        400,
        'qty_conservation_violation',
        '不合格明细数量之和必须分别等于破损数量与其他不合格数量',
      );
    }
  } else {
    const defaultReturned = parseNonNegInt(body.returnedQty, '退回数量', 0);
    if (defaultReturned > damagedQty + otherDefectQty) {
      throw new AppError(
        400,
        'invalid_returned_qty',
        `退回数量 (${defaultReturned}) 不能大于不合格总数 (${damagedQty + otherDefectQty})`,
      );
    }
    let remReturned = defaultReturned;
    if (damagedQty > 0) {
      const ret = Math.min(damagedQty, remReturned);
      remReturned -= ret;
      defectItems.push({
        _id: new Types.ObjectId(),
        category: 'damaged',
        qty: damagedQty,
        returnedQty: ret,
        reason: String(body.defectReason ?? '到货破损').trim().slice(0, 300),
        photoFileIds,
        resolution: 'open',
        resolutionNote: '',
        reprintDeliveryId: null,
        resolvedBy: null,
        resolvedAt: null,
      });
    }
    if (otherDefectQty > 0) {
      const ret = Math.min(otherDefectQty, remReturned);
      defectItems.push({
        _id: new Types.ObjectId(),
        category: 'other',
        qty: otherDefectQty,
        returnedQty: ret,
        reason: String(body.otherDefectReason ?? '其他不合格').trim().slice(0, 300),
        photoFileIds,
        resolution: 'open',
        resolutionNote: '',
        reprintDeliveryId: null,
        resolvedBy: null,
        resolvedAt: null,
      });
    }
  }

  const receipt = await MaterialReceipt.create({
    projectId,
    deliveryId: delivery._id,
    physicalItemId: delivery.physicalItemId ?? null,
    clientOpId,
    kind: 'receive',
    deliveredQty,
    qualifiedQty,
    damagedQty,
    otherDefectQty,
    defectItems,
    photoFileIds,
    note: String(body.note ?? '').trim().slice(0, 1000),
    receivedAt: parseOptionalDate(body.receivedAt, '收货时间'),
    receivedBy: new Types.ObjectId(userId),
    stockSyncState: 'pending',
    reversalOfReceiptId: null,
    reversalReason: '',
  });

  await syncReceiptToStock(receipt, userId, hooks);

  logActivity({
    projectId,
    actorId: userId,
    type: 'material:receipt_create',
    message: `${userName}登记了到货验收（送到 ${deliveredQty}，合格 ${qualifiedQty}${damagedQty + otherDefectQty > 0 ? `，不合格 ${damagedQty + otherDefectQty}` : ''}）`,
    sourceType: 'material',
    sourceId: delivery.resourceId,
  });

  const freshDeliv = (await MaterialDelivery.findById(delivery._id).lean())!;
  const progressMap = await computeDeliveryProgressMap(projectId, [freshDeliv]);
  const [serialized] = await serializeReceipts(projectId, [receipt]);
  return {
    deduplicated: false,
    recovered: false,
    receipt: serialized,
    progress: progressMap.get(String(delivery._id))!,
  };
}

/** 两批同车到达：一次提交多批次验收，拆分为对应批次的独立验收单分别落库 */
export async function createBatchMaterialReceipts(params: {
  projectId: Types.ObjectId;
  userId: string;
  userName: string;
  clientOpId?: string;
  entries: Array<Record<string, unknown>>;
}) {
  const { projectId, userId, userName, entries } = params;
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new AppError(400, 'bad_request', '请至少选择一条待验收批次');
  }
  const baseOpId =
    typeof params.clientOpId === 'string' && params.clientOpId.trim()
      ? params.clientOpId.trim().slice(0, 100)
      : `brcpt-${crypto.randomUUID()}`;

  const results = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    const deliveryId = String(entry.deliveryId ?? '');
    const rowOpId =
      typeof entry.clientOpId === 'string' && entry.clientOpId.trim()
        ? entry.clientOpId.trim()
        : `${baseOpId}:${i}:${deliveryId}`;
    const out = await createMaterialReceipt({
      projectId,
      deliveryId,
      userId,
      userName,
      body: { ...entry, clientOpId: rowOpId },
    });
    results.push(out);
  }
  return { results };
}

/** 处理破损/不合格结案：补印（可选自动建补印单）/ 退款结案 / 接受差异；绝不凭空增加库存或自动记账 */
export async function resolveReceiptDefect(params: {
  projectId: Types.ObjectId;
  deliveryId: string;
  defectId: string;
  userId: string;
  userName: string;
  body: Record<string, unknown>;
}) {
  const { projectId, deliveryId, defectId, userId, userName, body } = params;
  if (!Types.ObjectId.isValid(deliveryId) || !Types.ObjectId.isValid(defectId)) {
    throw new AppError(404, 'not_found', '不合格记录不存在');
  }
  const delivery = await MaterialDelivery.findOne({ _id: deliveryId, projectId });
  if (!delivery) throw new AppError(404, 'not_found', '送印/交付批次不存在');

  const resolution = body.resolution as MaterialDefectResolution;
  if (!MATERIAL_DEFECT_RESOLUTIONS.includes(resolution) || resolution === 'open') {
    throw new AppError(400, 'bad_request', '请选择有效结案方式（补印 reprint / 退款 refund / 接受差异 accept_shortage）');
  }

  const receipts = await MaterialReceipt.find({ projectId, deliveryId: delivery._id, kind: 'receive' });
  let targetReceipt: MaterialReceiptDoc | null = null;
  let targetDefect: IMaterialReceiptDefect | null = null;
  for (const r of receipts) {
    const found = r.defectItems.find((d) => String(d._id) === defectId);
    if (found) {
      targetReceipt = r;
      targetDefect = found;
      break;
    }
  }
  if (!targetReceipt || !targetDefect) {
    throw new AppError(404, 'not_found', '未找到对应的不合格记录');
  }

  if (body.returnedQty !== undefined) {
    const ret = parseNonNegInt(body.returnedQty, '退回数量');
    if (ret > targetDefect.qty) {
      throw new AppError(400, 'invalid_returned_qty', `退回数量 (${ret}) 不能大于不合格数量 (${targetDefect.qty})`);
    }
    targetDefect.returnedQty = ret;
  }

  const note = String(body.note ?? body.resolutionNote ?? '').trim().slice(0, 500);
  let reprintDeliveryId: Types.ObjectId | null = targetDefect.reprintDeliveryId ?? null;

  if (resolution === 'reprint') {
    if (body.reprintDeliveryId && Types.ObjectId.isValid(String(body.reprintDeliveryId))) {
      const existingReprint = await MaterialDelivery.findOne({ _id: body.reprintDeliveryId, projectId });
      if (!existingReprint) throw new AppError(404, 'not_found', '指定的补印交付批次不存在');
      reprintDeliveryId = existingReprint._id;
    } else if (body.createReprintDelivery !== false && !reprintDeliveryId) {
      // 自动开一条数量等于残次数的补印子单，锁定同一版本、关联同一实物，不动原单数量与定金
      const reprint = await MaterialDelivery.create({
        projectId,
        kind: delivery.kind,
        resourceId: delivery.resourceId,
        resourceVersionId: delivery.resourceVersionId,
        lockedVersion: delivery.lockedVersion,
        lockedFileId: delivery.lockedFileId,
        physicalItemId: delivery.physicalItemId,
        vendorName: delivery.vendorName,
        channel: delivery.channel,
        releaseAt: null,
        specNote: delivery.specNote,
        orderedQty: targetDefect.qty,
        receivedQty: 0,
        unit: delivery.unit,
        promisedAt: body.promisedAt ? parseOptionalDate(body.promisedAt, '补印承诺交付日') : null,
        responsibleId: delivery.responsibleId,
        responsibleExternalMemberId: delivery.responsibleExternalMemberId,
        status: 'ordered',
        depositTransactionId: null,
        note: `原单破损补印（${targetDefect.qty} ${delivery.unit}）${note ? ` · ${note}` : ''}`,
        revisionHistory: [],
        parentDeliveryId: delivery._id,
        createdBy: new Types.ObjectId(userId),
      });
      reprintDeliveryId = reprint._id;
    }
  }

  targetDefect.resolution = resolution;
  targetDefect.resolutionNote = note;
  targetDefect.reprintDeliveryId = reprintDeliveryId;
  targetDefect.resolvedBy = new Types.ObjectId(userId);
  targetDefect.resolvedAt = new Date();
  await targetReceipt.save();

  await refreshDeliveryReceivingSummary(projectId, delivery._id);

  const freshDeliv = (await MaterialDelivery.findById(delivery._id).lean())!;
  const progressMap = await computeDeliveryProgressMap(projectId, [freshDeliv]);
  const progress = progressMap.get(String(delivery._id))!;

  const resLabel =
    resolution === 'reprint' ? '补印结案' : resolution === 'refund' ? '退款结案' : '接受差异结案';
  logActivity({
    projectId,
    actorId: userId,
    type: 'material:defect_resolve',
    message: `${userName}将 ${targetDefect.qty} ${delivery.unit}不合格品标记为「${resLabel}」${progress.readyForFinalPaymentCheck ? '（本批次差异已全清，可通知财务核对尾款）' : ''}`,
    sourceType: 'material',
    sourceId: delivery.resourceId,
  });

  const [serialized] = await serializeReceipts(projectId, [targetReceipt]);
  return {
    receipt: serialized,
    reprintDeliveryId: reprintDeliveryId ? String(reprintDeliveryId) : null,
    progress,
  };
}

/** 验收录错不支持原地删改库存，统一通过「冲销纠错」追加反向验收单与反向库存日志 */
export async function reverseMaterialReceipt(params: {
  projectId: Types.ObjectId;
  deliveryId: string;
  receiptId: string;
  userId: string;
  userName: string;
  reason: string;
  clientOpId?: string;
}) {
  const { projectId, deliveryId, receiptId, userId, userName } = params;
  const reason = params.reason.trim().slice(0, 500);
  if (!reason) throw new AppError(400, 'bad_request', '请填写冲销纠错原因');
  if (!Types.ObjectId.isValid(deliveryId) || !Types.ObjectId.isValid(receiptId)) {
    throw new AppError(404, 'not_found', '验收记录不存在');
  }
  const orig = await MaterialReceipt.findOne({ _id: receiptId, projectId, deliveryId });
  if (!orig) throw new AppError(404, 'not_found', '验收记录不存在');
  if (orig.kind === 'reversal') throw new AppError(400, 'bad_request', '冲销记录不能再次冲销');

  const already = await MaterialReceipt.findOne({ projectId, reversalOfReceiptId: orig._id });
  if (already) {
    if (already.stockSyncState === 'pending') await syncReceiptToStock(already, userId);
    const freshDeliv = (await MaterialDelivery.findById(deliveryId).lean())!;
    const progressMap = await computeDeliveryProgressMap(projectId, [freshDeliv]);
    const [serialized] = await serializeReceipts(projectId, [already]);
    return { deduplicated: true, receipt: serialized, progress: progressMap.get(deliveryId)! };
  }

  const clientOpId =
    typeof params.clientOpId === 'string' && params.clientOpId.trim()
      ? params.clientOpId.trim().slice(0, 160)
      : `rev-${orig._id}`;

  const reversal = await MaterialReceipt.create({
    projectId,
    deliveryId: orig.deliveryId,
    physicalItemId: orig.physicalItemId,
    clientOpId,
    kind: 'reversal',
    deliveredQty: -orig.deliveredQty,
    qualifiedQty: -orig.qualifiedQty,
    damagedQty: -orig.damagedQty,
    otherDefectQty: -orig.otherDefectQty,
    defectItems: [],
    photoFileIds: [],
    note: `冲销原验收单：${reason}`,
    receivedAt: new Date(),
    receivedBy: new Types.ObjectId(userId),
    stockSyncState: 'pending',
    reversalOfReceiptId: orig._id,
    reversalReason: reason,
  });

  await syncReceiptToStock(reversal, userId);

  logActivity({
    projectId,
    actorId: userId,
    type: 'material:receipt_reverse',
    message: `${userName}冲销了一笔到货验收（-${orig.deliveredQty}，原因：${reason}）`,
    sourceType: 'material',
    sourceId: orig.deliveryId,
  });

  const freshDeliv = (await MaterialDelivery.findById(deliveryId).lean())!;
  const progressMap = await computeDeliveryProgressMap(projectId, [freshDeliv]);
  const [serialized] = await serializeReceipts(projectId, [reversal]);
  return { deduplicated: false, receipt: serialized, progress: progressMap.get(deliveryId)! };
}
