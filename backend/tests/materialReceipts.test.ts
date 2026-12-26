import fs from 'fs/promises';
import { Types } from 'mongoose';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { app } from '../src/app';
import { File } from '../src/models/File';
import { MaterialReceipt } from '../src/models/MaterialReceipt';
import { PhysicalItem } from '../src/models/PhysicalItem';
import { PhysicalItemLog } from '../src/models/PhysicalItemLog';
import { Transaction } from '../src/models/Transaction';
import { createMaterialReceipt } from '../src/services/materialReceipts';
import { createSuperAdmin } from './helpers';

let adminToken: string;
let adminId: string;
let projectId: string;
let matBase: string;
let phyBase: string;
let typeDoc: string;
let phyCatPrint: string;

beforeEach(async () => {
  const owner = await createSuperAdmin();
  adminToken = owner.token;
  adminId = owner.user.id;
  const proj = await request(app)
    .post('/api/projects')
    .auth(adminToken, { type: 'bearer' })
    .send({ name: 'M3 分批验收测试' });
  projectId = proj.body.project.id;
  matBase = `/api/projects/${projectId}/materials`;
  phyBase = `/api/projects/${projectId}/physical`;

  const t = await request(app).post(`${matBase}/types`).auth(adminToken, { type: 'bearer' }).send({ name: '印刷稿件' });
  typeDoc = t.body.type.id;
  const cats = await request(app).get(`${phyBase}/categories`).auth(adminToken, { type: 'bearer' });
  phyCatPrint = cats.body.categories[0].id;
});

afterEach(async () => {
  for (const file of await File.find()) await fs.unlink(file.path).catch(() => {});
});

async function seedCatalogDelivery(orderedQty = 500) {
  const res = await request(app)
    .post(matBase)
    .auth(adminToken, { type: 'bearer' })
    .field('typeId', typeDoc)
    .field('name', '场刊')
    .attach('file', Buffer.from('catalog-v1'), 'catalog.pdf');
  const resId = res.body.resource.id as string;

  const deliv = await request(app)
    .post(`${phyBase}/deliveries`)
    .auth(adminToken, { type: 'bearer' })
    .send({
      kind: 'print_production',
      resourceId: resId,
      version: 1,
      vendorName: '兴旺印刷厂',
      orderedQty,
      unit: '本',
      createPhysicalItem: {
        categoryId: phyCatPrint,
        name: '场刊（印制）',
        unit: '本',
        plannedQty: orderedQty,
      },
    });
  expect(deliv.status).toBe(201);
  return {
    resourceId: resId,
    deliveryId: deliv.body.delivery.id as string,
    physicalItemId: deliv.body.delivery.physicalItemId as string,
  };
}

