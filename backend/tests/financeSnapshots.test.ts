import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { app } from '../src/app';
import { InviteCode } from '../src/models/InviteCode';
import { User } from '../src/models/User';
import { createSuperAdmin, registerUser } from './helpers';

let owner: { token: string; user: { id: string; name: string } };
let staff: { token: string; user: { id: string; name: string } };
let pmOnly: { token: string; user: { id: string; name: string } };
let projectId: string;

beforeEach(async () => {
  owner = await createSuperAdmin();
  const creator = (await User.findOne())!._id;
  await InviteCode.create([
    { code: 'FS1', createdBy: creator },
    { code: 'FS2', createdBy: creator },
  ]);
  staff = await registerUser('FS1', 'fs1@example.com', '小夏');
  pmOnly = await registerUser('FS2', 'fs2@example.com', '项目管无财务');
  const p = await request(app)
    .post('/api/projects')
    .set('Authorization', `Bearer ${owner.token}`)
    .send({ name: '秋日同人展' });
  projectId = p.body.project.id;

  // 创建仅含 project:manage（无 finance:manage）的角色
  const roleRes = await request(app)
    .post(`/api/projects/${projectId}/roles`)
    .set('Authorization', `Bearer ${owner.token}`)
    .send({ name: '仅项目管理', permissions: ['project:manage'] });
  expect(roleRes.status).toBe(201);

  for (const [u, roleName] of [[staff, '一般staff'], [pmOnly, '仅项目管理']] as const) {
    const inv = await request(app)
      .post(`/api/projects/${projectId}/invites`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ roleName });
    await request(app)
      .post(`/api/invites/${inv.body.token}/accept`)
      .set('Authorization', `Bearer ${u.token}`);
  }
});

