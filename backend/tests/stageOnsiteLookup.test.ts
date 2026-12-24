import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { app } from '../src/app';
import { InviteCode } from '../src/models/InviteCode';
import { StageReleaseAck } from '../src/models/StageReleaseAck';
import { StageRundown } from '../src/models/StageRundown';
import { User } from '../src/models/User';
import { createSuperAdmin, registerUser } from './helpers';

let owner: { token: string; user: { id: string; name: string } };
let consoleUser: { token: string; user: { id: string; name: string } };
let stagehandUser: { token: string; user: { id: string; name: string } };
let outsider: { token: string; user: { id: string; name: string } };
let projectId: string;
let rundownId: string;
let item1Id: string;
let item2Id: string;

async function invite(user: { token: string }, roleName: string) {
  const inv = await request(app)
    .post(`/api/projects/${projectId}/invites`)
    .set('Authorization', `Bearer ${owner.token}`)
    .send({ roleName });
  await request(app)
    .post(`/api/invites/${inv.body.token}/accept`)
    .set('Authorization', `Bearer ${user.token}`);
}

async function getRundownRev() {
  const res = await request(app)
    .get(`/api/projects/${projectId}/stage-rundowns/${rundownId}`)
    .set('Authorization', `Bearer ${owner.token}`);
  expect(res.status).toBe(200);
  return res.body.rundown.rev as number;
}

async function publishRelease(opId: string, notifyPosts?: ('console' | 'stagehand')[], releaseNote = '') {
  const rev = await getRundownRev();
  const res = await request(app)
    .post(`/api/projects/${projectId}/stage-rundowns/${rundownId}/releases`)
    .set('Authorization', `Bearer ${owner.token}`)
    .send({
      expectedRundownRev: rev,
      clientOpId: opId,
      releaseNote,
      notifyPosts,
      warningAck: '已核对',
    });
  expect(res.status).toBe(201);
  return res.body;
}

beforeEach(async () => {
  owner = await createSuperAdmin();
  const creator = (await User.findOne())!._id;
  await InviteCode.create({ code: 'CON1', createdBy: creator });
  await InviteCode.create({ code: 'STG1', createdBy: creator });
  await InviteCode.create({ code: 'OUT1', createdBy: creator });
  consoleUser = await registerUser('CON1', 'con@example.com', '控台甲');
  stagehandUser = await registerUser('STG1', 'stg@example.com', '催场乙');
  outsider = await registerUser('OUT1', 'out@example.com', '路人丙');

  const p = await request(app)
    .post('/api/projects')
    .set('Authorization', `Bearer ${owner.token}`)
    .send({ name: '舞台查表与回执测试活动' });
  projectId = p.body.project.id;
  await invite(consoleUser, '一般staff');
  await invite(stagehandUser, '一般staff');
  await invite(outsider, '一般staff');

  // 创建超出 ±24h 窗口（10 天后）的流程单，且保持 execution.status = 'idle'
  const startAt = new Date(Date.now() + 10 * 24 * 3600_000).toISOString();
  const r = await request(app)
    .post(`/api/projects/${projectId}/stage-rundowns`)
    .set('Authorization', `Bearer ${owner.token}`)
    .send({ name: 'Day1 主舞台', startAt, note: '主舞台' });
  expect(r.status).toBe(201);
  rundownId = r.body.rundown.id;

  const it1 = await request(app)
    .post(`/api/projects/${projectId}/stage-rundowns/${rundownId}/items`)
    .set('Authorization', `Bearer ${owner.token}`)
    .field('name', '节目一')
    .field('durationMin', '10')
    .field('cueNote', '初始起播')
    .field('participants', JSON.stringify([{ cn: '演员A', contact: '13800001111' }]));
  expect(it1.status).toBe(201);
  item1Id = it1.body.item.id;

  const it2 = await request(app)
    .post(`/api/projects/${projectId}/stage-rundowns/${rundownId}/items`)
    .set('Authorization', `Bearer ${owner.token}`)
    .field('name', '节目二')
    .field('durationMin', '15')
    .field('participants', JSON.stringify([{ cn: '演员B', contact: '13900002222' }]));
  expect(it2.status).toBe(201);
  item2Id = it2.body.item.id;

  const pa = await request(app)
    .patch(`/api/projects/${projectId}/stage-rundowns/${rundownId}/post-assignments`)
    .set('Authorization', `Bearer ${owner.token}`)
    .send({
      consoleUserIds: [consoleUser.user.id],
      stagehandUserIds: [stagehandUser.user.id],
    });
  expect(pa.status).toBe(200);
});

