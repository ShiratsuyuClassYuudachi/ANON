import { Types } from 'mongoose';
import {
  IntakeBatch,
  type IIntakeBatchItem,
  type IIntakeSourceMessage,
  type IntakeBatchDoc,
} from '../models/IntakeBatch';
import { ACTIVE_MEMBERSHIP_FILTER, Membership } from '../models/Membership';
import { Project, type ProjectDoc, type ProjectStatus } from '../models/Project';
import type { UserDoc } from '../models/User';
import { config } from '../config';
import { aiConfigured, extractIntakeBatch, type ExtractedIntakeItem } from './ai';
import { sendC2CMessage } from './qqApi';
import { computeMessagesDigest, numberExportMessages, type ExportMessage } from './qqChatExport';
import { resolveQqUser, type QqMessage } from './qqContext';
import { loadProjectPeople } from './projectPeople';

/**
 * Q1：QQ 合并转发与收集模式导出的主动整理引擎。
 * 原则：
 * - 转发/导出完成时仅在内存缓存待整理快照，绝不写 IntakeBatch、绝不调用 AI；
 * - 仅当绑定个人账号的用户在私聊主动回复「整理」后才落库 IntakeBatch 并选活动提取；
 * - 选定活动后仅从该活动花名册解析候选人，杜绝跨活动同名人员串写。
 */

interface ExportCandidate {
  refNo: number;
  userId: Types.ObjectId;
  fileId: Types.ObjectId;
  filename: string;
  messages: ExportMessage[];
  truncated: boolean;
  sourceDigest: string;
  createdAt: number;
}

interface PendingProjectSelection {
  batchId: string;
  batchNo: number;
  projectIds: string[];
  expiresAt: number;
}

interface PendingDuplicateConfirm {
  candidate: ExportCandidate;
  projectId: string;
  existingBatchNo: number;
  expiresAt: number;
}

const CANDIDATE_TTL_MS = 30 * 60 * 1000;
const SELECTION_TTL_MS = 10 * 60 * 1000;
const BATCH_TTL_MS = 14 * 24 * 3600 * 1000;
const ACTIVE_PROJECT_STATUSES: readonly ProjectStatus[] = ['preparing', 'active', 'settling'];

const exportCandidates = new Map<string, ExportCandidate[]>();
const pendingSelections = new Map<string, PendingProjectSelection>();
const pendingDuplicates = new Map<string, PendingDuplicateConfirm>();
let candidateSeq = 0;

function pruneCandidates(openid: string): ExportCandidate[] {
  const now = Date.now();
  const list = (exportCandidates.get(openid) ?? []).filter((c) => now - c.createdAt <= CANDIDATE_TTL_MS);
  if (list.length === 0) exportCandidates.delete(openid);
  else exportCandidates.set(openid, list);
  return list;
}

/** 导出成功后登记到内存待整理缓存（零写库、零 AI 消耗），返回附带给用户的可选整理提示 */
export function recordC2cExportCandidate(
  openid: string,
  input: {
    userId: Types.ObjectId;
    fileId: Types.ObjectId;
    filename: string;
    messages: ExportMessage[];
    truncated: boolean;
  },
): { refNo: number; hint: string } {
  // 剥离大体积图片 data URI，仅保留纯文本与附件元信息供可选整理
  const stripped = numberExportMessages(input.messages).map((m) => ({ ...m, images: [] }));
  const refNo = ++candidateSeq;
  const list = pruneCandidates(openid);
  list.push({
    refNo,
    userId: input.userId,
    fileId: input.fileId,
    filename: input.filename,
    messages: stripped,
    truncated: input.truncated,
    sourceDigest: computeMessagesDigest(stripped),
    createdAt: Date.now(),
  });
  // 单用户最多保留最近 5 份待整理快照
  if (list.length > 5) list.splice(0, list.length - 5);
  exportCandidates.set(openid, list);
  return {
    refNo,
    hint: `如需整理提取待办/账目草稿，请回复「整理」（或「整理 ${refNo}」；回复前不会调用 AI）。`,
  };
}

export function hasPendingIntakeBatchSelection(openid: string): boolean {
  const sel = pendingSelections.get(openid);
  if (sel && sel.expiresAt > Date.now()) return true;
  if (sel) pendingSelections.delete(openid);
  const dup = pendingDuplicates.get(openid);
  if (dup && dup.expiresAt > Date.now()) return true;
  if (dup) pendingDuplicates.delete(openid);
  return false;
}

