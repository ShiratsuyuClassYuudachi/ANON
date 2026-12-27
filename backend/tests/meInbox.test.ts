import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { app } from '../src/app';
import { InviteCode } from '../src/models/InviteCode';
import { User } from '../src/models/User';
import { setMeInboxFaultModuleForTest } from '../src/services/meInbox';
import { createSuperAdmin, registerUser } from './helpers';

let owner: { token: string; user: { id: string; name: string } };
let member: { token: string; user: { id: string; name: string } };
let projectA: string;
let projectB: string;

afterEach(() => {
  setMeInboxFaultModuleForTest(null);
});

beforeEach(async () => {
  owner = await createSuperAdmin();
  const creator = (await User.findOne())!._id;
  await InviteCode.create({ code: 'R1M1', createdBy: creator });
  member = await registerUser('R1M1', 'r1m@example.com', '统筹小夏');

  const pA = await request(app).post('/api/projects').set('Authorization', `Bearer ${owner.token}`).send({ name: '活动甲' });
  const pB = await request(app).post('/api/projects').set('Authorization', `Bearer ${owner.token}`).send({ name: '活动乙' });
  projectA = pA.body.project.id;
  projectB = pB.body.project.id;

  // 在活动甲给 member 授含财务+物料+待办角色；活动乙给一般staff
  await request(app)
    .post(`/api/projects/${projectA}/roles`)
    .set('Authorization', `Bearer ${owner.token}`)
    .send({ name: '综合统筹', permissions: ['todo:complete', 'finance:manage', 'finance:add', 'materials:manage', 'tools:manage'] });

  const invA = await request(app)
    .post(`/api/projects/${projectA}/invites`)
    .set('Authorization', `Bearer ${owner.token}`)
    .send({ roleName: '综合统筹' });
  await request(app).post(`/api/invites/${invA.body.token}/accept`).set('Authorization', `Bearer ${member.token}`);

  const invB = await request(app)
    .post(`/api/projects/${projectB}/invites`)
    .set('Authorization', `Bearer ${owner.token}`)
    .send({ roleName: '一般staff' });
  await request(app).post(`/api/invites/${invB.body.token}/accept`).set('Authorization', `Bearer ${member.token}`);
});

describe('R1: 跨活动「今天待我处理」工作台聚合、权限撤权零泄露与单模块容错', () => {
  it('双活动并行聚合、精准跳转不串项目、撤财务权后零泄露、单适配器抛错优雅降级', async () => {
    // 1. 活动甲与活动乙各建 1 条指派给 member 的同名待办（含逾期与无日期）
    await request(app)
      .post(`/api/projects/${projectA}/todos`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ title: 'S17 伴奏核对', assigneeIds: [member.user.id], dueAt: new Date(Date.now() - 3600_000).toISOString() });
    await request(app)
      .post(`/api/projects/${projectB}/todos`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ title: 'S17 伴奏核对', assigneeIds: [member.user.id] });

    // 2. 活动甲登记一笔待 member 收讫的转款
    await request(app)
      .post(`/api/projects/${projectA}/finance/transfers`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({
        clientOpId: 'r1-tr-1',
        fromParty: { kind: 'user', id: owner.user.id },
        toParty: { kind: 'user', id: member.user.id },
        amount: '200',
        note: '报销垫付款',
      });

    // 3. 首次聚合：甲乙分列，甲含逾期 todo + 待收讫转款，乙含无日期 todo（归 confirm_me）
    const res1 = await request(app)
      .get('/api/me/pending-actions')
      .set('Authorization', `Bearer ${member.token}`);
    expect(res1.status).toBe(200);
    expect(res1.body.degradedModules).toEqual([]);
    expect(res1.body.totals.total).toBe(3);
    expect(res1.body.totals.overdue_soon).toBe(1);
    expect(res1.body.totals.confirm_me).toBe(2);
    const groupA = res1.body.groups.find((g: { projectId: string }) => g.projectId === projectA);
    const groupB = res1.body.groups.find((g: { projectId: string }) => g.projectId === projectB);
    expect(groupA.items.some((i: { href: string }) => i.href.startsWith(`/p/${projectA}?`))).toBe(true);
    expect(groupB.items.every((i: { href: string }) => i.href.startsWith(`/p/${projectB}?`))).toBe(true);
    expect(groupA.items.some((i: { module: string }) => i.module === 'finance_transfers')).toBe(true);

    // 4. 移除 member 在活动甲的 finance:manage 和 finance:add 权限 → 活动甲财务项与角标彻底归零
    await request(app)
      .post(`/api/projects/${projectA}/roles`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ name: '纯待办成员', permissions: ['todo:complete'] });
    const patchRole = await request(app)
      .patch(`/api/projects/${projectA}/members/${member.user.id}`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ roleName: '纯待办成员' });
    expect(patchRole.status).toBe(200);

    const res2 = await request(app)
      .get('/api/me/pending-actions')
      .set('Authorization', `Bearer ${member.token}`);
    expect(res2.status).toBe(200);
    expect(res2.body.totals.total).toBe(2);
    expect(JSON.stringify(res2.body)).not.toContain('200.00');
    expect(JSON.stringify(res2.body)).not.toContain('finance_transfers');

    // 5. 模拟单模块适配器抛错：其余事项正常显示且 degradedModules 上报
    setMeInboxFaultModuleForTest('stage_deliverables');
    const res3 = await request(app)
      .get('/api/me/pending-actions')
      .set('Authorization', `Bearer ${member.token}`);
    expect(res3.status).toBe(200);
    expect(res3.body.degradedModules).toEqual(['stage_deliverables']);
    expect(res3.body.totals.total).toBe(2);
  });
});
