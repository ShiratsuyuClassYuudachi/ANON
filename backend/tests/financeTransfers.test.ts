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
    { code: 'FT1', createdBy: creator },
    { code: 'FT2', createdBy: creator },
  ]);
  staff = await registerUser('FT1', 'ft1@example.com', '小夏');
  staff2 = await registerUser('FT2', 'ft2@example.com', '阿林');
  const p = await request(app)
    .post('/api/projects')
    .set('Authorization', `Bearer ${owner.token}`)
    .send({ name: 'F3 展后实付结清测试' });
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

describe('finance F3: 实付转款登记、收讫、争议、冲销与跨版本剩余净额守恒', () => {
  it('完整验收样例：原应付 300 → 转 200 → 补账变 350 → 剩余 150 + 200 待收讫 → 收讫仍剩 150 → 经营总成本不变', async () => {
    // 构造小夏净应付 300 元：owner 垫付 600 元，指定由 owner(300) 与 小夏(300) 分摊
    await request(app)
      .post(`/api/projects/${projectId}/finance`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({
        type: 'expense',
        amount: '600',
        payerUserId: owner.user.id,
        note: '场地定金',
        allocation: {
          mode: 'amount',
          entries: [
            { person: { kind: 'user', id: owner.user.id }, amountCents: 30000 },
            { person: { kind: 'user', id: staff.user.id }, amountCents: 30000 },
          ],
        },
      });

    // 保存第 1 版快照
    const s1 = await request(app)
      .post(`/api/projects/${projectId}/finance/snapshots`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ title: '第 1 版对账' });
    expect(s1.status).toBe(201);
    const expenseBefore = (await request(app).get(`/api/projects/${projectId}/finance`).set('Authorization', `Bearer ${owner.token}`)).body.summary.expenseCents;
    expect(expenseBefore).toBe(60000);

    // 登记小夏已向 owner 转款 200 元（附转款凭证）
    const trRes = await request(app)
      .post(`/api/projects/${projectId}/finance/transfers`)
      .set('Authorization', `Bearer ${owner.token}`)
      .field('clientOpId', 'op-pay-200')
      .field('snapshotVersion', '1')
      .field('fromParty', JSON.stringify({ kind: 'user', id: staff.user.id }))
      .field('toParty', JSON.stringify({ kind: 'user', id: owner.user.id }))
      .field('amount', '200')
      .field('note', '支付宝首笔转款')
      .attach('files', Buffer.from('transfer-proof'), '转款回执.png');
    expect(trRes.status).toBe(201);
    const tid = trRes.body.transfer.id;
    const proofFileId = trRes.body.transfer.attachments[0].id;

    // 幂等重放相同 clientOpId：不重复登记
    const dupRes = await request(app)
      .post(`/api/projects/${projectId}/finance/transfers`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({
        clientOpId: 'op-pay-200',
        fromParty: { kind: 'user', id: staff.user.id },
        toParty: { kind: 'user', id: owner.user.id },
        amount: '200',
      });
    expect(dupRes.status).toBe(200);
    expect(dupRes.body.deduplicated).toBe(true);

    // 转款凭证 RBAC：付款方(staff)与收款方(owner)可读，无关第三方(staff2)返回 403
    expect((await request(app).get(`/api/files/${proofFileId}`).set('Authorization', `Bearer ${staff.token}`)).status).toBe(200);
    expect((await request(app).get(`/api/files/${proofFileId}`).set('Authorization', `Bearer ${owner.token}`)).status).toBe(200);
    expect((await request(app).get(`/api/files/${proofFileId}`).set('Authorization', `Bearer ${staff2.token}`)).status).toBe(403);

    // 核对剩余：小夏 N=-30000, O=20000 -> R=-10000（还需付 100，待收讫 200）
    const rec1 = (await request(app).get(`/api/projects/${projectId}/finance/transfers`).set('Authorization', `Bearer ${owner.token}`)).body.reconciliation;
    const staffRec1 = rec1.perPerson.find((p: { id: string }) => p.id === staff.user.id);
    expect(staffRec1.netCents).toBe(-30000);
    expect(staffRec1.paidOutCents).toBe(20000);
    expect(staffRec1.pendingConfirmOutCents).toBe(20000);
    expect(staffRec1.remainingNetCents).toBe(-10000);

    // 补记账目：owner 再垫付 50 元由小夏承担（小夏应付变 350 元）
    await request(app)
      .post(`/api/projects/${projectId}/finance`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({
        type: 'expense',
        amount: '50',
        payerUserId: owner.user.id,
        note: '补记快递费',
        allocation: { mode: 'amount', entries: [{ person: { kind: 'user', id: staff.user.id }, amountCents: 5000 }] },
      });

    // 保存第 2 版快照
    expect((await request(app).post(`/api/projects/${projectId}/finance/snapshots`).set('Authorization', `Bearer ${owner.token}`).send({ title: '第 2 版' })).status).toBe(201);

    // 核对剩余：小夏 N=-35000, O=20000 -> R=-15000（还需付 150，待收讫 200）
    const rec2 = (await request(app).get(`/api/projects/${projectId}/finance/transfers`).set('Authorization', `Bearer ${owner.token}`)).body.reconciliation;
    const staffRec2 = rec2.perPerson.find((p: { id: string }) => p.id === staff.user.id);
    expect(staffRec2.netCents).toBe(-35000);
    expect(staffRec2.remainingNetCents).toBe(-15000);
    expect(staffRec2.pendingConfirmOutCents).toBe(20000);

    // 收款人(owner)确认收讫 200 元（再提交一次验证幂等）
    const cf1 = await request(app)
      .post(`/api/projects/${projectId}/finance/transfers/${tid}/confirm`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ mode: 'self' });
    expect(cf1.status).toBe(200);
    expect(cf1.body.transfer.status).toBe('confirmed');
    const cf2 = await request(app)
      .post(`/api/projects/${projectId}/finance/transfers/${tid}/confirm`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ mode: 'self' });
    expect(cf2.status).toBe(200);
    expect(cf2.body.deduplicated).toBe(true);

    // 再次保存第 3 版快照，确认不重复抵扣、剩余仍为 -15000 且待收讫归零
    expect((await request(app).post(`/api/projects/${projectId}/finance/snapshots`).set('Authorization', `Bearer ${owner.token}`).send({ title: '第 3 版' })).status).toBe(201);
    const rec3 = (await request(app).get(`/api/projects/${projectId}/finance/transfers`).set('Authorization', `Bearer ${owner.token}`)).body.reconciliation;
    const staffRec3 = rec3.perPerson.find((p: { id: string }) => p.id === staff.user.id);
    expect(staffRec3.remainingNetCents).toBe(-15000);
    expect(staffRec3.pendingConfirmOutCents).toBe(0);
    expect(rec3.remainingSettlement).toEqual([
      {
        from: { personKey: 'u:' + staff.user.id, name: '小夏' },
        to: { personKey: 'u:' + owner.user.id, name: 'Admin' },
        amountCents: 15000,
      },
    ]);

    // 核对经营总成本未因成员结清发生任何变化（600 + 50 = 650 元）
    const finAfter = (await request(app).get(`/api/projects/${projectId}/finance`).set('Authorization', `Bearer ${owner.token}`)).body.summary;
    expect(finAfter.expenseCents).toBe(65000);
  });

  it('争议冻结、冲销恢复余额、超付标需财务核对且不自动催反向款、财务代记收讫必填来源', async () => {
    await request(app)
      .post(`/api/projects/${projectId}/finance`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({
        type: 'expense',
        amount: '100',
        payerUserId: owner.user.id,
        note: '耗材',
        allocation: { mode: 'amount', entries: [{ person: { kind: 'user', id: staff.user.id }, amountCents: 10000 }] },
      });

    // 登记超付 150 元（应付仅 100）
    const tr = await request(app)
      .post(`/api/projects/${projectId}/finance/transfers`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({
        clientOpId: 'op-overpay',
        fromParty: { kind: 'user', id: staff.user.id },
        toParty: { kind: 'user', id: owner.user.id },
        amount: '150',
      });
    expect(tr.status).toBe(201);
    const tid = tr.body.transfer.id;

    // 超付：小夏 R=+5000，标记 needsReview=true 且不生成反向催款
    const overRec = (await request(app).get(`/api/projects/${projectId}/finance/transfers`).set('Authorization', `Bearer ${owner.token}`)).body.reconciliation;
    const staffOver = overRec.perPerson.find((p: { id: string }) => p.id === staff.user.id);
    expect(staffOver.remainingNetCents).toBe(5000);
    expect(staffOver.needsReview).toBe(true);
    expect(overRec.remainingSettlement).toHaveLength(0);

    // 提出异议 -> disputed，暂不计入已抵扣，余额回到 -10000 且仍标 needsReview
    const disp = await request(app)
      .post(`/api/projects/${projectId}/finance/transfers/${tid}/dispute`)
      .set('Authorization', `Bearer ${staff.token}`)
      .send({ reason: '实转 100 错录成 150' });
    expect(disp.status).toBe(200);
    expect(disp.body.transfer.status).toBe('disputed');
    const dispRec = (await request(app).get(`/api/projects/${projectId}/finance/transfers`).set('Authorization', `Bearer ${owner.token}`)).body.reconciliation;
    const staffDisp = dispRec.perPerson.find((p: { id: string }) => p.id === staff.user.id);
    expect(staffDisp.remainingNetCents).toBe(-10000);
    expect(staffDisp.disputedCount).toBe(1);
    expect(staffDisp.needsReview).toBe(true);

    // 冲销恢复正常余额且不再标记 needsReview
    const rev = await request(app)
      .post(`/api/projects/${projectId}/finance/transfers/${tid}/reverse`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ reason: '金额错录冲销重登' });
    expect(rev.status).toBe(200);
    expect(rev.body.transfer.status).toBe('reversed');
    const revRec = (await request(app).get(`/api/projects/${projectId}/finance/transfers`).set('Authorization', `Bearer ${owner.token}`)).body.reconciliation;
    const staffRev = revRec.perPerson.find((p: { id: string }) => p.id === staff.user.id);
    expect(staffRev.remainingNetCents).toBe(-10000);
    expect(staffRev.needsReview).toBe(false);

    // 冲销后再确认收讫返 409
    const badConfirm = await request(app)
      .post(`/api/projects/${projectId}/finance/transfers/${tid}/confirm`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ mode: 'self' });
    expect(badConfirm.status).toBe(409);

    // 财务代记收讫必填来源
    const tr2 = await request(app)
      .post(`/api/projects/${projectId}/finance/transfers`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({
        clientOpId: 'op-proxy-test',
        fromParty: { kind: 'user', id: owner.user.id },
        toParty: { kind: 'user', id: staff.user.id },
        amount: '50',
      });
    const proxyFail = await request(app)
      .post(`/api/projects/${projectId}/finance/transfers/${tr2.body.transfer.id}/confirm`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ mode: 'proxy' });
    expect(proxyFail.status).toBe(400);
    const proxyOk = await request(app)
      .post(`/api/projects/${projectId}/finance/transfers/${tr2.body.transfer.id}/confirm`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ mode: 'proxy', sourceNote: 'QQ 私聊 12-27 确认已收到' });
    expect(proxyOk.status).toBe(200);
    expect(proxyOk.body.transfer.confirmMode).toBe('proxy');
  });
});
