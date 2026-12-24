import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { app } from '../src/app';
import { StageRundown } from '../src/models/StageRundown';
import { StageSignup } from '../src/models/StageSignup';
import { createInviteCode, createSuperAdmin, registerUser } from './helpers';

const START = '2026-11-01T10:00:00+08:00';
const END = '2026-11-01T14:00:00+08:00';

describe('stageRundownSync (A4 三向差异同步 / 待接收选单 / 认领关联 / 旧入口收口)', () => {
  let owner: { token: string; user: { id: string } };
  let batchManager: { token: string; user: { id: string; email: string } };
  let projectId: string;

  const signupBase = () => `/api/projects/${projectId}/stage-signups`;
  const rundownBase = () => `/api/projects/${projectId}/stage-rundowns`;

  beforeEach(async () => {
    owner = await createSuperAdmin('owner-a4@example.com');
    const code = await createInviteCode(owner.token, 'A4-CODE-1');
    batchManager = await registerUser(code, 'bm-a4@example.com', '报名负责人');

    const pRes = await request(app)
      .post('/api/projects')
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ name: 'A4 测试活动', startDate: START, endDate: END });
    expect(pRes.status).toBe(201);
    projectId = pRes.body.project.id;

    // 邀请报名负责人为一般成员（无 tools:manage）
    const inv = await request(app)
      .post(`/api/projects/${projectId}/invites`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ roleName: '一般staff' });
    expect(inv.status).toBe(201);
    const acc = await request(app)
      .post(`/api/invites/${inv.body.token}/accept`)
      .set('Authorization', `Bearer ${batchManager.token}`);
    expect(acc.status).toBe(200);
  });

  async function createBatch() {
    const res = await request(app)
      .post(signupBase())
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ name: 'Day1 报名', startAt: START, endAt: END, codePrefix: 'S' });
    expect(res.status).toBe(201);
    return res.body.signup.id as string;
  }

  async function addAndApprove(sid: string, body: Record<string, unknown>) {
    const created = await request(app)
      .post(`${signupBase()}/${sid}/items`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send(body);
    expect(created.status).toBe(201);
    const items = created.body.signup.items;
    const item = items[items.length - 1];
    const dec = await request(app)
      .post(`${signupBase()}/${sid}/items/${item.id}/decision`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ action: 'approve', forceWithoutAudition: true });
    expect(dec.status).toBe(200);
    return dec.body.signup.items.find((x: { id: string }) => x.id === item.id);
  }

  it('勾选录用生成流程单：字段白名单脱敏、过滤非录用、二次未改 0 变化与 clientOpId 幂等重放', async () => {
    const sid = await createBatch();
    const s1 = await addAndApprove(sid, {
      name: '宅歌连唱',
      durationMin: 10,
      participants: [{ cn: '千羽', contact: 'QQ 999888777' }],
      primaryContact: { name: '千羽', contact: '13800001111' },
      note: '内部绝密备注',
    });
    const s2 = await addAndApprove(sid, {
      name: 'COS 走秀',
      durationMin: 15,
      participants: [{ cn: '苏苏', contact: 'WX susu_secret' }],
    });
    // 未录用条目
    const pRes = await request(app)
      .post(`${signupBase()}/${sid}/items`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ name: '待审节目', durationMin: 5 });
    const pendingItem = pRes.body.signup.items[pRes.body.signup.items.length - 1];

    // 预览新建模式
    const pv = await request(app)
      .post(`${signupBase()}/${sid}/sync/preview`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ itemIds: [s1.id, s2.id, pendingItem.id] });
    expect(pv.status).toBe(200);
    expect(pv.body.adds.map((a: { signupCode: string }) => a.signupCode)).toEqual(['S1', 'S2']);
    expect(pv.body.ineligibleItems.length).toBe(1);
    expect(pv.body.ineligibleItems[0].signupItemId).toBe(pendingItem.id);

    // 应用新建流程单
    const opId = 'op-create-001';
    const applyRes = await request(app)
      .post(`${signupBase()}/${sid}/sync/apply`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({
        clientOpId: opId,
        sourceItemRevs: pv.body.sourceItemRevs,
        createRundown: { name: '主舞台', startAt: START, note: '同步生成' },
        decisions: pv.body.adds.map((a: { signupItemId: string }) => ({ action: 'add', signupItemId: a.signupItemId })),
      });
    expect(applyRes.status).toBe(200);
    expect(applyRes.body.deduplicated).toBe(false);
    expect(applyRes.body.createdCount).toBe(2);
    const rd = applyRes.body.rundown;
    expect(rd.items.length).toBe(2);
    // 严格白名单：不复制联系方式与报名备注
    expect(rd.items[0].participants).toEqual([{ cn: '千羽', contact: '' }]);
    expect(rd.items[0].note).toBe('');
    expect(rd.items[0].origin.signupCode).toBe('S1');

    // 同 clientOpId 幂等重放不增行
    const replay = await request(app)
      .post(`${signupBase()}/${sid}/sync/apply`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({
        clientOpId: opId,
        sourceItemRevs: pv.body.sourceItemRevs,
        createRundown: { name: '主舞台', startAt: START },
        decisions: pv.body.adds.map((a: { signupItemId: string }) => ({ action: 'add', signupItemId: a.signupItemId })),
      });
    expect(replay.status).toBe(200);
    expect(replay.body.deduplicated).toBe(true);
    expect(replay.body.rundown.items.length).toBe(2);

    // 二次预览（未修改）：0 差异、2 无变化
    const pv2 = await request(app)
      .post(`${signupBase()}/${sid}/sync/preview`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ rundownId: rd.id, itemIds: [s1.id] }); // 未勾选 s2 绝不能误报退演
    expect(pv2.status).toBe(200);
    expect(pv2.body.summary).toMatchObject({
      addCount: 0,
      sourceChangedCount: 0,
      conflictCount: 0,
      lifecycleAlertCount: 0,
      unchangedCount: 2,
    });
  });

  it('三向差异（报名改时长偏移、双方冲突 keep_local 防重复误报、自动归并、保留手工串场）', async () => {
    const sid = await createBatch();
    const s1 = await addAndApprove(sid, { name: '节目A', durationMin: 10, participants: [{ cn: '甲' }] });
    const s2 = await addAndApprove(sid, { name: '节目B', durationMin: 12, participants: [{ cn: '乙' }] });

    const pv0 = await request(app)
      .post(`${signupBase()}/${sid}/sync/preview`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ itemIds: [s1.id, s2.id] });
    const a0 = await request(app)
      .post(`${signupBase()}/${sid}/sync/apply`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({
        clientOpId: 'op-base',
        sourceItemRevs: pv0.body.sourceItemRevs,
        createRundown: { name: '主舞台', startAt: START },
        decisions: pv0.body.adds.map((a: { signupItemId: string }) => ({ action: 'add', signupItemId: a.signupItemId })),
      });
    const rdId = a0.body.rundown.id as string;
    const itemAId = a0.body.rundown.items[0].id as string;

    // 手工插入串场环节，并给节目 A 填控台备注
    await request(app)
      .post(`${rundownBase()}/${rdId}/items`)
      .set('Authorization', `Bearer ${owner.token}`)
      .field('name', '暖场串场')
      .field('durationMin', '5')
      .field('changeoverMin', '2');
    await request(app)
      .patch(`${rundownBase()}/${rdId}/items/${itemAId}`)
      .set('Authorization', `Bearer ${owner.token}`)
      .field('name', '节目A（编排改名）')
      .field('cueNote', '前 5 秒暗场');

    // 报名侧修改 S1：改名（双方不同 -> 冲突）、改时长 10→14（仅报名改 -> source_changed + 偏移 +4 分）
    const patchS1 = await request(app)
      .patch(`${signupBase()}/${sid}/items/${s1.id}`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ name: '节目A（报名改名）', durationMin: 14, expectedItemRev: s1.rev });
    expect(patchS1.status).toBe(200);

    // 预览三向差异
    const pv = await request(app)
      .post(`${signupBase()}/${sid}/sync/preview`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ rundownId: rdId, itemIds: [] });
    expect(pv.status).toBe(200);
    expect(pv.body.conflicts.length).toBe(1);
    const conflictItem = pv.body.conflicts[0];
    expect(conflictItem.fields.map((f: { field: string; status: string }) => `${f.field}:${f.status}`)).toEqual(
      expect.arrayContaining(['name:conflict', 'durationMin:source_changed']),
    );
    expect(conflictItem.timeImpact.durationDeltaMin).toBe(4);
    expect(conflictItem.timeImpact.affectedFollowingCount).toBe(2);

    // 应用：name 保留编排值，durationMin 采用报名值
    const apply = await request(app)
      .post(`${signupBase()}/${sid}/sync/apply`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({
        clientOpId: 'op-merge-1',
        rundownId: rdId,
        rundownRev: pv.body.rundownRev,
        sourceItemRevs: pv.body.sourceItemRevs,
        decisions: [
          {
            action: 'update',
            rundownItemId: conflictItem.rundownItemId,
            fieldChoices: { name: 'keep_local', durationMin: 'use_source' },
          },
        ],
      });
    expect(apply.status).toBe(200);
    const updatedA = apply.body.rundown.items.find((x: { id: string }) => x.id === itemAId);
    expect(updatedA.name).toBe('节目A（编排改名）');
    expect(updatedA.durationMin).toBe(14);
    expect(updatedA.cueNote).toBe('前 5 秒暗场');
    expect(apply.body.rundown.items.some((x: { name: string }) => x.name === '暖场串场')).toBe(true);

    // 再次预览：上次保留编排值且源未再改，不应重复误报冲突
    const pvAgain = await request(app)
      .post(`${signupBase()}/${sid}/sync/preview`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ rundownId: rdId, itemIds: [] });
    expect(pvAgain.body.conflicts.length).toBe(0);
    expect(pvAgain.body.sourceChanges.length).toBe(0);
  });

  it('生命周期预警（退演）、并发竞态 409 sync_stale 与执行中 409 EXECUTION_RUNNING', async () => {
    const sid = await createBatch();
    const s1 = await addAndApprove(sid, { name: '独唱', durationMin: 8 });
    const pv0 = await request(app)
      .post(`${signupBase()}/${sid}/sync/preview`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ itemIds: [s1.id] });
    const a0 = await request(app)
      .post(`${signupBase()}/${sid}/sync/apply`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({
        clientOpId: 'op-lc-0',
        sourceItemRevs: pv0.body.sourceItemRevs,
        createRundown: { name: '主舞台', startAt: START },
        decisions: pv0.body.adds.map((a: { signupItemId: string }) => ({ action: 'add', signupItemId: a.signupItemId })),
      });
    const rdId = a0.body.rundown.id as string;
    const rdRev = a0.body.rundown.rev as number;
    const rItemId = a0.body.rundown.items[0].id as string;

    // 模拟退演
    const wd = await request(app)
      .post(`${signupBase()}/${sid}/items/${s1.id}/decision`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ action: 'withdraw', reason: '行程冲突' });
    expect(wd.status).toBe(200);

    const pvWd = await request(app)
      .post(`${signupBase()}/${sid}/sync/preview`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ rundownId: rdId, itemIds: [] });
    expect(pvWd.body.lifecycleAlerts.length).toBe(1);
    expect(pvWd.body.lifecycleAlerts[0].kind).toBe('withdrawn');

    // 执行中拦截
    await request(app)
      .post(`${rundownBase()}/${rdId}/execution/start`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({});
    const runBlocked = await request(app)
      .post(`${signupBase()}/${sid}/sync/apply`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({
        clientOpId: 'op-running-block',
        rundownId: rdId,
        rundownRev: rdRev,
        sourceItemRevs: pvWd.body.sourceItemRevs,
        decisions: [{ action: 'detach', rundownItemId: rItemId }],
      });
    expect(runBlocked.status).toBe(409);
    expect(runBlocked.body.error.code).toBe('EXECUTION_RUNNING');

    await request(app)
      .post(`${rundownBase()}/${rdId}/execution/reset`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({});

    // 并发双请求：仅一个成功，另一个 409 sync_stale
    const [r1, r2] = await Promise.all([
      request(app)
        .post(`${signupBase()}/${sid}/sync/apply`)
        .set('Authorization', `Bearer ${owner.token}`)
        .send({
          clientOpId: 'op-race-1',
          rundownId: rdId,
          rundownRev: rdRev,
          sourceItemRevs: pvWd.body.sourceItemRevs,
          decisions: [{ action: 'detach', rundownItemId: rItemId }],
        }),
      request(app)
        .post(`${signupBase()}/${sid}/sync/apply`)
        .set('Authorization', `Bearer ${owner.token}`)
        .send({
          clientOpId: 'op-race-2',
          rundownId: rdId,
          rundownRev: rdRev,
          sourceItemRevs: pvWd.body.sourceItemRevs,
          decisions: [{ action: 'remove', rundownItemId: rItemId }],
        }),
    ]);
    const statuses = [r1.status, r2.status].sort();
    expect(statuses).toEqual([200, 409]);
    const stale = r1.status === 409 ? r1 : r2;
    expect(stale.body.error.code).toBe('sync_stale');
  });

  it('双角色待接收选单、老流程单认领关联、旧 import 返回 409 use_sync_preview', async () => {
    const sid = await createBatch();
    // 委派 batchManager 为本批次负责人（无 tools:manage）
    await request(app)
      .patch(`${signupBase()}/${sid}/assignments`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ managerUserIds: [batchManager.user.id], reviewerUserIds: [], deciderUserIds: [] });

    const s1 = await addAndApprove(sid, { name: '夜空翻唱', durationMin: 6, participants: [{ cn: '星月' }] });

    // 创建无 origin 老流程单
    const rdRes = await request(app)
      .post(rundownBase())
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ name: '老流程单', startAt: START });
    const rdId = rdRes.body.rundown.id as string;
    const oldItemRes = await request(app)
      .post(`${rundownBase()}/${rdId}/items`)
      .set('Authorization', `Bearer ${owner.token}`)
      .field('name', '夜空翻唱')
      .field('durationMin', '6');
    const oldItemId = oldItemRes.body.item.id as string;

    // 仅批次负责人无权直接 apply（403），但可提交待接收选单
    const forbidApply = await request(app)
      .post(`${signupBase()}/${sid}/sync/apply`)
      .set('Authorization', `Bearer ${batchManager.token}`)
      .send({ clientOpId: 'op-forbid', sourceItemRevs: {}, createRundown: { name: 'x', startAt: START }, decisions: [] });
    expect(forbidApply.status).toBe(403);

    const propRes = await request(app)
      .post(`${signupBase()}/${sid}/sync/proposals`)
      .set('Authorization', `Bearer ${batchManager.token}`)
      .send({ targetRundownId: rdId, itemIds: [s1.id], note: '请编排人接收' });
    expect(propRes.status).toBe(201);

    const listProp = await request(app)
      .get(`${rundownBase()}/sync-proposals?rundownId=${rdId}`)
      .set('Authorization', `Bearer ${owner.token}`);
    expect(listProp.status).toBe(200);
    expect(listProp.body.proposals.length).toBe(1);

    // 认领候选与绑定
    const cand = await request(app)
      .get(`${rundownBase()}/${rdId}/claim-candidates`)
      .set('Authorization', `Bearer ${owner.token}`);
    expect(cand.status).toBe(200);
    expect(cand.body.items[0].candidates[0].signupCode).toBe('S1');

    const linkRes = await request(app)
      .post(`${rundownBase()}/${rdId}/claim-links`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({
        expectedRundownRev: cand.body.rundownRev,
        links: [{ rundownItemId: oldItemId, signupId: sid, signupItemId: s1.id }],
      });
    expect(linkRes.status).toBe(200);
    expect(linkRes.body.linkedCount).toBe(1);
    expect(linkRes.body.rundown.items[0].origin.signupCode).toBe('S1');

    // 此时流程单已有 origin → 旧 import 必须返回 409 use_sync_preview
    const legacy = await request(app)
      .post(`${signupBase()}/${sid}/import`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ rundownId: rdId });
    expect(legacy.status).toBe(409);
    expect(legacy.body.error.code).toBe('use_sync_preview');

    // 启用表单的批次亦拒绝旧 import（即使目标流程单无 origin）
    await StageSignup.updateOne({ _id: sid }, { $set: { 'formConfig.enabled': true } });
    const rd2 = await StageRundown.create({ projectId, name: '纯空老单', startAt: new Date(START), items: [], createdBy: owner.user.id });
    const legacy2 = await request(app)
      .post(`${signupBase()}/${sid}/import`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ rundownId: rd2._id.toString() });
    expect(legacy2.status).toBe(409);
    expect(legacy2.body.error.code).toBe('use_sync_preview');
  });
});
