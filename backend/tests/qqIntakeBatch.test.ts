import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../src/app';
import { config } from '../src/config';
import { ExternalMember } from '../src/models/ExternalMember';
import { File } from '../src/models/File';
import { IntakeBatch } from '../src/models/IntakeBatch';
import { InviteCode } from '../src/models/InviteCode';
import { Project } from '../src/models/Project';
import { User } from '../src/models/User';
import { parseForwardPayload } from '../src/services/qqChatExport';
import { cancelCollect } from '../src/services/qqCollectSession';
import { handleQQEvent } from '../src/services/qqEvents';
import { resetIntakeBatchMemory } from '../src/services/qqIntakeBatch';
import { createSuperAdmin, registerUser } from './helpers';

vi.mock('../src/services/qqApi', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../src/services/qqApi')>();
  return {
    ...mod,
    sendC2CMessage: vi.fn().mockResolvedValue(true),
    sendGroupMessage: vi.fn().mockResolvedValue(true),
  };
});

vi.mock('../src/services/ai', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../src/services/ai')>();
  return {
    ...mod,
    extractIntakeBatch: vi.fn(),
  };
});

import { sendC2CMessage, sendGroupMessage } from '../src/services/qqApi';
import { extractIntakeBatch } from '../src/services/ai';

const sendC2CMock = vi.mocked(sendC2CMessage);
const sendGroupMock = vi.mocked(sendGroupMessage);
const extractMock = vi.mocked(extractIntakeBatch);

const FOUR_MSG_FORWARD = {
  id: 'FWD_4',
  message_type: 102,
  content: '[印务群的聊天记录]',
  msg_elements: [
    {
      message_type: 0,
      timestamp: '2026-12-15T10:00:00+08:00',
      author: { username: '阿桔', member_openid: 'M1' },
      content: '周五 18 点前把场刊送印',
    },
    {
      message_type: 0,
      timestamp: '2026-12-15T10:05:00+08:00',
      author: { username: '小夏', member_openid: 'M2' },
      content: '印刷定金 300 元我刚垫付了',
    },
    {
      message_type: 0,
      author: { username: '阿桔', member_openid: 'M1' },
      content: '',
      attachments: [{ content_type: 'application/pdf', filename: '场刊_终稿_v3.pdf', size: 12_500_000 }],
    },
    {
      message_type: 0,
      author: { username: '小夏', member_openid: 'M2' },
      content: '到货后记得核对尾款 700 元，现在还没付',
    },
  ],
};