describe('finance F2: 结算快照固化、变脏检测、版本差额与零泄露个人对账单', () => {
  it('保存第 1 版快照后补记 60 元运费：第 1 版纹丝不动、变脏告警出现、保存第 2 版可逐人看差额', async () => {
    // 设置门票 300 元（3张×100）+ 支出 120 元（小夏垫付）
    await request(app)
      .patch(`/api/projects/${projectId}/finance/ticket`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ ticketTypes: [{ name: '预售票', price: 100, count: 3 }] });

    await request(app)
      .post(`/api/projects/${projectId}/finance`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ type: 'expense', amount: '120', payerUserId: staff.user.id, note: '海报印刷' });

    // 保存第 1 版结算快照
    const snap1Res = await request(app)
      .post(`/api/projects/${projectId}/finance/snapshots`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ title: '12-20 首版对账', note: '初稿对账' });
    expect(snap1Res.status).toBe(201);
    const v1 = snap1Res.body.snapshot;
    expect(v1.version).toBe(1);
    expect(v1.summary.expenseCents).toBe(12000);
    const staffV1 = v1.summary.perPerson.find((p: { id: string }) => p.id === staff.user.id);
    expect(staffV1.netCents).toBe(12000 + 6000); // 垫付 120 + 公款结余 180 / 3 = 180 元

    // 补记 60 元运费（owner 垫付）
    await request(app)
      .post(`/api/projects/${projectId}/finance`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ type: 'expense', amount: '60', payerUserId: owner.user.id, note: '展后快递运费' });

    // 查询快照列表：dirtyState 标脏
    const listRes = await request(app)
      .get(`/api/projects/${projectId}/finance/snapshots`)
      .set('Authorization', `Bearer ${owner.token}`);
    expect(listRes.status).toBe(200);
    expect(listRes.body.dirtyState.isDirty).toBe(true);
    expect(listRes.body.dirtyState.changedTxCount).toBe(1);

    // 读取第 1 版快照：历史金额纹丝不动
    const readV1 = await request(app)
      .get(`/api/projects/${projectId}/finance/snapshots/1`)
      .set('Authorization', `Bearer ${owner.token}`);
    expect(readV1.status).toBe(200);
    expect(readV1.body.snapshot.summary.expenseCents).toBe(12000);
    expect(readV1.body.snapshot.summary.perPerson.find((p: { id: string }) => p.id === staff.user.id).netCents).toBe(18000);

    // 保存第 2 版快照并核对逐人差额
    const snap2Res = await request(app)
      .post(`/api/projects/${projectId}/finance/snapshots`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ title: '12-21 补运费版' });
    expect(snap2Res.status).toBe(201);
    expect(snap2Res.body.snapshot.version).toBe(2);

    const readV2 = await request(app)
      .get(`/api/projects/${projectId}/finance/snapshots/2`)
      .set('Authorization', `Bearer ${owner.token}`);
    expect(readV2.status).toBe(200);
    expect(readV2.body.diffFromPrevious.fromVersion).toBe(1);
    expect(readV2.body.diffFromPrevious.toVersion).toBe(2);
    expect(readV2.body.diffFromPrevious.expenseDeltaCents).toBe(6000);
    const staffDiff = readV2.body.diffFromPrevious.personDiffs.find((d: { personKey: string }) => d.personKey === 'u:' + staff.user.id);
    expect(staffDiff.beforeNetCents).toBe(18000);
    expect(staffDiff.afterNetCents).toBe(16000);
    expect(staffDiff.deltaCents).toBe(-2000);
  });

  it('零泄露个人对账单：JSON / 纯文本 / CSV 均不含他人净额、全员名单与公款总汇总，普通成员只能看本人', async () => {
    await request(app)
      .patch(`/api/projects/${projectId}/finance/ticket`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ ticketTypes: [{ name: 'VIP票', price: 250, count: 4 }] }); // 1000 元公款

    await request(app)
      .post(`/api/projects/${projectId}/finance`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ type: 'expense', amount: '120', payerUserId: staff.user.id, note: '小夏场刊垫付' });

    await request(app)
      .post(`/api/projects/${projectId}/finance`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({
        type: 'expense', amount: '90', payerUserId: owner.user.id, note: '三人盒饭指定分摊',
        allocation: {
          mode: 'amount',
          entries: [
            { person: { kind: 'user', id: staff.user.id }, amountCents: 3000 },
            { person: { kind: 'user', id: owner.user.id }, amountCents: 3000 },
            { person: { kind: 'user', id: pmOnly.user.id }, amountCents: 3000 },
          ],
        },
      });

    await request(app)
      .post(`/api/projects/${projectId}/finance/snapshots`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ title: '展后首版' });

    // staff 本人查询 JSON / text / csv（兼容 user:<id> 和 u:<id>）
    const jsonRes = await request(app)
      .get(`/api/projects/${projectId}/finance/snapshots/1/statements/user:${staff.user.id}`)
      .set('Authorization', `Bearer ${staff.token}`);
    expect(jsonRes.status).toBe(200);
    const rawJson = JSON.stringify(jsonRes.body);
    expect(jsonRes.body.statement.person.name).toBe('小夏');
    expect(jsonRes.body.statement.advances).toHaveLength(1);
    expect(jsonRes.body.statement.specifiedSplits).toHaveLength(1);
    expect(jsonRes.body.statement.specifiedSplits[0].ownShareCents).toBe(3000);
    // 严格零泄露校验：不含他人姓名、不含公款池汇总字段、不含门票总额 100000
    expect(rawJson).not.toContain('项目管无财务');
    expect(rawJson).not.toContain('availablePoolCashCents');
    expect(rawJson).not.toContain('fundingGapCents');
    expect(rawJson).not.toContain('ticketIncomeCents');
    expect(rawJson).not.toContain('perPerson');

    const textRes = await request(app)
      .get(`/api/projects/${projectId}/finance/snapshots/1/statements/u:${staff.user.id}?format=text`)
      .set('Authorization', `Bearer ${staff.token}`);
    expect(textRes.status).toBe(200);
    expect(textRes.text).toContain('小夏场刊垫付');
    expect(textRes.text).toContain('本人承担 -¥30.00');
    expect(textRes.text).not.toContain('项目管无财务');
    expect(textRes.text).not.toContain('可用公款');
    expect(textRes.text).not.toContain('资金缺口');

    const csvRes = await request(app)
      .get(`/api/projects/${projectId}/finance/snapshots/1/statements/u:${staff.user.id}?format=csv`)
      .set('Authorization', `Bearer ${staff.token}`);
    expect(csvRes.status).toBe(200);
    expect(csvRes.text.startsWith('\uFEFF')).toBe(true);
    expect(csvRes.text).not.toContain('项目管无财务');
    expect(csvRes.text).not.toContain('可用公款');
    expect(csvRes.text).not.toContain('公款池（补贴前）');

    // staff 查询他人对账单 -> 403
    const forbiddenOther = await request(app)
      .get(`/api/projects/${projectId}/finance/snapshots/1/statements/u:${owner.user.id}`)
      .set('Authorization', `Bearer ${staff.token}`);
    expect(forbiddenOther.status).toBe(403);

    // 普通成员查快照列表仅返回本人净额，不含他人与公款字段
    const staffList = await request(app)
      .get(`/api/projects/${projectId}/finance/snapshots`)
      .set('Authorization', `Bearer ${staff.token}`);
    expect(staffList.status).toBe(200);
    expect(staffList.body.strict).toBe(false);
    expect(staffList.body.snapshots).toHaveLength(1);
    expect(JSON.stringify(staffList.body)).not.toContain('availablePoolCashCents');
  });

  it('严格权限与冲突阻断：仅有 project:manage 无 finance:manage 保存快照返 403，存在未裁决规则冲突返 409', async () => {
    const forbiddenSave = await request(app)
      .post(`/api/projects/${projectId}/finance/snapshots`)
      .set('Authorization', `Bearer ${pmOnly.token}`)
      .send({ title: '越权尝试' });
    expect(forbiddenSave.status).toBe(403);

    const forbiddenDetail = await request(app)
      .get(`/api/projects/${projectId}/finance/snapshots/1`)
      .set('Authorization', `Bearer ${pmOnly.token}`);
    expect(forbiddenDetail.status).toBe(403);

    // 制造人员绑定规则冲突：建外部成员设显式规则 -> 绑定到已有不同规则的 staff 账号
    const ext = await request(app)
      .post(`/api/projects/${projectId}/external-members`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ name: '小夏分身' });
    expect(ext.status).toBe(201);
    const extId = ext.body.externalMember.id;

    const rules0 = await request(app)
      .get(`/api/projects/${projectId}/finance/rules`)
      .set('Authorization', `Bearer ${owner.token}`);
    const putRules = await request(app)
      .put(`/api/projects/${projectId}/finance/rules`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({
        expectedRevision: rules0.body.revision,
        rules: [
          { person: { kind: 'user', id: staff.user.id }, participates: true, weightUnits: 20000, lossMode: 'normal', lossCapCents: null, subsidyCents: 0, pinExplicit: true },
          { person: { kind: 'external', id: extId }, participates: false, weightUnits: 10000, lossMode: 'normal', lossCapCents: null, subsidyCents: 5000, pinExplicit: true },
        ],
      });
    expect(putRules.status).toBe(200);

    const link = await request(app)
      .post(`/api/projects/${projectId}/external-members/${extId}/link`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ userId: staff.user.id, confirmFinanceMerge: true });
    expect(link.status).toBe(200);

    const blocked = await request(app)
      .post(`/api/projects/${projectId}/finance/snapshots`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ title: '含冲突快照' });
    expect(blocked.status).toBe(409);
    expect(blocked.body.error.code).toBe('unresolved_rule_conflicts');
  });
});
