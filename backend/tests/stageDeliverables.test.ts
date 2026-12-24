import { vi, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { Types } from 'mongoose';
import { app } from '../src/app';
import { StageAuditionMedia } from '../src/models/StageAuditionMedia';
import { StageDeliverable } from '../src/models/StageDeliverable';
import { StageRundown } from '../src/models/StageRundown';
import { User } from '../src/models/User';
import * as qqApi from '../src/services/qqApi';
import * as qqAttachments from '../src/services/qqAttachments';
import { handleQqStageDeliverable } from '../src/services/qqStageDeliverable';
import { createInviteCode, createSuperAdmin, registerUser } from './helpers';

const START = '2026-12-01T10:00:00+08:00';
const END = '2026-12-01T14:00:00+08:00';

describe('stageDeliverables (A5 正式件收件 / QQ 收件 / 专属补交链 / 试播采纳 / RBAC)', () => {
  let owner: { token: string; user: { id: string } };
  let manager: { token: string; user: { id: string } };
  let reviewer: { token: string; user: { id: string } };
  let consoleUser: { token: string; user: { id: string } };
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
    vi.restoreAllMocks();
    owner = await createSuperAdmin('owner-a5@example.com');
    const c1 = await createInviteCode(owner.token, 'A5-MGR');
    const c2 = await createInviteCode(owner.token, 'A5-REV');
    const c3 = await createInviteCode(owner.token, 'A5-CON');
    const c4 = await createInviteCode(owner.token, 'A5-MEM');
    manager = await registerUser(c1, 'mgr-a5@example.com', '批次负责人');
    reviewer = await registerUser(c2, 'rev-a5@example.com', '评审员');
    consoleUser = await registerUser(c3, 'con-a5@example.com', '控台音控');
    plainMember = await registerUser(c4, 'mem-a5@example.com', '普通成员');

    const pRes = await request(app)
      .post('/api/projects')
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ name: 'A5 正式件测试活动', startDate: START, endDate: END });
    expect(pRes.status).toBe(201);
    projectId = pRes.body.project.id;

    await joinAsStaff(manager);
    await joinAsStaff(reviewer);
    await joinAsStaff(consoleUser);
    await joinAsStaff(plainMember);
  });

  async function setupBatchAndRundown() {
    const sr = await request(app)
      .post(signupBase())
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ name: 'Day1 报名', startAt: START, endAt: END, codePrefix: 'S' });
    expect(sr.status).toBe(201);
    const sid = sr.body.signup.id as string;

    const assign = await request(app)
      .patch(`${signupBase()}/${sid}/assignments`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({
        managerUserIds: [manager.user.id],
        reviewerUserIds: [reviewer.user.id],
        deciderUserIds: [owner.user.id],
      });
    expect(assign.status).toBe(200);

    const rd = await request(app)
      .post(rundownBase())
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ name: 'Day1 主舞台', startAt: START });
    expect(rd.status).toBe(201);
    const rid = rd.body.rundown.id as string;

    await StageRundown.updateOne(
      { _id: rid },
      {
        $set: {
          postAssignments: {
            consoleUserIds: [new Types.ObjectId(consoleUser.user.id)],
            stagehandUserIds: [],
          },
        },
      },
    );

    return { sid, rid };
  }

  async function addItem(sid: string, body: Record<string, unknown>) {
    const r = await request(app)
      .post(`${signupBase()}/${sid}/items`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send(body);
    expect(r.status).toBe(201);
    return r.body.signup.items[r.body.signup.items.length - 1];
  }

  it('录用自动生成清单、候补不生成、采纳版不被新候选顶替、试播失败催补与关联流程单正式版透传', async () => {
    const { sid, rid } = await setupBatchAndRundown();
    const s1 = await addItem(sid, {
      name: '宅歌连唱',
      programType: '演唱',
      durationMin: 15,
      primaryContact: { name: '千羽', contact: 'QQ 10001' },
    });
    const s2 = await addItem(sid, {
      name: '舞见独舞',
      programType: '舞蹈',
      durationMin: 10,
      primaryContact: { name: '阿喵', contact: 'QQ 10002' },
    });
    const s3 = await addItem(sid, {
      name: '候补节目',
      programType: '演唱',
      durationMin: 8,
    });

    // 插入一条试演媒体记录，确认绝不会混入正式交付件
    await StageAuditionMedia.create({
      projectId: new Types.ObjectId(projectId),
      signupId: new Types.ObjectId(sid),
      itemId: new Types.ObjectId(s1.id),
      version: 1,
      kind: 'external_link',
      fileId: null,
      externalUrl: 'https://example.com/audition',
      status: 'active',
      submittedSource: 'manual',
    });

    // s3 转候补：不应生成正式交付件
    const wl = await request(app)
      .post(`${signupBase()}/${sid}/items/${s3.id}/decision`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ action: 'waitlist' });
    expect(wl.status).toBe(200);
    expect(await StageDeliverable.countDocuments({ signupItemId: s3.id })).toBe(0);

    // s1/s2 录用：自动幂等生成交付件
    const ap1 = await request(app)
      .post(`${signupBase()}/${sid}/items/${s1.id}/decision`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ action: 'approve', forceWithoutAudition: true });
    expect(ap1.status).toBe(200);
    const ap2 = await request(app)
      .post(`${signupBase()}/${sid}/items/${s2.id}/decision`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ action: 'approve', forceWithoutAudition: true });
    expect(ap2.status).toBe(200);

    const d1Res = await request(app)
      .get(`${signupBase()}/${sid}/items/${s1.id}/deliverables`)
      .set('Authorization', `Bearer ${manager.token}`);
    expect(d1Res.status).toBe(200);
    expect(d1Res.body.deliverables).toHaveLength(1);
    expect(d1Res.body.deliverables[0].title).toContain('伴奏');
    expect(d1Res.body.deliverables[0].versions).toHaveLength(0); // 无试演片混入
    const did = d1Res.body.deliverables[0].id as string;

    // 同步 S1 至流程单（先预览再应用）
    const pv = await request(app)
      .post(`${signupBase()}/${sid}/sync/preview`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ rundownId: rid, itemIds: [s1.id] });
    expect(pv.status).toBe(200);
    const syncRes = await request(app)
      .post(`${signupBase()}/${sid}/sync/apply`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({
        rundownId: rid,
        rundownRev: pv.body.rundownRev,
        clientOpId: 'op-a5-1',
        sourceItemRevs: pv.body.sourceItemRevs,
        decisions: [{ action: 'add', signupItemId: s1.id }],
      });
    expect(syncRes.status).toBe(200);

    // 上传 v1 与 v2
    const buf1 = Buffer.from('AUDIO-CONTENT-V1-0001');
    const buf2 = Buffer.from('AUDIO-CONTENT-V2-0002');
    const up1 = await request(app)
      .post(`${signupBase()}/${sid}/items/${s1.id}/deliverables/${did}/versions`)
      .set('Authorization', `Bearer ${manager.token}`)
      .attach('file', buf1, { filename: 'track_v1.mp3', contentType: 'audio/mpeg' });
    expect(up1.status).toBe(201);
    expect(up1.body.version).toBe(1);

    const up2 = await request(app)
      .post(`${signupBase()}/${sid}/items/${s1.id}/deliverables/${did}/versions`)
      .set('Authorization', `Bearer ${manager.token}`)
      .attach('file', buf2, { filename: 'track_v2.mp3', contentType: 'audio/mpeg' });
    expect(up2.status).toBe(201);
    expect(up2.body.version).toBe(2);
    const v2FileId = up2.body.deliverable.versions.find((v: { version: number }) => v.version === 2).fileId as string;

    // RBAC 检查 /api/files/:id
    expect((await request(app).get(`/api/files/${v2FileId}`).set('Authorization', `Bearer ${plainMember.token}`)).status).toBe(403);
    expect((await request(app).get(`/api/files/${v2FileId}`).set('Authorization', `Bearer ${reviewer.token}`)).status).toBe(403);
    expect((await request(app).get(`/api/files/${v2FileId}`).set('Authorization', `Bearer ${manager.token}`)).status).toBe(200);
    expect((await request(app).get(`/api/files/${v2FileId}`).set('Authorization', `Bearer ${consoleUser.token}`)).status).toBe(200);
    const rangeRes = await request(app)
      .get(`/api/files/${v2FileId}?inline=1`)
      .set('Authorization', `Bearer ${consoleUser.token}`)
      .set('Range', 'bytes=0-4');
    expect(rangeRes.status).toBe(206);

    // 未试播不可采纳
    const badAdopt = await request(app)
      .post(`${signupBase()}/${sid}/items/${s1.id}/deliverables/${did}/adopt`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ version: 2 });
    expect(badAdopt.status).toBe(422);

    // 控台标记 v2 试播通过 + 舞台管理者采纳 v2
    const chk2 = await request(app)
      .post(`${signupBase()}/${sid}/items/${s1.id}/deliverables/${did}/check`)
      .set('Authorization', `Bearer ${consoleUser.token}`)
      .send({ version: 2, checkStatus: 'passed', checkNote: '音质OK' });
    expect(chk2.status).toBe(200);
    const ad2 = await request(app)
      .post(`${signupBase()}/${sid}/items/${s1.id}/deliverables/${did}/adopt`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ version: 2 });
    expect(ad2.status).toBe(200);
    expect(ad2.body.deliverable.adoptedVersion).toBe(2);

    // 上传 v3 候选版：绝不顶替 v2 采纳版
    const buf3 = Buffer.from('AUDIO-CONTENT-V3-0003');
    const up3 = await request(app)
      .post(`${signupBase()}/${sid}/items/${s1.id}/deliverables/${did}/versions`)
      .set('Authorization', `Bearer ${manager.token}`)
      .attach('file', buf3, { filename: 'track_v3.mp3', contentType: 'audio/mpeg' });
    expect(up3.status).toBe(201);
    expect(up3.body.version).toBe(3);
    expect(up3.body.deliverable.status).toBe('adopted');
    expect(up3.body.deliverable.adoptedVersion).toBe(2);

    // 控台标记 v3 试播不通过（须填原因）
    const chk3Fail = await request(app)
      .post(`${signupBase()}/${sid}/items/${s1.id}/deliverables/${did}/check`)
      .set('Authorization', `Bearer ${consoleUser.token}`)
      .send({ version: 3, checkStatus: 'failed', checkNote: '前奏静音 15 秒' });
    expect(chk3Fail.status).toBe(200);
    expect(chk3Fail.body.deliverable.adoptedVersion).toBe(2);

    // 催补清单：S1 应出现在 reupload，且包含原因；s2 的舞曲未交出现在 missing
    const remRes = await request(app)
      .get(`${signupBase()}/${sid}/deliverables/reminders`)
      .set('Authorization', `Bearer ${manager.token}`);
    expect(remRes.status).toBe(200);
    const s1Rem = remRes.body.reminders.find((r: { contactName: string }) => r.contactName === '千羽');
    expect(s1Rem).toBeTruthy();
    expect(s1Rem.entries[0].kind).toBe('reupload');
    expect(s1Rem.message).toContain('前奏静音 15 秒');

    // 签发专属补交链接（maxUploads=2）
    const tokRes = await request(app)
      .post(`${signupBase()}/${sid}/items/${s1.id}/deliverables/${did}/token`)
      .set('Authorization', `Bearer ${manager.token}`)
      .send({ maxUploads: 2, expiresInDays: 7 });
    expect(tokRes.status).toBe(201);
    const pubToken = tokRes.body.token as string;

    // 公开 GET 白名单：无已采纳件下载 URL，含 v3 失败原因
    const pubGet = await request(app).get(`/api/public/stage-deliverables/${pubToken}`);
    expect(pubGet.status).toBe(200);
    expect(pubGet.body.deliverable.hasAdoptedVersion).toBe(true);
    expect(pubGet.body.deliverable.latestFeedback.checkNote).toBe('前奏静音 15 秒');
    expect(JSON.stringify(pubGet.body)).not.toContain(v2FileId);

    // 分片上传重复文件（与 v3 相同 sha256）→ 409 duplicate_file
    const startDup = await request(app)
      .post('/api/public/stage-uploads')
      .set('X-Stage-Token', pubToken)
      .send({ filename: 'dup_v3.mp3', mime: 'audio/mpeg', size: buf3.length });
    expect(startDup.status).toBe(201);
    await request(app)
      .put(`/api/public/stage-uploads/${startDup.body.uploadId}`)
      .set('X-Stage-Token', pubToken)
      .field('offset', '0')
      .attach('file', buf3, { filename: 'chunk', contentType: 'application/octet-stream' })
      .expect(200);
    const subDup = await request(app)
      .post(`/api/public/stage-deliverables/${pubToken}`)
      .send({ uploadId: startDup.body.uploadId });
    expect(subDup.status).toBe(409);
    expect(subDup.body.error.code).toBe('duplicate_file');

    // 分片上传新文件 v4 → 201 + 剩余 1 次
    const buf4 = Buffer.from('AUDIO-CONTENT-V4-0004');
    const startV4 = await request(app)
      .post('/api/public/stage-uploads')
      .set('X-Stage-Token', pubToken)
      .send({ filename: 'track_v4.mp3', mime: 'audio/mpeg', size: buf4.length });
    expect(startV4.status).toBe(201);
    await request(app)
      .put(`/api/public/stage-uploads/${startV4.body.uploadId}`)
      .set('X-Stage-Token', pubToken)
      .field('offset', '0')
      .attach('file', buf4, { filename: 'chunk', contentType: 'application/octet-stream' })
      .expect(200);
    const subV4 = await request(app)
      .post(`/api/public/stage-deliverables/${pubToken}`)
      .send({ uploadId: startV4.body.uploadId, productionSpec: { cueStart: '定格后起播', micCount: 2 } });
    expect(subV4.status).toBe(201);
    expect(subV4.body.version).toBe(4);
    expect(subV4.body.remainingUploads).toBe(1);

    // 试播通过并采纳 v4 → 流程单 rundownJson 透传 adoptedVersion=4
    await request(app)
      .post(`${signupBase()}/${sid}/items/${s1.id}/deliverables/${did}/check`)
      .set('Authorization', `Bearer ${consoleUser.token}`)
      .send({ version: 4, checkStatus: 'passed', checkNote: '完美' })
      .expect(200);
    await request(app)
      .post(`${signupBase()}/${sid}/items/${s1.id}/deliverables/${did}/adopt`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ version: 4 })
      .expect(200);

    const rdDetail = await request(app)
      .get(`${rundownBase()}/${rid}`)
      .set('Authorization', `Bearer ${owner.token}`);
    expect(rdDetail.status).toBe(200);
    expect(rdDetail.body.rundown.items[0].adoptedDeliverables).toHaveLength(1);
    expect(rdDetail.body.rundown.items[0].adoptedDeliverables[0].adoptedVersion).toBe(4);

    // 消耗最后一次上传 → 再次 GET 必须 410
    const buf5 = Buffer.from('AUDIO-CONTENT-V5-0005');
    const startV5 = await request(app)
      .post('/api/public/stage-uploads')
      .set('X-Stage-Token', pubToken)
      .send({ filename: 'track_v5.mp3', mime: 'audio/mpeg', size: buf5.length });
    await request(app)
      .put(`/api/public/stage-uploads/${startV5.body.uploadId}`)
      .set('X-Stage-Token', pubToken)
      .field('offset', '0')
      .attach('file', buf5, { filename: 'chunk', contentType: 'application/octet-stream' })
      .expect(200);
    await request(app)
      .post(`/api/public/stage-deliverables/${pubToken}`)
      .send({ uploadId: startV5.body.uploadId })
      .expect(201);
    expect((await request(app).get(`/api/public/stage-deliverables/${pubToken}`)).status).toBe(410);

    // 签发新链接 → 退演立刻吊销并返回 410
    const tok2 = await request(app)
      .post(`${signupBase()}/${sid}/items/${s1.id}/deliverables/${did}/token`)
      .set('Authorization', `Bearer ${manager.token}`)
      .send({ maxUploads: 3, expiresInDays: 7 });
    const pubToken2 = tok2.body.token as string;
    await request(app)
      .post(`${signupBase()}/${sid}/items/${s1.id}/decision`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ action: 'withdraw', reason: '临时缺席' })
      .expect(200);
    expect((await request(app).get(`/api/public/stage-deliverables/${pubToken2}`)).status).toBe(410);
  });

  it('QQ C2C 交件：未授权拦截、授权外部 OpenID 可提交候选版、超 20MB 提示改用补交链', async () => {
    const { sid } = await setupBatchAndRundown();
    const s1 = await addItem(sid, { name: 'QQ 测试演唱', programType: '演唱', durationMin: 5 });
    await request(app)
      .post(`${signupBase()}/${sid}/items/${s1.id}/decision`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ action: 'approve', forceWithoutAudition: true })
      .expect(200);

    // 授权一个外部 QQ OpenID
    await request(app)
      .patch(`${signupBase()}/${sid}/items/${s1.id}/production-spec`)
      .set('Authorization', `Bearer ${manager.token}`)
      .send({ authorizedQqOpenIds: ['EXT_QQ_001'] })
      .expect(200);

    // 给批次负责人绑定一个 QQ OpenID
    await User.updateOne({ _id: manager.user.id }, { $set: { qqOpenId: 'MGR_QQ_001' } });

    const replies: string[] = [];
    vi.spyOn(qqApi, 'sendC2CMessage').mockImplementation(async (_openid, text) => {
      replies.push(text);
      return true;
    });

    // 1. 未授权 QQ 用户拦截
    await handleQqStageDeliverable({
      id: 'msg-1',
      author: { user_openid: 'UNKNOWN_QQ' },
      content: '交件',
      attachments: [],
    });
    expect(replies[replies.length - 1]).toMatch(/未获|无|未授权|未绑定/);

    // 2. 授权外部 OpenID：触发「交件」→ 选交付项 1 → 超 20 MB 提示改用补交链
    vi.spyOn(qqAttachments, 'downloadQqAttachment').mockRejectedValueOnce(
      new Error('附件超过 20 MB 上限'),
    );
    await handleQqStageDeliverable({
      id: 'msg-2',
      author: { user_openid: 'EXT_QQ_001' },
      content: '交件',
      attachments: [],
    });
    expect(replies[replies.length - 1]).toContain('请回复交付项序号');
    await handleQqStageDeliverable({
      id: 'msg-3',
      author: { user_openid: 'EXT_QQ_001' },
      content: '1',
      attachments: [],
    });
    expect(replies[replies.length - 1]).toContain('20 MB');
    await handleQqStageDeliverable({
      id: 'msg-4',
      author: { user_openid: 'EXT_QQ_001' },
      content: '',
      attachments: [{ url: 'https://qq.example/big.wav', filename: 'big.wav', content_type: 'audio/wav', size: 25 * 1024 * 1024 }],
    });
    expect(replies[replies.length - 1]).toMatch(/20\s*MB|补交链接/);

    // 3. 授权外部 OpenID 正常提交小音频候选版（source: 'qq'）
    const qqBuf = Buffer.from('QQ-AUDIO-PAYLOAD-123');
    vi.spyOn(qqAttachments, 'downloadQqAttachment').mockResolvedValueOnce({
      buffer: qqBuf,
      filename: 'qq_track.mp3',
      mime: 'audio/mpeg',
    });
    await handleQqStageDeliverable({
      id: 'msg-5',
      author: { user_openid: 'EXT_QQ_001' },
      content: '',
      attachments: [{ url: 'https://qq.example/ok.mp3', filename: 'qq_track.mp3', content_type: 'audio/mpeg', size: qqBuf.length }],
    });
    expect(replies[replies.length - 1]).toContain('确认');
    await handleQqStageDeliverable({
      id: 'msg-6',
      author: { user_openid: 'EXT_QQ_001' },
      content: '确认',
      attachments: [],
    });

    const delivs = await StageDeliverable.find({ signupItemId: s1.id }).lean();
    expect(delivs).toHaveLength(1);
    expect(delivs[0].versions).toHaveLength(1);
    expect(delivs[0].versions[0].source).toBe('qq');
    expect(delivs[0].adoptedVersion).toBeNull();
    const did = delivs[0]._id.toString();

    // 控台通过并采纳 v1
    await request(app)
      .post(`${signupBase()}/${sid}/items/${s1.id}/deliverables/${did}/check`)
      .set('Authorization', `Bearer ${consoleUser.token}`)
      .send({ version: 1, checkStatus: 'passed', checkNote: 'OK' })
      .expect(200);
    await request(app)
      .post(`${signupBase()}/${sid}/items/${s1.id}/deliverables/${did}/adopt`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ version: 1 })
      .expect(200);

    // 4. 绑定批次负责人（MGR_QQ_001）提交 v2 候选版：绝不替换已采纳 v1
    const mgrBuf = Buffer.from('QQ-MGR-AUDIO-V2-456');
    vi.spyOn(qqAttachments, 'downloadQqAttachment').mockResolvedValueOnce({
      buffer: mgrBuf,
      filename: 'mgr_v2.mp3',
      mime: 'audio/mpeg',
    });
    await handleQqStageDeliverable({
      id: 'msg-7',
      author: { user_openid: 'MGR_QQ_001' },
      content: '交件',
      attachments: [],
    });
    await handleQqStageDeliverable({
      id: 'msg-8',
      author: { user_openid: 'MGR_QQ_001' },
      content: s1.code,
      attachments: [],
    });
    await handleQqStageDeliverable({
      id: 'msg-9',
      author: { user_openid: 'MGR_QQ_001' },
      content: '1',
      attachments: [],
    });
    await handleQqStageDeliverable({
      id: 'msg-10',
      author: { user_openid: 'MGR_QQ_001' },
      content: '',
      attachments: [{ url: 'https://qq.example/v2.mp3', filename: 'mgr_v2.mp3', content_type: 'audio/mpeg', size: mgrBuf.length }],
    });
    await handleQqStageDeliverable({
      id: 'msg-11',
      author: { user_openid: 'MGR_QQ_001' },
      content: '确认',
      attachments: [],
    });

    const afterMgr = await StageDeliverable.findById(did).lean();
    expect(afterMgr?.versions).toHaveLength(2);
    expect(afterMgr?.versions[1].source).toBe('qq');
    expect(afterMgr?.status).toBe('adopted');
    expect(afterMgr?.adoptedVersion).toBe(1);
  });
});