describe('QQ 合并转发结构化解析与主动整理（Q1）', () => {
  let owner: { token: string; user: { id: string; name: string } };
  let projectAId: string;
  let projectBId: string;
  let extXiaAId: string;
  let extXiaBId: string;
  const OPENID = 'U-Q1-OWNER';

  beforeEach(async () => {
    sendC2CMock.mockClear();
    sendGroupMock.mockClear();
    extractMock.mockReset();
    resetIntakeBatchMemory();
    cancelCollect(OPENID);
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('no net')));

    config.qq.appId = 'qq-q1-appid';
    config.qq.appSecret = 'qq-q1-secret';
    config.publicBaseUrl = 'https://app.example.com';
    config.ai.apiKey = 'test-ai-key';

    owner = await createSuperAdmin();
    await User.findByIdAndUpdate(owner.user.id, { qqOpenId: OPENID });

    const pA = await request(app)
      .post('/api/projects')
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ name: '活动甲', status: 'active' });
    projectAId = pA.body.project.id;

    const pB = await request(app)
      .post('/api/projects')
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ name: '活动乙', status: 'preparing' });
    projectBId = pB.body.project.id;

    // 两场活动各有一位同名「小夏」，验证单活动花名册严格隔离
    const xA = await ExternalMember.create({ projectId: projectAId, name: '小夏', duty: '印务对接', createdBy: owner.user.id });
    const xB = await ExternalMember.create({ projectId: projectBId, name: '小夏', duty: '另一场志愿', createdBy: owner.user.id });
    extXiaAId = String(xA._id);
    extXiaBId = String(xB._id);
  });

  afterAll(() => {
    config.qq.appId = '';
    config.qq.appSecret = '';
    config.publicBaseUrl = '';
    config.ai.apiKey = '';
    vi.unstubAllGlobals();
  });

  it('parseForwardPayload 补充原句序号、timestamp、authorReliable、attachmentMetas 与嵌套截断标记', () => {
    const parsed = parseForwardPayload(FOUR_MSG_FORWARD);
    expect(parsed.truncated).toBe(false);
    expect(parsed.messages).toHaveLength(4);
    expect(parsed.messages[0]).toMatchObject({
      index: 1,
      author: '阿桔',
      authorReliable: true,
    });
    expect(parsed.messages[0].timestamp).toBeTruthy();
    expect(parsed.messages[2].attachmentMetas).toEqual([
      expect.objectContaining({ kind: 'file', name: '场刊_终稿_v3.pdf', hasDownloadUrl: false }),
    ]);

    // 扁平嵌套超 3 层标记 truncated = true
    const deep = {
      message_type: 102,
      content:
        '[群聊的聊天记录]\n=== 消息 1 ===\n[消息内容] [L1]\n[发送者] A\n[消息类型] 合并转发消息\n[关联消息]\n' +
        '--- 第1条 ---\n    [消息内容] [L2]\n    [发送者] A\n    [消息类型] 合并转发消息\n    [关联消息]\n' +
        '    --- 第1条 ---\n        [消息内容] [L3]\n        [发送者] A\n        [消息类型] 合并转发消息\n        [关联消息]\n' +
        '        --- 第1条 ---\n            [消息内容] 最深层\n            [发送者] B\n',
    };
    const deepRes = parseForwardPayload(deep);
    expect(deepRes.truncated).toBe(true);
  });

  it('私聊转发 4 条消息后不回「整理」：仅导出 Markdown，零 IntakeBatch、零 AI 调用', async () => {
    await handleQQEvent('C2C_MESSAGE_CREATE', {
      ...FOUR_MSG_FORWARD,
      id: 'm-fwd-1',
      author: { user_openid: OPENID },
    });
    expect(await File.countDocuments({ uploadedBy: owner.user.id })).toBe(1);
    expect(await IntakeBatch.countDocuments()).toBe(0);
    expect(extractMock).not.toHaveBeenCalled();
    expect(sendC2CMock).toHaveBeenLastCalledWith(
      OPENID,
      expect.stringContaining('回复「整理」'),
      { msgId: 'm-fwd-1' },
    );
  });

  it('收集模式期间发合并转发与「整理」字样照常只并入导出，不触发 AI 或建批', async () => {
    await handleQQEvent('C2C_MESSAGE_CREATE', { id: 'c1', author: { user_openid: OPENID }, content: '开始导出' });
    await handleQQEvent('C2C_MESSAGE_CREATE', { ...FOUR_MSG_FORWARD, id: 'c2', author: { user_openid: OPENID } });
    await handleQQEvent('C2C_MESSAGE_CREATE', { id: 'c3', author: { user_openid: OPENID }, content: '整理' });
    expect(await IntakeBatch.countDocuments()).toBe(0);
    expect(extractMock).not.toHaveBeenCalled();
    await handleQQEvent('C2C_MESSAGE_CREATE', { id: 'c4', author: { user_openid: OPENID }, content: '结束导出' });
    expect(await File.countDocuments({ uploadedBy: owner.user.id })).toBe(1);
    expect(await IntakeBatch.countDocuments()).toBe(0);
    expect(extractMock).not.toHaveBeenCalled();
    expect(sendC2CMock).toHaveBeenLastCalledWith(OPENID, expect.stringContaining('回复「整理」'), { msgId: 'c4' });
  });

  it('未绑定账号与群内（含仅具群舞台授权）均无法触发整理且群内绝不回显原文', async () => {
    await handleQQEvent('C2C_MESSAGE_CREATE', { id: 'u1', author: { user_openid: 'U-UNBOUND' }, content: '整理' });
    expect(sendC2CMock).toHaveBeenLastCalledWith('U-UNBOUND', expect.stringContaining('绑定'), { msgId: 'u1' });
    expect(await IntakeBatch.countDocuments()).toBe(0);

    // 群开启舞台全员报名授权后，未绑定成员在群内 @机器人 说「整理」仅得脱敏隐私提示，绝不落库或调 AI
    await Project.findByIdAndUpdate(projectAId, {
      $push: { qqGroups: { groupOpenId: 'G-STAGE', types: [], allowStageSignup: true } },
    });
    await handleQQEvent('GROUP_AT_MESSAGE_CREATE', {
      id: 'g1',
      group_openid: 'G-STAGE',
      content: '整理',
      author: { member_openid: 'M-ANON', username: '路人群友' },
      mentions: [{ bot: true }],
    });
    expect(sendGroupMock).toHaveBeenLastCalledWith('G-STAGE', expect.stringContaining('私聊'), { msgId: 'g1' });
    expect(await IntakeBatch.countDocuments()).toBe(0);
    expect(extractMock).not.toHaveBeenCalled();
  });

  it('两场活动均有同名「小夏」：选定活动甲后仅从活动甲花名册解析候选人，且帮助指令不中断选号', async () => {
    extractMock.mockResolvedValue([
      {
        kind: 'todo',
        sourceIndices: [1],
        excerpt: '周五 18 点前把场刊送印',
        uncertainties: ['assignee_ambiguous'],
        draftPayload: { title: '送印场刊', note: '', dueAt: '2026-12-18T18:00:00+08:00', nodeAt: null, remindAt: null, assigneeHints: [] },
      },
      {
        kind: 'finance',
        sourceIndices: [2],
        excerpt: '印刷定金 300 元我刚垫付了',
        uncertainties: [],
        draftPayload: { type: 'expense', amount: '300.00', note: '印刷定金', payerHint: '我', splitHints: [] },
      },
      {
        kind: 'attachment_pending',
        sourceIndices: [3],
        excerpt: '场刊_终稿_v3.pdf',
        uncertainties: ['missing_binary'],
        draftPayload: { filename: '场刊_终稿_v3.pdf', kind: 'file', sizeText: '11.9MB', purposeHint: '送印终稿' },
      },
      {
        kind: 'todo',
        sourceIndices: [4],
        excerpt: '到货后记得核对尾款 700 元，现在还没付',
        uncertainties: [],
        draftPayload: { title: '到货后核对尾款 700 元', note: '尚未付款，不记账', dueAt: null, nodeAt: null, remindAt: null, assigneeHints: ['小夏'] },
      },
    ]);

    await handleQQEvent('C2C_MESSAGE_CREATE', { ...FOUR_MSG_FORWARD, id: 's1', author: { user_openid: OPENID } });
    await handleQQEvent('C2C_MESSAGE_CREATE', { id: 's2', author: { user_openid: OPENID }, content: '整理' });
    expect(sendC2CMock).toHaveBeenLastCalledWith(
      OPENID,
      expect.stringContaining('【整理第 1 批 · 请选择活动】'),
      { msgId: 's2' },
    );

    // 选号中途查帮助不清除选号会话
    await handleQQEvent('C2C_MESSAGE_CREATE', { id: 's2-help', author: { user_openid: OPENID }, content: '帮助' });
    expect(sendC2CMock).toHaveBeenLastCalledWith(OPENID, expect.stringContaining('ANON 机器人帮助'), { msgId: 's2-help' });

    // 选第 1 个活动（按中文序「活动甲」排在「活动乙」前）
    await handleQQEvent('C2C_MESSAGE_CREATE', { id: 's3', author: { user_openid: OPENID }, content: '1' });

    expect(extractMock).toHaveBeenCalledTimes(1);
    const [, aiCtx] = extractMock.mock.calls[0];
    expect(aiCtx.projectName).toBe('活动甲');
    expect(aiCtx.memberNames).toContain('小夏');

    const batch = await IntakeBatch.findOne({ ownerUserId: owner.user.id, batchNo: 1 }).lean();
    expect(batch).toBeTruthy();
    expect(String(batch!.projectId)).toBe(projectAId);
    expect(batch!.status).toBe('ready');
    expect(batch!.items).toHaveLength(4);

    // 第 2 项财务：「我刚垫付了」由可靠原句作者「小夏」精准绑定到活动甲的 extXiaAId，绝不串到 extXiaBId
    const finItem = batch!.items[1];
    expect(finItem.kind).toBe('finance');
    expect((finItem.draftPayload as { resolvedPayer: { kind: string; id: string; name: string } }).resolvedPayer).toEqual({
      kind: 'external',
      id: extXiaAId,
      name: '小夏',
    });
    expect(JSON.stringify(batch!.items)).not.toContain(extXiaBId);

    // 第 4 项待办：负责人「小夏」同样严格指向活动甲
    const todo4 = batch!.items[3];
    expect((todo4.draftPayload as { resolvedAssignees: { id: string }[] }).resolvedAssignees[0].id).toBe(extXiaAId);

    // 回执含首行上下文与短清单
    expect(sendC2CMock).toHaveBeenLastCalledWith(
      OPENID,
      expect.stringContaining('【整理第 1 批 · 活动甲】共 4 项待核对'),
      { msgId: 's3' },
    );

    // 重复转发同段聊天 → 提示已整理过且不重复建批；回复「仍新建」才新建第 2 批
    await handleQQEvent('C2C_MESSAGE_CREATE', { ...FOUR_MSG_FORWARD, id: 'd1', author: { user_openid: OPENID } });
    await handleQQEvent('C2C_MESSAGE_CREATE', { id: 'd2', author: { user_openid: OPENID }, content: '整理' });
    await handleQQEvent('C2C_MESSAGE_CREATE', { id: 'd3', author: { user_openid: OPENID }, content: '1' });
    expect(sendC2CMock).toHaveBeenLastCalledWith(OPENID, expect.stringContaining('此前已整理过'), { msgId: 'd3' });
    expect(await IntakeBatch.countDocuments({ ownerUserId: owner.user.id, status: 'ready' })).toBe(1);

    await handleQQEvent('C2C_MESSAGE_CREATE', { id: 'd4', author: { user_openid: OPENID }, content: '仍新建' });
    expect(await IntakeBatch.countDocuments({ ownerUserId: owner.user.id, status: 'ready' })).toBe(2);
  });

  it('单活动直达 + AI 未配置或失败优雅降级，原导出文件完好可下载', async () => {
    // 使用只加入活动甲的普通成员，验证单进行中活动无需选号直达
    const creator = (await User.findOne())!._id;
    await InviteCode.create({ code: 'Q1S1', createdBy: creator });
    const staff = await registerUser('Q1S1', 'q1staff@example.com', '单活动成员');
    await User.findByIdAndUpdate(staff.user.id, { qqOpenId: 'U-SINGLE' });
    const inv = await request(app)
      .post(`/api/projects/${projectAId}/invites`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ roleName: '一般staff' });
    await request(app)
      .post(`/api/invites/${inv.body.token}/accept`)
      .set('Authorization', `Bearer ${staff.token}`);

    extractMock.mockResolvedValue(null); // 模拟 AI 失败/超时

    await handleQQEvent('C2C_MESSAGE_CREATE', { ...FOUR_MSG_FORWARD, id: 'f1', author: { user_openid: 'U-SINGLE' } });
    await handleQQEvent('C2C_MESSAGE_CREATE', { id: 'f2', author: { user_openid: 'U-SINGLE' }, content: '整理' });

    expect(sendC2CMock).toHaveBeenLastCalledWith(
      'U-SINGLE',
      expect.stringContaining('AI 提取暂时不可用'),
      { msgId: 'f2' },
    );
    const batch = await IntakeBatch.findOne({ ownerUserId: staff.user.id }).lean();
    expect(batch).toBeTruthy();
    expect(batch!.status).toBe('ready');
    expect(batch!.items).toEqual([]);
    // 原导出文件仍可正常鉴权下载
    const dl = await request(app)
      .get(`/api/files/${batch!.sourceExportFileId}`)
      .set('Authorization', `Bearer ${staff.token}`);
    expect(dl.status).toBe(200);
    expect(dl.text).toContain('场刊送印');
  });
});
