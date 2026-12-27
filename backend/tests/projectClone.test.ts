import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { app } from '../src/app';
import { PhysicalItem } from '../src/models/PhysicalItem';
import { Project } from '../src/models/Project';
import { Resource } from '../src/models/Resource';
import { StagePublicToken } from '../src/models/StagePublicToken';
import { StageSignup } from '../src/models/StageSignup';
import { Todo } from '../src/models/Todo';
import { Transaction } from '../src/models/Transaction';
import { ExternalMember } from '../src/models/ExternalMember';
import { createSuperAdmin } from './helpers';

let owner: { token: string; user: { id: string; name: string } };
let sourceProjectId: string;

beforeEach(async () => {
  owner = await createSuperAdmin();
  const res = await request(app)
    .post('/api/projects')
    .set('Authorization', `Bearer ${owner.token}`)
    .send({
      name: '2026 五一同人展',
      startDate: '2026-05-01T00:00:00.000+08:00',
      endDate: '2026-05-02T00:00:00.000+08:00',
    });
  expect(res.status).toBe(201);
  sourceProjectId = res.body.project.id;

  // 绑 QQ 群
  await Project.updateOne(
    { _id: sourceProjectId },
    { $set: { qqGroups: [{ groupOpenId: 'g-old-secret', types: ['todo'], allowStageSignup: true }] } },
  );

  // 建开展前 7 天（4 月 24 日 18:00）交伴奏待办
  await request(app)
    .post(`/api/projects/${sourceProjectId}/todos`)
    .set('Authorization', `Bearer ${owner.token}`)
    .send({
      title: '收齐舞台伴奏终稿',
      category: '舞台',
      assigneeIds: [owner.user.id],
      dueAt: '2026-04-24T18:00:00.000+08:00',
    });

  // 建外部成员、财务流水、物料分类+文件、实物（计划 500 在库 200）、已开启报名的舞台批次+报名行
  await request(app)
    .post(`/api/projects/${sourceProjectId}/external-members`)
    .set('Authorization', `Bearer ${owner.token}`)
    .send({ name: '老外部成员', contacts: [{ platform: '电话', value: '13800138000' }] });

  await request(app)
    .post(`/api/projects/${sourceProjectId}/finance`)
    .set('Authorization', `Bearer ${owner.token}`)
    .send({ type: 'expense', amount: '500', payerUserId: owner.user.id, note: '旧场地定金' });

  const rtRoot = await request(app)
    .post(`/api/projects/${sourceProjectId}/materials/types`)
    .set('Authorization', `Bearer ${owner.token}`)
    .send({ name: '视觉设计' });
  const rtChild = await request(app)
    .post(`/api/projects/${sourceProjectId}/materials/types`)
    .set('Authorization', `Bearer ${owner.token}`)
    .send({ name: '海报', parentId: rtRoot.body.type.id });
  await request(app)
    .post(`/api/projects/${sourceProjectId}/materials`)
    .set('Authorization', `Bearer ${owner.token}`)
    .field('typeId', rtChild.body.type.id)
    .field('name', '旧届主视觉')
    .attach('file', Buffer.from('old-img'), 'old.png');

  const physCat = await request(app)
    .post(`/api/projects/${sourceProjectId}/physical/categories`)
    .set('Authorization', `Bearer ${owner.token}`)
    .send({ name: '印刷品' });
  const physItem = await request(app)
    .post(`/api/projects/${sourceProjectId}/physical/items`)
    .set('Authorization', `Bearer ${owner.token}`)
    .send({
      categoryId: physCat.body.category.id,
      name: '场刊',
      unit: '本',
      plannedQty: 500,
      onHandQty: 200,
      status: 'in_stock',
      responsibleId: owner.user.id,
    });
  expect(physItem.status).toBe(201);

  const signup = await request(app)
    .post(`/api/projects/${sourceProjectId}/stage-signups`)
    .set('Authorization', `Bearer ${owner.token}`)
    .send({ name: '主舞台招募', startAt: '2026-05-01T10:00:00.000+08:00', endAt: '2026-05-01T12:00:00.000+08:00' });
  expect(signup.status).toBe(201);
  const sid = signup.body.signup.id;
  await request(app)
    .put(`/api/projects/${sourceProjectId}/stage-signups/${sid}/form-config`)
    .set('Authorization', `Bearer ${owner.token}`)
    .send({ enabled: true });
  await request(app)
    .post(`/api/projects/${sourceProjectId}/stage-signups/${sid}/items`)
    .set('Authorization', `Bearer ${owner.token}`)
    .send({ name: '旧节目 A', durationMin: 5, participants: [{ cn: '旧演员', contact: '13999999999' }] });
});

