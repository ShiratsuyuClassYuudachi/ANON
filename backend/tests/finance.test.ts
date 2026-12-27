import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { app } from '../src/app';
import { InviteCode } from '../src/models/InviteCode';
import { User } from '../src/models/User';
import { createSuperAdmin, registerUser } from './helpers';

let owner: { token: string; user: { id: string } };
let staff: { token: string; user: { id: string } };
let staff2: { token: string; user: { id: string } };
let outsider: { token: string; user: { id: string } };
let projectId: string;

beforeEach(async () => {
  owner = await createSuperAdmin();
  const creator = (await User.findOne())!._id;
  await InviteCode.create([
    { code: 'C1', createdBy: creator },
    { code: 'C2', createdBy: creator },
    { code: 'C3', createdBy: creator },
  ]);
  staff = await registerUser('C1', 's@example.com', 'Staff');
  staff2 = await registerUser('C2', 's2@example.com', 'Staff2');
  outsider = await registerUser('C3', 'o@example.com', 'Outsider');
  const p = await request(app)
    .post('/api/projects')
    .set('Authorization', `Bearer ${owner.token}`)
    .send({ name: '活动' });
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

async function addTx(token: string, body: Record<string, unknown>) {
  const res = await request(app)
    .post(`/api/projects/${projectId}/finance`)
    .set('Authorization', `Bearer ${token}`)
    .send(body);
  expect(res.status).toBe(201);
  return res.body.transaction as { id: string };
}

describe('finance', () => {
  it('创建/列出账目，金额为整数分', async () => {
    await addTx(owner.token, {
      type: 'expense',
      amount: 300,
      note: '场地费',
      payerUserId: owner.user.id,
    });
    const res = await request(app)
      .get(`/api/projects/${projectId}/finance`)
      .set('Authorization', `Bearer ${owner.token}`);
    expect(res.status).toBe(200);
    expect(res.body.transactions).toHaveLength(1);
    const tx = res.body.transactions[0];
    expect(tx.amountCents).toBe(30000);
    expect(tx.payer.name).toBe('Admin');
    expect(tx.createdByName).toBe('Admin');
    expect(res.body.summary.expenseCents).toBe(30000);
    expect(res.body.summary.perUser).toHaveLength(3);
  });

  it('支持 multipart 上传凭证附件', async () => {
    const res = await request(app)
      .post(`/api/projects/${projectId}/finance`)
      .set('Authorization', `Bearer ${owner.token}`)
      .field('type', 'expense')
      .field('amount', '12.50')
      .field('payerUserId', owner.user.id)
      .field('note', '打印')
      .attach('files', Buffer.from('png-data'), '凭证.png');
    expect(res.status).toBe(201);
    expect(res.body.transaction.amountCents).toBe(1250);
    expect(res.body.transaction.attachments[0].filename).toBe('凭证.png');
  });

  it('无 finance:add 的成员写操作返回 403', async () => {
    // outsider 不是成员；另建一个无 finance:add 的自定义角色成员
    const roleRes = await request(app)
      .post(`/api/projects/${projectId}/roles`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ name: '纯打杂', permissions: ['todo:complete'] });
    expect(roleRes.status).toBe(201);
    const inv = await request(app)
      .post(`/api/projects/${projectId}/invites`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ roleName: '纯打杂' });
    const creator = (await User.findOne({ email: 'admin@example.com' }))!._id;
    await InviteCode.create({ code: 'C4', createdBy: creator });
    const plain = await registerUser('C4', 'p@example.com', 'Plain');
    await request(app)
      .post(`/api/invites/${inv.body.token}/accept`)
      .set('Authorization', `Bearer ${plain.token}`);

    const post = await request(app)
      .post(`/api/projects/${projectId}/finance`)
      .set('Authorization', `Bearer ${plain.token}`)
      .field('type', 'expense')
      .field('amount', '1')
      .field('payerUserId', plain.user.id)
      .attach('files', Buffer.from('x'), 'a.png');
    expect(post.status).toBe(403);
    const tx = await addTx(owner.token, { type: 'expense', amount: 1, payerUserId: owner.user.id });
    const patch = await request(app)
      .patch(`/api/projects/${projectId}/finance/${tx.id}`)
      .set('Authorization', `Bearer ${plain.token}`)
      .send({ note: 'x' });
    expect(patch.status).toBe(403);
    const del = await request(app)
      .delete(`/api/projects/${projectId}/finance/${tx.id}`)
      .set('Authorization', `Bearer ${plain.token}`);
    expect(del.status).toBe(403);
    const ticket = await request(app)
      .patch(`/api/projects/${projectId}/finance/ticket`)
      .set('Authorization', `Bearer ${staff.token}`)
      .send({ ticketPrice: 10, ticketCount: 1 });
    expect(ticket.status).toBe(403);
  });

  it('非项目成员访问返回 403', async () => {
    const res = await request(app)
      .get(`/api/projects/${projectId}/finance`)
      .set('Authorization', `Bearer ${outsider.token}`);
    expect(res.status).toBe(403);
  });

  it('付款人/平摊人必须是项目成员，金额须为正且最多两位小数', async () => {
    const badPayer = await request(app)
      .post(`/api/projects/${projectId}/finance`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ type: 'expense', amount: 1, payerUserId: outsider.user.id });
    expect(badPayer.status).toBe(400);
    const badAmount = await request(app)
      .post(`/api/projects/${projectId}/finance`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ type: 'expense', amount: 1.005, payerUserId: owner.user.id });
    expect(badAmount.status).toBe(400);
  });

  it('可编辑与删除账目', async () => {
    const tx = await addTx(owner.token, {
      type: 'expense',
      amount: 100,
      note: '旧',
      payerUserId: owner.user.id,
    });
    const patch = await request(app)
      .patch(`/api/projects/${projectId}/finance/${tx.id}`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ amount: 80, note: '新', splitAmong: [owner.user.id, staff.user.id] });
    expect(patch.status).toBe(200);
    expect(patch.body.transaction.amountCents).toBe(8000);
    expect(patch.body.transaction.note).toBe('新');
    expect(patch.body.transaction.splitAmong).toHaveLength(2);
    const del = await request(app)
      .delete(`/api/projects/${projectId}/finance/${tx.id}`)
      .set('Authorization', `Bearer ${owner.token}`);
    expect(del.status).toBe(200);
    const list = await request(app)
      .get(`/api/projects/${projectId}/finance`)
      .set('Authorization', `Bearer ${owner.token}`);
    expect(list.body.transactions).toHaveLength(0);
  });

  it.each(['expense', 'income'])('仅修改 %s 金额，保留凭证及其他字段并更新汇总、结算和导出', async (type) => {
    const created = await request(app)
      .post(`/api/projects/${projectId}/finance`)
      .set('Authorization', `Bearer ${staff.token}`)
      .field('type', type)
      .field('amount', '12.50')
      .field('payerUserId', staff.user.id)
      .field('splitAmong', JSON.stringify([owner.user.id, staff.user.id]))
      .field('note', '保留原备注')
      .attach('files', Buffer.from('receipt'), '凭证.txt');
    expect(created.status).toBe(201);
    const original = created.body.transaction;
    const patch = await request(app)
      .patch(`/api/projects/${projectId}/finance/${original.id}`)
      .set('Authorization', `Bearer ${staff.token}`)
      .send({ amount: '80.02' });
    expect(patch.status).toBe(200);
    expect(patch.body.transaction).toEqual({
      ...original,
      amountCents: 8002,
      version: original.version + 1,
      auditCount: original.auditCount + 1,
    });
    const list = await request(app)
      .get(`/api/projects/${projectId}/finance`)
      .set('Authorization', `Bearer ${owner.token}`);
    expect(list.body.transactions).toEqual([patch.body.transaction]);
    expect(list.body.summary[type === 'expense' ? 'expenseCents' : 'incomeCents']).toBe(8002);
    expect(list.body.summary.profitCents).toBe(type === 'expense' ? -8002 : 8002);
    expect(list.body.summary.settlement.reduce((sum: number, s: { amountCents: number }) => sum + s.amountCents, 0))
      .toBe(type === 'expense' ? 4001 : 5335);
    const csv = await request(app)
      .get(`/api/projects/${projectId}/finance/export?userId=${staff.user.id}`)
      .set('Authorization', `Bearer ${owner.token}`);
    expect(csv.status).toBe(200);
    expect(csv.text).toContain('80.02');
    expect(csv.text).not.toContain('12.50');
  });

  it('修改非法金额返回 400，原账目保持不变', async () => {
    const tx = await addTx(owner.token, { type: 'expense', amount: 12.5, payerUserId: owner.user.id });
    for (const amount of ['', '0', '-1', '1.005', 'NaN', '90071992547409.92', null]) {
      const patch = await request(app)
        .patch(`/api/projects/${projectId}/finance/${tx.id}`)
        .set('Authorization', `Bearer ${owner.token}`)
        .send({ amount });
      expect(patch.status).toBe(400);
      expect(patch.body.error.code).toBe('bad_request');
    }
    const list = await request(app)
      .get(`/api/projects/${projectId}/finance`)
      .set('Authorization', `Bearer ${owner.token}`);
    expect(list.body.transactions[0].amountCents).toBe(1250);
    expect(list.body.summary.expenseCents).toBe(1250);
  });

  it('splitAmong 重复 id 会去重，结算保持守恒', async () => {
    const tx = await addTx(owner.token, {
      type: 'expense',
      amount: 60,
      payerUserId: staff.user.id,
      splitAmong: [staff.user.id, staff.user.id, owner.user.id],
    });
    const list = await request(app)
      .get(`/api/projects/${projectId}/finance`)
      .set('Authorization', `Bearer ${owner.token}`);
    const stored = list.body.transactions[0];
    expect(stored.splitAmong.map((s: { userId: string }) => s.userId).sort()).toEqual(
      [owner.user.id, staff.user.id].sort(),
    );
    // 按去重后的两人平摊：staff 垫付 6000 自摊 3000 → +3000，owner −3000，staff2 无关为 0，合计守恒为 0
    const s = list.body.summary;
    const netOf = (id: string) =>
      s.perUser.find((p: { userId: string }) => p.userId === id).netCents as number;
    expect(netOf(staff.user.id)).toBe(3000);
    expect(netOf(owner.user.id)).toBe(-3000);
    expect(netOf(staff2.user.id)).toBe(0);
    expect(s.perUser.reduce((sum: number, p: { netCents: number }) => sum + p.netCents, 0)).toBe(0);
    // PATCH 路径同样去重
    const patch = await request(app)
      .patch(`/api/projects/${projectId}/finance/${tx.id}`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ splitAmong: [owner.user.id, owner.user.id] });
    expect(patch.status).toBe(200);
    expect(patch.body.transaction.splitAmong).toHaveLength(1);
  });

  it('门票设置计入汇总', async () => {
    const res = await request(app)
      .patch(`/api/projects/${projectId}/finance/ticket`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ ticketPrice: 70, ticketCount: 3 });
    expect(res.status).toBe(200);
    const list = await request(app)
      .get(`/api/projects/${projectId}/finance`)
      .set('Authorization', `Bearer ${owner.token}`);
    expect(list.body.summary.ticketIncomeCents).toBe(21000);
    expect(list.body.summary.profitCents).toBe(21000);
    // 门票收入为公款，均摊到 3 名成员
    for (const p of list.body.summary.perUser) expect(p.netCents).toBe(7000);
  });

  it('三人场景：按人净额与建议转账正确', async () => {
    await request(app)
      .patch(`/api/projects/${projectId}/finance/ticket`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ ticketPrice: 70, ticketCount: 3 }); // 门票公款 21000
    await addTx(owner.token, { type: 'expense', amount: 300, payerUserId: owner.user.id }); // 全员支出
    await addTx(owner.token, {
      type: 'expense',
      amount: 60,
      payerUserId: staff.user.id,
      splitAmong: [owner.user.id, staff.user.id], // 仅 owner/staff 平摊
    });
    await addTx(owner.token, { type: 'income', amount: 150, payerUserId: staff2.user.id }); // staff2 代收款
    const list = await request(app)
      .get(`/api/projects/${projectId}/finance`)
      .set('Authorization', `Bearer ${owner.token}`);
    const s = list.body.summary;
    expect(s.ticketIncomeCents).toBe(21000);
    expect(s.incomeCents).toBe(15000);
    expect(s.expenseCents).toBe(36000);
    expect(s.profitCents).toBe(0);
    // 公款池 = 21000 + 15000 − 30000 = 6000，每人 +2000
    const netOf = (id: string) =>
      s.perUser.find((p: { userId: string }) => p.userId === id).netCents as number;
    expect(netOf(owner.user.id)).toBe(30000 - 3000 + 2000); // 29000
    expect(netOf(staff.user.id)).toBe(6000 - 3000 + 2000); // 5000
    expect(netOf(staff2.user.id)).toBe(-15000 + 2000); // -13000
    const transfers = s.settlement.map(
      (t: { from: { userId: string }; to: { userId: string }; amountCents: number }) =>
        `${t.from.userId}->${t.to.userId}:${t.amountCents}`,
    );
    expect(transfers).toEqual([`${staff2.user.id}->${owner.user.id}:13000`]);
  });

  it('导出 CSV：UTF-8 BOM、管理者导出仅含该成员相关账目', async () => {
    await addTx(owner.token, { type: 'expense', amount: 300, note: '全员场地', payerUserId: owner.user.id });
    await addTx(owner.token, {
      type: 'expense',
      amount: 60,
      note: '两人餐费',
      payerUserId: staff.user.id,
      splitAmong: [owner.user.id, staff.user.id],
    });
    await addTx(owner.token, { type: 'income', amount: 150, note: '预售', payerUserId: staff2.user.id });
    await addTx(owner.token, {
      type: 'expense',
      amount: 20,
      note: '私人物品',
      payerUserId: owner.user.id,
      splitAmong: [owner.user.id],
    });
    // 管理者导出指定成员：保留“相关账目”（付款人/平摊人/全员平摊）
    const res = await request(app)
      .get(`/api/projects/${projectId}/finance/export?userId=${staff.user.id}`)
      .set('Authorization', `Bearer ${owner.token}`);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('text/csv');
    expect(res.text.charCodeAt(0)).toBe(0xfeff);
    const lines = res.text.slice(1).trim().split('\r\n');
    expect(lines[0]).toBe('日期,类型,金额(元),付款人,参与平摊,备注,添加人');
    // staff 相关：全员场地（全员）、两人餐费（平摊人）、预售（splitAmong 空）；不含私人物品
    expect(lines).toHaveLength(1 + 3);
    expect(res.text).toContain('全员场地');
    expect(res.text).toContain('两人餐费');
    expect(res.text).toContain('预售');
    expect(res.text).not.toContain('私人物品');
    expect(res.text).toContain('300.00');

    const own = await request(app)
      .get(`/api/projects/${projectId}/finance/export`)
      .set('Authorization', `Bearer ${owner.token}`);
    expect(own.text.slice(1).trim().split('\r\n')).toHaveLength(1 + 4);

    const badUser = await request(app)
      .get(`/api/projects/${projectId}/finance/export?userId=${outsider.user.id}`)
      .set('Authorization', `Bearer ${owner.token}`);
    expect(badUser.status).toBe(400);
  });

  it('非管理者无导出权限（403）', async () => {
    await addTx(staff.token, { type: 'expense', amount: 12, note: 'staff 自记', payerUserId: staff.user.id });
    const res = await request(app)
      .get(`/api/projects/${projectId}/finance/export`)
      .set('Authorization', `Bearer ${staff.token}`);
    expect(res.status).toBe(403);
    // 即使传了 userId 也同样拒绝
    const res2 = await request(app)
      .get(`/api/projects/${projectId}/finance/export?userId=${staff.user.id}`)
      .set('Authorization', `Bearer ${staff.token}`);
    expect(res2.status).toBe(403);
  });

  it('finance:add 成员：可记账，仅可见/可改自己的账目，无汇总', async () => {
    // 一般staff 预设角色现含 finance:add
    await addTx(staff.token, { type: 'expense', amount: 12, note: 'staff 的账', payerUserId: staff.user.id });
    const ownTx = await addTx(staff.token, {
      type: 'expense',
      amount: 34,
      note: 'staff 另一笔',
      payerUserId: staff.user.id,
    });
    await addTx(owner.token, { type: 'expense', amount: 300, note: 'owner 的账', payerUserId: owner.user.id });

    // GET：仅见自己的两笔，summary 为 null
    const list = await request(app)
      .get(`/api/projects/${projectId}/finance`)
      .set('Authorization', `Bearer ${staff.token}`);
    expect(list.status).toBe(200);
    expect(list.body.transactions).toHaveLength(2);
    for (const t of list.body.transactions) expect(t.createdBy).toBe(staff.user.id);
    expect(list.body.summary).toBeNull();

    // PATCH/DELETE 自己的账目成功
    const patch = await request(app)
      .patch(`/api/projects/${projectId}/finance/${ownTx.id}`)
      .set('Authorization', `Bearer ${staff.token}`)
      .send({ note: '改过了' });
    expect(patch.status).toBe(200);
    expect(patch.body.transaction.note).toBe('改过了');
    const del = await request(app)
      .delete(`/api/projects/${projectId}/finance/${ownTx.id}`)
      .set('Authorization', `Bearer ${staff.token}`);
    expect(del.status).toBe(200);
  });

  it('finance:add 成员：不能改/删他人账目，无导出权限', async () => {
    await addTx(staff.token, {
      type: 'expense',
      amount: 50,
      note: 'staff 的私账',
      payerUserId: staff.user.id,
      splitAmong: [staff.user.id],
    });
    const otherTx = await addTx(owner.token, {
      type: 'expense',
      amount: 99,
      note: 'owner 的账',
      payerUserId: owner.user.id,
      splitAmong: [owner.user.id],
    });

    const patch = await request(app)
      .patch(`/api/projects/${projectId}/finance/${otherTx.id}`)
      .set('Authorization', `Bearer ${staff.token}`)
      .send({ amount: '1.00' });
    expect(patch.status).toBe(403);
    const del = await request(app)
      .delete(`/api/projects/${projectId}/finance/${otherTx.id}`)
      .set('Authorization', `Bearer ${staff.token}`);
    expect(del.status).toBe(403);

    // 非管理者无导出权限
    const res = await request(app)
      .get(`/api/projects/${projectId}/finance/export?userId=${owner.user.id}`)
      .set('Authorization', `Bearer ${staff.token}`);
    expect(res.status).toBe(403);
  });

  it('多票种：设置后计入汇总且清零旧字段', async () => {
    // 先用旧格式设置，验证切换新格式后旧字段被清零、不重复计收入
    await request(app)
      .patch(`/api/projects/${projectId}/finance/ticket`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ ticketPrice: 70, ticketCount: 3 });
    const res = await request(app)
      .patch(`/api/projects/${projectId}/finance/ticket`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({
        ticketTypes: [
          { name: '预售票', price: 60, count: 2 },
          { name: '现场票', price: 80, count: 1 },
        ],
      });
    expect(res.status).toBe(200);
    expect(res.body.ticketTypes).toEqual([
      { name: '预售票', priceCents: 6000, count: 2 },
      { name: '现场票', priceCents: 8000, count: 1 },
    ]);
    expect(res.body.ticketIncomeCents).toBe(20000);
    const list = await request(app)
      .get(`/api/projects/${projectId}/finance`)
      .set('Authorization', `Bearer ${owner.token}`);
    // 旧字段已清零，收入只来自票种：60×2 + 80×1 = 20000
    expect(list.body.summary.ticketPriceCents).toBe(0);
    expect(list.body.summary.ticketCount).toBe(0);
    expect(list.body.summary.ticketIncomeCents).toBe(20000);
    expect(list.body.summary.profitCents).toBe(20000);
    // summary 中 ticketTypes 原样返回
    expect(list.body.summary.ticketTypes).toEqual([
      { name: '预售票', priceCents: 6000, count: 2 },
      { name: '现场票', priceCents: 8000, count: 1 },
    ]);
  });

  it('多票种：空数组合法，清空全部票种', async () => {
    await request(app)
      .patch(`/api/projects/${projectId}/finance/ticket`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ ticketTypes: [{ name: '预售票', price: 60, count: 2 }] });
    const res = await request(app)
      .patch(`/api/projects/${projectId}/finance/ticket`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ ticketTypes: [] });
    expect(res.status).toBe(200);
    expect(res.body.ticketTypes).toEqual([]);
    expect(res.body.ticketIncomeCents).toBe(0);
    const list = await request(app)
      .get(`/api/projects/${projectId}/finance`)
      .set('Authorization', `Bearer ${owner.token}`);
    expect(list.body.summary.ticketTypes).toEqual([]);
    // 旧字段本就为 0，清空后门票收入为 0
    expect(list.body.summary.ticketIncomeCents).toBe(0);
  });

  it('多票种：非法输入返回 400', async () => {
    const cases: unknown[] = [
      { ticketTypes: [{ name: '  ', price: 60, count: 1 }] }, // 空 name
      { ticketTypes: [{ name: '票', price: 60.005, count: 1 }] }, // 三位小数
      { ticketTypes: [{ name: '票', price: 60, count: 1.5 }] }, // 非整数 count
      {
        ticketTypes: Array.from({ length: 21 }, (_, i) => ({ name: `票${i}`, price: 10, count: 1 })),
      }, // 21 个票种
    ];
    for (const body of cases) {
      const res = await request(app)
        .patch(`/api/projects/${projectId}/finance/ticket`)
        .set('Authorization', `Bearer ${owner.token}`)
        .send(body);
      expect(res.status).toBe(400);
    }
  });

  it('多票种：无 finance:manage 权限返回 403', async () => {
    const res = await request(app)
      .patch(`/api/projects/${projectId}/finance/ticket`)
      .set('Authorization', `Bearer ${staff.token}`)
      .send({ ticketTypes: [{ name: '预售票', price: 60, count: 2 }] });
    expect(res.status).toBe(403);
  });
});

