import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { app } from '../src/app';
import { Activity } from '../src/models/Activity';
import { createInviteCode, createSuperAdmin, registerUser } from './helpers';

async function setupBatch() {
  const admin = await createSuperAdmin();
  const rev1 = await registerUser(await createInviteCode(admin.token, 'REV1-A3'), 'rev1@test.com', '评审甲');
  const rev2 = await registerUser(await createInviteCode(admin.token, 'REV2-A3'), 'rev2@test.com', '评审乙');
  const member = await registerUser(await createInviteCode(admin.token, 'MEM-A3'), 'mem@test.com', '普通成员');

  const projRes = await request(app)
    .post('/api/projects')
    .set('Authorization', `Bearer ${admin.token}`)
    .send({ name: '舞台审片拍板测试项目' })
    .expect(201);
  const pid = projRes.body.project.id as string;

  for (const u of [rev1, rev2, member]) {
    const inv = await request(app)
      .post(`/api/projects/${pid}/invites`)
      .set('Authorization', `Bearer ${admin.token}`)
      .send({ roleName: '一般staff' })
      .expect(201);
    await request(app)
      .post(`/api/invites/${inv.body.token}/accept`)
      .set('Authorization', `Bearer ${u.token}`)
      .expect(200);
  }

  const batchRes = await request(app)
    .post(`/api/projects/${pid}/stage-signups`)
    .set('Authorization', `Bearer ${admin.token}`)
    .send({
      name: 'Day1 审片批次',
      startAt: new Date(Date.now() + 86400_000).toISOString(),
      endAt: new Date(Date.now() + 2 * 86400_000).toISOString(),
    })
    .expect(201);
  const sid = batchRes.body.signup.id as string;

  await request(app)
    .patch(`/api/projects/${pid}/stage-signups/${sid}/assignments`)
    .set('Authorization', `Bearer ${admin.token}`)
    .send({ managerUserIds: [], reviewerUserIds: [rev1.user.id, rev2.user.id], deciderUserIds: [] })
    .expect(200);

  const cfgRes = await request(app)
    .put(`/api/projects/${pid}/stage-signups/${sid}/form-config`)
    .set('Authorization', `Bearer ${admin.token}`)
    .send({ enabled: true, auditionMode: 'external_link' })
    .expect(200);

  return { admin, rev1, rev2, member, pid, sid, formToken: cfgRes.body.formToken as string };
}

