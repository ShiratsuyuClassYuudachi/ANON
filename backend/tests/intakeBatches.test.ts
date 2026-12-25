import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { app } from '../src/app';
import { ApiKey } from '../src/models/ApiKey';
import { ExternalMember } from '../src/models/ExternalMember';
import { File } from '../src/models/File';
import { IntakeBatch } from '../src/models/IntakeBatch';
import { Membership } from '../src/models/Membership';
import { Project } from '../src/models/Project';
import { Resource } from '../src/models/Resource';
import { ResourceType } from '../src/models/ResourceType';
import { ResourceVersion } from '../src/models/ResourceVersion';
import { StageDeliverable } from '../src/models/StageDeliverable';
import { StageSignup } from '../src/models/StageSignup';
import { Todo } from '../src/models/Todo';
import { Transaction } from '../src/models/Transaction';
import { PRESET_ROLES } from '../src/services/permissions';
import { createHash } from 'crypto';
import { createInviteCode, createSuperAdmin, registerUser } from './helpers';

describe('Q3：网页整理工作台、后发文件回挂原记录与安全切换活动', () => {
  async function seedProjectWithBatch() {
    const admin = await createSuperAdmin('q3-admin@example.com');
    const code = await createInviteCode(admin.token, 'Q3-INV');
    const owner = await registerUser(code, 'q3-owner@example.com', '发起人阿明');
    const code2 = await createInviteCode(admin.token, 'Q3-INV2');
    const peer = await registerUser(code2, 'q3-peer@example.com', '同事小红');

    const projA = await Project.create({
      name: '活动甲',
      createdBy: admin.user.id,
      status: 'active',
      roles: [
        ...PRESET_ROLES.map((r) => ({ ...r, isPreset: true })),
        { name: '全能干事', permissions: ['todo:create', 'todo:manage', 'finance:add', 'finance:manage', 'materials:manage', 'tools:manage'], isPreset: false },
        { name: '仅待办', permissions: ['todo:create'], isPreset: false },
      ],
    });
    const projB = await Project.create({
      name: '活动乙',
      createdBy: admin.user.id,
      status: 'active',
      roles: PRESET_ROLES.map((r) => ({ ...r, isPreset: true })),
    });

    await Membership.create({ projectId: projA._id, userId: owner.user.id, roleName: '全能干事' });
    await Membership.create({ projectId: projA._id, userId: peer.user.id, roleName: '主办' });
    await Membership.create({ projectId: projB._id, userId: owner.user.id, roleName: '主办' });

    const extXiaA = await ExternalMember.create({ projectId: projA._id, name: '小夏', createdBy: owner.user.id });
    await ExternalMember.create({ projectId: projB._id, name: '小夏', createdBy: owner.user.id });

    // 预置已有资料「场刊」已有 v1..v3（测试补传原件后追加为 v4）
    const cat = await ResourceType.create({ projectId: projA._id, name: '印刷稿件', visibility: { userIds: [], roleNames: [] } });
    const resDoc = await Resource.create({ projectId: projA._id, typeId: cat._id, name: '场刊', description: '', visibility: { userIds: [], roleNames: [] } });
    for (let v = 1; v <= 3; v++) {
      const f = await File.create({ projectId: projA._id, uploadedBy: owner.user.id, filename: `v${v}.pdf`, path: `fake-${v}.pdf`, mime: 'application/pdf', size: 100 });
      await ResourceVersion.create({ resourceId: resDoc._id, version: v, fileId: f._id, note: `v${v}`, createdBy: owner.user.id });
    }

    // 预置已有待办（用于追加进度测试）
    const existingTodo = await Todo.create({
      projectId: projA._id,
      title: '跟进印刷厂进度',
      assigneeIds: [owner.user.id],
      createdBy: owner.user.id,
    });

    // 预置舞台报名与正式交付项（用于归属舞台正式件）
    const signup = await StageSignup.create({
      projectId: projA._id,
      name: '主舞台报名',
      startAt: new Date(),
      endAt: new Date(Date.now() + 86400_000),
      createdBy: owner.user.id,
      items: [{ code: 'S1', name: '开场曲', durationMin: 5, status: 'approved' }],
    });
    const deliv = await StageDeliverable.create({
      projectId: projA._id,
      signupId: signup._id,
      signupItemId: signup.items[0]._id,
      kind: 'audio_track',
      title: '正式伴奏音频',
      required: true,
      status: 'pending',
    });

    const batch = await IntakeBatch.create({
      batchNo: 8,
      ownerUserId: owner.user.id,
      projectId: projA._id,
      sourceDigest: 'q3-digest',
      status: 'ready',
      rev: 1,
      sourceMessages: [
        { index: 1, author: '策划', authorReliable: true, timestamp: '2026-12-15T10:00:00+08:00', text: '送印场刊', attachmentMetas: [] },
        { index: 2, author: '小夏', authorReliable: true, timestamp: '2026-12-15T10:05:00+08:00', text: '定金 300 已付', attachmentMetas: [] },
        { index: 3, author: '小夏', authorReliable: true, timestamp: null, text: '[文件] 场刊_终稿_v3.pdf', attachmentMetas: [{ kind: 'file', name: '场刊_终稿_v3.pdf', sizeText: '12MB', hasDownloadUrl: false }] },
      ],
      items: [
        {
          seq: 1,
          kind: 'todo',
          sourceIndices: [1],
          excerpt: '送印场刊',
          uncertainties: ['assignee_ambiguous'],
          draftPayload: { title: '送印场刊', note: '周五前送达', dueAt: null, resolvedAssignees: [{ kind: 'external', id: String(extXiaA._id), name: '小夏' }], targetTodoId: String(existingTodo._id) },
          confirmVersion: 1,
          status: 'pending',
          targetRef: null,
          lastError: null,
        },
        {
          seq: 2,
          kind: 'finance',
          sourceIndices: [2],
          excerpt: '印刷定金 300 元',
          uncertainties: [],
          draftPayload: {
            type: 'expense',
            amount: '300.00',
            note: '印刷定金',
            payerHint: '小夏',
            resolvedPayer: { kind: 'external', id: String(extXiaA._id), name: '小夏' },
            resolvedSplits: [],
          },
          confirmVersion: 1,
          status: 'pending',
          targetRef: null,
          lastError: null,
        },
        {
          seq: 3,
          kind: 'attachment_pending',
          sourceIndices: [3],
          excerpt: '场刊_终稿_v3.pdf',
          uncertainties: ['missing_binary'],
          draftPayload: { filename: '场刊_终稿_v3.pdf', kind: 'file', sizeText: '12MB', purposeHint: '送印终稿' },
          confirmVersion: 1,
          status: 'pending',
          targetRef: null,
          lastError: null,
        },
        {
          seq: 4,
          kind: 'attachment_pending',
          sourceIndices: [3],
          excerpt: '开场伴奏.mp3',
          uncertainties: ['missing_binary'],
          draftPayload: { filename: '开场伴奏.mp3', kind: 'audio', sizeText: '4MB', purposeHint: 'S1 正式伴奏' },
          confirmVersion: 1,
          status: 'pending',
          targetRef: null,
          lastError: null,
        },
      ],
      expiresAt: new Date(Date.now() + 7 * 86400_000),
    });

    return { admin, owner, peer, projA, projB, extXiaA, cat, resDoc, existingTodo, deliv, batch };
  }

  it('隐私隔离与 rejectApiKey：他人/超管非发起人/API 密钥访问统一 403', async () => {
    const { admin, owner, peer, projA, batch } = await seedProjectWithBatch();

    // 同活动主办同事访问他人草稿 → 403
    const peerRes = await request(app)
      .get(`/api/projects/${projA._id}/intake-batches/${batch._id}`)
      .set('Authorization', `Bearer ${peer.token}`);
    expect(peerRes.status).toBe(403);

    // 即使是超管但非发起人 → 403
    const adminRes = await request(app)
      .get(`/api/projects/${projA._id}/intake-batches/${batch._id}`)
      .set('Authorization', `Bearer ${admin.token}`);
    expect(adminRes.status).toBe(403);

    // API 密钥全路由拒绝 → 403
    const rawKey = 'anonk_test_q3_secret_key_value_123456';
    await ApiKey.create({
      name: 'test-key',
      keyHash: createHash('sha256').update(rawKey).digest('hex'),
      prefix: rawKey.slice(0, 12),
      userId: owner.user.id,
      projectId: projA._id,
      scopes: ['project:manage', 'finance:manage', 'materials:manage'],
    });
    const keyRes = await request(app)
      .get(`/api/projects/${projA._id}/intake-batches`)
      .set('Authorization', `Bearer ${rawKey}`);
    expect(keyRes.status).toBe(403);

    // 发起人本人正常读取
    const okRes = await request(app)
      .get(`/api/projects/${projA._id}/intake-batches/${batch._id}`)
      .set('Authorization', `Bearer ${owner.token}`);
    expect(okRes.status).toBe(200);
    expect(okRes.body.batch.batchNo).toBe(8);
    expect(okRes.body.context.resources.some((r: { name: string }) => r.name === '场刊')).toBe(true);
  });

  it('完整回挂链路：300 元付款截图挂原定金账目且重传去重不增账、场刊 PDF 补传追加 v4、待办追加进度、舞台正式件归属', async () => {
    const { owner, projA, resDoc, existingTodo, deliv, batch } = await seedProjectWithBatch();

    // 1. 收到原件前，物料库「场刊」仍仅 3 个版本（绝无空版本）
    expect(await ResourceVersion.countDocuments({ resourceId: resDoc._id })).toBe(3);

    // 2. 第 1 行改为「追加进度到已有待办」并确认
    const p1 = await request(app)
      .patch(`/api/projects/${projA._id}/intake-batches/${batch._id}/items/1`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ mode: 'append_update', targetTodoId: String(existingTodo._id), note: '印厂已排期周五交货' });
    expect(p1.status).toBe(200);
    expect(p1.body.batch.items[0].confirmVersion).toBe(2);

    const c1 = await request(app)
      .post(`/api/projects/${projA._id}/intake-batches/${batch._id}/items/1/confirm`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ expectedConfirmVersion: 2 });
    expect(c1.status).toBe(200);
    expect(c1.body.targetRef.kind).toBe('todo_update');
    const updatedTodo = await Todo.findById(existingTodo._id).lean();
    expect(updatedTodo?.updates).toHaveLength(1);
    expect(updatedTodo?.updates[0].note).toContain('印厂已排期周五交货');

    // 3. 第 2 行确认生成 300 元定金账目，再把付款截图通过第 2 行挂回原定金账目；重传同一截图不新增支出也不重复挂图
    const c2 = await request(app)
      .post(`/api/projects/${projA._id}/intake-batches/${batch._id}/items/2/confirm`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ expectedConfirmVersion: 1 });
    expect(c2.status).toBe(201);
    const txId = c2.body.targetRef.id;
    expect(await Transaction.countDocuments({ projectId: projA._id })).toBe(1);

    const receiptBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
    const att1 = await request(app)
      .post(`/api/projects/${projA._id}/intake-batches/${batch._id}/items/2/attach`)
      .set('Authorization', `Bearer ${owner.token}`)
      .field('destination', 'finance_receipt')
      .field('transactionId', txId)
      .attach('file', receiptBytes, { filename: 'deposit-300.png', contentType: 'image/png' });
    expect(att1.status).toBe(201);
    expect(att1.body.deduplicated).toBe(false);
    expect(att1.body.attachmentCount).toBe(1);

    // 重传同一张截图 → deduplicated: true，不新增支出且凭证仍为 1 张
    const attDup = await request(app)
      .post(`/api/projects/${projA._id}/intake-batches/${batch._id}/items/2/attach`)
      .set('Authorization', `Bearer ${owner.token}`)
      .field('destination', 'finance_receipt')
      .field('transactionId', txId)
      .attach('file', receiptBytes, { filename: 'deposit-300.png', contentType: 'image/png' });
    expect(attDup.status).toBe(200);
    expect(attDup.body.deduplicated).toBe(true);
    expect(await Transaction.countDocuments({ projectId: projA._id })).toBe(1);
    const txAfter = await Transaction.findById(txId).lean();
    expect(txAfter?.attachments).toHaveLength(1);

    // 4. 第 3 行补传场刊 PDF → 追加为「场刊」v4
    const att3 = await request(app)
      .post(`/api/projects/${projA._id}/intake-batches/${batch._id}/items/3/attach`)
      .set('Authorization', `Bearer ${owner.token}`)
      .field('destination', 'material_append')
      .field('resourceId', String(resDoc._id))
      .field('note', '印厂终稿')
      .attach('file', Buffer.from('%PDF-1.4 mock-v4'), { filename: '场刊_终稿_v3.pdf', contentType: 'application/pdf' });
    expect(att3.status).toBe(201);
    expect(att3.body.version).toBe(4);
    expect(await ResourceVersion.countDocuments({ resourceId: resDoc._id })).toBe(4);

    // 5. 第 4 行补传伴奏 → 交给舞台节目正式件候选版 v1
    const att4 = await request(app)
      .post(`/api/projects/${projA._id}/intake-batches/${batch._id}/items/4/attach`)
      .set('Authorization', `Bearer ${owner.token}`)
      .field('destination', 'stage_deliverable')
      .field('deliverableId', String(deliv._id))
      .attach('file', Buffer.from('ID3-mock-mp3-data'), { filename: '开场伴奏.mp3', contentType: 'audio/mpeg' });
    expect(att4.status).toBe(201);
    expect(att4.body.version).toBe(1);
    const delivAfter = await StageDeliverable.findById(deliv._id).lean();
    expect(delivAfter?.versions).toHaveLength(1);
    expect(delivAfter?.status).toBe('uploaded_pending_check');
  });

  it('安全切换活动清空原选人与旧关联；移除财务/物料权限后原按钮一律返回 403 且不降级存公开文件', async () => {
    const { owner, projA, projB, resDoc, batch } = await seedProjectWithBatch();

    // 1. 从活动甲切换到活动乙：已选的「小夏」与旧待办关联全部清空，确认版本递增
    const sw = await request(app)
      .post(`/api/projects/${projA._id}/intake-batches/${batch._id}/switch-project`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ targetProjectId: String(projB._id) });
    expect(sw.status).toBe(200);
    expect(sw.body.projectId).toBe(String(projB._id));
    expect(sw.body.batch.items[0].draftPayload.resolvedAssignees).toEqual([]);
    expect(sw.body.batch.items[0].draftPayload.targetTodoId).toBeUndefined();
    expect(sw.body.batch.items[1].draftPayload.resolvedPayer).toBeNull();
    expect(sw.body.batch.items[1].uncertainties).toContain('payer_ambiguous');
    expect(sw.body.batch.items[1].confirmVersion).toBe(2);

    // 原活动甲链接访问该批次 → 403
    const oldUrlRes = await request(app)
      .get(`/api/projects/${projA._id}/intake-batches/${batch._id}`)
      .set('Authorization', `Bearer ${owner.token}`);
    expect(oldUrlRes.status).toBe(403);

    // 2. 切回活动甲，把发起人降权为「仅待办」（剥夺财务与物料权限）
    await request(app)
      .post(`/api/projects/${projB._id}/intake-batches/${batch._id}/switch-project`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ targetProjectId: String(projA._id) });
    await Membership.updateOne({ projectId: projA._id, userId: owner.user.id }, { $set: { roleName: '仅待办' } });

    // 点原账目确认按钮 → 403，数据库零账目
    const finDeny = await request(app)
      .post(`/api/projects/${projA._id}/intake-batches/${batch._id}/items/2/confirm`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({});
    expect(finDeny.status).toBe(403);
    expect(await Transaction.countDocuments({ projectId: projA._id })).toBe(0);

    // 缺物料权限尝试上传 → 403，不增版本也不降级存普通文件
    const beforeFiles = await File.countDocuments({ projectId: projA._id });
    const matDeny = await request(app)
      .post(`/api/projects/${projA._id}/intake-batches/${batch._id}/items/3/attach`)
      .set('Authorization', `Bearer ${owner.token}`)
      .field('destination', 'material_append')
      .field('resourceId', String(resDoc._id))
      .attach('file', Buffer.from('%PDF-denied'), { filename: 'denied.pdf', contentType: 'application/pdf' });
    expect(matDeny.status).toBe(403);
    expect(await File.countDocuments({ projectId: projA._id })).toBe(beforeFiles);
    expect(await ResourceVersion.countDocuments({ resourceId: resDoc._id })).toBe(3);

    // 3. 成员离项后原直达链接返回 403
    await Membership.deleteOne({ projectId: projA._id, userId: owner.user.id });
    const leftRes = await request(app)
      .get(`/api/projects/${projA._id}/intake-batches/${batch._id}`)
      .set('Authorization', `Bearer ${owner.token}`);
    expect(leftRes.status).toBe(403);
  });
});
