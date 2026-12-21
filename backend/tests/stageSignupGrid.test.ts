import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { app } from '../src/app';
import { InviteCode } from '../src/models/InviteCode';
import { StageSignup } from '../src/models/StageSignup';
import { User } from '../src/models/User';
import { createSuperAdmin, registerUser } from './helpers';

let owner: { token: string; user: { id: string } };
let batchManager: { token: string; user: { id: string } };
let reviewer: { token: string; user: { id: string } };
let plainStaff: { token: string; user: { id: string } };
let projectId: string;

const BASE = () => `/api/projects/${projectId}/stage-signups`;
const START = '2026-10-17T10:00:00+08:00';
const END = '2026-10-17T12:00:00+08:00';

async function invite(user: { token: string }, roleName: string) {
  const inv = await request(app)
    .post(`/api/projects/${projectId}/invites`)
    .set('Authorization', `Bearer ${owner.token}`)
    .send({ roleName });
  await request(app)
    .post(`/api/invites/${inv.body.token}/accept`)
    .set('Authorization', `Bearer ${user.token}`);
}

async function createBatch(name: string, codePrefix = 'S') {
  const res = await request(app)
    .post(BASE())
    .set('Authorization', `Bearer ${owner.token}`)
    .send({ name, startAt: START, endAt: END, codePrefix });
  expect(res.status).toBe(201);
  return res.body.signup as { id: string };
}

beforeEach(async () => {
  owner = await createSuperAdmin();
  const creator = (await User.findOne())!._id;
  await InviteCode.create([
    { code: 'BM1', createdBy: creator },
    { code: 'RV1', createdBy: creator },
    { code: 'ST1', createdBy: creator },
  ]);
  batchManager = await registerUser('BM1', 'bm@example.com', 'BatchManager');
  reviewer = await registerUser('RV1', 'rv@example.com', 'Reviewer');
  plainStaff = await registerUser('ST1', 'st@example.com', 'PlainStaff');
  const p = await request(app)
    .post('/api/projects')
    .set('Authorization', `Bearer ${owner.token}`)
    .send({ name: '舞台总表测试活动' });
  projectId = p.body.project.id;
  await invite(batchManager, '一般staff');
  await invite(reviewer, '一般staff');
  await invite(plainStaff, '一般staff');
});

