import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ExternalMember } from '../src/models/ExternalMember';
import { IntakeBatch } from '../src/models/IntakeBatch';
import { Membership } from '../src/models/Membership';
import { Project } from '../src/models/Project';
import { ResourceVersion } from '../src/models/ResourceVersion';
import { Todo } from '../src/models/Todo';
import { Transaction } from '../src/models/Transaction';
import { User } from '../src/models/User';
import { config } from '../src/config';
import { createSuperAdmin } from './helpers';

vi.mock('../src/services/qqApi', () => ({
  sendC2CMessage: vi.fn().mockResolvedValue(true),
  sendGroupMessage: vi.fn().mockResolvedValue(true),
}));

vi.mock('../src/services/ai', async (orig) => {
  const actual = await orig<typeof import('../src/services/ai')>();
  return {
    ...actual,
    aiConfigured: vi.fn().mockReturnValue(true),
    extractIntakeBatch: vi.fn(),
  };
});

import { sendC2CMessage } from '../src/services/qqApi';
import { aiConfigured, extractIntakeBatch } from '../src/services/ai';
import { handleQQEvent } from '../src/services/qqEvents';
import { getPendingAttachmentBind, resetIntakeBatchMemory } from '../src/services/qqIntakeBatch';
import { PRESET_ROLES } from '../src/services/permissions';

const mockC2C = vi.mocked(sendC2CMessage);
const mockExtract = vi.mocked(extractIntakeBatch);
const mockAiConfigured = vi.mocked(aiConfigured);

function makeC2cForwardPayload(openid: string, id: string, lines: string[]) {
  return {
    id,
    author: { user_openid: openid },
    message_type: 102,
    content: '[印务群的聊天记录]',
    msg_elements: lines.map((line, idx) => {
      const [author, text] = line.split('::');
      return {
        message_type: 0,
        timestamp: idx === 0 ? '2026-12-15T10:00:00+08:00' : '2026-12-15T10:05:00+08:00',
        author: { username: author, member_openid: `M-${idx}` },
        content: text,
      };
    }),
  };
}

