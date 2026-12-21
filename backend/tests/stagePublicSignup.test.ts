import crypto from 'crypto';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { app } from '../src/app';
import { File } from '../src/models/File';
import { StageAuditionMedia } from '../src/models/StageAuditionMedia';
import { StageSignup } from '../src/models/StageSignup';
import { createInviteCode, createSuperAdmin, registerUser } from './helpers';

async function setupBatch() {
  const admin = await createSuperAdmin();
  const invMember = await createInviteCode(admin.token, 'CODE-MEMBER');
  const member = await registerUser(invMember, 'member@test.com', '普通成员');
  const invReviewer = await createInviteCode(admin.token, 'CODE-REV');
  const reviewer = await registerUser(invReviewer, 'rev@test.com', '评委');

  const projRes = await request(app)
    .post('/api/projects')
    .set('Authorization', `Bearer ${admin.token}`)
    .send({ name: '舞台自助报名测试项目' });
  expect(projRes.status).toBe(201);
  const pid = projRes.body.project.id as string;

  // 拉普通成员与评委入项
  for (const u of [member, reviewer]) {
    const invite = await request(app)
      .post(`/api/projects/${pid}/invites`)
      .set('Authorization', `Bearer ${admin.token}`)
      .send({ roleName: '一般staff' });
    expect(invite.status).toBe(201);
    const accept = await request(app)
      .post(`/api/invites/${invite.body.token}/accept`)
      .set('Authorization', `Bearer ${u.token}`);
    expect(accept.status).toBe(200);
  }

  const batchRes = await request(app)
    .post(`/api/projects/${pid}/stage-signups`)
    .set('Authorization', `Bearer ${admin.token}`)
    .send({
      name: 'Day1 报名',
      startAt: new Date(Date.now() + 86400_000).toISOString(),
      endAt: new Date(Date.now() + 2 * 86400_000).toISOString(),
      codePrefix: 'S',
    });
  expect(batchRes.status).toBe(201);
  const sid = batchRes.body.signup.id as string;

  // 委派评委
  await request(app)
    .patch(`/api/projects/${pid}/stage-signups/${sid}/assignments`)
    .set('Authorization', `Bearer ${admin.token}`)
    .send({ managerUserIds: [], reviewerUserIds: [reviewer.user.id], deciderUserIds: [] })
    .expect(200);

  return { admin, member, reviewer, pid, sid };
}