export function clearPendingIntakeBatchSelection(openid: string): void {
  pendingSelections.delete(openid);
  pendingDuplicates.delete(openid);
}

/** 单测清理内存状态用 */
export function resetIntakeBatchMemory(): void {
  exportCandidates.clear();
  pendingSelections.clear();
  pendingDuplicates.clear();
  candidateSeq = 0;
}

function toSourceMessages(messages: ExportMessage[]): IIntakeSourceMessage[] {
  return numberExportMessages(messages).map((m, i) => {
    const textParts = [m.text];
    if (m.voiceText) textParts.push(`[语音] ${m.voiceText}`);
    if (m.card) textParts.push(`[卡片] ${m.card.title}${m.card.desc ? ` — ${m.card.desc}` : ''}`);
    return {
      index: m.index ?? i + 1,
      author: m.author || '未知',
      authorReliable: Boolean(m.authorReliable ?? (m.author && m.author !== '未知')),
      timestamp: m.timestamp ?? null,
      text: textParts.filter(Boolean).join('\n').slice(0, 1000),
      attachmentMetas: (m.attachmentMetas ?? []).map((a) => ({
        kind: a.kind,
        name: a.name,
        sizeText: a.sizeText ?? '',
        hasDownloadUrl: a.hasDownloadUrl,
      })),
    };
  });
}

async function listEligibleProjects(user: UserDoc): Promise<ProjectDoc[]> {
  const memberships = await Membership.find({ ...ACTIVE_MEMBERSHIP_FILTER, userId: user._id }).lean();
  const projectIds = memberships.map((m) => m.projectId);
  if (projectIds.length === 0) return [];
  const projects = await Project.find({
    _id: { $in: projectIds },
    status: { $in: ACTIVE_PROJECT_STATUSES },
  });
  return projects.sort(
    (a, b) =>
      (a.startDate?.getTime() ?? Infinity) - (b.startDate?.getTime() ?? Infinity) ||
      a.name.localeCompare(b.name, 'zh') ||
      String(a._id).localeCompare(String(b._id)),
  );
}

async function createBatchWithNextNo(
  ownerUserId: Types.ObjectId,
  doc: Omit<Parameters<typeof IntakeBatch.create>[0], 'batchNo' | 'ownerUserId'>,
): Promise<IntakeBatchDoc> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const last = await IntakeBatch.findOne({ ownerUserId }, { batchNo: 1 }).sort({ batchNo: -1 }).lean();
    const nextNo = (last?.batchNo ?? 0) + 1;
    try {
      return await IntakeBatch.create({ ...doc, ownerUserId, batchNo: nextNo });
    } catch (err) {
      if ((err as { code?: number }).code !== 11000 || attempt === 2) throw err;
    }
  }
  throw new Error('分配整理批次号失败');
}

interface RosterEntry {
  kind: 'user' | 'external';
  id: string;
  name: string;
}

function buildRosterEntries(people: Awaited<ReturnType<typeof loadProjectPeople>>): RosterEntry[] {
  const entries: RosterEntry[] = [];
  for (const [uid, name] of people.entries()) {
    entries.push({ kind: 'user', id: uid, name });
    for (const prof of people.profilesFor(uid)) {
      if (!prof.archivedAt && prof.name && prof.name !== name) {
        entries.push({ kind: 'user', id: uid, name: prof.name });
      }
    }
  }
  for (const ext of people.externals.values()) {
    if (!ext.archivedAt && !ext.linkedUserId) {
      entries.push({ kind: 'external', id: String(ext._id), name: ext.name });
    }
  }
  return entries;
}

function matchPersonInProject(hint: string, roster: RosterEntry[]): { matched: RosterEntry | null; ambiguous: boolean } {
  const target = hint.trim();
  if (!target) return { matched: null, ambiguous: false };
  const exact = roster.filter((r) => r.name === target);
  const uniqExact = exact.filter((r, i) => exact.findIndex((x) => x.kind === r.kind && x.id === r.id) === i);
  if (uniqExact.length === 1) return { matched: uniqExact[0], ambiguous: false };
  if (uniqExact.length > 1) return { matched: null, ambiguous: true };
  return { matched: null, ambiguous: false };
}