describe('Q2：私聊按编号确认、账目单独核对与幂等防重', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetIntakeBatchMemory();
    config.publicBaseUrl = 'https://app.example.com';
    mockAiConfigured.mockReturnValue(true);
  });

  it('印务群 4 条完整链路：确认 1、2 拦截账目、确认全部不偷入账、3 次重投确认记账仅入 1 笔、重复转发防重', async () => {
    const owner = await createSuperAdmin('q2-owner@example.com');
    await User.findByIdAndUpdate(owner.user.id, { name: '转发人阿明', qqOpenId: 'c2c-q2-main' });

    const proj = await Project.create({
      name: '活动甲',
      createdBy: owner.user.id,
      status: 'active',
      timezone: 'Asia/Shanghai',
      roles: PRESET_ROLES.map((r) => ({ ...r, isPreset: true })),
    });
    await Membership.create({ projectId: proj._id, userId: owner.user.id, roleName: '主办' });
    const xiaoxia = await ExternalMember.create({
      projectId: proj._id,
      name: '小夏',
      createdBy: owner.user.id,
    });

    // 故意让 AI 把第 4 项“到货后核对尾款 700 元（尚未付款）”误标成 finance，验证语义闸门自动降级为 todo
    mockExtract.mockResolvedValue([
      {
        kind: 'todo',
        sourceIndices: [1],
        excerpt: '送印场刊，周五 18 点前',
        uncertainties: ['assignee_ambiguous'],
        draftPayload: {
          title: '送印场刊',
          note: '周五大限前送达印厂',
          dueAt: '2026-12-18T18:00:00+08:00',
          nodeAt: null,
          remindAt: null,
          assigneeHints: [],
        },
      },
      {
        kind: 'finance',
        sourceIndices: [2],
        excerpt: '我刚垫付了印刷定金 300 元',
        uncertainties: [],
        draftPayload: {
          type: 'expense',
          amount: '300.00',
          note: '印刷定金',
          payerHint: '我',
          splitHints: [],
        },
      },
      {
        kind: 'attachment_pending',
        sourceIndices: [3],
        excerpt: '场刊_终稿_v3.pdf',
        uncertainties: ['missing_binary'],
        draftPayload: {
          filename: '场刊_终稿_v3.pdf',
          kind: 'file',
          sizeText: '12MB',
          purposeHint: '送印终稿',
        },
      },
      {
        kind: 'finance',
        sourceIndices: [4],
        excerpt: '到货后核对尾款 700.00 元，尚未付款',
        uncertainties: [],
        draftPayload: {
          type: 'expense',
          amount: '700.00',
          note: '到货后核对尾款',
          payerHint: '小夏',
          splitHints: [],
        },
      },
    ]);

    const fwd = makeC2cForwardPayload('c2c-q2-main', 'm-fwd-1', [
      '策划::送印场刊，周五 18 点前',
      '小夏::我刚垫付了印刷定金 300 元',
      '小夏::文件 场刊_终稿_v3.pdf',
      '小夏::到货后核对尾款 700.00 元，尚未付款',
    ]);

    await handleQQEvent('C2C_MESSAGE_CREATE', fwd);
    await handleQQEvent('C2C_MESSAGE_CREATE', { id: 'm-org', author: { user_openid: 'c2c-q2-main' }, content: '整理' });

    const summaryReply = mockC2C.mock.calls.at(-1)?.[1] ?? '';
    expect(summaryReply).toContain('【整理第 1 批 · 活动甲】共 4 项待核对');
    expect(summaryReply).toContain('小夏垫付');
    expect(summaryReply).toContain('公款池');
    expect(summaryReply).toContain('到货后核对尾款');
    // 第 4 项已被语义闸门降级为待办而非支出草稿
    const batchDoc = await IntakeBatch.findOne({ ownerUserId: owner.user.id }).lean();
    expect(batchDoc?.items[3].kind).toBe('todo');
    expect(batchDoc?.items[1].kind).toBe('finance');

    // 1. 「确认 1、2」：仅创建待办 #1，明确拦截账目 #2，数据库零账目
    await handleQQEvent('C2C_MESSAGE_CREATE', { id: 'm-c12', author: { user_openid: 'c2c-q2-main' }, content: '确认 1、2' });
    const c12Reply = mockC2C.mock.calls.at(-1)?.[1] ?? '';
    expect(c12Reply).toContain('送印场刊');
    expect(c12Reply).toContain('2026年12月18日 18:00');
    expect(c12Reply).toContain('第 2 项为账目');
    expect(c12Reply).toContain('记账 2');
    expect(await Todo.countDocuments({ projectId: proj._id })).toBe(1);
    expect(await Transaction.countDocuments({ projectId: proj._id })).toBe(0);

    // 2. 「确认全部」：创建剩余待办 #4，依然严格拦截账目 #2，提示补件 #3
    await handleQQEvent('C2C_MESSAGE_CREATE', { id: 'm-call', author: { user_openid: 'c2c-q2-main' }, content: '确认全部' });
    const callReply = mockC2C.mock.calls.at(-1)?.[1] ?? '';
    expect(callReply).toContain('到货后核对尾款');
    expect(callReply).toContain('第 2 项为账目');
    expect(callReply).toContain('补件 3');
    expect(await Todo.countDocuments({ projectId: proj._id })).toBe(2);
    expect(await Transaction.countDocuments({ projectId: proj._id })).toBe(0);

    // 3. 未先预览「记账 2」直接发「确认记账 2」应拦截
    await handleQQEvent('C2C_MESSAGE_CREATE', { id: 'm-cf0', author: { user_openid: 'c2c-q2-main' }, content: '确认记账 2' });
    expect(mockC2C.mock.calls.at(-1)?.[1]).toContain('请先回复「记账 2」');
    expect(await Transaction.countDocuments({ projectId: proj._id })).toBe(0);

    // 4. 「记账 2」：仅返回详细核对卡，标注原发言人小夏而非转发人阿明，仍零落账
    await handleQQEvent('C2C_MESSAGE_CREATE', { id: 'm-f2', author: { user_openid: 'c2c-q2-main' }, content: '记账 2' });
    const f2Reply = mockC2C.mock.calls.at(-1)?.[1] ?? '';
    expect(f2Reply).toContain('活动：活动甲');
    expect(f2Reply).toContain('300.00 元');
    expect(f2Reply).toContain('小夏');
    expect(f2Reply).toContain('非转发人「转发人阿明」');
    expect(f2Reply).toContain('公款池');
    expect(f2Reply).toContain('v1');
    expect(await Transaction.countDocuments({ projectId: proj._id })).toBe(0);

    // 5. 并发重投 3 次「确认记账 2」：数据库仅新增 1 笔 300.00 元公款池支出，付款人为外部成员小夏
    await Promise.all([
      handleQQEvent('C2C_MESSAGE_CREATE', { id: 'm-cf-a', author: { user_openid: 'c2c-q2-main' }, content: '确认记账 2' }),
      handleQQEvent('C2C_MESSAGE_CREATE', { id: 'm-cf-b', author: { user_openid: 'c2c-q2-main' }, content: '确认记账 2' }),
      handleQQEvent('C2C_MESSAGE_CREATE', { id: 'm-cf-c', author: { user_openid: 'c2c-q2-main' }, content: '确认记账 2' }),
    ]);

    const txs = await Transaction.find({ projectId: proj._id }).lean();
    expect(txs).toHaveLength(1);
    expect(txs[0].type).toBe('expense');
    expect(txs[0].amountCents).toBe(30000);
    expect(txs[0].payerUserId).toBeNull();
    expect(String(txs[0].payerExternalMemberId)).toBe(String(xiaoxia._id));
    expect(txs[0].allocation?.mode).toBe('pool');

    // 最终核对：恰有 2 条待办、1 笔 300 元公款池支出、700 元未入账、0 个空物料版本
    expect(await Todo.countDocuments({ projectId: proj._id })).toBe(2);
    expect(await ResourceVersion.countDocuments()).toBe(0);

    // 6. 重复转发相同 4 条消息再「整理」：命中 sourceDigest 提示已整理过且列出历史生成统计
    await handleQQEvent('C2C_MESSAGE_CREATE', { ...fwd, id: 'm-fwd-dup' });
    await handleQQEvent('C2C_MESSAGE_CREATE', { id: 'm-org-dup', author: { user_openid: 'c2c-q2-main' }, content: '整理' });
    const dupReply = mockC2C.mock.calls.at(-1)?.[1] ?? '';
    expect(dupReply).toContain('此前已整理过（第 1 批');
    expect(dupReply).toContain('2 条待办');
    expect(dupReply).toContain('1 笔账目');
    expect(await IntakeBatch.countDocuments({ ownerUserId: owner.user.id })).toBe(1);
  });

  it('疑似重复账目预警与 confirmVersion 变更自动作废旧确认码', async () => {
    const owner = await createSuperAdmin('q2-ver@example.com');
    await User.findByIdAndUpdate(owner.user.id, { name: '阿明', qqOpenId: 'c2c-q2-ver' });
    const proj = await Project.create({
      name: '核对活动',
      createdBy: owner.user.id,
      status: 'active',
      roles: PRESET_ROLES.map((r) => ({ ...r, isPreset: true })),
    });
    await Membership.create({ projectId: proj._id, userId: owner.user.id, roleName: '主办' });

    // 预置近 7 天同金额支出，触发疑似重复提示
    await Transaction.create({
      projectId: proj._id,
      type: 'expense',
      amountCents: 30000,
      note: '上次印刷定金',
      createdBy: owner.user.id,
      payerUserId: owner.user.id,
      allocation: { mode: 'pool', entries: [] },
    });

    const batch = await IntakeBatch.create({
      batchNo: 1,
      ownerUserId: owner.user.id,
      projectId: proj._id,
      sourceDigest: 'digest-ver',
      status: 'ready',
      rev: 1,
      items: [
        {
          seq: 1,
          kind: 'finance',
          sourceIndices: [1],
          excerpt: '付印刷定金 300',
          uncertainties: [],
          draftPayload: {
            type: 'expense',
            amount: '300.00',
            note: '印刷定金',
            resolvedPayer: { kind: 'user', id: owner.user.id, name: '阿明' },
            resolvedSplits: [],
          },
          confirmVersion: 1,
          status: 'pending',
          targetRef: null,
          lastError: null,
        },
      ],
      expiresAt: new Date(Date.now() + 86400_000),
    });

    await handleQQEvent('C2C_MESSAGE_CREATE', { id: 'v-1', author: { user_openid: 'c2c-q2-ver' }, content: '记账 1' });
    const card = mockC2C.mock.calls.at(-1)?.[1] ?? '';
    expect(card).toContain('疑似重复账目');
    expect(card).toContain('上次印刷定金');

    // 模拟网页端修改了草稿导致 confirmVersion++
    await IntakeBatch.updateOne({ _id: batch._id }, { $set: { 'items.0.confirmVersion': 2, rev: 2 } });

    await handleQQEvent('C2C_MESSAGE_CREATE', { id: 'v-2', author: { user_openid: 'c2c-q2-ver' }, content: '确认记账 1' });
    expect(mockC2C.mock.calls.at(-1)?.[1]).toContain('已失效');
    expect(await Transaction.countDocuments({ projectId: proj._id })).toBe(1); // 仍只有预置那 1 笔

    // 重新「记账 1」获得 v2，再用「确认记账 1 v2」落账
    await handleQQEvent('C2C_MESSAGE_CREATE', { id: 'v-3', author: { user_openid: 'c2c-q2-ver' }, content: '记账 1' });
    expect(mockC2C.mock.calls.at(-1)?.[1]).toContain('v2');
    await handleQQEvent('C2C_MESSAGE_CREATE', { id: 'v-4', author: { user_openid: 'c2c-q2-ver' }, content: '确认记账 1 v2' });
    expect(await Transaction.countDocuments({ projectId: proj._id })).toBe(2);
  });

  it('不可靠发言人严禁默认填转发人；缺原消息时间戳相对日期强制清空标 date_unanchored', async () => {
    const owner = await createSuperAdmin('q2-guard@example.com');
    await User.findByIdAndUpdate(owner.user.id, { name: '转发人', qqOpenId: 'c2c-q2-guard' });
    const proj = await Project.create({
      name: '防误判活动',
      createdBy: owner.user.id,
      status: 'active',
      roles: PRESET_ROLES.map((r) => ({ ...r, isPreset: true })),
    });
    await Membership.create({ projectId: proj._id, userId: owner.user.id, roleName: '主办' });

    mockExtract.mockResolvedValue([
      {
        kind: 'todo',
        sourceIndices: [1],
        excerpt: '周五前把易拉宝发印厂',
        uncertainties: [],
        draftPayload: {
          title: '发易拉宝给印厂',
          note: '',
          // 模拟 LLM 在无原消息时间戳时盲算了一个日期
          dueAt: '2026-12-26T18:00:00+08:00',
          nodeAt: null,
          remindAt: null,
          assigneeHints: [],
        },
      },
      {
        kind: 'finance',
        sourceIndices: [2],
        excerpt: '我垫付了 88 元打车费',
        uncertainties: [],
        draftPayload: {
          type: 'expense',
          amount: '88.00',
          note: '打车费',
          payerHint: '我',
          splitHints: [],
        },
      },
    ]);

    // 构造无可靠作者、无时间戳的 102 转发
    await handleQQEvent('C2C_MESSAGE_CREATE', {
      id: 'g-fwd',
      author: { user_openid: 'c2c-q2-guard' },
      message_type: 102,
      content: '[聊天记录]',
      msg_elements: [
        { message_type: 0, author: {}, content: '周五前把易拉宝发印厂' },
        { message_type: 0, author: {}, content: '我垫付了 88 元打车费' },
      ],
    });
    await handleQQEvent('C2C_MESSAGE_CREATE', { id: 'g-org', author: { user_openid: 'c2c-q2-guard' }, content: '整理' });

    const batch = await IntakeBatch.findOne({ ownerUserId: owner.user.id }).lean();
    expect(batch?.items[0].draftPayload.dueAt).toBeNull();
    expect(batch?.items[0].uncertainties).toContain('date_unanchored');
    expect(batch?.items[1].draftPayload.resolvedPayer).toBeNull();
    expect(batch?.items[1].uncertainties).toContain('payer_ambiguous');

    // 尝试「记账 2」与「确认记账 2」均不得以转发人兜底入账
    await handleQQEvent('C2C_MESSAGE_CREATE', { id: 'g-f2', author: { user_openid: 'c2c-q2-guard' }, content: '记账 2' });
    const f2Msg = mockC2C.mock.calls.at(-1)?.[1] ?? '';
    expect(f2Msg).toContain('待确认');
    expect(f2Msg).toContain('严禁自动套用转发人');
    await handleQQEvent('C2C_MESSAGE_CREATE', { id: 'g-cf2', author: { user_openid: 'c2c-q2-guard' }, content: '确认记账 2' });
    expect(await Transaction.countDocuments({ projectId: proj._id })).toBe(0);
  });

  it('权限实时撤销立即拦截待办与记账写入；补件绑定/跳过/取消本批/改活动绝不级联删除已生效记录', async () => {
    await createSuperAdmin('q2-admin@example.com');
    const staff = await User.create({
      email: 'q2-staff@example.com',
      name: '干事小李',
      passwordHash: 'hash',
      isSuperAdmin: false,
      qqOpenId: 'c2c-q2-staff',
    });

    const projA = await Project.create({
      name: '活动A',
      createdBy: staff._id,
      status: 'active',
      roles: [
        { name: '可执行', permissions: ['todo:create', 'finance:add'], isPreset: false },
        { name: '只读', permissions: [], isPreset: false },
      ],
    });
    const projB = await Project.create({
      name: '活动B',
      createdBy: staff._id,
      status: 'active',
      roles: [{ name: '可执行', permissions: ['todo:create', 'finance:add'], isPreset: false }],
    });
    await Membership.create({ projectId: projA._id, userId: staff._id, roleName: '可执行' });
    await Membership.create({ projectId: projB._id, userId: staff._id, roleName: '可执行' });

    const batch = await IntakeBatch.create({
      batchNo: 1,
      ownerUserId: staff._id,
      projectId: projA._id,
      sourceDigest: 'digest-ops',
      status: 'ready',
      rev: 1,
      sourceMessages: [
        { index: 1, author: '干事小李', authorReliable: true, timestamp: null, text: '印海报', attachmentMetas: [] },
      ],
      items: [
        {
          seq: 1,
          kind: 'todo',
          sourceIndices: [1],
          excerpt: '印海报',
          uncertainties: [],
          draftPayload: { title: '印海报', note: '', dueAt: null, nodeAt: null, remindAt: null, resolvedAssignees: [] },
          confirmVersion: 1,
          status: 'pending',
          targetRef: null,
          lastError: null,
        },
        {
          seq: 2,
          kind: 'finance',
          sourceIndices: [1],
          excerpt: '垫付 50 元',
          uncertainties: [],
          draftPayload: {
            type: 'expense',
            amount: '50.00',
            note: '样品费',
            resolvedPayer: { kind: 'user', id: String(staff._id), name: '干事小李' },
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
          sourceIndices: [1],
          excerpt: '海报.pdf',
          uncertainties: ['missing_binary'],
          draftPayload: { filename: '海报.pdf', kind: 'file', sizeText: '5MB', purposeHint: '印刷稿' },
          confirmVersion: 1,
          status: 'pending',
          targetRef: null,
          lastError: null,
        },
      ],
      expiresAt: new Date(Date.now() + 86400_000),
    });

    // 1. 补件 3 绑定私聊 10 分钟，收到附件不创建空版本
    await handleQQEvent('C2C_MESSAGE_CREATE', { id: 's-b3', author: { user_openid: 'c2c-q2-staff' }, content: '补件 3' });
    const bind = getPendingAttachmentBind('c2c-q2-staff');
    expect(bind?.seq).toBe(3);
    expect(bind?.batchNo).toBe(1);
    await handleQQEvent('C2C_MESSAGE_CREATE', {
      id: 's-att',
      author: { user_openid: 'c2c-q2-staff' },
      content: '',
      attachments: [{ filename: '海报.pdf', url: 'https://multimedia.nt.qq.com.cn/a.pdf' }],
    });
    expect(mockC2C.mock.calls.at(-1)?.[1]).toContain('已收到你发来的附件');
    expect(await ResourceVersion.countDocuments()).toBe(0);

    // 2. 尚未确认任何行时，允许「改活动」切换到活动 B
    mockExtract.mockResolvedValueOnce([
      {
        kind: 'todo',
        sourceIndices: [1],
        excerpt: '印海报',
        uncertainties: [],
        draftPayload: { title: '印海报（活动B）', note: '', dueAt: null, nodeAt: null, remindAt: null, assigneeHints: [] },
      },
      {
        kind: 'finance',
        sourceIndices: [1],
        excerpt: '垫付 50 元',
        uncertainties: [],
        draftPayload: { type: 'expense', amount: '50.00', note: '样品费', payerHint: '干事小李', splitHints: [] },
      },
    ]);
    await handleQQEvent('C2C_MESSAGE_CREATE', { id: 's-sw', author: { user_openid: 'c2c-q2-staff' }, content: '改活动' });
    expect(mockC2C.mock.calls.at(-1)?.[1]).toContain('活动B');
    await handleQQEvent('C2C_MESSAGE_CREATE', { id: 's-sw1', author: { user_openid: 'c2c-q2-staff' }, content: '1' });
    const switched = await IntakeBatch.findById(batch._id).lean();
    expect(String(switched?.projectId)).toBe(String(projB._id));

    // 3. 在活动 B 确认待办 #1，然后撤销权限 → 确认记账与待办均被拦截
    await handleQQEvent('C2C_MESSAGE_CREATE', { id: 's-c1', author: { user_openid: 'c2c-q2-staff' }, content: '确认 1' });
    expect(await Todo.countDocuments({ projectId: projB._id })).toBe(1);

    // 已有生效记录时禁止「改活动」
    await handleQQEvent('C2C_MESSAGE_CREATE', { id: 's-sw-deny', author: { user_openid: 'c2c-q2-staff' }, content: '改活动' });
    expect(mockC2C.mock.calls.at(-1)?.[1]).toContain('不支持直接切换活动');

    // 先预览「记账 2」，再降权为只读，验证落库瞬间拦截
    await handleQQEvent('C2C_MESSAGE_CREATE', { id: 's-f2', author: { user_openid: 'c2c-q2-staff' }, content: '记账 2' });
    await Project.updateOne({ _id: projB._id }, { $set: { roles: [{ name: '只读', permissions: [], isPreset: false }] } });
    await Membership.updateOne({ projectId: projB._id, userId: staff._id }, { $set: { roleName: '只读' } });
    await handleQQEvent('C2C_MESSAGE_CREATE', { id: 's-cf2', author: { user_openid: 'c2c-q2-staff' }, content: '确认记账 2' });
    expect(mockC2C.mock.calls.at(-1)?.[1]).toContain('权限不足');
    expect(await Transaction.countDocuments({ projectId: projB._id })).toBe(0);

    // 4. 「跳过 1」与「取消本批」绝不级联删除已创建的待办
    await handleQQEvent('C2C_MESSAGE_CREATE', { id: 's-sk1', author: { user_openid: 'c2c-q2-staff' }, content: '跳过 1' });
    expect(mockC2C.mock.calls.at(-1)?.[1]).toContain('不会删除');
    await handleQQEvent('C2C_MESSAGE_CREATE', { id: 's-can', author: { user_openid: 'c2c-q2-staff' }, content: '取消本批' });
    expect(mockC2C.mock.calls.at(-1)?.[1]).toContain('均保留不受影响');
    expect(await Todo.countDocuments({ projectId: projB._id })).toBe(1);
    const finalBatch = await IntakeBatch.findById(batch._id).lean();
    expect(finalBatch?.status).toBe('cancelled');
    expect(finalBatch?.items[0].status).toBe('confirmed');
    expect(finalBatch?.items[1].status).toBe('skipped');
  });
});