describe('舞台自助报名与试演视频（A2）', () => {
  it('配置自助报名、重置旧链接 410、API Key 拒绝及非负责人 403', async () => {
    const { admin, member, pid, sid } = await setupBatch();

    // 普通成员不可配置
    const mRes = await request(app)
      .put(`/api/projects/${pid}/stage-signups/${sid}/form-config`)
      .set('Authorization', `Bearer ${member.token}`)
      .send({ enabled: true });
    expect(mRes.status).toBe(403);

    // API Key 拒绝
    const keyRes = await request(app)
      .post('/api/open/keys')
      .set('Authorization', `Bearer ${admin.token}`)
      .send({ name: 'test', projectId: pid, scopes: ['tools:manage'] });
    expect(keyRes.status).toBe(201);
    const kRes = await request(app)
      .put(`/api/projects/${pid}/stage-signups/${sid}/form-config`)
      .set('Authorization', `Bearer ${keyRes.body.apiKey}`)
      .send({ enabled: true });
    expect(kRes.status).toBe(403);

    // 开启并获取 token
    const openRes = await request(app)
      .put(`/api/projects/${pid}/stage-signups/${sid}/form-config`)
      .set('Authorization', `Bearer ${admin.token}`)
      .send({ enabled: true, auditionMode: 'both' });
    expect(openRes.status).toBe(200);
    const token1 = openRes.body.formToken as string;
    expect(token1).toBeTruthy();

    // 公开 GET 返回空表单元信息且无任何其他条目
    const formGet = await request(app).get(`/api/public/stage-forms/${token1}`);
    expect(formGet.status).toBe(200);
    expect(formGet.body.batchName).toBe('Day1 报名');
    expect(formGet.body.items).toBeUndefined();

    // 重置链接：旧 token 立刻 410
    const rotRes = await request(app)
      .put(`/api/projects/${pid}/stage-signups/${sid}/form-config`)
      .set('Authorization', `Bearer ${admin.token}`)
      .send({ enabled: true, rotateToken: true });
    expect(rotRes.status).toBe(200);
    const token2 = rotRes.body.formToken as string;
    expect(token2).not.toBe(token1);
    expect((await request(app).get(`/api/public/stage-forms/${token1}`)).status).toBe(410);
    expect((await request(app).get(`/api/public/stage-forms/${token2}`)).status).toBe(200);

    // 关闭后 410
    await request(app)
      .put(`/api/projects/${pid}/stage-signups/${sid}/form-config`)
      .set('Authorization', `Bearer ${admin.token}`)
      .send({ enabled: false })
      .expect(200);
    expect((await request(app).get(`/api/public/stage-forms/${token2}`)).status).toBe(410);
  });

  it('同名双报名获得不同编号与独立回执；并发三连点幂等仅建 1 条', async () => {
    const { admin, pid, sid } = await setupBatch();
    const { body: cfg } = await request(app)
      .put(`/api/projects/${pid}/stage-signups/${sid}/form-config`)
      .set('Authorization', `Bearer ${admin.token}`)
      .send({ enabled: true, auditionMode: 'external_link' })
      .expect(200);
    const formToken = cfg.formToken as string;

    const payload = (cid: string, contact: string) => ({
      clientSubmissionId: cid,
      name: '星光夜曲',
      programType: '翻唱',
      durationMin: 5,
      primaryContact: { name: '阿明', contact },
      participants: [{ cn: '阿明', contact }],
      auditionUrl: 'https://www.bilibili.com/video/BV1test',
    });

    const a = await request(app).post(`/api/public/stage-forms/${formToken}`).send(payload('cid-a', 'QQ 10001')).expect(201);
    const b = await request(app).post(`/api/public/stage-forms/${formToken}`).send(payload('cid-b', 'QQ 10002')).expect(201);
    expect(a.body.code).toBe('S1');
    expect(b.body.code).toBe('S2');
    expect(a.body.receiptToken).not.toBe(b.body.receiptToken);

    // 同 clientSubmissionId 并发三连点
    const triple = await Promise.all([
      request(app).post(`/api/public/stage-forms/${formToken}`).send(payload('cid-triple', 'QQ 99999')),
      request(app).post(`/api/public/stage-forms/${formToken}`).send(payload('cid-triple', 'QQ 99999')),
      request(app).post(`/api/public/stage-forms/${formToken}`).send(payload('cid-triple', 'QQ 99999')),
    ]);
    const created = triple.filter((r) => r.status === 201);
    const deduped = triple.filter((r) => r.status === 200 && r.body.deduplicated === true);
    expect(created).toHaveLength(1);
    expect(deduped).toHaveLength(2);

    const signup = await StageSignup.findById(sid);
    expect(signup!.items).toHaveLength(3);

    // 跨条目越权修改拦截 + GET 不泄漏 reviews / 他人条目
    const tamper = await request(app)
      .patch(`/api/public/stage-submissions/${a.body.receiptToken}`)
      .send({ itemId: b.body.item.id, name: '恶意篡改' });
    expect(tamper.status).toBe(403);

    const recGet = await request(app).get(`/api/public/stage-submissions/${a.body.receiptToken}`).expect(200);
    expect(recGet.body.item.id).toBe(a.body.item.id);
    expect(recGet.body.item.reviews).toBeUndefined();
  });

  it('8 MB 分片上传续传、危险文件拒收、试演权限隔离、Range 206 与重发回执作废', async () => {
    const { admin, member, reviewer, pid, sid } = await setupBatch();
    const { body: cfg } = await request(app)
      .put(`/api/projects/${pid}/stage-signups/${sid}/form-config`)
      .set('Authorization', `Bearer ${admin.token}`)
      .send({ enabled: true, auditionMode: 'upload' })
      .expect(200);
    const formToken = cfg.formToken as string;

    // 危险扩展名 / MIME 拒收
    const badExt = await request(app)
      .post('/api/public/stage-uploads')
      .set('X-Stage-Token', formToken)
      .send({ filename: 'evil.html', mime: 'text/html', size: 100 });
    expect(badExt.status).toBe(400);

    const fakeMp4 = await request(app)
      .post('/api/public/stage-uploads')
      .set('X-Stage-Token', formToken)
      .send({ filename: 'evil.mp4', mime: 'image/svg+xml', size: 100 });
    expect(fakeMp4.status).toBe(400);

    // 真实两片上传 + 查询 received 续传
    const part1 = Buffer.alloc(64, 'a');
    const part2 = Buffer.alloc(64, 'b');
    const full = Buffer.concat([part1, part2]);
    const expectedSha = crypto.createHash('sha256').update(full).digest('hex');

    const start = await request(app)
      .post('/api/public/stage-uploads')
      .set('X-Stage-Token', formToken)
      .send({ filename: 'audition.mp4', mime: 'video/mp4', size: full.length })
      .expect(201);
    const uploadId = start.body.uploadId as string;

    await request(app)
      .put(`/api/public/stage-uploads/${uploadId}`)
      .set('X-Stage-Token', formToken)
      .field('offset', '0')
      .attach('file', part1, 'chunk')
      .expect(200);

    const status = await request(app)
      .get(`/api/public/stage-uploads/${uploadId}`)
      .set('X-Stage-Token', formToken)
      .expect(200);
    expect(status.body.received).toBe(64);
    expect(status.body.completed).toBe(false);

    // 错位偏移返回 409 并告知 received
    const wrongOffset = await request(app)
      .put(`/api/public/stage-uploads/${uploadId}`)
      .set('X-Stage-Token', formToken)
      .field('offset', '0')
      .attach('file', part2, 'chunk');
    expect(wrongOffset.status).toBe(409);
    expect(wrongOffset.body.received).toBe(64);

    // 从正确偏移续传完成
    const finish = await request(app)
      .put(`/api/public/stage-uploads/${uploadId}`)
      .set('X-Stage-Token', formToken)
      .field('offset', '64')
      .attach('file', part2, 'chunk')
      .expect(200);
    expect(finish.body.completed).toBe(true);

    // 提交报名绑定该文件
    const submitRes = await request(app)
      .post(`/api/public/stage-forms/${formToken}`)
      .send({
        clientSubmissionId: 'cid-upload-1',
        name: '宅舞试演',
        programType: '宅舞',
        durationMin: 4,
        primaryContact: { name: '小夏', contact: '微信 xiaoxia' },
        auditionUploadId: uploadId,
      })
      .expect(201);

    const receiptToken = submitRes.body.receiptToken as string;
    const itemId = submitRes.body.item.id as string;
    const media = await StageAuditionMedia.findOne({ itemId });
    expect(media).toBeTruthy();
    const fileDoc = await File.findById(media!.fileId);
    expect(fileDoc!.sha256).toBe(expectedSha);
    expect(fileDoc!.purpose).toBe('stage_audition');
    expect(fileDoc!.uploadedBy).toBeNull();

    // 普通成员访问试演视频 403；评委/管理者允许且支持 Range 206
    const memberDl = await request(app)
      .get(`/api/files/${fileDoc!._id}`)
      .set('Authorization', `Bearer ${member.token}`);
    expect(memberDl.status).toBe(403);

    const reviewerRange = await request(app)
      .get(`/api/files/${fileDoc!._id}?inline=1`)
      .set('Authorization', `Bearer ${reviewer.token}`)
      .set('Range', 'bytes=0-15');
    expect(reviewerRange.status).toBe(206);

    // 报名人凭回执可播放自己的试演视频
    const selfRange = await request(app)
      .get(`/api/public/stage-submissions/${receiptToken}/media/${media!._id}`)
      .set('Range', 'bytes=0-15');
    expect(selfRange.status).toBe(206);

    // 截止后回执只读 403
    await request(app)
      .put(`/api/projects/${pid}/stage-signups/${sid}/form-config`)
      .set('Authorization', `Bearer ${admin.token}`)
      .send({ enabled: true, submitDeadlineAt: new Date(Date.now() - 60_000).toISOString() })
      .expect(200);
    const blocked = await request(app)
      .patch(`/api/public/stage-submissions/${receiptToken}`)
      .send({ name: '截止后偷改' });
    expect(blocked.status).toBe(403);

    // 重发回执 + 限时重开：旧回执 410，新回执可修改
    const reissue = await request(app)
      .post(`/api/projects/${pid}/stage-signups/${sid}/items/${itemId}/receipt/reissue`)
      .set('Authorization', `Bearer ${admin.token}`)
      .send({ reopenUntil: new Date(Date.now() + 3600_000).toISOString() })
      .expect(200);
    const newReceipt = reissue.body.receiptToken as string;
    expect((await request(app).get(`/api/public/stage-submissions/${receiptToken}`)).status).toBe(410);

    const patched = await request(app)
      .patch(`/api/public/stage-submissions/${newReceipt}`)
      .send({ name: '重开后修改成功' })
      .expect(200);
    expect(patched.body.item.name).toBe('重开后修改成功');
  });

  it('令牌中途作废会立即终止未完成分片上传并返回 410', async () => {
    const { admin, pid, sid } = await setupBatch();
    const { body: cfg } = await request(app)
      .put(`/api/projects/${pid}/stage-signups/${sid}/form-config`)
      .set('Authorization', `Bearer ${admin.token}`)
      .send({ enabled: true, auditionMode: 'upload' })
      .expect(200);
    const formToken = cfg.formToken as string;

    const start = await request(app)
      .post('/api/public/stage-uploads')
      .set('X-Stage-Token', formToken)
      .send({ filename: 'abort.mp4', mime: 'video/mp4', size: 128 })
      .expect(201);

    await request(app)
      .put(`/api/projects/${pid}/stage-signups/${sid}/form-config`)
      .set('Authorization', `Bearer ${admin.token}`)
      .send({ enabled: false })
      .expect(200);

    const chunk = await request(app)
      .put(`/api/public/stage-uploads/${start.body.uploadId}`)
      .set('X-Stage-Token', formToken)
      .field('offset', '0')
      .attach('file', Buffer.alloc(64, 'x'), 'chunk');
    expect(chunk.status).toBe(410);
  });
});