/** 按指定活动花名册将 AI 候选人名称映射为当前活动内稳定 PersonRef（绝不跨活动匹配） */
function bindExtractedItemsToProjectRoster(
  extracted: ExtractedIntakeItem[],
  sourceMessages: IIntakeSourceMessage[],
  roster: RosterEntry[],
): IIntakeBatchItem[] {
  const msgByIndex = new Map(sourceMessages.map((m) => [m.index, m]));

  return extracted.map((item, idx) => {
    const uncertainties = new Set(item.uncertainties);
    const payload: Record<string, unknown> = { ...item.draftPayload };

    if (item.kind === 'todo') {
      const hints = Array.isArray(payload.assigneeHints)
        ? payload.assigneeHints.filter((x): x is string => typeof x === 'string')
        : [];
      const resolved: RosterEntry[] = [];
      for (const h of hints) {
        const res = matchPersonInProject(h, roster);
        if (res.matched) {
          if (!resolved.some((r) => r.kind === res.matched!.kind && r.id === res.matched!.id)) {
            resolved.push(res.matched);
          }
        } else {
          uncertainties.add('assignee_ambiguous');
        }
      }
      if (hints.length === 0) uncertainties.add('assignee_ambiguous');
      payload.resolvedAssignees = resolved;

      // 无原消息时间且时间字段被置空时保持 date_unanchored 标记
      const hasAnyTimestamp = item.sourceIndices.some((n) => Boolean(msgByIndex.get(n)?.timestamp));
      if (!hasAnyTimestamp && !payload.dueAt && !payload.nodeAt && !payload.remindAt && uncertainties.has('date_unanchored')) {
        uncertainties.add('date_unanchored');
      }
    } else if (item.kind === 'finance') {
      let payerHint = typeof payload.payerHint === 'string' && payload.payerHint.trim() ? payload.payerHint.trim() : null;
      // 若模型返回「我」/空且仅单一原句且作者可靠，尝试以原句发言人匹配，绝不以转发人兜底
      if (!payerHint || payerHint === '我' || payerHint === '本人') {
        const refMsgs = item.sourceIndices.map((n) => msgByIndex.get(n)).filter(Boolean) as IIntakeSourceMessage[];
        const reliableAuthors = [...new Set(refMsgs.filter((m) => m.authorReliable).map((m) => m.author))];
        if (reliableAuthors.length === 1) {
          payerHint = reliableAuthors[0];
        } else {
          payerHint = null;
          uncertainties.add('payer_ambiguous');
        }
      }
      if (payerHint) {
        const res = matchPersonInProject(payerHint, roster);
        if (res.matched) {
          payload.payerHint = payerHint;
          payload.resolvedPayer = res.matched;
        } else {
          payload.payerHint = payerHint;
          payload.resolvedPayer = null;
          uncertainties.add('payer_ambiguous');
        }
      } else {
        payload.resolvedPayer = null;
        uncertainties.add('payer_ambiguous');
      }

      const splitHints = Array.isArray(payload.splitHints)
        ? payload.splitHints.filter((x): x is string => typeof x === 'string')
        : [];
      const resolvedSplits: RosterEntry[] = [];
      for (const s of splitHints) {
        const res = matchPersonInProject(s, roster);
        if (res.matched) {
          if (!resolvedSplits.some((r) => r.kind === res.matched!.kind && r.id === res.matched!.id)) {
            resolvedSplits.push(res.matched);
          }
        } else {
          uncertainties.add('split_ambiguous');
        }
      }
      payload.resolvedSplits = resolvedSplits;
    }

    return {
      seq: idx + 1,
      kind: item.kind,
      sourceIndices: item.sourceIndices,
      excerpt: item.excerpt,
      uncertainties: [...uncertainties],
      draftPayload: payload,
      confirmVersion: 1,
      status: 'pending',
      targetRef: null,
      lastError: null,
    };
  });
}