describe('stage signup A1 grid, stable codes, delegation and import', () => {
  it('稳定编号：自增分配、删除不回收、老数据补齐幂等', async () => {
    const batch = await createBatch('Day1', 'D1-');
    const a = await request(app)
      .post(`${BASE()}/${batch.id}/items`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ name: '开场舞', durationMin: 5 });
    expect(a.status).toBe(201);
    expect(a.body.signup.items[0].code).toBe('D1-1');

    const b = await request(app)
      .post(`${BASE()}/${batch.id}/items`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ name: '合唱', durationMin: 8 });
    expect(b.body.signup.items[1].code).toBe('D1-2');

    // 删除 D1-1 后新建应分配 D1-3，不回收 D1-1
    await request(app)
      .delete(`${BASE()}/${batch.id}/items/${a.body.signup.items[0].id}`)
      .set('Authorization', `Bearer ${owner.token}`);
    const c = await request(app)
      .post(`${BASE()}/${batch.id}/items`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ name: '压轴', durationMin: 10 });
    const codes = c.body.signup.items.map((it: { code: string }) => it.code);
    expect(codes).toEqual(['D1-2', 'D1-3']);

    // 模拟历史文档缺 code
    await StageSignup.updateOne(
      { _id: batch.id },
      { $push: { items: { name: '历史节目', durationMin: 6, status: 'pending', participants: [], reviews: [] } } },
    );
    const assign1 = await request(app)
      .post(`${BASE()}/${batch.id}/assign-codes`)
      .set('Authorization', `Bearer ${owner.token}`);
    expect(assign1.status).toBe(200);
    expect(assign1.body.assignedCount).toBe(1);
    expect(assign1.body.signup.items[2].code).toBe('D1-4');

    // 幂等再调一次不改写任何编号
    const assign2 = await request(app)
      .post(`${BASE()}/${batch.id}/assign-codes`)
      .set('Authorization', `Bearer ${owner.token}`);
    expect(assign2.status).toBe(200);
    expect(assign2.body.assignedCount).toBe(0);
    expect(assign2.body.signup.items.map((it: { code: string }) => it.code)).toEqual(['D1-2', 'D1-3', 'D1-4']);
  });

  it('跨批次委派隔离与字段脱敏：负责人/评审/普通成员各司其职，API Key 禁改委派', async () => {
    const batchA = await createBatch('批次 A');
    const batchB = await createBatch('批次 B');

    const itemARes = await request(app)
      .post(`${BASE()}/${batchA.id}/items`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({
        name: '秘密联络节目A',
        durationMin: 10,
        participants: [{ cn: '阿喵', contact: '13800001111' }],
        primaryContact: { name: '阿喵', contact: 'QQ 999888' },
      });
    const itemAId = itemARes.body.signup.items[0].id as string;

    const itemBRes = await request(app)
      .post(`${BASE()}/${batchB.id}/items`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({
        name: '批次B节目',
        durationMin: 12,
        primaryContact: { name: '阿乙', contact: 'QQ 777666' },
      });
    const itemBId = itemBRes.body.signup.items[0].id as string;

    // owner 投票留评语
    await request(app)
      .put(`${BASE()}/${batchA.id}/items/${itemAId}/review`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ decision: 'approve', comment: '内部评语不可外泄' });

    // 委派 batchManager 和 reviewer 仅到 batchA
    const assignRes = await request(app)
      .patch(`${BASE()}/${batchA.id}/assignments`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({
        managerUserIds: [batchManager.user.id],
        reviewerUserIds: [reviewer.user.id],
        deciderUserIds: [],
      });
    expect(assignRes.status).toBe(200);

    // batchManager 看 A 可见联系方式与评语，可编辑 A；但对 B 403 且看不到联系方式
    const bmDetailA = await request(app).get(`${BASE()}/${batchA.id}`).set('Authorization', `Bearer ${batchManager.token}`);
    expect(bmDetailA.status).toBe(200);
    expect(bmDetailA.body.signup.items[0].primaryContact.contact).toBe('QQ 999888');
    expect(bmDetailA.body.signup.items[0].reviews.length).toBe(1);

    const bmEditA = await request(app)
      .patch(`${BASE()}/${batchA.id}/items/${itemAId}`)
      .set('Authorization', `Bearer ${batchManager.token}`)
      .send({ note: '负责人已核实', expectedItemRev: bmDetailA.body.signup.items[0].rev });
    expect(bmEditA.status).toBe(200);

    const bmDetailB = await request(app).get(`${BASE()}/${batchB.id}`).set('Authorization', `Bearer ${batchManager.token}`);
    expect(bmDetailB.status).toBe(200);
    expect(bmDetailB.body.signup.items[0].primaryContact.contact).toBe('');
    expect(bmDetailB.body.signup.items[0].reviews).toEqual([]);

    const bmEditB = await request(app)
      .patch(`${BASE()}/${batchB.id}/items/${itemBId}`)
      .set('Authorization', `Bearer ${batchManager.token}`)
      .send({ note: '越权编辑' });
    expect(bmEditB.status).toBe(403);

    const bmImportB = await request(app)
      .post(`${BASE()}/${batchB.id}/import-table/preview`)
      .set('Authorization', `Bearer ${batchManager.token}`)
      .send({ rows: [['节目名', '时长'], ['越权', '5']], columnMap: { 0: 'name', 1: 'durationMin' } });
    expect(bmImportB.status).toBe(403);

    // reviewer 看 A 无联系方式但可见评语，可投票，不可编辑/导入/拍板
    const rvDetailA = await request(app).get(`${BASE()}/${batchA.id}`).set('Authorization', `Bearer ${reviewer.token}`);
    expect(rvDetailA.body.signup.items[0].primaryContact.contact).toBe('');
    expect(rvDetailA.body.signup.items[0].participants[0].contact).toBe('');
    expect(rvDetailA.body.signup.items[0].reviews.length).toBe(1);
    const rvVote = await request(app)
      .put(`${BASE()}/${batchA.id}/items/${itemAId}/review`)
      .set('Authorization', `Bearer ${reviewer.token}`)
      .send({ decision: 'approve', comment: '评审OK' });
    expect(rvVote.status).toBe(200);
    expect(
      (await request(app).patch(`${BASE()}/${batchA.id}/items/${itemAId}`).set('Authorization', `Bearer ${reviewer.token}`).send({ note: 'x' })).status,
    ).toBe(403);
    expect(
      (await request(app).patch(`${BASE()}/${batchA.id}/items/${itemAId}/status`).set('Authorization', `Bearer ${reviewer.token}`).send({ status: 'approved' })).status,
    ).toBe(403);

    // plainStaff 看 A 无联系方式、无评语
    const stDetailA = await request(app).get(`${BASE()}/${batchA.id}`).set('Authorization', `Bearer ${plainStaff.token}`);
    expect(stDetailA.status).toBe(200);
    expect(stDetailA.body.signup.items[0].primaryContact.contact).toBe('');
    expect(stDetailA.body.signup.items[0].participants[0].contact).toBe('');
    expect(stDetailA.body.signup.items[0].reviews).toEqual([]);

    // API 密钥拒绝配置批次委派
    const keyRes = await request(app)
      .post('/api/open/keys')
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ name: 'k1', projectId, scopes: ['tools:manage'] });
    expect(keyRes.status).toBe(201);
    const apiAssign = await request(app)
      .patch(`${BASE()}/${batchA.id}/assignments`)
      .set('Authorization', `Bearer ${keyRes.body.apiKey}`)
      .send({ managerUserIds: [] });
    expect(apiAssign.status).toBe(403);
    expect(apiAssign.body.error.code).toBe('api_key_forbidden');
  });

  it('12 行样表预览与幂等导入：8 新增、2 按号更新不覆盖票数与空值、1 疑似重复、1 非法时长 4:30', async () => {
    const batch = await createBatch('12行测试');
    const s1 = (await request(app)
      .post(`${BASE()}/${batch.id}/items`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({
        name: '旧曲一',
        durationMin: 20,
        primaryContact: { name: '小甲', contact: 'QQ 1001' },
        note: '原备注1',
      })).body.signup.items[0];
    await request(app)
      .patch(`${BASE()}/${batch.id}/items/${s1.id}/status`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ status: 'approved' });
    await request(app)
      .put(`${BASE()}/${batch.id}/items/${s1.id}/review`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ decision: 'approve', comment: '保留我的票' });

    const s2 = (await request(app)
      .post(`${BASE()}/${batch.id}/items`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({
        name: '旧曲二',
        durationMin: 25,
        primaryContact: { name: '小乙', contact: 'QQ 1002' },
        note: '原备注2',
      })).body.signup.items[1];

    const rows = [
      ['编号', '节目名', '类型', '时长', '对接人', '联系方式', '审核视频', '备注'],
      ['', '新1', '舞蹈', '5', 'p1', 'q1', 'https://v/1', 'n1'],
      ['', '新2', '演唱', '4', 'p2', 'q2', 'https://v/2', 'n2'],
      ['', '新3', '乐队', '12', 'p3', 'q3', 'https://v/3', 'n3'],
      ['', '新4', '朗诵', '6', 'p4', 'q4', '', 'n4'],
      ['', '新5', '走秀', '10', 'p5', 'q5', 'https://v/5', 'n5'],
      ['', '新6', '语言', '8', 'p6', 'q6', 'https://v/6', 'n6'],
      ['', '新7', '舞蹈', '7', 'p7', 'q7', 'https://v/7', 'n7'],
      ['', '新8', '演唱', '5', 'p8', 'q8', 'https://v/8', 'n8'],
      [s1.code, '旧曲一', '演唱', '22', '', '', '', ''],
      [s2.code, '旧曲二', '走秀', '28', '', '', '', '更新备注2'],
      ['', '旧曲一', '演唱', '20', '另人', 'q99', 'https://v/dup', '同名疑似重复'],
      ['', '秒数节目', '演唱', '4:30', 'p12', 'q12', '', '禁静默取整'],
    ];
    const columnMap = { 0: 'code', 1: 'name', 2: 'programType', 3: 'durationMin', 4: 'primaryContactName', 5: 'primaryContact', 6: 'auditionUrl', 7: 'note' };

    const preview = await request(app)
      .post(`${BASE()}/${batch.id}/import-table/preview`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ rows, columnMap, hasHeader: true });
    expect(preview.status).toBe(200);
    expect(preview.body.summary).toEqual({
      total: 12,
      create: 8,
      update: 2,
      duplicateSuspect: 1,
      invalid: 1,
    });

    const selections = preview.body.rows.map((r: { rowNo: number; classification: string; matchedItemId?: string }) => {
      if (r.classification === 'create') return { rowNo: r.rowNo, action: 'create', clearEmptyFields: [] };
      if (r.classification === 'update') {
        // 第 10 行（s1）测试空列默认保留；第 11 行（s2）测试显式清空 primaryContact
        return { rowNo: r.rowNo, action: 'update', targetItemId: r.matchedItemId, clearEmptyFields: r.rowNo === 11 ? ['primaryContact'] : [] };
      }
      return { rowNo: r.rowNo, action: 'skip' };
    });

    // 确认前 10 行
    const opId = 'import-op-001';
    const apply1 = await request(app)
      .post(`${BASE()}/${batch.id}/import-table/apply`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ previewId: preview.body.previewId, clientOpId: opId, selections });
    expect(apply1.status).toBe(200);
    expect(apply1.body.createdCount).toBe(8);
    expect(apply1.body.updatedCount).toBe(2);
    expect(apply1.body.skippedCount).toBe(2);
    expect(apply1.body.signup.items.length).toBe(10);

    // 验证 s1：时长更新为 22，空联系方式与备注保留，status 和 reviews 完好
    const updatedS1 = apply1.body.signup.items.find((it: { id: string }) => it.id === s1.id);
    expect(updatedS1.durationMin).toBe(22);
    expect(updatedS1.primaryContact).toEqual({ name: '小甲', contact: 'QQ 1001' });
    expect(updatedS1.note).toBe('原备注1');
    expect(updatedS1.status).toBe('approved');
    expect(updatedS1.reviews.length).toBe(1);

    // 验证 s2：显式清空了 primaryContact，保留 primaryContact.name，备注更新
    const updatedS2 = apply1.body.signup.items.find((it: { id: string }) => it.id === s2.id);
    expect(updatedS2.durationMin).toBe(28);
    expect(updatedS2.primaryContact).toEqual({ name: '小乙', contact: '' });
    expect(updatedS2.note).toBe('更新备注2');

    // 重复提交同一 clientOpId 幂等返回，不增行
    const applyReplay = await request(app)
      .post(`${BASE()}/${batch.id}/import-table/apply`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ previewId: preview.body.previewId, clientOpId: opId, selections });
    expect(applyReplay.status).toBe(200);
    expect(applyReplay.body.signup.items.length).toBe(10);
    const dbDoc = await StageSignup.findById(batch.id);
    expect(dbDoc?.items.length).toBe(10);

    // 试图强制导入非法时长行返回 400
    const badApply = await request(app)
      .post(`${BASE()}/${batch.id}/import-table/apply`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ previewId: preview.body.previewId, clientOpId: 'bad-op', selections: [{ rowNo: 13, action: 'create' }] });
    expect(badApply.status).toBe(400);
  });

  it('并发乐观锁：同行过期 expectedItemRev 返回 409 并附最新行；改不同行互不丢失', async () => {
    const batch = await createBatch('并发测试');
    await request(app)
      .post(`${BASE()}/${batch.id}/items`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ name: '节目一', durationMin: 5 });
    const created = await request(app)
      .post(`${BASE()}/${batch.id}/items`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ name: '节目二', durationMin: 6 });
    const [it1, it2] = created.body.signup.items as { id: string; rev: number }[];

    // 先改 it1
    const first = await request(app)
      .patch(`${BASE()}/${batch.id}/items/${it1.id}`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ durationMin: 9, expectedItemRev: it1.rev });
    expect(first.status).toBe(200);
    expect(first.body.signup.items[0].rev).toBe(it1.rev + 1);

    // 再用旧 rev 改 it1 -> 409
    const stale = await request(app)
      .patch(`${BASE()}/${batch.id}/items/${it1.id}`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ durationMin: 15, expectedItemRev: it1.rev });
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe('item_revision_conflict');
    expect(stale.body.currentItem.durationMin).toBe(9);
    expect(stale.body.currentItem.rev).toBe(it1.rev + 1);

    // 同时用原 rev 改另一行 it2 -> 成功且不覆盖 it1
    const other = await request(app)
      .patch(`${BASE()}/${batch.id}/items/${it2.id}`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ durationMin: 11, expectedItemRev: it2.rev });
    expect(other.status).toBe(200);
    expect(other.body.signup.items[0].durationMin).toBe(9);
    expect(other.body.signup.items[1].durationMin).toBe(11);
  });
});