describe('现场查表、双岗变更回执与旧版拦截（A7）', () => {
  it('超 ±24h 且 idle 的流程单出现在 onsite.publishedRundowns，且全程查表/回执不启动计时', async () => {
    // 未发布定稿时也在 publishedRundowns 可见（latestReleaseVersion = 0）
    const beforePub = await request(app)
      .get(`/api/projects/${projectId}/onsite`)
      .set('Authorization', `Bearer ${owner.token}`);
    expect(beforePub.status).toBe(200);
    // 原 rundowns 维持 ±24h 窗口契约不变
    expect(beforePub.body.rundowns).toHaveLength(0);
    expect(beforePub.body.publishedRundowns).toHaveLength(1);
    expect(beforePub.body.publishedRundowns[0]).toMatchObject({
      id: rundownId,
      latestReleaseVersion: 0,
      executionStatus: 'idle',
      ackSummary: null,
    });

    // 发布 v1
    await publishRelease('op-v1', ['console', 'stagehand'], '首版定稿');

    // 换序发布 v2（双岗均受影响）
    const reord = await request(app)
      .patch(`/api/projects/${projectId}/stage-rundowns/${rundownId}/items/reorder`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ order: [item2Id, item1Id] });
    expect(reord.status).toBe(200);
    await publishRelease('op-v2', ['console', 'stagehand'], '对调出场顺序');

    // 控台确认 v2 → 仅催场待确认；重复提交幂等不覆盖
    const ack1 = await request(app)
      .post(`/api/projects/${projectId}/stage-rundowns/${rundownId}/releases/2/acks`)
      .set('Authorization', `Bearer ${consoleUser.token}`)
      .send({ post: 'console', clientOpId: 'ack-con-v2', mode: 'self', note: '已核对' });
    expect(ack1.status).toBe(201);
    expect(ack1.body.deduplicated).toBe(false);
    const firstConfirmedAt = ack1.body.ack.confirmedAt;

    const ackDup = await request(app)
      .post(`/api/projects/${projectId}/stage-rundowns/${rundownId}/releases/2/acks`)
      .set('Authorization', `Bearer ${consoleUser.token}`)
      .send({ post: 'console', clientOpId: 'ack-con-v2-dup', mode: 'self' });
    expect(ackDup.status).toBe(200);
    expect(ackDup.body.deduplicated).toBe(true);
    expect(ackDup.body.ack.confirmedAt).toBe(firstConfirmedAt);

    // 主办现场视角：仅催催场岗
    const onsite = await request(app)
      .get(`/api/projects/${projectId}/onsite`)
      .set('Authorization', `Bearer ${owner.token}`);
    expect(onsite.status).toBe(200);
    const pr = onsite.body.publishedRundowns[0];
    expect(pr.latestReleaseVersion).toBe(2);
    expect(pr.ackSummary.pendingPosts).toEqual(['stagehand']);
    expect(pr.ackSummary.reminderText).toContain('催场岗');
    expect(pr.ackSummary.reminderText).not.toContain('控台岗');

    // 催场确认 v2 后再发仅影响控台的 v3
    const stgAck = await request(app)
      .post(`/api/projects/${projectId}/stage-rundowns/${rundownId}/releases/2/acks`)
      .set('Authorization', `Bearer ${stagehandUser.token}`)
      .send({ post: 'stagehand', clientOpId: 'ack-stg-v2', mode: 'self' });
    expect(stgAck.status).toBe(201);

    const patchCue = await request(app)
      .patch(`/api/projects/${projectId}/stage-rundowns/${rundownId}/items/${item1Id}`)
      .set('Authorization', `Bearer ${owner.token}`)
      .field('cueNote', '改成 00:08 起播');
    expect(patchCue.status).toBe(200);
    await publishRelease('op-v3', ['console'], '仅改控台起播点');

    const v3View = await request(app)
      .get(`/api/projects/${projectId}/stage-rundowns/${rundownId}/releases/3?view=console`)
      .set('Authorization', `Bearer ${consoleUser.token}`);
    expect(v3View.status).toBe(200);
    expect(v3View.body.ackSummary.posts.console.status).toBe('pending');
    expect(v3View.body.ackSummary.posts.stagehand.status).toBe('carried_over');
    expect(v3View.body.ackSummary.posts.stagehand.effectiveVersion).toBe(2);
    expect(v3View.body.ackSummary.pendingPosts).toEqual(['console']);

    // 断网旧版回执拦截：控台补传 v1 → 409 release_superseded 并携带最新差异
    const staleAck = await request(app)
      .post(`/api/projects/${projectId}/stage-rundowns/${rundownId}/releases/1/acks`)
      .set('Authorization', `Bearer ${consoleUser.token}`)
      .send({ post: 'console', clientOpId: 'ack-con-v1-stale', mode: 'self' });
    expect(staleAck.status).toBe(409);
    expect(staleAck.body.error.code).toBe('release_superseded');
    expect(staleAck.body.latestReleaseVersion).toBe(3);
    expect(staleAck.body.latestAffectedVersion).toBe(3);
    expect(Array.isArray(staleAck.body.latestChanges)).toBe(true);

    // 验证未影响岗位直接提交 v3 催场回执被拒
    const notAff = await request(app)
      .post(`/api/projects/${projectId}/stage-rundowns/${rundownId}/releases/3/acks`)
      .set('Authorization', `Bearer ${stagehandUser.token}`)
      .send({ post: 'stagehand', clientOpId: 'ack-stg-v3-na', mode: 'self' });
    expect(notAff.status).toBe(400);
    expect(notAff.body.error.code).toBe('post_not_affected');

    // 全程未调用 /execution/*，DB execution.status 仍为 idle 且 actuals 为空
    const dbDoc = await StageRundown.findById(rundownId).lean();
    expect(dbDoc?.execution?.status ?? 'idle').toBe('idle');
    expect(dbDoc?.execution?.actuals ?? []).toHaveLength(0);
    // 数据库中只记录了实际确认过的 2 条 ack（v2 console, v2 stagehand）
    expect(await StageReleaseAck.countDocuments({ rundownId })).toBe(2);
  });

  it('权限边界与代记回执校验：越权 403、移出岗位立即失权、代记缺渠道/回复人 400', async () => {
    await publishRelease('op-v1-perm', ['console', 'stagehand'], '首版');

    // 控台成员不能替催场确认，也不能代记
    const crossPost = await request(app)
      .post(`/api/projects/${projectId}/stage-rundowns/${rundownId}/releases/1/acks`)
      .set('Authorization', `Bearer ${consoleUser.token}`)
      .send({ post: 'stagehand', clientOpId: 'op-cross', mode: 'self' });
    expect(crossPost.status).toBe(403);

    const nonAdminProxy = await request(app)
      .post(`/api/projects/${projectId}/stage-rundowns/${rundownId}/releases/1/acks`)
      .set('Authorization', `Bearer ${consoleUser.token}`)
      .send({
        post: 'console',
        clientOpId: 'op-proxy-bad',
        mode: 'proxy',
        proxyChannel: 'qq',
        actualResponderLabel: '控台甲',
      });
    expect(nonAdminProxy.status).toBe(403);

    // 路人无权查看控台视图，也无权确认
    const outView = await request(app)
      .get(`/api/projects/${projectId}/stage-rundowns/${rundownId}/releases/1?view=console`)
      .set('Authorization', `Bearer ${outsider.token}`);
    expect(outView.status).toBe(403);

    // 管理者代记缺渠道/回复人 → 400；填全 → 201
    const badProxy1 = await request(app)
      .post(`/api/projects/${projectId}/stage-rundowns/${rundownId}/releases/1/acks`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ post: 'stagehand', clientOpId: 'op-p1', mode: 'proxy', actualResponderLabel: '催场乙' });
    expect(badProxy1.status).toBe(400);

    const badProxy2 = await request(app)
      .post(`/api/projects/${projectId}/stage-rundowns/${rundownId}/releases/1/acks`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ post: 'stagehand', clientOpId: 'op-p2', mode: 'proxy', proxyChannel: 'intercom', actualResponderLabel: '  ' });
    expect(badProxy2.status).toBe(400);

    const okProxy = await request(app)
      .post(`/api/projects/${projectId}/stage-rundowns/${rundownId}/releases/1/acks`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({
        post: 'stagehand',
        clientOpId: 'op-p3',
        mode: 'proxy',
        proxyChannel: 'intercom',
        actualResponderLabel: '催场乙（对讲机 3 频道）',
        note: '口头复核无误',
      });
    expect(okProxy.status).toBe(201);
    expect(okProxy.body.ack).toMatchObject({
      mode: 'proxy',
      proxyChannel: 'intercom',
      actualResponderLabel: '催场乙（对讲机 3 频道）',
    });

    // 移出 consoleUser 后立即失去查表与回执权限（403）
    await request(app)
      .patch(`/api/projects/${projectId}/stage-rundowns/${rundownId}/post-assignments`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ consoleUserIds: [], stagehandUserIds: [stagehandUser.user.id] });

    const revokedView = await request(app)
      .get(`/api/projects/${projectId}/stage-rundowns/${rundownId}/releases/1?view=console`)
      .set('Authorization', `Bearer ${consoleUser.token}`);
    expect(revokedView.status).toBe(403);

    const revokedAck = await request(app)
      .post(`/api/projects/${projectId}/stage-rundowns/${rundownId}/releases/1/acks`)
      .set('Authorization', `Bearer ${consoleUser.token}`)
      .send({ post: 'console', clientOpId: 'op-revoked', mode: 'self' });
    expect(revokedAck.status).toBe(403);
  });
});
