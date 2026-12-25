import crypto from 'crypto';
import fs from 'fs/promises';
import sharp from 'sharp';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { app } from '../src/app';
import { ApiKey } from '../src/models/ApiKey';
import { File } from '../src/models/File';
import { Project } from '../src/models/Project';
import { Resource } from '../src/models/Resource';
import { ResourceVersion } from '../src/models/ResourceVersion';
import { createInviteCode, createSuperAdmin, registerUser } from './helpers';

let adminToken: string;
let adminId: string;
let projectId: string;
let base: string;
let typePoster: string;
let typeSocial: string;

async function makePng(width: number, height: number, r: number, g: number, b: number): Promise<Buffer> {
  return sharp({
    create: {
      width,
      height,
      channels: 4,
      background: { r, g, b, alpha: 1 },
    },
  })
    .png()
    .toBuffer();
}

async function stageUpload(
  token: string,
  filename: string,
  content: Buffer,
  mime = 'image/png',
): Promise<string> {
  const start = await request(app)
    .post(`${base}/uploads`)
    .auth(token, { type: 'bearer' })
    .send({ filename, size: content.length, mime });
  expect(start.status).toBe(201);
  const uploadId = start.body.uploadId as string;
  const put = await request(app)
    .put(`${base}/uploads/${uploadId}`)
    .auth(token, { type: 'bearer' })
    .field('offset', '0')
    .attach('file', content, filename);
  expect(put.status).toBe(200);
  return uploadId;
}

beforeEach(async () => {
  const owner = await createSuperAdmin();
  adminToken = owner.token;
  adminId = owner.user.id;
  const proj = await request(app)
    .post('/api/projects')
    .auth(adminToken, { type: 'bearer' })
    .send({ name: 'M1 批量物料测试活动' });
  projectId = proj.body.project.id;
  base = `/api/projects/${projectId}/materials`;

  const t1 = await request(app).post(`${base}/types`).auth(adminToken, { type: 'bearer' }).send({ name: '海报' });
  const t2 = await request(app).post(`${base}/types`).auth(adminToken, { type: 'bearer' }).send({ name: '社媒宣发' });
  typePoster = t1.body.type.id;
  typeSocial = t2.body.type.id;
});

afterEach(async () => {
  for (const file of await File.find()) await fs.unlink(file.path).catch(() => {});
});

