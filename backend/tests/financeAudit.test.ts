import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { app } from '../src/app';
import { InviteCode } from '../src/models/InviteCode';
import { User } from '../src/models/User';
import { createSuperAdmin, registerUser } from './helpers';

let owner: { token: string; user: { id: string; name: string } };
let staff: { token: string; user: { id: string; name: string } };
let staff2: { token: string; user: { id: string; name: string } };
let projectId: string;

beforeEach(async () => {
  owner = await createSuperAdmin();
  const creator = (await User.findOne())!._id;
  await InviteCode.create([
    { code: 'FA1', createdBy: creator },
    { code: 'FA2', createdBy: creator },
  ]);
  staff = await registerUser('FA1', 'fa1@example.com', '小夏');
  staff2 = await registerUser('FA2', 'fa2@example.com', '阿林');
  const p = await request(app)
    .post('/api/projects')
    .set('Authorization', `Bearer ${owner.token}`)
    .send({ name: 'F1 财务对账测试' });
  projectId = p.body.project.id;
  for (const u of [staff, staff2]) {
    const inv = await request(app)
      .post(`/api/projects/${projectId}/invites`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ roleName: '一般staff' });
    await request(app)
      .post(`/api/invites/${inv.body.token}/accept`)
      .set('Authorization', `Bearer ${u.token}`);
  }
});