describe('M3 分批验收、五口径数量守恒与 FerretDB 幂等入库', () => {
  it('500 本场刊验收表全链路：首批 300(292合格/8破损) → 幂等防重 → 余货 200 → 补印 8 → 领用不影响备齐进度', async () => {
    const { deliveryId, physicalItemId } = await seedCatalogDelivery(500);

    // 1. 首批 300：合格 292、破损 8
    const r1 = await request(app)
      .post(`${phyBase}/deliveries/${deliveryId}/receipts`)
      .auth(adminToken, { type: 'bearer' })
      .send({
        clientOpId: 'op-batch-1',
        deliveredQty: 300,
        qualifiedQty: 292,
        damagedQty: 8,
        otherDefectQty: 0,
        returnedQty: 8,
        defectReason: '边角压皱浸水',
      });
    expect(r1.status).toBe(201);
    expect(r1.body.deduplicated).toBe(false);
    expect(r1.body.progress).toMatchObject({
      deliveredQty: 300,
      effectiveQualifiedQty: 292,
      undeliveredQty: 200,
      openDefectQty: 8,
      shortageQty: 208,
      returnedQty: 8,
      currentOnHandQty: 292,
      readyForFinalPaymentCheck: false,
    });
    const defectId = r1.body.receipt.defectItems[0].id as string;

    // 重复提交相同 clientOpId 不重复加库存
    const r1Dup = await request(app)
      .post(`${phyBase}/deliveries/${deliveryId}/receipts`)
      .auth(adminToken, { type: 'bearer' })
      .send({
        clientOpId: 'op-batch-1',
        deliveredQty: 300,
        qualifiedQty: 292,
        damagedQty: 8,
        otherDefectQty: 0,
      });
    expect(r1Dup.status).toBe(200);
    expect(r1Dup.body.deduplicated).toBe(true);
    expect((await PhysicalItem.findById(physicalItemId))!.onHandQty).toBe(292);

    // 2. 原单余货 200：全部合格
    const r2 = await request(app)
      .post(`${phyBase}/deliveries/${deliveryId}/receipts`)
      .auth(adminToken, { type: 'bearer' })
      .send({
        clientOpId: 'op-batch-2',
        deliveredQty: 200,
        qualifiedQty: 200,
        damagedQty: 0,
        otherDefectQty: 0,
      });
    expect(r2.status).toBe(201);
    expect(r2.body.progress).toMatchObject({
      deliveredQty: 500,
      effectiveQualifiedQty: 492,
      undeliveredQty: 0,
      openDefectQty: 8,
      shortageQty: 8,
      currentOnHandQty: 492,
    });

    // 3. 8 本破损选「补印结案」自动开补印单，随后验收入库 8 本合格
    const resDef = await request(app)
      .post(`${phyBase}/deliveries/${deliveryId}/defects/${defectId}/resolve`)
      .auth(adminToken, { type: 'bearer' })
      .send({ resolution: 'reprint', note: '印厂免费补印 8 本' });
    expect(resDef.status).toBe(200);
    const reprintDeliveryId = resDef.body.reprintDeliveryId as string;
    expect(reprintDeliveryId).toBeTruthy();

    const r3 = await request(app)
      .post(`${phyBase}/deliveries/${reprintDeliveryId}/receipts`)
      .auth(adminToken, { type: 'bearer' })
      .send({
        clientOpId: 'op-batch-3-reprint',
        deliveredQty: 8,
        qualifiedQty: 8,
        damagedQty: 0,
        otherDefectQty: 0,
      });
    expect(r3.status).toBe(201);

    // 主单 5 口径彻底闭环：累计有效合格 500、未到 0、破损待处理 0、距计划差 0、即时库存 500
    const delivFinal = await request(app).get(`${phyBase}/deliveries/${deliveryId}`).auth(adminToken, { type: 'bearer' });
    expect(delivFinal.body.delivery.progress).toMatchObject({
      orderedQty: 500,
      deliveredQty: 500,
      effectiveQualifiedQty: 500,
      undeliveredQty: 0,
      openDefectQty: 0,
      shortageQty: 0,
      currentOnHandQty: 500,
      readyForFinalPaymentCheck: true,
    });
    expect((await PhysicalItem.findById(physicalItemId))!.onHandQty).toBe(500);

    // 4. 现场领用减少即时可用库存（onHandQty -50），绝不把已验收合格的送印单重新标成缺货
    await request(app)
      .post(`${phyBase}/items/${physicalItemId}/log`)
      .auth(adminToken, { type: 'bearer' })
      .send({ type: 'adjust_on_hand', delta: -50, note: '现场检票口领用' });
    const afterIssue = await request(app).get(`${phyBase}/deliveries/${deliveryId}`).auth(adminToken, { type: 'bearer' });
    expect(afterIssue.body.delivery.progress).toMatchObject({
      effectiveQualifiedQty: 500,
      shortageQty: 0,
      currentOnHandQty: 450,
    });
  });

  it('FerretDB 跨集合断线补偿：模拟加完库存后写日志抛错再重试，库存仍只加一次且缺失日志自动补齐', async () => {
    const { deliveryId, physicalItemId } = await seedCatalogDelivery(200);

    // 首次调用：在写 PhysicalItemLog 之前抛出模拟断线错误
    await expect(
      createMaterialReceipt({
        projectId: new Types.ObjectId(projectId),
        deliveryId,
        userId: adminId,
        userName: 'Admin',
        body: {
          clientOpId: 'op-crash-test',
          deliveredQty: 100,
          qualifiedQty: 100,
          damagedQty: 0,
          otherDefectQty: 0,
        },
        hooks: {
          beforeLogWrite: () => {
            throw new Error('simulated network drop before log write');
          },
        },
      }),
    ).rejects.toThrow('simulated network drop before log write');

    // 确认处于半完成状态：库存已加 100，日志为 0，验收单 stockSyncState 为 pending
    const itemMid = (await PhysicalItem.findById(physicalItemId))!;
    expect(itemMid.onHandQty).toBe(100);
    expect(itemMid.appliedReceiptIds).toHaveLength(1);
    expect(await PhysicalItemLog.countDocuments({ itemId: physicalItemId })).toBe(0);
    const pendingRcpt = (await MaterialReceipt.findOne({ projectId, clientOpId: 'op-crash-test' }))!;
    expect(pendingRcpt.stockSyncState).toBe('pending');

    // 客户端携带相同 clientOpId 重试：库存仍只加一次（保持 100），日志自动补齐恰 1 条，状态 synced
    const retry = await request(app)
      .post(`${phyBase}/deliveries/${deliveryId}/receipts`)
      .auth(adminToken, { type: 'bearer' })
      .send({
        clientOpId: 'op-crash-test',
        deliveredQty: 100,
        qualifiedQty: 100,
        damagedQty: 0,
        otherDefectQty: 0,
      });
    expect(retry.status).toBe(201);
    expect(retry.body.recovered).toBe(true);
    expect((await PhysicalItem.findById(physicalItemId))!.onHandQty).toBe(100);
    expect(await PhysicalItemLog.countDocuments({ itemId: physicalItemId, receiptId: pendingRcpt._id })).toBe(1);
    expect((await MaterialReceipt.findById(pendingRcpt._id))!.stockSyncState).toBe('synced');
  });

  it('8 本破损走退款结案：累计合格停在 492、不增加库存、绝不自动生成财务尾款或退款账目', async () => {
    const { deliveryId, physicalItemId } = await seedCatalogDelivery(500);

    const r1 = await request(app)
      .post(`${phyBase}/deliveries/${deliveryId}/receipts`)
      .auth(adminToken, { type: 'bearer' })
      .send({
        clientOpId: 'op-refund-1',
        deliveredQty: 300,
        qualifiedQty: 292,
        damagedQty: 8,
        otherDefectQty: 0,
        returnedQty: 8,
      });
    const defectId = r1.body.receipt.defectItems[0].id as string;

    await request(app)
      .post(`${phyBase}/deliveries/${deliveryId}/receipts`)
      .auth(adminToken, { type: 'bearer' })
      .send({
        clientOpId: 'op-refund-2',
        deliveredQty: 200,
        qualifiedQty: 200,
        damagedQty: 0,
        otherDefectQty: 0,
      });

    const res = await request(app)
      .post(`${phyBase}/deliveries/${deliveryId}/defects/${defectId}/resolve`)
      .auth(adminToken, { type: 'bearer' })
      .send({ resolution: 'refund', note: '按单价扣减尾款退款结案' });
    expect(res.status).toBe(200);
    expect(res.body.progress).toMatchObject({
      effectiveQualifiedQty: 492,
      undeliveredQty: 0,
      openDefectQty: 0,
      refundClosedQty: 8,
      shortageQty: 8,
      currentOnHandQty: 492,
      readyForFinalPaymentCheck: true,
    });
    expect((await PhysicalItem.findById(physicalItemId))!.onHandQty).toBe(492);
    expect(await Transaction.countDocuments({ projectId })).toBe(0);
  });

  it('守恒校验、退回数越界校验、两批同车到达拆分落库与冲销纠错', async () => {
    const dA = await seedCatalogDelivery(100);
    const dB = await seedCatalogDelivery(50);

    // 守恒违反返 400
    const badSum = await request(app)
      .post(`${phyBase}/deliveries/${dA.deliveryId}/receipts`)
      .auth(adminToken, { type: 'bearer' })
      .send({ clientOpId: 'bad-1', deliveredQty: 100, qualifiedQty: 90, damagedQty: 5, otherDefectQty: 0 });
    expect(badSum.status).toBe(400);
    expect(badSum.body.error.code).toBe('qty_conservation_violation');

    // returnedQty > 不合格总数返 400
    const badRet = await request(app)
      .post(`${phyBase}/deliveries/${dA.deliveryId}/receipts`)
      .auth(adminToken, { type: 'bearer' })
      .send({ clientOpId: 'bad-2', deliveredQty: 100, qualifiedQty: 95, damagedQty: 5, otherDefectQty: 0, returnedQty: 6 });
    expect(badRet.status).toBe(400);
    expect(badRet.body.error.code).toBe('invalid_returned_qty');

    // 两批同车到达一次提交拆分到各自批次
    const batch = await request(app)
      .post(`${phyBase}/receipts/batch`)
      .auth(adminToken, { type: 'bearer' })
      .send({
        clientOpId: 'truck-01',
        entries: [
          { deliveryId: dA.deliveryId, deliveredQty: 60, qualifiedQty: 60, damagedQty: 0, otherDefectQty: 0 },
          { deliveryId: dB.deliveryId, deliveredQty: 50, qualifiedQty: 48, damagedQty: 2, otherDefectQty: 0 },
        ],
      });
    expect(batch.status).toBe(201);
    expect(batch.body.results).toHaveLength(2);
    expect((await PhysicalItem.findById(dA.physicalItemId))!.onHandQty).toBe(60);
    expect((await PhysicalItem.findById(dB.physicalItemId))!.onHandQty).toBe(48);

    // 冲销纠错：把 dA 误录的 60 冲回 0，生成反向验收与反向日志
    const rcptAId = batch.body.results[0].receipt.id as string;
    const rev = await request(app)
      .post(`${phyBase}/deliveries/${dA.deliveryId}/receipts/${rcptAId}/reverse`)
      .auth(adminToken, { type: 'bearer' })
      .send({ reason: '清点误把 B 批次算进 A 批次' });
    expect(rev.status).toBe(201);
    expect(rev.body.progress.deliveredQty).toBe(0);
    expect(rev.body.progress.effectiveQualifiedQty).toBe(0);
    expect((await PhysicalItem.findById(dA.physicalItemId))!.onHandQty).toBe(0);
    const logs = await PhysicalItemLog.find({ itemId: dA.physicalItemId }).sort({ createdAt: 1 });
    expect(logs.map((l) => l.qty)).toEqual([60, -60]);
  });
});