describe('自定义分摊与导出', () => {
  const endpoint = () => '/api/projects/' + projectId + '/finance';
  const post = (body: unknown) => request(app).post(endpoint()).set('Authorization', 'Bearer ' + owner.token).send(body as object);
  const edit = (id: string, body: unknown) => request(app).patch(endpoint() + '/' + id)
    .set('Authorization', 'Bearer ' + owner.token).send(body as object);
  const get = (suffix = '') => request(app).get(endpoint() + suffix).set('Authorization', 'Bearer ' + owner.token);
  const ref = (id: string) => ({ kind: 'user', id });

  it('权重按整数分重算，金额与备注编辑保留历史分摊，拒绝旧客户端覆盖', async () => {
    const entry = await post({ type: 'expense', amount: '1.01', payerUserId: owner.user.id, allocation: {
      mode: 'weighted', entries: [{ person: ref(staff.user.id), weightUnits: 10_000 }, { person: ref(staff2.user.id), weightUnits: 20_000 }],
    } });
    expect(entry.status).toBe(201);
    const tx = entry.body.transaction;
    expect(tx).toMatchObject({ schemaVersion: 2, splitAmong: null, allocation: { mode: 'weighted' } });
    const first = (await get()).body.summary;
    expect(first.perPerson.find((p: { id: string }) => p.id === staff.user.id).specifiedSplitCents).toBe(34);
    const legacy = await edit(tx.id, { splitAmong: [staff.user.id] });
    expect(legacy.status).toBe(409);
    expect(legacy.body.error.code).toBe('legacy_split_conflict');
    expect((await edit(tx.id, { payer: ref(staff.user.id), payerUserId: owner.user.id })).status).toBe(400);
    const next = await edit(tx.id, { amount: '1.10', note: '调整' });
    expect(next.status).toBe(200);
    expect(next.body.transaction.allocation).toEqual(tx.allocation);
    expect((await get()).body.summary.perPerson.find((p: { id: string }) => p.id === staff.user.id).specifiedSplitCents).toBe(37);
  });

  it('指定金额强制正整数、金额精确匹配、人员去重，并处理收支互转', async () => {
    const expense = { type: 'expense', amount: '1.00', payerUserId: owner.user.id };
    const entries = [{ person: ref(owner.user.id), amountCents: 1 }, { person: ref(staff.user.id), amountCents: 99 }];
    const allocation = { mode: 'amount', entries };
    const duplicate = await post({ ...expense, allocation: { mode: 'equal',
      entries: [{ person: ref(staff.user.id) }, { person: ref(staff.user.id) }] } });
    expect(duplicate.body.error.code).toBe('duplicate_split_person');
    expect((await post({ ...expense, allocation: { mode: 'weighted', entries: [{ person: ref(staff.user.id), weightUnits: 0 }] } })).status).toBe(400);
    expect((await post({ ...expense, allocation: { ...allocation, entries: [{ ...entries[0], amountCents: 0 }, entries[1]] } })).status).toBe(400);
    expect((await post({ ...expense, allocation, splitAmong: [] })).status).toBe(400);
    const created = await post({ ...expense, allocation });
    expect(created.status).toBe(201);
    const tx = created.body.transaction;
    expect(tx.splitAmong).toBeNull();
    expect((await edit(tx.id, { amount: '1.01' })).body.error.code).toBe('allocation_amount_mismatch');
    expect((await edit(tx.id, { amount: '0.01' })).status).toBe(400);
    const changed = await edit(tx.id, { amount: '1.01',
      allocation: { ...allocation, entries: [entries[0], { ...entries[1], amountCents: 100 }] } });
    expect(changed.status).toBe(200);
    expect((await edit(tx.id, { type: 'income', allocation })).status).toBe(400);
    const income = await edit(tx.id, { type: 'income' });
    expect(income.body.transaction).toMatchObject({ type: 'income', allocation: null, splitAmong: [] });
    const pool = await edit(tx.id, { type: 'expense' });
    expect(pool.body.transaction).toMatchObject({ type: 'expense', allocation: { mode: 'pool', entries: [] }, splitAmong: [] });
  });

  it('按人导出排除无关公款账目并转义公式，结算 CSV 保留带符号金额', async () => {
    const rules = await request(app).put(endpoint() + '/rules').set('Authorization', 'Bearer ' + owner.token).send({
      expectedRevision: 0, rules: [{ person: ref(staff.user.id), participates: false,
        weightUnits: 10_000, lossMode: 'normal', lossCapCents: null, subsidyCents: 0 }],
    });
    expect(rules.status).toBe(200);
    expect((await post({ type: 'expense', amount: '2.00', payerUserId: owner.user.id, note: '无关公款' })).status).toBe(201);
    expect((await post({ type: 'expense', amount: '1.00', payerUserId: owner.user.id, note: '=1+2', allocation: {
      mode: 'amount', entries: [{ person: ref(staff.user.id), amountCents: 100 }],
    } })).status).toBe(201);
    const personal = await get('/export?scope=transactions&userId=' + staff.user.id);
    expect(personal.status).toBe(200);
    expect(personal.text).toContain("'=1+2");
    expect(personal.text).toContain('按具体金额');
    expect(personal.text).toContain('本人承担 ¥1.00');
    expect(personal.text).not.toContain('无关公款');
    const settlement = await get('/export?scope=settlement&userId=' + staff.user.id);
    expect(settlement.status).toBe(200);
    expect(settlement.text).toContain('净资金缺口');
    expect(settlement.text).toContain(',-1.00,');
  });

  it('售票累积溢出返回 422 且不保存', async () => {
    const overflow = await request(app).patch(endpoint() + '/ticket').set('Authorization', 'Bearer ' + owner.token)
      .send({ ticketPrice: '100000000.00', ticketCount: 10_000_000 });
    expect(overflow.status).toBe(422);
    expect(overflow.body.error.code).toBe('finance_amount_overflow');
    expect((await get()).body.summary.ticketIncomeCents).toBe(0);
  });
});

it('风险在零收入筹备期维持原口径，有收入且超支时触发', async () => {
  const prefix = '/api/projects/' + projectId;
  await addTx(owner.token, { type: 'expense', amount: '10.00', payerUserId: owner.user.id });
  const evaluate = () => request(app).post(prefix + '/risks/evaluate').set('Authorization', 'Bearer ' + owner.token).send({});
  const risks = () => request(app).get(prefix + '/risks').set('Authorization', 'Bearer ' + owner.token);
  expect((await evaluate()).status).toBe(200);
  expect((await risks()).text).not.toContain('finance:over_budget');
  await addTx(owner.token, { type: 'income', amount: '1.00', payerUserId: owner.user.id });
  expect((await evaluate()).status).toBe(200);
  expect((await risks()).text).toContain('finance:over_budget');
});