export function renderBatchSummary(batch: IntakeBatchDoc, projectName: string, aiFailed = false): string {
  const header = `【整理第 ${batch.batchNo} 批 · ${projectName}】`;
  const lines: string[] = [];

  if (aiFailed) {
    lines.push(`${header}AI 提取暂时不可用`);
    lines.push('原 Markdown 导出文件仍可正常下载，本批次已保存为草稿，可稍后重试或在 ANON 网页手动补充候选行。');
  } else if (batch.items.length === 0) {
    lines.push(`${header}未识别到需要跟进的待办、账目或待补原件。`);
  } else {
    lines.push(`${header}共 ${batch.items.length} 项待核对`);
    lines.push('');
    for (const it of batch.items) {
      const dp = (it.draftPayload ?? {}) as Record<string, unknown>;
      if (it.kind === 'todo') {
        const title = String(dp.title ?? it.excerpt);
        const assignees = Array.isArray(dp.resolvedAssignees)
          ? (dp.resolvedAssignees as RosterEntry[]).map((x) => x.name).join('、')
          : '';
        const extra: string[] = [];
        if (dp.dueAt) extra.push(`截止 ${String(dp.dueAt).slice(0, 16).replace('T', ' ')}`);
        else if (it.uncertainties.includes('date_unanchored')) extra.push('待补明确日期');
        extra.push(assignees ? `负责人：${assignees}` : '负责人待选');
        lines.push(`${it.seq}　[待办] ${title}（${extra.join(' · ')}）`);
      } else if (it.kind === 'finance') {
        const dir = dp.type === 'income' ? '收入草稿' : '支出草稿';
        const amt = String(dp.amount ?? '');
        const note = String(dp.note ?? '');
        const payer = (dp.resolvedPayer as RosterEntry | null)?.name;
        const payerText = payer ? `${payer}经手` : '付款/收款人待确认';
        lines.push(`${it.seq}　[${dir}] ${note ? `${note} ` : ''}${amt} 元（${payerText} · 需单独核对）`);
      } else if (it.kind === 'attachment_pending') {
        const fn = String(dp.filename ?? it.excerpt);
        const size = dp.sizeText ? `（${dp.sizeText}）` : '';
        lines.push(`${it.seq}　[待补原件] ${fn}${size}（未收到文件本体）`);
      } else {
        lines.push(`${it.seq}　[备忘] ${String(dp.summary ?? it.excerpt)}`);
      }
    }
  }

  if (batch.truncated) {
    lines.push('');
    lines.push('注：部分消息因超出条数或嵌套深度上限被截断，未纳入提取。');
  }
  if (config.publicBaseUrl && batch.sourceExportFileId) {
    lines.push(`原导出文件：${config.publicBaseUrl}/dl/${batch.sourceExportFileId}`);
  }
  return lines.join('\n');
}

/** 对已有或新建批次在指定活动上下文下执行 AI 提取与落库（单活动花名册隔离） */
export async function extractBatchForProject(batch: IntakeBatchDoc, project: ProjectDoc): Promise<{ batch: IntakeBatchDoc; aiFailed: boolean }> {
  batch.projectId = project._id;
  batch.status = 'extracting';
  batch.rev = (batch.rev ?? 1) + 1;
  await batch.save();

  const people = await loadProjectPeople(project._id);
  const roster = buildRosterEntries(people);
  const memberNames = [...new Set(roster.map((r) => r.name))];

  if (!aiConfigured()) {
    batch.status = 'ready';
    batch.items = [];
    batch.rev = (batch.rev ?? 1) + 1;
    await batch.save();
    return { batch, aiFailed: true };
  }

  const extracted = await extractIntakeBatch(
    batch.sourceMessages.map((m) => ({
      index: m.index,
      author: m.author,
      authorReliable: m.authorReliable,
      timestamp: m.timestamp,
      text: m.text,
      attachmentMetas: m.attachmentMetas,
    })),
    {
      projectName: project.name,
      timezone: project.timezone || 'Asia/Shanghai',
      now: new Date(),
      memberNames,
    },
  );

  if (extracted === null) {
    batch.status = 'ready';
    batch.items = [];
    batch.rev = (batch.rev ?? 1) + 1;
    await batch.save();
    return { batch, aiFailed: true };
  }

  batch.items = bindExtractedItemsToProjectRoster(extracted, batch.sourceMessages, roster);
  batch.status = 'ready';
  batch.rev = (batch.rev ?? 1) + 1;
  await batch.save();
  return { batch, aiFailed: false };
}