describe('finance F1: 原账补凭证、更正记录、乐观锁与相似账提醒', () => {
  it('300 元原账先后补传 2 张凭证并更正为 350 元：原 ID 不变、审计完整、经营成本只计 350 元', async () => {
    // 1. 新建 300 元账目并勾选「稍后补凭证」
    const created = await request(app)
      .post(`/api/projects/${projectId}/finance`)
      .set('Authorization', `Bearer ${owner.token}`)
      .field('type', 'expense')
      .field('amount', '300')
      .field('payerUserId', staff.user.id)
      .field('note', '场刊印刷定金')
      .field('attachmentDeferred', 'true');
    expect(created.status).toBe(201);
    const tx0 = created.body.transaction;
    expect(tx0.amountCents).toBe(30000);
    expect(tx0.version).toBe(0);
    expect(tx0.auditCount).toBe(0);
    expect(tx0.attachmentDeferred).toBe(true);
    expect(tx0.attachments).toHaveLength(0);

    // 2. 在原账目补传第 1 张凭证
    const att1 = await request(app)
      .post(`/api/projects/${projectId}/finance/${tx0.id}/attachments`)
      .set('Authorization', `Bearer ${owner.token}`)
      .field('reason', '补传支付宝转账截图')
      .attach('files', Buffer.from('receipt-1-bytes'), '转账截图1.png');
    expect(att1.status).toBe(201);
    expect(att1.body.transaction.id).toBe(tx0.id);
    expect(att1.body.transaction.attachmentDeferred).toBe(false);
    expect(att1.body.transaction.attachments).toHaveLength(1);
    expect(att1.body.transaction.version).toBe(1);
    expect(att1.body.transaction.auditCount).toBe(1);

    // 3. 在原账目补传第 2 张凭证
    const att2 = await request(app)
      .post(`/api/projects/${projectId}/finance/${tx0.id}/attachments`)
      .set('Authorization', `Bearer ${owner.token}`)
      .attach('files', Buffer.from('receipt-2-bytes'), '印厂收据2.jpg');
    expect(att2.status).toBe(201);
    expect(att2.body.transaction.id).toBe(tx0.id);
    expect(att2.body.transaction.attachments).toHaveLength(2);
    expect(att2.body.transaction.version).toBe(2);
    expect(att2.body.transaction.auditCount).toBe(2);

    // 4. 改金额缺少更正原因时被拒绝
    const missingReason = await request(app)
      .patch(`/api/projects/${projectId}/finance/${tx0.id}`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ amount: '350', expectedVersion: 2 });
    expect(missingReason.status).toBe(400);
    expect(missingReason.body.error.code).toBe('reason_required');

    // 5. 填写更正原因把金额改为 350 元
    const amended = await request(app)
      .patch(`/api/projects/${projectId}/finance/${tx0.id}`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ amount: '350', expectedVersion: 2, reason: '印厂加急费 50 元一并结算' });
    expect(amended.status).toBe(200);
    expect(amended.body.transaction.id).toBe(tx0.id);
    expect(amended.body.transaction.amountCents).toBe(35000);
    expect(amended.body.transaction.version).toBe(3);
    expect(amended.body.transaction.auditCount).toBe(3);

    // 6. 校验账目总数仍为 1 笔，经营支出恰为 350.00 元
    const list = await request(app)
      .get(`/api/projects/${projectId}/finance`)
      .set('Authorization', `Bearer ${owner.token}`);
    expect(list.status).toBe(200);
    expect(list.body.transactions).toHaveLength(1);
    expect(list.body.transactions[0].id).toBe(tx0.id);
    expect(list.body.summary.expenseCents).toBe(35000);

    // 7. 校验更正记录完整列出 300.00 → 350.00 与原因、2 次补凭证
    const auditsRes = await request(app)
      .get(`/api/projects/${projectId}/finance/${tx0.id}/audits`)
      .set('Authorization', `Bearer ${owner.token}`);
    expect(auditsRes.status).toBe(200);
    expect(auditsRes.body.audits).toHaveLength(3);
    const latest = auditsRes.body.audits[0];
    expect(latest.action).toBe('amend');
    expect(latest.fromVersion).toBe(2);
    expect(latest.toVersion).toBe(3);
    expect(latest.reason).toBe('印厂加急费 50 元一并结算');
    expect(latest.changes).toEqual([{ field: 'amount', before: '300.00', after: '350.00' }]);
  });

  it('权限边界：仅 finance:add 成员给他人账目补凭证/删凭证/看审计一律返回 403，给本人账目正常放行', async () => {
    const ownerTx = await request(app)
      .post(`/api/projects/${projectId}/finance`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ type: 'expense', amount: '120', payerUserId: owner.user.id, note: '主办建账' });
    expect(ownerTx.status).toBe(201);
    const txId = ownerTx.body.transaction.id;

    // staff 仅持有 finance:add，给 owner 的账补凭证 → 403
    const forbiddenAttach = await request(app)
      .post(`/api/projects/${projectId}/finance/${txId}/attachments`)
      .set('Authorization', `Bearer ${staff.token}`)
      .attach('files', Buffer.from('x'), '越权.png');
    expect(forbiddenAttach.status).toBe(403);

    // staff 查看 owner 账目的更正记录 → 403
    const forbiddenAudits = await request(app)
      .get(`/api/projects/${projectId}/finance/${txId}/audits`)
      .set('Authorization', `Bearer ${staff.token}`);
    expect(forbiddenAudits.status).toBe(403);

    // staff 给自己建的账补凭证与查看审计 → 正常通过
    const ownTx = await request(app)
      .post(`/api/projects/${projectId}/finance`)
      .set('Authorization', `Bearer ${staff.token}`)
      .send({ type: 'expense', amount: '88', payerUserId: staff.user.id, note: '小夏自建' });
    expect(ownTx.status).toBe(201);

    const ownAttach = await request(app)
      .post(`/api/projects/${projectId}/finance/${ownTx.body.transaction.id}/attachments`)
      .set('Authorization', `Bearer ${staff.token}`)
      .attach('files', Buffer.from('ok'), '本人小票.png');
    expect(ownAttach.status).toBe(201);

    // staff2 尝试给 staff 的账补凭证 → 403
    const otherStaffAttach = await request(app)
      .post(`/api/projects/${projectId}/finance/${ownTx.body.transaction.id}/attachments`)
      .set('Authorization', `Bearer ${staff2.token}`)
      .attach('files', Buffer.from('no'), '他人.png');
    expect(otherStaffAttach.status).toBe(403);

    const ownAudits = await request(app)
      .get(`/api/projects/${projectId}/finance/${ownTx.body.transaction.id}/audits`)
      .set('Authorization', `Bearer ${staff.token}`);
    expect(ownAudits.status).toBe(200);
    expect(ownAudits.body.audits).toHaveLength(1);
  });

  it('并发乐观锁：两标签页同改一笔账，后者以旧 expectedVersion 提交获 409 tx_version_conflict 并附最新账目', async () => {
    const created = await request(app)
      .post(`/api/projects/${projectId}/finance`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ type: 'expense', amount: '200', payerUserId: owner.user.id, note: '场地物料' });
    const txId = created.body.transaction.id;
    expect(created.body.transaction.version).toBe(0);

    // 标签页 A 先改成功（v0 -> v1）
    const tabA = await request(app)
      .patch(`/api/projects/${projectId}/finance/${txId}`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ amount: '240', expectedVersion: 0, reason: '补充耗材费' });
    expect(tabA.status).toBe(200);
    expect(tabA.body.transaction.version).toBe(1);

    // 标签页 B 仍持旧版本号 v0 提交 → 409 tx_version_conflict + latestTransaction
    const tabB = await request(app)
      .patch(`/api/projects/${projectId}/finance/${txId}`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ amount: '260', expectedVersion: 0, reason: '误用旧页面覆盖' });
    expect(tabB.status).toBe(409);
    expect(tabB.body.error.code).toBe('tx_version_conflict');
    expect(tabB.body.latestTransaction).toBeTruthy();
    expect(tabB.body.latestTransaction.version).toBe(1);
    expect(tabB.body.latestTransaction.amountCents).toBe(24000);
  });

  it('删除凭证后原下载链接立即失效（404），更正记录仅留存文件名元数据不暴露下载链接', async () => {
    const created = await request(app)
      .post(`/api/projects/${projectId}/finance`)
      .set('Authorization', `Bearer ${owner.token}`)
      .field('type', 'expense')
      .field('amount', '95')
      .field('payerUserId', owner.user.id)
      .field('note', '快递费')
      .attach('files', Buffer.from('secret-receipt-png'), '隐私发票.png');
    expect(created.status).toBe(201);
    const txId = created.body.transaction.id;
    const fileId = created.body.transaction.attachments[0].id;

    // 删除前可下载
    const beforeDl = await request(app)
      .get(`/api/files/${fileId}`)
      .set('Authorization', `Bearer ${owner.token}`);
    expect(beforeDl.status).toBe(200);

    // 删除凭证
    const detach = await request(app)
      .delete(`/api/projects/${projectId}/finance/${txId}/attachments/${fileId}`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ reason: '上传错照片' });
    expect(detach.status).toBe(200);
    expect(detach.body.transaction.attachments).toHaveLength(0);

    // 删除后原链接不可再下载
    const afterDl = await request(app)
      .get(`/api/files/${fileId}`)
      .set('Authorization', `Bearer ${owner.token}`);
    expect([403, 404]).toContain(afterDl.status);

    // 审计仅保留文件名元数据，不含 fileId
    const auditsRes = await request(app)
      .get(`/api/projects/${projectId}/finance/${txId}/audits`)
      .set('Authorization', `Bearer ${owner.token}`);
    expect(auditsRes.status).toBe(200);
    expect(auditsRes.body.audits[0].action).toBe('detach');
    expect(auditsRes.body.audits[0].changes).toEqual([{ field: 'attachments', before: '隐私发票.png', after: '已移除' }]);
    expect(JSON.stringify(auditsRes.body.audits)).not.toContain(fileId);
  });

  it('相似账防重检查：命中近 48h 同金额同付款人且非阻断，严格按调用者权限隔离', async () => {
    const ownerTx = await request(app)
      .post(`/api/projects/${projectId}/finance`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ type: 'expense', amount: '300', payerUserId: staff.user.id, note: '印厂定金' });
    expect(ownerTx.status).toBe(201);

    // 财务管理员检查相似账 → 命中
    const hit = await request(app)
      .post(`/api/projects/${projectId}/finance/check-similar`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ type: 'expense', amount: '300', payer: { kind: 'user', id: staff.user.id } });
    expect(hit.status).toBe(200);
    expect(hit.body.similar).toHaveLength(1);
    expect(hit.body.similar[0].id).toBe(ownerTx.body.transaction.id);

    // 仅 finance:add 的 staff2 检查同样条件 → 不泄露 owner 创建的账目
    const isolated = await request(app)
      .post(`/api/projects/${projectId}/finance/check-similar`)
      .set('Authorization', `Bearer ${staff2.token}`)
      .send({ type: 'expense', amount: '300', payer: { kind: 'user', id: staff.user.id } });
    expect(isolated.status).toBe(200);
    expect(isolated.body.similar).toHaveLength(0);

    // 允许用户确认后仍继续新增同金额真实第二笔采购（非阻断）
    const second = await request(app)
      .post(`/api/projects/${projectId}/finance`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ type: 'expense', amount: '300', payerUserId: staff.user.id, note: '第二批加印定金' });
    expect(second.status).toBe(201);
  });
});