describe('M1 统一批量上传与智能匹配预览', () => {
  it('32 文件整批验收：14 追加 + 15 新建 + 2 重名待定 + 1 内容重复 → 首次落库 29 项，失败行重试累计仍恰好 29 项', async () => {
    // 1. 预置 14 个待更新资料（含 1 个带 externalSourceKey 测试改名回溯）
    const existingIds: string[] = [];
    for (let i = 1; i <= 14; i++) {
      const buf = await makePng(64, 64, i * 15, 40, 80);
      const res = await request(app)
        .post(base)
        .auth(adminToken, { type: 'bearer' })
        .field('typeId', typePoster)
        .field('name', `活动海报_${String(i).padStart(2, '0')}`)
        .field('specGroup', '主视觉宣传图')
        .field('specTag', i <= 7 ? '小红书 3:4' : '微博 16:9')
        .field('externalSourceKey', i === 1 ? 'figma://node/poster-01' : '')
        .attach('file', buf, `活动海报_${String(i).padStart(2, '0')}.png`);
      expect(res.status).toBe(201);
      existingIds.push(res.body.resource.id);
    }

    // 2. 预置 2 组跨分类同名资料（各在 海报 & 社媒宣发 下各 1 条），用于触发 ambiguous
    for (const dupName of ['主视觉KV', '场地导视图']) {
      for (const tid of [typePoster, typeSocial]) {
        const buf = await makePng(40, 40, 10, 20, tid === typePoster ? 30 : 200);
        const res = await request(app)
          .post(base)
          .auth(adminToken, { type: 'bearer' })
          .field('typeId', tid)
          .field('name', dupName)
          .attach('file', buf, `${dupName}.png`);
        expect(res.status).toBe(201);
      }
    }

    // 3. 预置 1 个内容重复对照基准文件
    const dupBuf = await makePng(50, 50, 222, 111, 55);
    const dupRes = await request(app)
      .post(base)
      .auth(adminToken, { type: 'bearer' })
      .field('typeId', typeSocial)
      .field('name', '完全不变的底图')
      .attach('file', dupBuf, '完全不变的底图.png');
    expect(dupRes.status).toBe(201);

    // 4. 一次性分片暂存 32 个文件（验证突破原 3 个限制且最多支持 50 个）
    const filesInput: Array<Record<string, unknown>> = [];

    // 14 个追加：第 1 个改名但靠 externalSourceKey 匹配，其余 13 个带 _v2_终稿 归一化匹配
    for (let i = 1; i <= 14; i++) {
      const buf = await makePng(64, 64, i * 15, 200, 120);
      const fname = i === 1 ? '完全改了新名字的封面.png' : `活动海报_${String(i).padStart(2, '0')}_v2_终稿.png`;
      const uploadId = await stageUpload(adminToken, fname, buf);
      filesInput.push({
        uploadId,
        externalSourceKey: i === 1 ? 'figma://node/poster-01' : undefined,
        specGroup: '主视觉宣传图',
        specTag: i <= 7 ? '小红书 3:4' : '微博 16:9',
      });
    }

    // 15 个新建
    for (let i = 1; i <= 15; i++) {
      const buf = await makePng(80, 60, 100, i * 12, 240);
      const uploadId = await stageUpload(adminToken, `全新物料_${String(i).padStart(2, '0')}.png`, buf);
      filesInput.push({
        uploadId,
        specGroup: '新批次宣传组',
        specTag: `B站封面_${i}`,
      });
    }

    // 2 个跨分类同名 → 必须标为 ambiguous，绝不自动覆盖
    for (const dupName of ['主视觉KV', '场地导视图']) {
      const buf = await makePng(40, 40, 180, 180, 180);
      const uploadId = await stageUpload(adminToken, `${dupName}_修改版.png`, buf);
      filesInput.push({ uploadId });
    }

    // 1 个内容重复（不同文件名但 sha256 与「完全不变的底图」完全一致）
    const dupUploadId = await stageUpload(adminToken, '重复拷贝副本.png', dupBuf);
    filesInput.push({ uploadId: dupUploadId });

    expect(filesInput).toHaveLength(32);

    // 5. 预览
    const prev = await request(app)
      .post(`${base}/batches/preview`)
      .auth(adminToken, { type: 'bearer' })
      .send({
        defaultTypeId: typePoster,
        defaultNote: '二轮视觉定稿',
        files: filesInput,
      });
    expect(prev.status).toBe(201);
    const batch = prev.body.batch;
    expect(batch.items).toHaveLength(32);
    expect(batch.summary).toMatchObject({
      append_version: 14,
      create: 15,
      ambiguous: 2,
      skip_duplicate: 1,
    });

    // 验证暂存位图缩略预览可读
    const previewImg = await request(app)
      .get(`${base}/batches/${batch.id}/rows/${batch.items[0].rowId}/preview`)
      .auth(adminToken, { type: 'bearer' });
    expect(previewImg.status).toBe(200);
    expect(previewImg.headers['content-type']).toContain('image/webp');

    // 6. 故意让第 15 条（第一条新建）在首次提交时带无效分类 ID 模拟失败，其余 28 条无争议项先提交
    const createRows = batch.items.filter((it: { classification: string }) => it.classification === 'create');
    const failedRow = createRows[0];

    const commit1 = await request(app)
      .post(`${base}/batches/${batch.id}/commit`)
      .auth(adminToken, { type: 'bearer' })
      .send({
        clientOpId: 'op-commit-1',
        onlyUnambiguous: true,
        rows: [
          {
            rowId: failedRow.rowId,
            action: 'create',
            typeId: '000000000000000000000000', // 制造单行失败
          },
        ],
      });
    expect(commit1.status).toBe(200);
    expect(commit1.body.deduplicated).toBe(false);
    expect(commit1.body.batch.summary).toMatchObject({
      committed: 28,
      skipped: 1,
      failed: 1,
    });
    // 重名 2 项仍在 pending，不自动落库
    const pendingAmbiguous = commit1.body.batch.items.filter(
      (it: { classification: string; status: string }) => it.classification === 'ambiguous' && it.status === 'pending',
    );
    expect(pendingAmbiguous).toHaveLength(2);
    // 重复项目标版本未增加（仍为 1）
    const dupVersions = await ResourceVersion.find({ resourceId: dupRes.body.resource.id });
    expect(dupVersions).toHaveLength(1);

    // 同 clientOpId 重放幂等
    const replay = await request(app)
      .post(`${base}/batches/${batch.id}/commit`)
      .auth(adminToken, { type: 'bearer' })
      .send({ clientOpId: 'op-commit-1', onlyUnambiguous: true });
    expect(replay.status).toBe(200);
    expect(replay.body.deduplicated).toBe(true);

    // 7. 单独重试失败行（修正为有效分类 typePoster），累计应恰好 29 项（15 新建 + 14 追加）
    const retry = await request(app)
      .post(`${base}/batches/${batch.id}/retry`)
      .auth(adminToken, { type: 'bearer' })
      .send({
        clientOpId: 'op-retry-1',
        rows: [
          {
            rowId: failedRow.rowId,
            action: 'create',
            typeId: typePoster,
          },
        ],
      });
    expect(retry.status).toBe(200);
    expect(retry.body.batch.summary).toMatchObject({
      committed: 29,
      skipped: 1,
      failed: 0,
    });

    // 验证 14 个已有资料都刚好升至 v2
    for (const rid of existingIds) {
      const vers = await ResourceVersion.find({ resourceId: rid }).sort({ version: -1 });
      expect(vers).toHaveLength(2);
      expect(vers[0].version).toBe(2);
      expect(vers[0].source).toBe('web_batch');
      expect(vers[0].note).toBe('二轮视觉定稿');
      expect(vers[0].sha256).toHaveLength(64);
      expect(vers[0].width).toBe(64);
      expect(vers[0].height).toBe(64);
    }

    // 取消剩余未确认的 2 条重名待定项并清理暂存
    const del = await request(app)
      .delete(`${base}/batches/${batch.id}`)
      .auth(adminToken, { type: 'bearer' });
    expect(del.status).toBe(200);
    expect(del.body.batch.status).toBe('cancelled');
  });

  it('可见性隔离：低权限用户上传与不可见保密资料同名同内容的稿件，仅提示新建且零泄露', async () => {
    // 1. 管理员建保密分类（仅管理员可见）并上传保密图
    const secretType = await request(app)
      .post(`${base}/types`)
      .auth(adminToken, { type: 'bearer' })
      .send({ name: '财务机密', visibility: { userIds: [adminId], roleNames: [] } });
    expect(secretType.status).toBe(201);

    const secretBuf = await makePng(96, 96, 250, 10, 10);
    const secretRes = await request(app)
      .post(base)
      .auth(adminToken, { type: 'bearer' })
      .field('typeId', secretType.body.type.id)
      .field('name', '核心赞助报价单')
      .attach('file', secretBuf, '核心赞助报价单.png');
    expect(secretRes.status).toBe(201);

    // 2. 创建普通美工账号（有 materials:manage，但对「财务机密」不可见）
    const project = (await Project.findById(projectId))!;
    const artistRole = project.roles.find((r) => r.name === '美工')!;
    if (!artistRole.permissions.includes('materials:manage')) {
      artistRole.permissions.push('materials:manage');
      await project.save();
    }
    const inviteCode = await createInviteCode(adminToken, 'BATCH-ART-1');
    const artist = await registerUser(inviteCode, 'batch-artist@example.com', '小美');
    const projInvite = await request(app)
      .post(`/api/projects/${projectId}/invites`)
      .auth(adminToken, { type: 'bearer' })
      .send({ roleName: '美工' });
    await request(app)
      .post(`/api/invites/${projInvite.body.token}/accept`)
      .auth(artist.token, { type: 'bearer' });

    // 3. 美工上传同名且完全同 sha256 的文件
    const uploadId = await stageUpload(artist.token, '核心赞助报价单.png', secretBuf);
    const prev = await request(app)
      .post(`${base}/batches/preview`)
      .auth(artist.token, { type: 'bearer' })
      .send({
        defaultTypeId: typePoster,
        files: [{ uploadId }],
      });
    expect(prev.status).toBe(201);
    const row = prev.body.batch.items[0];
    expect(row.classification).toBe('create');
    expect(row.candidates).toEqual([]);
    expect(row.matchedResourceId).toBeNull();
    expect(row.duplicateOfResourceId).toBeNull();
    expect(JSON.stringify(prev.body)).not.toContain(secretRes.body.resource.id);
  });

  it('并发版本冲突：他人抢先追加版本时，仅冲突行退回 version_conflict，其余行正常落库，核对后可单独重试', async () => {
    const bufA1 = await makePng(32, 32, 10, 20, 30);
    const bufB1 = await makePng(32, 32, 40, 50, 60);
    const resA = await request(app)
      .post(base)
      .auth(adminToken, { type: 'bearer' })
      .field('typeId', typePoster)
      .field('name', '并发海报A')
      .attach('file', bufA1, '并发海报A.png');
    const resB = await request(app)
      .post(base)
      .auth(adminToken, { type: 'bearer' })
      .field('typeId', typePoster)
      .field('name', '并发海报B')
      .attach('file', bufB1, '并发海报B.png');

    // 批量预览两张新稿（预期都是 v1）
    const upA = await stageUpload(adminToken, '并发海报A_v2.png', await makePng(32, 32, 110, 120, 130));
    const upB = await stageUpload(adminToken, '并发海报B_v2.png', await makePng(32, 32, 140, 150, 160));
    const prev = await request(app)
      .post(`${base}/batches/preview`)
      .auth(adminToken, { type: 'bearer' })
      .send({ defaultTypeId: typePoster, files: [{ uploadId: upA }, { uploadId: upB }] });
    expect(prev.status).toBe(201);
    const batch = prev.body.batch;
    const rowA = batch.items.find((it: { filename: string }) => it.filename.includes('海报A'));
    const rowB = batch.items.find((it: { filename: string }) => it.filename.includes('海报B'));
    expect(rowA.expectedCurrentVersion).toBe(1);
    expect(rowB.expectedCurrentVersion).toBe(1);

    // 模拟他人抢先给 海报A 传了 v2
    const race = await request(app)
      .post(`${base}/${resA.body.resource.id}/versions`)
      .auth(adminToken, { type: 'bearer' })
      .field('note', '他人抢先提交')
      .attach('file', await makePng(32, 32, 200, 10, 200), 'race.png');
    expect(race.status).toBe(201);
    expect(race.body.version.version).toBe(2);

    // 提交批处理：海报B 正常升至 v2，仅 海报A 退回 version_conflict 并提示最新 v2
    const commit = await request(app)
      .post(`${base}/batches/${batch.id}/commit`)
      .auth(adminToken, { type: 'bearer' })
      .send({ clientOpId: 'op-race-1' });
    expect(commit.status).toBe(200);
    expect(commit.body.batch.status).toBe('partial');
    const resRowA = commit.body.results.find((r: { rowId: string }) => r.rowId === rowA.rowId);
    const resRowB = commit.body.results.find((r: { rowId: string }) => r.rowId === rowB.rowId);
    expect(resRowB).toMatchObject({ status: 'committed', version: 2 });
    expect(resRowA).toMatchObject({ status: 'version_conflict', latestVersion: 2 });

    // 用户确认最新 v2 后重试 海报A → 正常升至 v3（暂存文件未被丢失）
    const retry = await request(app)
      .post(`${base}/batches/${batch.id}/retry`)
      .auth(adminToken, { type: 'bearer' })
      .send({
        clientOpId: 'op-race-retry',
        rows: [
          {
            rowId: rowA.rowId,
            action: 'append_version',
            resourceId: resA.body.resource.id,
            expectedCurrentVersion: 2,
            note: '合并他人修改后的终版',
          },
        ],
      });
    expect(retry.status).toBe(200);
    expect(retry.body.batch.status).toBe('committed');
    const finalRowA = retry.body.results.find((r: { rowId: string }) => r.rowId === rowA.rowId);
    expect(finalRowA).toMatchObject({ status: 'committed', version: 3 });

    const versionsA = await ResourceVersion.find({ resourceId: resA.body.resource.id }).sort({ version: -1 });
    expect(versionsA).toHaveLength(3);
    expect(versionsA[0].note).toBe('合并他人修改后的终版');
  });

  it('API 密钥（anonk_）：符合 materials:manage 作用域交集可预览与提交并返回结构化结果，无作用域返 403', async () => {
    // 1. 创建有 materials:manage 作用域的密钥
    const apiKeyOk = `anonk_m1_ok_${crypto.randomBytes(16).toString('hex')}`;
    await ApiKey.create({
      userId: adminId,
      projectId,
      name: 'MCP 同步脚本',
      keyHash: crypto.createHash('sha256').update(apiKeyOk).digest('hex'),
      keyPrefix: apiKeyOk.slice(0, 14),
      scopes: ['materials:manage'],
    });

    // 2. 创建仅有 todos:read 作用域的密钥
    const apiKeyNo = `anonk_m1_no_${crypto.randomBytes(16).toString('hex')}`;
    await ApiKey.create({
      userId: adminId,
      projectId,
      name: '只读待办脚本',
      keyHash: crypto.createHash('sha256').update(apiKeyNo).digest('hex'),
      keyPrefix: apiKeyNo.slice(0, 14),
      scopes: ['todos:read'],
    });

    // 无权限密钥被 403 拒绝
    const forbidden = await request(app)
      .post(`${base}/batches/preview`)
      .auth(apiKeyNo, { type: 'bearer' })
      .send({ files: [] });
    expect(forbidden.status).toBe(403);

    // 有权限密钥上传并提交新建（带 specGroup / specTag / externalSourceKey）
    const up1 = await stageUpload(apiKeyOk, 'kv_xiaohongshu.png', await makePng(120, 160, 12, 34, 56));
    const prev1 = await request(app)
      .post(`${base}/batches/preview`)
      .auth(apiKeyOk, { type: 'bearer' })
      .send({
        defaultTypeId: typeSocial,
        files: [
          {
            uploadId: up1,
            specGroup: '宣发主KV',
            specTag: '小红书 3:4',
            externalSourceKey: 'assets/kv/xhs-3x4.png',
          },
        ],
      });
    expect(prev1.status).toBe(201);
    expect(prev1.body.batch.source).toBe('api_key');

    const commit1 = await request(app)
      .post(`${base}/batches/${prev1.body.batch.id}/commit`)
      .auth(apiKeyOk, { type: 'bearer' })
      .send({ clientOpId: 'mcp-op-1', defaultNote: '脚本首次同步' });
    expect(commit1.status).toBe(200);
    const r1 = commit1.body.results[0];
    expect(r1).toMatchObject({
      status: 'committed',
      version: 1,
    });
    expect(typeof r1.resourceId).toBe('string');
    expect(typeof r1.versionId).toBe('string');
    expect(r1.sha256).toHaveLength(64);

    // 验证 Resource 与 ResourceVersion 落库字段
    const savedRes = await Resource.findById(r1.resourceId);
    expect(savedRes?.specGroup).toBe('宣发主KV');
    expect(savedRes?.specTag).toBe('小红书 3:4');
    expect(savedRes?.externalSourceKey).toBe('assets/kv/xhs-3x4.png');
    const savedVer = await ResourceVersion.findById(r1.versionId);
    expect(savedVer?.source).toBe('api_key');

    // 脚本第二次改名后显式传 resourceId 精准追加版本
    const up2 = await stageUpload(apiKeyOk, 'completely_renamed_final.png', await makePng(120, 160, 99, 88, 77));
    const prev2 = await request(app)
      .post(`${base}/batches/preview`)
      .auth(apiKeyOk, { type: 'bearer' })
      .send({
        files: [{ uploadId: up2, resourceId: r1.resourceId }],
      });
    expect(prev2.status).toBe(201);
    expect(prev2.body.batch.items[0].classification).toBe('append_version');
    expect(prev2.body.batch.items[0].matchedResourceId).toBe(r1.resourceId);
    expect(prev2.body.batch.items[0].expectedCurrentVersion).toBe(1);
  });
});