async function runExtractionForCandidate(
  openid: string,
  user: UserDoc,
  candidate: ExportCandidate,
  project: ProjectDoc,
  reply: (text: string) => Promise<boolean>,
  forceNew = false,
): Promise<void> {
  if (!forceNew) {
    const dup = await IntakeBatch.findOne({
      ownerUserId: user._id,
      projectId: project._id,
      sourceDigest: candidate.sourceDigest,
      status: { $in: ['ready', 'completed'] },
    })
      .sort({ createdAt: -1 })
      .lean();
    if (dup) {
      const confirmedCount = (dup.items ?? []).filter((x) => x.status === 'confirmed').length;
      pendingDuplicates.set(openid, {
        candidate,
        projectId: String(project._id),
        existingBatchNo: dup.batchNo,
        expiresAt: Date.now() + SELECTION_TTL_MS,
      });
      await reply(
        `【整理第 ${dup.batchNo} 批 · ${project.name}】该段聊天记录此前已整理过（共 ${dup.items?.length ?? 0} 项，已确认 ${confirmedCount} 项），未重复建批。\n如确需重新提取为新批次，请回复「仍新建」；回复「取消」放弃。`,
      );
      return;
    }
  }

  const sourceMessages = toSourceMessages(candidate.messages);
  const batch = await createBatchWithNextNo(user._id, {
    projectId: project._id,
    sourceExportFileId: candidate.fileId,
    sourceDigest: candidate.sourceDigest,
    status: 'extracting',
    truncated: candidate.truncated,
    truncateReason: candidate.truncated ? '部分消息超过条数或嵌套深度上限' : '',
    rev: 1,
    sourceMessages,
    items: [],
    expiresAt: new Date(Date.now() + BATCH_TTL_MS),
  });

  const { batch: done, aiFailed } = await extractBatchForProject(batch, project);
  await reply(renderBatchSummary(done, project.name, aiFailed));
}

/**
 * C2C 私聊整理入口分发：返回 true 表示本模块已消费该消息。
 * - 不消费「帮助」、绑定码、收集模式、交件、物料上传；
 * - 仅接受稳定绑定个人账号（qqOpenId）的私聊指令。
 */