describe('舞台审片、按版本投票、拍板/候补与脱敏导出（A3）', () => {
  it('换片后旧版 2 票归档只读、过期版本投票 409、已录用改关键信息标记待复核', async () => {
    const { admin, rev1, rev2, pid, sid, formToken } = await setupBatch();

    const sub = await request(app)
      .post(`/api/public/stage-forms/${formToken}`)
      .send({
        clientSubmissionId: 'a3-s18',
        name: 'S18 试演节目',
        programType: '翻唱',
        durationMin: 5,
        primaryContact: { name: '阿华', contact: '13800001234' },
        participants: [{ cn: '阿华', contact: '13800001234' }],
        auditionUrl: 'https://www.bilibili.com/video/BV1v1',
      })
      .expect(201);
    const itemId = sub.body.item.id as string;
    const receiptToken = sub.body.receiptToken as string;

    // v1 两位评审均投赞成
    await request(app)
      .put(`/api/projects/${pid}/stage-signups/${sid}/items/${itemId}/review`)
      .set('Authorization', `Bearer ${rev1.token}`)
      .send({ decision: 'approve', comment: 'v1 唱功稳', auditionVersion: 1 })
      .expect(200);
    await request(app)
      .put(`/api/projects/${pid}/stage-signups/${sid}/items/${itemId}/review`)
      .set('Authorization', `Bearer ${rev2.token}`)
      .send({ decision: 'approve', comment: 'v1 同意', auditionVersion: 1 })
      .expect(200);

    // 换片为 v2
    await request(app)
      .patch(`/api/public/stage-submissions/${receiptToken}`)
      .send({ auditionUrl: 'https://www.bilibili.com/video/BV1v2' })
      .expect(200);

    const detail = await request(app)
      .get(`/api/projects/${pid}/stage-signups/${sid}`)
      .set('Authorization', `Bearer ${admin.token}`)
      .expect(200);
    const item = detail.body.signup.items.find((x: { id: string }) => x.id === itemId);
    expect(item.currentAuditionVersion).toBe(2);
    expect(item.activeReviewSummary.approveCount).toBe(0);
    expect(item.activeReviewSummary.archivedCount).toBe(2);
    expect(item.activeReviewSummary.needsReReview).toBe(true);
    expect(item.reviews.every((r: { archived: boolean }) => r.archived)).toBe(true);

    // 持旧版 auditionVersion=1 投票应 409
    const stale = await request(app)
      .put(`/api/projects/${pid}/stage-signups/${sid}/items/${itemId}/review`)
      .set('Authorization', `Bearer ${rev1.token}`)
      .send({ decision: 'approve', auditionVersion: 1 });
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe('audition_version_stale');

    // 按新版 v2 投票后保留旧版历史
    await request(app)
      .put(`/api/projects/${pid}/stage-signups/${sid}/items/${itemId}/review`)
      .set('Authorization', `Bearer ${rev1.token}`)
      .send({ decision: 'approve', comment: 'v2 更好', auditionVersion: 2 })
      .expect(200);
    const afterV2 = await request(app)
      .get(`/api/projects/${pid}/stage-signups/${sid}`)
      .set('Authorization', `Bearer ${admin.token}`)
      .expect(200);
    const itemV2 = afterV2.body.signup.items.find((x: { id: string }) => x.id === itemId);
    expect(itemV2.activeReviewSummary.approveCount).toBe(1);
    expect(itemV2.activeReviewSummary.archivedCount).toBe(2);
    expect(itemV2.activeReviewSummary.needsReReview).toBe(false);

    // 拍板录用后再改节目名 -> 自动标记 needsReapproval
    await request(app)
      .post(`/api/projects/${pid}/stage-signups/${sid}/items/${itemId}/decision`)
      .set('Authorization', `Bearer ${admin.token}`)
      .send({ action: 'approve', reason: '通过' })
      .expect(200);
    await request(app)
      .patch(`/api/public/stage-submissions/${receiptToken}`)
      .send({ name: 'S18 改名后节目' })
      .expect(200);
    const afterRename = await request(app)
      .get(`/api/projects/${pid}/stage-signups/${sid}`)
      .set('Authorization', `Bearer ${admin.token}`)
      .expect(200);
    expect(afterRename.body.signup.items[0].needsReapproval).toBe(true);
  });

  it('视频标打不开、无可用片录用 422、普通评审拍板 403、候补/撤销/退演审计与双 CSV 导出脱敏', async () => {
    const { admin, rev1, member, pid, sid, formToken } = await setupBatch();

    const sub = await request(app)
      .post(`/api/public/stage-forms/${formToken}`)
      .send({
        clientSubmissionId: 'a3-broken',
        name: '=SUM(1+1) 危险名',
        programType: '宅舞',
        durationMin: 4,
        primaryContact: { name: '小丽', contact: '13911112222' },
        participants: [{ cn: '小丽', contact: '13911112222' }],
        auditionUrl: 'https://pan.example.com/v1',
      })
      .expect(201);
    const itemId = sub.body.item.id as string;
    const receiptToken = sub.body.receiptToken as string;

    // 评审标打不开
    const broken = await request(app)
      .post(`/api/projects/${pid}/stage-signups/${sid}/items/${itemId}/audition/1/mark-broken`)
      .set('Authorization', `Bearer ${rev1.token}`)
      .send({ reason: '需提取码' })
      .expect(200);
    expect(broken.body.reminder.groupNotice).toContain('审核视频打不开');
    const brokenItem = broken.body.signup.items[0];
    expect(brokenItem.completeness).toBe('need_fix');
    expect(brokenItem.latestAudition.status).toBe('broken');

    // 普通评审不可拍板
    await request(app)
      .post(`/api/projects/${pid}/stage-signups/${sid}/items/${itemId}/decision`)
      .set('Authorization', `Bearer ${rev1.token}`)
      .send({ action: 'approve' })
      .expect(403);

    // 无可用试演片直接录用返回 422
    const noAud = await request(app)
      .post(`/api/projects/${pid}/stage-signups/${sid}/items/${itemId}/decision`)
      .set('Authorization', `Bearer ${admin.token}`)
      .send({ action: 'approve' });
    expect(noAud.status).toBe(422);
    expect(noAud.body.error.code).toBe('audition_required');

    // 候补自动顺位 #1，并写入 decisionLogs
    const wl = await request(app)
      .post(`/api/projects/${pid}/stage-signups/${sid}/items/${itemId}/decision`)
      .set('Authorization', `Bearer ${admin.token}`)
      .send({ action: 'waitlist', reason: '暂排候补' })
      .expect(200);
    expect(wl.body.signup.items[0].waitlistOrder).toBe(1);
    expect(wl.body.signup.items[0].decisionLogs).toHaveLength(1);

    // 标记退演 -> 旧私人回执立即 410
    await request(app)
      .post(`/api/projects/${pid}/stage-signups/${sid}/items/${itemId}/decision`)
      .set('Authorization', `Bearer ${admin.token}`)
      .send({ action: 'withdraw', reason: '演员临时有事' })
      .expect(200);
    expect((await request(app).get(`/api/public/stage-submissions/${receiptToken}`)).status).toBe(410);

    // 导出现场审核表 CSV：普通成员可导，严禁含联系方式、审核链接、评语，且做公式注入转义
    const onsiteRes = await request(app)
      .get(`/api/projects/${pid}/stage-signups/${sid}/export?scope=onsite`)
      .set('Authorization', `Bearer ${member.token}`)
      .expect(200);
    expect(onsiteRes.text).not.toContain('13911112222');
    expect(onsiteRes.text).not.toContain('pan.example.com');
    expect(onsiteRes.text).toContain("'=SUM(1+1)");

    // 内部联络表：普通评审 403，管理者可导并写 Activity
    await request(app)
      .get(`/api/projects/${pid}/stage-signups/${sid}/export?scope=internal`)
      .set('Authorization', `Bearer ${rev1.token}`)
      .expect(403);
    const internalRes = await request(app)
      .get(`/api/projects/${pid}/stage-signups/${sid}/export?scope=internal`)
      .set('Authorization', `Bearer ${admin.token}`)
      .expect(200);
    expect(internalRes.text).toContain('13911112222');
    expect(await Activity.exists({ projectId: pid, type: 'stage_signup:export_internal' })).toBeTruthy();
  });
});
