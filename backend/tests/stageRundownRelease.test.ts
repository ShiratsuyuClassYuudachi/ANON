import request from 'supertest';
import { Types } from 'mongoose';
import { beforeEach, describe, expect, it } from 'vitest';
import { app } from '../src/app';
import { File } from '../src/models/File';
import { StageRundown } from '../src/models/StageRundown';
import { StageRundownRelease } from '../src/models/StageRundownRelease';
import { publishStageRelease } from '../src/services/stageReleases';
import { createInviteCode, createSuperAdmin, registerUser } from './helpers';

const START = '2026-12-10T10:00:00+08:00';
const END = '2026-12-10T14:00:00+08:00';

describe('stageRundownRelease (A6 定稿快照 / 差异发布 / 故障注入 / 增量播放包 / 分岗脱敏 / 文件保护)', () => {
  let owner: { token: string; user: { id: string; name: string } };
  let consoleUser: { token: string; user: { id: string } };
  let stagehandUser: { token: string; user: { id: string } };
  let plainMember: { token: string; user: { id: string } };
  let projectId: string;

  const signupBase = () => `/api/projects/${projectId}/stage-signups`;
  const rundownBase = () => `/api/projects/${projectId}/stage-rundowns`;

  async function joinAsStaff(u: { token: string }) {
    const inv = await request(app)
      .post(`/api/projects/${projectId}/invites`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ roleName: '一般staff' });
    expect(inv.status).toBe(201);
    const acc = await request(app)
      .post(`/api/invites/${inv.body.token}/accept`)
      .set('Authorization', `Bearer ${u.token}`);
    expect(acc.status).toBe(200);
  }

  beforeEach(async () => {
    owner = await createSuperAdmin('owner-a6@example.com');
    const c1 = await createInviteCode(owner.token, 'A6-CON');
    const c2 = await createInviteCode(owner.token, 'A6-SH');
    const c3 = await createInviteCode(owner.token, 'A6-MEM');
    consoleUser = await registerUser(c1, 'con-a6@example.com', '控台音控');
    stagehandUser = await registerUser(c2, 'sh-a6@example.com', '催场专员');
    plainMember = await registerUser(c3, 'mem-a6@example.com', '普通成员');

    const pRes = await request(app)
      .post('/api/projects')
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ name: 'A6 定稿发布测试活动', startDate: START, endDate: END });
    expect(pRes.status).toBe(201);
    projectId = pRes.body.project.id;

    await joinAsStaff(consoleUser);
    await joinAsStaff(stagehandUser);
    await joinAsStaff(plainMember);
  });

  async function uploadCheckAdopt(sid: string, itemId: string, did: string, content: string, filename: string) {
    const up = await request(app)
      .post(`${signupBase()}/${sid}/items/${itemId}/deliverables/${did}/versions`)
      .set('Authorization', `Bearer ${owner.token}`)
      .attach('file', Buffer.from(content), { filename, contentType: 'audio/mpeg' });
    expect(up.status).toBe(201);
    const ver = up.body.version as number;
    const fileId = up.body.deliverable.versions.find((v: { version: number }) => v.version === ver).fileId as string;

    await request(app)
      .post(`${signupBase()}/${sid}/items/${itemId}/deliverables/${did}/check`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ version: ver, checkStatus: 'passed', checkNote: 'OK' })
      .expect(200);
    await request(app)
      .post(`${signupBase()}/${sid}/items/${itemId}/deliverables/${did}/adopt`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ version: ver })
      .expect(200);

    return { ver, fileId };
  }

  async function setupTwoApprovedItems() {
    const sr = await request(app)
      .post(signupBase())
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ name: 'Day1 报名', startAt: START, endAt: END, codePrefix: 'S' });
    const sid = sr.body.signup.id as string;

    const addApproved = async (body: Record<string, unknown>) => {
      const cr = await request(app)
        .post(`${signupBase()}/${sid}/items`)
        .set('Authorization', `Bearer ${owner.token}`)
        .send(body);
      const it = cr.body.signup.items[cr.body.signup.items.length - 1];
      await request(app)
        .post(`${signupBase()}/${sid}/items/${it.id}/decision`)
        .set('Authorization', `Bearer ${owner.token}`)
        .send({ action: 'approve', forceWithoutAudition: true })
        .expect(200);
      const dl = await request(app)
        .get(`${signupBase()}/${sid}/items/${it.id}/deliverables`)
        .set('Authorization', `Bearer ${owner.token}`);
      return { item: it, did: dl.body.deliverables[0].id as string };
    };

    const s1 = await addApproved({
      name: '宅歌连唱',
      programType: '演唱',
      durationMin: 15,
      participants: [{ cn: '千羽', contact: 'SECRET_QQ_111' }],
      primaryContact: { name: '千羽', contact: 'SECRET_PHONE_111' },
      note: 'SECRET_INTERNAL_NOTE_1',
    });
    const s2 = await addApproved({
      name: '钢琴独奏',
      programType: '演唱',
      durationMin: 10,
      participants: [{ cn: '阿凌', contact: 'SECRET_WX_222' }],
      primaryContact: { name: '阿凌', contact: 'SECRET_PHONE_222' },
      note: 'SECRET_INTERNAL_NOTE_2',
    });

    const rdRes = await request(app)
      .post(rundownBase())
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ name: 'Day1 主舞台', startAt: START });
    const rid = rdRes.body.rundown.id as string;

    // 委派控台与催场岗位
    const pa = await request(app)
      .patch(`${rundownBase()}/${rid}/post-assignments`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ consoleUserIds: [consoleUser.user.id], stagehandUserIds: [stagehandUser.user.id] });
    expect(pa.status).toBe(200);

    // 同步 S1/S2 进流程单
    const pv = await request(app)
      .post(`${signupBase()}/${sid}/sync/preview`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ rundownId: rid, itemIds: [s1.item.id, s2.item.id] });
    const syncApply = await request(app)
      .post(`${signupBase()}/${sid}/sync/apply`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({
        rundownId: rid,
        rundownRev: pv.body.rundownRev,
        clientOpId: 'a6-sync-init',
        sourceItemRevs: pv.body.sourceItemRevs,
        decisions: [
          { action: 'add', signupItemId: s1.item.id },
          { action: 'add', signupItemId: s2.item.id },
        ],
      });
    expect(syncApply.status).toBe(200);

    return { sid, rid, s1, s2, rundown: syncApply.body.rundown };
  }

  it('预检阻断 422、警告确认 422、原子发布与幂等重放、故障注入保护旧定稿、大屏切定稿', async () => {
    const { sid, rid, s1, s2 } = await setupTwoApprovedItems();

    // 1. 缺必交正式件时预检阻断，发布返回 422 release_blocked
    const pvBlock = await request(app)
      .post(`${rundownBase()}/${rid}/releases/preview`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({});
    expect(pvBlock.status).toBe(200);
    expect(pvBlock.body.canPublish).toBe(false);
    expect(pvBlock.body.blockers.length).toBeGreaterThanOrEqual(2);

    const pubBlocked = await request(app)
      .post(`${rundownBase()}/${rid}/releases`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ expectedRundownRev: pvBlock.body.rundownRev, clientOpId: 'rel-blocked' });
    expect(pubBlocked.status).toBe(422);
    expect(pubBlocked.body.error.code).toBe('release_blocked');

    // 补齐 S1/S2 正式件并采纳
    await uploadCheckAdopt(sid, s1.item.id, s1.did, 'AUDIO-S1-V1', 's1_v1.mp3');
    await uploadCheckAdopt(sid, s2.item.id, s2.did, 'AUDIO-S2-V1', 's2_v1.mp3');

    // 开启大屏
    const shareRes = await request(app)
      .put(`${rundownBase()}/${rid}/screen-share`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ enabled: true });
    const screenToken = shareRes.body.share.token as string;

    // 2. 发布 v1 + 幂等重放 + 过期 rev 409
    const pv1 = await request(app)
      .post(`${rundownBase()}/${rid}/releases/preview`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({});
    expect(pv1.body.canPublish).toBe(true);

    const pub1 = await request(app)
      .post(`${rundownBase()}/${rid}/releases`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({
        expectedRundownRev: pv1.body.rundownRev,
        clientOpId: 'rel-op-v1',
        releaseNote: '首版定稿',
      });
    expect(pub1.status).toBe(201);
    expect(pub1.body.latestReleaseVersion).toBe(1);
    expect(pub1.body.deduplicated).toBe(false);

    const replay1 = await request(app)
      .post(`${rundownBase()}/${rid}/releases`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({
        expectedRundownRev: pv1.body.rundownRev,
        clientOpId: 'rel-op-v1',
      });
    expect(replay1.status).toBe(200);
    expect(replay1.body.deduplicated).toBe(true);

    const stale = await request(app)
      .post(`${rundownBase()}/${rid}/releases`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({
        expectedRundownRev: pv1.body.rundownRev + 99,
        clientOpId: 'rel-op-stale',
      });
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe('release_stale');

    // 3. 故障注入：beforeCommitHook 抛错后，staging 文档必须被清除且所有岗位仍读到完整 v1
    const rdDoc = await StageRundown.findById(rid);
    await expect(
      publishStageRelease({
        projectId: new Types.ObjectId(projectId),
        rundown: rdDoc!,
        userId: owner.user.id,
        userName: owner.user.name,
        expectedRundownRev: rdDoc!.rev,
        clientOpId: 'rel-op-fault',
        beforeCommitHook: async () => {
          throw new Error('injected storage failure');
        },
      }),
    ).rejects.toThrow('injected storage failure');
    expect(await StageRundownRelease.countDocuments({ rundownId: rid, status: 'staging' })).toBe(0);
    const listAfterFault = await request(app)
      .get(`${rundownBase()}/${rid}/releases`)
      .set('Authorization', `Bearer ${owner.token}`);
    expect(listAfterFault.body.latestReleaseVersion).toBe(1);
    expect(listAfterFault.body.releases).toHaveLength(1);

    // 4. 草稿改名不应污染公开大屏（大屏仍读 v1 定稿）
    const curRd = await request(app)
      .get(`${rundownBase()}/${rid}`)
      .set('Authorization', `Bearer ${owner.token}`);
    const firstItemId = curRd.body.rundown.items[0].id as string;
    const secondItemId = curRd.body.rundown.items[1].id as string;
    await request(app)
      .patch(`${rundownBase()}/${rid}/items/${firstItemId}`)
      .set('Authorization', `Bearer ${owner.token}`)
      .field('name', '半成品草稿名_不应上屏')
      .expect(200);

    const screenRes = await request(app).get(`/api/public/rundown-screen/${screenToken}`);
    expect(screenRes.status).toBe(200);
    expect(screenRes.body.rundown.releaseVersion).toBe(1);
    expect(screenRes.body.rundown.items[0].name).toBe('宅歌连唱');
    expect(JSON.stringify(screenRes.body)).not.toContain('半成品草稿名');
    expect(JSON.stringify(screenRes.body)).not.toContain('SECRET_');

    // 恢复原名 + 验证退演阻断 + 软警告
    await request(app)
      .patch(`${rundownBase()}/${rid}/items/${firstItemId}`)
      .set('Authorization', `Bearer ${owner.token}`)
      .field('name', '宅歌连唱')
      .expect(200);
    // 报名侧改时长产生未处理同步差异 → 触发软警告 warning_ack_required
    await request(app)
      .patch(`${signupBase()}/${sid}/items/${s2.item.id}`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ durationMin: 12 })
      .expect(200);
    const rdForWarn = await request(app)
      .get(`${rundownBase()}/${rid}`)
      .set('Authorization', `Bearer ${owner.token}`);
    const noAck = await request(app)
      .post(`${rundownBase()}/${rid}/releases`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ expectedRundownRev: rdForWarn.body.rundown.rev, clientOpId: 'rel-warn-noack' });
    expect(noAck.status).toBe(422);
    expect(noAck.body.error.code).toBe('warning_ack_required');

    // 退演 S2 → 硬阻断 withdrawn_or_revoked
    await request(app)
      .post(`${signupBase()}/${sid}/items/${s2.item.id}/decision`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ action: 'withdraw', reason: '临时缺席' })
      .expect(200);
    const pvWithdraw = await request(app)
      .post(`${rundownBase()}/${rid}/releases/preview`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({});
    expect(pvWithdraw.body.blockers.some((b: { code: string }) => b.code === 'withdrawn_or_revoked')).toBe(true);
    expect(secondItemId).toBeTruthy();
  });

  it('增量播放包（换曲只下变化项/换序 0B 重命名）、回退发布 v4、分岗脱敏 RBAC 与文件删除保护', async () => {
    const { sid, rid, s1, s2 } = await setupTwoApprovedItems();
    const s1v1 = await uploadCheckAdopt(sid, s1.item.id, s1.did, 'AUDIO-S1-V1-AAA', 's1_v1.mp3');
    await uploadCheckAdopt(sid, s2.item.id, s2.did, 'AUDIO-S2-V1-BBB', 's2_v1.mp3');

    // 发布 v1
    const rd1 = await request(app).get(`${rundownBase()}/${rid}`).set('Authorization', `Bearer ${owner.token}`);
    const item1Id = rd1.body.rundown.items[0].id as string;
    const item2Id = rd1.body.rundown.items[1].id as string;
    await request(app)
      .post(`${rundownBase()}/${rid}/releases`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ expectedRundownRev: rd1.body.rundown.rev, clientOpId: 'pack-v1' })
      .expect(201);

    // 仅更换 S1 音频为 v2 → 发布 v2
    await uploadCheckAdopt(sid, s1.item.id, s1.did, 'AUDIO-S1-V2-NEWCONTENT', 's1_v2.mp3');
    const rd2 = await request(app).get(`${rundownBase()}/${rid}`).set('Authorization', `Bearer ${owner.token}`);
    const pub2 = await request(app)
      .post(`${rundownBase()}/${rid}/releases`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ expectedRundownRev: rd2.body.rundown.rev, clientOpId: 'pack-v2' });
    expect(pub2.status).toBe(201);
    expect(pub2.body.latestReleaseVersion).toBe(2);

    // 差分播放包 v1 → v2：仅 S1 需下载，S2 无变化
    const mp2 = await request(app)
      .get(`${rundownBase()}/${rid}/releases/2/media-pack?compareTo=1`)
      .set('Authorization', `Bearer ${consoleUser.token}`);
    expect(mp2.status).toBe(200);
    expect(mp2.body.summary.downloadCount).toBe(1);
    expect(mp2.body.summary.unchangedCount).toBe(1);
    expect(mp2.body.files.find((f: { signupCode: string }) => f.signupCode === 'S1').syncAction).toBe('download');
    expect(mp2.body.files.find((f: { signupCode: string }) => f.signupCode === 'S2').syncAction).toBe('unchanged');

    // 仅对调出场顺序 → 发布 v3：0B 重下载，全部 rename_only 并生成 .sh / .bat
    await request(app)
      .patch(`${rundownBase()}/${rid}/items/reorder`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ order: [item2Id, item1Id] })
      .expect(200);
    const rd3 = await request(app).get(`${rundownBase()}/${rid}`).set('Authorization', `Bearer ${owner.token}`);
    await request(app)
      .post(`${rundownBase()}/${rid}/releases`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ expectedRundownRev: rd3.body.rundown.rev, clientOpId: 'pack-v3' })
      .expect(201);
    const mp3 = await request(app)
      .get(`${rundownBase()}/${rid}/releases/3/media-pack?compareTo=2`)
      .set('Authorization', `Bearer ${consoleUser.token}`);
    expect(mp3.status).toBe(200);
    expect(mp3.body.summary.downloadCount).toBe(0);
    expect(mp3.body.summary.downloadBytes).toBe(0);
    expect(mp3.body.summary.renameOnlyCount).toBe(2);
    expect(mp3.body.renameScripts.sh).toContain('mv -n');
    expect(mp3.body.renameScripts.bat).toContain('ren ');

    // 基于 v1 回退发布 v4（不删除/覆盖 v1-v3）
    const rd4 = await request(app).get(`${rundownBase()}/${rid}`).set('Authorization', `Bearer ${owner.token}`);
    const pub4 = await request(app)
      .post(`${rundownBase()}/${rid}/releases`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({
        expectedRundownRev: rd4.body.rundown.rev,
        clientOpId: 'pack-v4-rollback',
        basedOnReleaseVersion: 1,
        releaseNote: '回退到 v1',
      });
    expect(pub4.status).toBe(201);
    expect(pub4.body.latestReleaseVersion).toBe(4);
    const relList = await request(app).get(`${rundownBase()}/${rid}/releases`).set('Authorization', `Bearer ${owner.token}`);
    expect(relList.body.releases).toHaveLength(4);

    // 岗位 RBAC 与严格脱敏校验
    expect((await request(app).get(`${rundownBase()}/${rid}/releases/4?view=console`).set('Authorization', `Bearer ${plainMember.token}`)).status).toBe(403);
    expect((await request(app).get(`${rundownBase()}/${rid}/releases/4?view=stagehand`).set('Authorization', `Bearer ${plainMember.token}`)).status).toBe(403);
    expect((await request(app).get(`${rundownBase()}/${rid}/releases/4/media-pack`).set('Authorization', `Bearer ${stagehandUser.token}`)).status).toBe(403);
    expect((await request(app).get(`${rundownBase()}/${rid}/releases/4?view=console`).set('Authorization', `Bearer ${stagehandUser.token}`)).status).toBe(403);

    const shView = await request(app)
      .get(`${rundownBase()}/${rid}/releases/4?view=stagehand`)
      .set('Authorization', `Bearer ${stagehandUser.token}`);
    expect(shView.status).toBe(200);
    expect(JSON.stringify(shView.body)).not.toContain('SECRET_');
    expect(JSON.stringify(shView.body)).not.toContain('fileId');

    const pubSum = await request(app)
      .get(`${rundownBase()}/${rid}/releases/4?view=public_summary`)
      .set('Authorization', `Bearer ${plainMember.token}`);
    expect(pubSum.status).toBe(200);
    expect(JSON.stringify(pubSum.body)).not.toContain('SECRET_');

    // 文件删除保护与流程单防误删
    const delRd = await request(app)
      .delete(`${rundownBase()}/${rid}`)
      .set('Authorization', `Bearer ${owner.token}`);
    expect(delRd.status).toBe(409);
    expect(delRd.body.error.code).toBe('has_published_releases');

    await request(app)
      .delete(`${signupBase()}/${sid}/items/${s1.item.id}`)
      .set('Authorization', `Bearer ${owner.token}`)
      .expect(200);
    expect(await File.exists({ _id: s1v1.fileId })).toBeTruthy();
  });
});