export async function handleQqIntakeBatch(d: QqMessage): Promise<boolean> {
  if (d.group_openid) return false;
  const openid = d.author?.user_openid;
  if (!openid) return false;
  const content = (d.content ?? '').trim();
  if (!content) return false;
  const reply = (text: string) => (d.id ? sendC2CMessage(openid, text, { msgId: d.id }) : Promise.resolve(false));

  // 1. 重复转发二次确认（回复「仍新建」或「取消」/0）
  const dupPending = pendingDuplicates.get(openid);
  if (dupPending) {
    if (dupPending.expiresAt <= Date.now()) {
      pendingDuplicates.delete(openid);
    } else if (content === '仍新建') {
      pendingDuplicates.delete(openid);
      const user = await resolveQqUser(d);
      if (!user) {
        await reply('账号绑定状态已变化，请重新在 ANON「个人资料」页绑定后再整理。');
        return true;
      }
      const projects = await listEligibleProjects(user);
      const project = projects.find((p) => String(p._id) === dupPending.projectId);
      if (!project) {
        await reply('目标活动已不可用或你已不再是该活动成员，本次整理已取消。');
        return true;
      }
      await runExtractionForCandidate(openid, user, dupPending.candidate, project, reply, true);
      return true;
    } else if (content === '取消' || content === '0') {
      pendingDuplicates.delete(openid);
      await reply(`已取消重复整理，保留原第 ${dupPending.existingBatchNo} 批记录。`);
      return true;
    }
  }

  // 2. 多活动选号态（awaiting_project）：优先拦截序号与取消，避免误落入 qqTodo / qqIntake
  const sel = pendingSelections.get(openid);
  if (sel) {
    if (sel.expiresAt <= Date.now()) {
      pendingSelections.delete(openid);
      await IntakeBatch.updateOne(
        { _id: sel.batchId, status: 'awaiting_project' },
        { $set: { status: 'expired' } },
      ).catch(() => {});
    } else if (/^(取消|0)$/.test(content)) {
      pendingSelections.delete(openid);
      await IntakeBatch.updateOne(
        { _id: sel.batchId, status: 'awaiting_project' },
        { $set: { status: 'cancelled' } },
      ).catch(() => {});
      await reply(`【整理第 ${sel.batchNo} 批】已取消本次整理，原 Markdown 导出文件仍可下载。`);
      return true;
    } else if (/^\d+$/.test(content)) {
      const idx = Number(content) - 1;
      if (idx < 0 || idx >= sel.projectIds.length) {
        await reply(`【整理第 ${sel.batchNo} 批】序号无效，请回复 1–${sel.projectIds.length} 选择活动，或回复 0 取消。`);
        return true;
      }
      pendingSelections.delete(openid);
      const user = await resolveQqUser(d);
      if (!user) {
        await IntakeBatch.updateOne({ _id: sel.batchId }, { $set: { status: 'cancelled' } }).catch(() => {});
        await reply('账号绑定状态已变化，请重新绑定后再整理。');
        return true;
      }
      const projects = await listEligibleProjects(user);
      const targetProject = projects.find((p) => String(p._id) === sel.projectIds[idx]);
      const batch = await IntakeBatch.findOne({ _id: sel.batchId, ownerUserId: user._id, status: 'awaiting_project' });
      if (!targetProject || !batch) {
        await reply(`【整理第 ${sel.batchNo} 批】活动已不可用或你已不再是活动成员，本次整理已取消。`);
        return true;
      }

      // 检查是否同活动重复转发
      const dup = await IntakeBatch.findOne({
        ownerUserId: user._id,
        projectId: targetProject._id,
        sourceDigest: batch.sourceDigest,
        status: { $in: ['ready', 'completed'] },
      })
        .sort({ createdAt: -1 })
        .lean();
      if (dup) {
        batch.status = 'cancelled';
        await batch.save();
        const confirmedCount = (dup.items ?? []).filter((x) => x.status === 'confirmed').length;
        const cand = pruneCandidates(openid).find((c) => c.sourceDigest === batch.sourceDigest);
        if (cand) {
          pendingDuplicates.set(openid, {
            candidate: cand,
            projectId: String(targetProject._id),
            existingBatchNo: dup.batchNo,
            expiresAt: Date.now() + SELECTION_TTL_MS,
          });
        }
        await reply(
          `【整理第 ${dup.batchNo} 批 · ${targetProject.name}】该段聊天记录此前已整理过（共 ${dup.items?.length ?? 0} 项，已确认 ${confirmedCount} 项），未重复建批。${cand ? '\n如确需重新提取为新批次，请回复「仍新建」；回复「取消」放弃。' : ''}`,
        );
        return true;
      }

      const { batch: done, aiFailed } = await extractBatchForProject(batch, targetProject);
      await reply(renderBatchSummary(done, targetProject.name, aiFailed));
      return true;
    }
  }

  // 3. 显式触发「整理」或「整理 <导出序号>」
  const trigger = /^整理(?:\s+(\d+))?$/.exec(content);
  if (!trigger) return false;

  const user = await resolveQqUser(d);
  if (!user) {
    await reply('请先在 ANON「个人资料」页生成绑定码并私聊发送「绑定 XXXXXX」，完成个人账号绑定后再整理聊天记录。');
    return true;
  }

  const candidates = pruneCandidates(openid);
  if (candidates.length === 0) {
    await reply('当前没有待整理的导出记录。请先将聊天记录合并转发给我（或使用「开始导出 → 结束导出」），再回复「整理」。');
    return true;
  }

  let candidate: ExportCandidate | undefined;
  if (trigger[1]) {
    const refNo = Number(trigger[1]);
    candidate = candidates.find((c) => c.refNo === refNo);
    if (!candidate) {
      await reply(`未找到编号为 ${refNo} 的近期导出记录，可直接回复「整理」处理最近一份导出。`);
      return true;
    }
  } else {
    candidate = candidates[candidates.length - 1];
  }

  const projects = await listEligibleProjects(user);
  if (projects.length === 0) {
    await reply('当前没有可整理的进行中活动（筹备中/进行中/结算中）。请先加入或创建活动。');
    return true;
  }

  if (projects.length === 1) {
    await runExtractionForCandidate(openid, user, candidate, projects[0], reply);
    return true;
  }

  // 多活动：落库 awaiting_project 并等待用户回复序号
  const batch = await createBatchWithNextNo(user._id, {
    projectId: null,
    sourceExportFileId: candidate.fileId,
    sourceDigest: candidate.sourceDigest,
    status: 'awaiting_project',
    truncated: candidate.truncated,
    truncateReason: candidate.truncated ? '部分消息超过条数或嵌套深度上限' : '',
    rev: 1,
    sourceMessages: toSourceMessages(candidate.messages),
    items: [],
    expiresAt: new Date(Date.now() + BATCH_TTL_MS),
  });

  pendingSelections.set(openid, {
    batchId: String(batch._id),
    batchNo: batch.batchNo,
    projectIds: projects.map((p) => String(p._id)),
    expiresAt: Date.now() + SELECTION_TTL_MS,
  });

  const listText = projects.map((p, i) => `${i + 1}. ${p.name}`).join('\n');
  await reply(
    `【整理第 ${batch.batchNo} 批 · 请选择活动】\n请回复序号选择归属活动（0 取消）：\n${listText}`,
  );
  return true;
}
