import fs from 'fs/promises';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { app } from '../src/app';
import { File } from '../src/models/File';
import { Project } from '../src/models/Project';
import { Transaction } from '../src/models/Transaction';
import { createInviteCode, createSuperAdmin, registerUser } from './helpers';

let adminToken: string;
let adminId: string;
let projectId: string;
let matBase: string;
let phyBase: string;
let finBase: string;
let typeDoc: string;
let phyCatPrint: string;

beforeEach(async () => {
  const owner = await createSuperAdmin();
  adminToken = owner.token;
  adminId = owner.user.id;
  const proj = await request(app)
    .post('/api/projects')
    .auth(adminToken, { type: 'bearer' })
    .send({ name: 'M2 送印交付追踪测试' });
  projectId = proj.body.project.id;
  matBase = `/api/projects/${projectId}/materials`;
  phyBase = `/api/projects/${projectId}/physical`;
  finBase = `/api/projects/${projectId}/finance`;

  const t = await request(app).post(`${matBase}/types`).auth(adminToken, { type: 'bearer' }).send({ name: '印刷稿件' });
  typeDoc = t.body.type.id;

  const cats = await request(app).get(`${phyBase}/categories`).auth(adminToken, { type: 'bearer' });
  phyCatPrint = cats.body.categories[0].id;
});

afterEach(async () => {
  for (const file of await File.find()) await fs.unlink(file.path).catch(() => {});
});

async function grantRolePermissions(roleName: string, perms: string[]) {
  const project = (await Project.findById(projectId))!;
  const role = project.roles.find((r) => r.name === roleName)!;
  role.permissions = perms;
  await project.save();
}