describe('R2: 下一届选择性结构复制（只读预览、日历日偏移、零私密残留与幂等创建）', () => {
  it('5 月 1 日开展前 7 天 → 复制到 5 月 10 日准确算为 5 月 3 日；零私密/历史残留；连点幂等仅建 1 项', async () => {
    const modules = ['stages', 'work', 'stage_signups', 'materials', 'physical', 'todos'];
    const beforeCount = await Project.countDocuments();

    // 1. 只读预览：不写库，日期准确换算为 5 月 3 日 18:00 (+08:00 -> 10:00Z)
    const previewRes = await request(app)
      .post(`/api/projects/${sourceProjectId}/clone/preview`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({
        name: '2026 五十同人展',
        targetStartDate: '2026-05-10T00:00:00.000+08:00',
        targetEndDate: '2026-05-11T00:00:00.000+08:00',
        timezone: 'Asia/Shanghai',
        modules,
      });
    expect(previewRes.status).toBe(200);
    expect(await Project.countDocuments()).toBe(beforeCount); // 纯只读零写入
    const todoPrev = previewRes.body.preview.todoDatePreviews.find((t: { title: string }) => t.title === '收齐舞台伴奏终稿');
    expect(todoPrev.offsetDays).toBe(-7);
    expect(todoPrev.targetDueAt).toBe('2026-05-03T10:00:00.000Z'); // 2026-05-03 18:00 Asia/Shanghai
    expect(previewRes.body.preview.excludedItems.length).toBeGreaterThan(0);

    // 2. 确认创建 + 连点幂等（同 clientOpId 发 2 次只建 1 个新项目）
    const payload = {
      clientOpId: 'clone-op-next-year',
      name: '2026 五十同人展',
      targetStartDate: '2026-05-10T00:00:00.000+08:00',
      targetEndDate: '2026-05-11T00:00:00.000+08:00',
      timezone: 'Asia/Shanghai',
      modules,
    };
    const apply1 = await request(app)
      .post(`/api/projects/${sourceProjectId}/clone/apply`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send(payload);
    expect(apply1.status).toBe(201);
    expect(apply1.body.deduplicated).toBe(false);
    const newProjectId = apply1.body.project.id;

    const apply2 = await request(app)
      .post(`/api/projects/${sourceProjectId}/clone/apply`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send(payload);
    expect(apply2.status).toBe(200);
    expect(apply2.body.deduplicated).toBe(true);
    expect(apply2.body.project.id).toBe(newProjectId);
    expect(await Project.countDocuments()).toBe(beforeCount + 1);

    // 3. 严格零私密残留核验
    const newProjDoc = await Project.findById(newProjectId).lean();
    expect(newProjDoc?.qqGroups ?? []).toHaveLength(0);
    expect(await ExternalMember.countDocuments({ projectId: newProjectId })).toBe(0);
    expect(await Transaction.countDocuments({ projectId: newProjectId })).toBe(0);
    expect(await Resource.countDocuments({ projectId: newProjectId })).toBe(0);
    expect(await StagePublicToken.countDocuments({ projectId: newProjectId })).toBe(0);

    // 4. 实物计划数 500 保留，在库/使用/损耗全为 0 且状态 planned
    const newPhys = await PhysicalItem.find({ projectId: newProjectId }).lean();
    expect(newPhys).toHaveLength(1);
    expect(newPhys[0].plannedQty).toBe(500);
    expect(newPhys[0].onHandQty).toBe(0);
    expect(newPhys[0].usedQty).toBe(0);
    expect(newPhys[0].lostQty).toBe(0);
    expect(newPhys[0].status).toBe('planned');
    expect(newPhys[0].responsibleId).toBeNull();

    // 5. 新报名批次强制关闭且零旧报名行
    const newSignups = await StageSignup.find({ projectId: newProjectId }).lean();
    expect(newSignups).toHaveLength(1);
    expect(newSignups[0].formConfig?.enabled).toBe(false);
    expect(newSignups[0].items).toHaveLength(0);

    // 6. 新待办日期准确为 5 月 3 日 18:00 (+08:00)，负责人清空
    const newTodos = await Todo.find({ projectId: newProjectId }).lean();
    expect(newTodos).toHaveLength(1);
    expect(newTodos[0].dueAt?.toISOString()).toBe('2026-05-03T10:00:00.000Z');
    expect(newTodos[0].assigneeIds).toHaveLength(0);
  });
});