describe('M2 锁定实际交付版、送印追踪、改版/加印与引用保护', () => {
  it('场刊 v3 送印 500 本后上传 v4：双标并列、原单定金不变另开加印 100 本、409 删除保护、无财务权看不到定金凭证', async () => {
    // 1. 创建场刊并传至 v3
    const createRes = await request(app)
      .post(matBase)
      .auth(adminToken, { type: 'bearer' })
      .field('typeId', typeDoc)
      .field('name', '场刊')
      .attach('file', Buffer.from('catalog-v1-bytes'), 'catalog-v1.pdf');
    expect(createRes.status).toBe(201);
    const resId = createRes.body.resource.id as string;

    await request(app)
      .post(`${matBase}/${resId}/versions`)
      .auth(adminToken, { type: 'bearer' })
      .field('note', '二校')
      .attach('file', Buffer.from('catalog-v2-bytes'), 'catalog-v2.pdf');
    const v3 = await request(app)
      .post(`${matBase}/${resId}/versions`)
      .auth(adminToken, { type: 'bearer' })
      .field('note', '送印终稿')
      .attach('file', Buffer.from('catalog-v3-print-exact'), 'catalog-v3.pdf');
    expect(v3.status).toBe(201);
    expect(v3.body.version.version).toBe(3);

    // 2. 创建一笔带附件凭证的定金支出
    const txRes = await request(app)
      .post(finBase)
      .auth(adminToken, { type: 'bearer' })
      .field('type', 'expense')
      .field('amount', '5000')
      .field('note', '印厂场刊定金')
      .field('payerUserId', adminId)
      .attach('files', Buffer.from('secret-receipt-png-bytes'), 'deposit-receipt.png');
    expect(txRes.status).toBe(201);
    const txId = txRes.body.transaction.id as string;
    const receiptFileId = txRes.body.transaction.attachments[0].id as string;

    // 3. 将场刊 v3 确认送印 500 本（同步新建实物条目 + 关联定金）
    const d1Res = await request(app)
      .post(`${phyBase}/deliveries`)
      .auth(adminToken, { type: 'bearer' })
      .send({
        kind: 'print_production',
        resourceId: resId,
        version: 3,
        vendorName: '兴旺印刷厂',
        specNote: 'A5 骑马钉 32P 200g 铜版纸',
        orderedQty: 500,
        unit: '本',
        promisedAt: '2026-10-10T18:00:00+08:00',
        depositTransactionId: txId,
        createPhysicalItem: {
          categoryId: phyCatPrint,
          name: '场刊（印制）',
          unit: '本',
          plannedQty: 500,
        },
      });
    expect(d1Res.status).toBe(201);
    const d1 = d1Res.body.delivery;
    expect(d1.lockedVersion).toBe(3);
    expect(d1.orderedQty).toBe(500);
    expect(d1.physicalItem.name).toBe('场刊（印制）');
    expect(d1.depositTransaction).toMatchObject({ id: txId, restricted: false, amountCents: 500000 });
    expect(d1.depositTransaction.attachments).toBeUndefined();
    expect(JSON.stringify(d1)).not.toContain(receiptFileId);

    // 4. 上传场刊 v4，验证资料卡同时展示最新 v4 与已送印 v3（500 本）+ 交付后有更新标记
    const v4 = await request(app)
      .post(`${matBase}/${resId}/versions`)
      .auth(adminToken, { type: 'bearer' })
      .field('note', '勘误页码')
      .attach('file', Buffer.from('catalog-v4-new-bytes'), 'catalog-v4.pdf');
    expect(v4.status).toBe(201);

    const listMat = await request(app).get(matBase).auth(adminToken, { type: 'bearer' });
    const catalog = listMat.body.resources.find((r: { id: string }) => r.id === resId);
    expect(catalog.latestVersion).toBe(4);
    expect(catalog.activeDeliveries).toHaveLength(1);
    expect(catalog.activeDeliveries[0]).toMatchObject({
      id: d1.id,
      lockedVersion: 3,
      orderedQty: 500,
      hasNewerVersion: true,
    });

    // 点送印单仍准确定位 v3 文件并可下载原 v3 字节
    const d1Detail = await request(app).get(`${phyBase}/deliveries/${d1.id}`).auth(adminToken, { type: 'bearer' });
    expect(d1Detail.status).toBe(200);
    expect(d1Detail.body.delivery.lockedVersion).toBe(3);
    expect(d1Detail.body.delivery.hasNewerVersion).toBe(true);
    expect(d1Detail.body.delivery.lockedFile.filename).toBe('catalog-v3.pdf');
    const dlV3 = await request(app).get(`${matBase}/${resId}/versions/3/download`).auth(adminToken, { type: 'bearer' });
    expect(dlV3.status).toBe(200);
    expect(dlV3.body.toString()).toBe('catalog-v3-print-exact');

    // 5. 路径 ②：印厂已开机，基于 v4 另开加印批次 100 本 → 原单 500 本与原定金不变
    const reprint = await request(app)
      .post(`${phyBase}/deliveries/${d1.id}/upgrade`)
      .auth(adminToken, { type: 'bearer' })
      .send({
        mode: 'reprint_batch',
        targetVersion: 4,
        orderedQty: 100,
        reason: '一印已开机，加印 100 本改用勘误版 v4',
      });
    expect(reprint.status).toBe(201);
    expect(reprint.body.delivery).toMatchObject({
      lockedVersion: 4,
      orderedQty: 100,
      parentDeliveryId: d1.id,
      depositTransaction: null,
    });
    expect(reprint.body.originalDelivery).toMatchObject({
      id: d1.id,
      lockedVersion: 3,
      orderedQty: 500,
      depositTransaction: { id: txId, restricted: false, amountCents: 500000 },
    });

    // 6. 尝试删除被引用 v3 版本或整个资料 → 必须返回 409 referenced_by_delivery
    const delV3 = await request(app).delete(`${matBase}/${resId}/versions/3`).auth(adminToken, { type: 'bearer' });
    expect(delV3.status).toBe(409);
    expect(delV3.body.error.code).toBe('referenced_by_delivery');

    const delRes = await request(app).delete(`${matBase}/${resId}`).auth(adminToken, { type: 'bearer' });
    expect(delRes.status).toBe(409);
    expect(delRes.body.error.code).toBe('referenced_by_delivery');

    // 未被引用的 v2 版本可正常删除
    const delV2 = await request(app).delete(`${matBase}/${resId}/versions/2`).auth(adminToken, { type: 'bearer' });
    expect(delV2.status).toBe(200);

    // 7. 权限隔离：无财务权限的物料负责人点开送印单看不到定金金额、备注或定金凭证图片
    await grantRolePermissions('美工', ['materials:manage']);
    const code = await createInviteCode(adminToken, 'M2-ART-1');
    const artist = await registerUser(code, 'm2-artist@example.com', '物料负责人');
    const invite = await request(app)
      .post(`/api/projects/${projectId}/invites`)
      .auth(adminToken, { type: 'bearer' })
      .send({ roleName: '美工' });
    await request(app).post(`/api/invites/${invite.body.token}/accept`).auth(artist.token, { type: 'bearer' });

    const artistDelivery = await request(app)
      .get(`${phyBase}/deliveries/${d1.id}`)
      .auth(artist.token, { type: 'bearer' });
    expect(artistDelivery.status).toBe(200);
    expect(artistDelivery.body.delivery.depositTransaction).toEqual({
      id: null,
      restricted: true,
      summary: '已关联定金账目（需财务权限查看）',
    });
    expect(JSON.stringify(artistDelivery.body)).not.toContain(receiptFileId);
    expect(JSON.stringify(artistDelivery.body)).not.toContain('500000');

    // 且无财务权限无法直接下载定金凭证文件
    const dlReceipt = await request(app)
      .get(`/api/files/${receiptFileId}`)
      .auth(artist.token, { type: 'bearer' });
    expect(dlReceipt.status).toBe(403);

    // 8. 绝不自动生成财务尾款记录：完成交付后账目总数仍只有原 1 笔定金
    await request(app)
      .patch(`${phyBase}/deliveries/${d1.id}`)
      .auth(adminToken, { type: 'bearer' })
      .send({ status: 'completed', receivedQty: 500 });
    expect(await Transaction.countDocuments({ projectId })).toBe(1);
  });

  it('路径 ① 原单改版保留 revisionHistory、线上交付不建实物、保密资料送印不泄露源文件', async () => {
    // 1. 保密分类资料（仅管理员可见）
    const secretType = await request(app)
      .post(`${matBase}/types`)
      .auth(adminToken, { type: 'bearer' })
      .send({ name: '保密宣发', visibility: { userIds: [adminId], roleNames: [] } });
    const resCreate = await request(app)
      .post(matBase)
      .auth(adminToken, { type: 'bearer' })
      .field('typeId', secretType.body.type.id)
      .field('name', '机密联名主视觉')
      .attach('file', Buffer.from('kv-v1'), 'kv-v1.png');
    const rid = resCreate.body.resource.id as string;

    // 纯线上交付锁定 v1（不建实物）
    const dig = await request(app)
      .post(`${phyBase}/deliveries`)
      .auth(adminToken, { type: 'bearer' })
      .send({
        kind: 'digital_release',
        resourceId: rid,
        version: 1,
        channel: '小红书 / B站官号',
        releaseAt: '2026-10-01T12:00:00+08:00',
      });
    expect(dig.status).toBe(201);
    expect(dig.body.delivery.physicalItemId).toBeNull();
    expect(dig.body.delivery.kind).toBe('digital_release');

    // 上传 v2 后走路径 ① 原单改版
    await request(app)
      .post(`${matBase}/${rid}/versions`)
      .auth(adminToken, { type: 'bearer' })
      .field('note', '修正联名 Logo')
      .attach('file', Buffer.from('kv-v2'), 'kv-v2.png');

    const revised = await request(app)
      .post(`${phyBase}/deliveries/${dig.body.delivery.id}/upgrade`)
      .auth(adminToken, { type: 'bearer' })
      .send({
        mode: 'revise_in_place',
        targetVersion: 2,
        reason: '尚未排期发布，直接改用 v2',
      });
    expect(revised.status).toBe(200);
    expect(revised.body.delivery.lockedVersion).toBe(2);
    expect(revised.body.delivery.hasNewerVersion).toBe(false);
    expect(revised.body.delivery.revisionHistory).toHaveLength(1);
    expect(revised.body.delivery.revisionHistory[0]).toMatchObject({
      fromVersion: 1,
      toVersion: 2,
      reason: '尚未排期发布，直接改用 v2',
    });

    // 普通成员查看交付列表时，保密资料名称与锁定文件信息均被脱敏，且无法下载原件
    const code = await createInviteCode(adminToken, 'M2-STAFF-1');
    const staff = await registerUser(code, 'm2-staff@example.com', '普通成员');
    const invite = await request(app)
      .post(`/api/projects/${projectId}/invites`)
      .auth(adminToken, { type: 'bearer' })
      .send({ roleName: '一般staff' });
    await request(app).post(`/api/invites/${invite.body.token}/accept`).auth(staff.token, { type: 'bearer' });

    const staffList = await request(app).get(`${phyBase}/deliveries`).auth(staff.token, { type: 'bearer' });
    expect(staffList.status).toBe(200);
    expect(staffList.body.deliveries[0].resource).toMatchObject({
      name: '受限资料',
      visible: false,
      latestVersion: null,
    });
    expect(staffList.body.deliveries[0].lockedFile).toBeNull();
    expect(JSON.stringify(staffList.body)).not.toContain('机密联名主视觉');

    const staffDl = await request(app).get(`${matBase}/${rid}/versions/2/download`).auth(staff.token, { type: 'bearer' });
    expect(staffDl.status).toBe(403);

    // 取消交付单后，资料与版本均可解除 409 限制并成功删除
    await request(app)
      .patch(`${phyBase}/deliveries/${dig.body.delivery.id}`)
      .auth(adminToken, { type: 'bearer' })
      .send({ status: 'cancelled' });
    const delAfterCancel = await request(app).delete(`${matBase}/${rid}`).auth(adminToken, { type: 'bearer' });
    expect(delAfterCancel.status).toBe(200);
  });
});
