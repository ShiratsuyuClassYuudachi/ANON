import { Types } from 'mongoose';
import {
  IntakeBatch,
  type IIntakeBatch,
  type IIntakeBatchItem,
  type IIntakeSourceMessage,
  type IIntakeTargetRef,
  type IntakeBatchDoc,
} from '../models/IntakeBatch';
import { ACTIVE_MEMBERSHIP_FILTER, Membership } from '../models/Membership';
import { Project, type ProjectDoc, type ProjectStatus } from '../models/Project';
import { Transaction, type PersonRef, type TransactionAllocation } from '../models/Transaction';
import type { UserDoc } from '../models/User';
import { config } from '../config';
import { aiConfigured, extractIntakeBatch, type ExtractedIntakeItem } from './ai';
import { createFinanceEntry, parseFinanceAmount } from './financeEntries';
import { loadProjectPeople } from './projectPeople';
import { sendC2CMessage } from './qqApi';
import { computeMessagesDigest, numberExportMessages, type ExportMessage } from './qqChatExport';
import { qqCanWrite, resolveQqUser, type QqMessage } from './qqContext';
import { createTodo } from './todos';

/**
 * Q1 + Q2：QQ 合并转发与收集模式导出的主动整理、按编号确认与账目单独核对引擎。
 * 原则：
 * - 转发/导出完成时仅在内存缓存待整理快照，绝不写 IntakeBatch、绝不调用 AI；
 * - 仅当绑定个人账号的用户在私聊主动回复「整理」后才落库 IntakeBatch 并选活动提取；
 * - 选定活动后仅从该活动花名册解析候选人，杜绝跨活动同名人员串写；
 * - 账目项严禁随「确认全部」或「确认 1、2」静默入账，必须经「记账 N」预览核对卡再「确认记账 N」落账；
 * - 所有写入按 (batchId, seq, confirmVersion) 经顶层 rev 乐观锁原子抢占，兼容 FerretDB v2。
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

interface PendingFinanceConfirm {
  batchId: string;
  batchNo: number;
  seq: number;
  confirmVersion: number;
  expiresAt: number;
}

interface PendingAttachmentBind {
  batchId: string;
  batchNo: number;
  projectId: string;
  seq: number;
  filename: string;
  expiresAt: number;
}

interface RosterEntry {
  kind: 'user' | 'external';
  id: string;
  name: string;
}

const CANDIDATE_TTL_MS = 30 * 60 * 1000;
const SELECTION_TTL_MS = 10 * 60 * 1000;
const BATCH_TTL_MS = 14 * 24 * 3600 * 1000;
const DUP_TX_WINDOW_MS = 7 * 24 * 3600 * 1000;
const ACTIVE_PROJECT_STATUSES: readonly ProjectStatus[] = ['preparing', 'active', 'settling'];

const RELATIVE_TIME_RE = /(?:今天|明天|后天|大后天|本周|下周|周[一二三四五六日天]|礼拜[一二三四五六日天]|星期[一二三四五六日天])/;
const EXPLICIT_DATE_RE = /(?:20\d{2}[-/.年]\d{1,2}[-/.月]\d{1,2}|\d{1,2}月\d{1,2}[日号])/;
const UNPAID_FINANCE_RE = /(?:报价|预算|预计|到货再付|到货后(?:再|核对)?(?:付|结)|尚未付款|还没付|未付款|暂不付|待付尾款|已取消)/;
const PAID_FINANCE_RE = /(?:已付|垫付|已垫|刚付|已转|已支付|已结|付了|垫了|收了|收到)/;

const exportCandidates = new Map<string, ExportCandidate[]>();
const pendingSelections = new Map<string, PendingProjectSelection>();
const pendingProjectSwitches = new Map<string, PendingProjectSelection>();
const pendingDuplicates = new Map<string, PendingDuplicateConfirm>();
const pendingFinanceConfirms = new Map<string, PendingFinanceConfirm>();
const pendingAttachmentBinds = new Map<string, PendingAttachmentBind>();
const activeBatchByOpenid = new Map<string, string>();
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
  const now = Date.now();
  for (const map of [pendingSelections, pendingProjectSwitches, pendingDuplicates, pendingFinanceConfirms, pendingAttachmentBinds]) {
    const v = map.get(openid);
    if (v && v.expiresAt > now) return true;
    if (v) map.delete(openid);
  }
  return false;
}

export function clearPendingIntakeBatchSelection(openid: string): void {
  pendingSelections.delete(openid);
  pendingProjectSwitches.delete(openid);
  pendingDuplicates.delete(openid);
  pendingFinanceConfirms.delete(openid);
  pendingAttachmentBinds.delete(openid);
}

/** 读取当前私聊激活的补件绑定（供 Q3 与单测核验） */
export function getPendingAttachmentBind(openid: string): PendingAttachmentBind | null {
  const bind = pendingAttachmentBinds.get(openid);
  if (!bind) return null;
  if (bind.expiresAt <= Date.now()) {
    pendingAttachmentBinds.delete(openid);
    return null;
  }
  return bind;
}

/** 单测清理内存状态用 */
export function resetIntakeBatchMemory(): void {
  exportCandidates.clear();
  pendingSelections.clear();
  pendingProjectSwitches.clear();
  pendingDuplicates.clear();
  pendingFinanceConfirms.clear();
  pendingAttachmentBinds.clear();
  activeBatchByOpenid.clear();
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

function formatDateInTz(value: string | Date | null | undefined, timezone: string): string | null {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  const tz = timezone || 'Asia/Shanghai';
  try {
    const parts = new Intl.DateTimeFormat('zh-CN', {
      timeZone: tz,
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(d);
    const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
    return `${get('year')}年${get('month')}月${get('day')}日 ${get('hour')}:${get('minute')}`;
  } catch {
    return d.toISOString().slice(0, 16).replace('T', ' ');
  }
}

function parseIsoDate(v: unknown): Date | undefined {
  if (typeof v !== 'string' || !v.trim()) return undefined;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? undefined : d;
}

function parseSeqList(raw: string): number[] {
  const tokens = raw
    .split(/[\s,，、]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const out: number[] = [];
  for (const t of tokens) {
    if (!/^\d+$/.test(t)) return [];
    const n = Number(t);
    if (!Number.isSafeInteger(n) || n < 1) return [];
    if (!out.includes(n)) out.push(n);
  }
  return out;
}

function formatCentsYuan(cents: number): string {
  return (cents / 100).toFixed(2);
}

function batchWebLink(projectId: Types.ObjectId | string | null | undefined, batchId: Types.ObjectId | string): string | null {
  if (!config.publicBaseUrl || !projectId) return null;
  return `${config.publicBaseUrl}/p/${String(projectId)}/intake/${String(batchId)}`;
}

/** 按指定活动花名册将 AI 候选人名称映射为当前活动内稳定 PersonRef，并执行语义/时间防误判闸门 */
function bindExtractedItemsToProjectRoster(
  extracted: ExtractedIntakeItem[],
  sourceMessages: IIntakeSourceMessage[],
  roster: RosterEntry[],
): IIntakeBatchItem[] {
  const msgByIndex = new Map(sourceMessages.map((m) => [m.index, m]));

  return extracted.map((item, idx) => {
    const uncertainties = new Set(item.uncertainties);
    let kind = item.kind;
    let payload: Record<string, unknown> = { ...item.draftPayload };
    const refMsgs = item.sourceIndices.map((n) => msgByIndex.get(n)).filter(Boolean) as IIntakeSourceMessage[];
    const combinedRefText = [item.excerpt, ...refMsgs.map((m) => m.text)].join(' ');

    // 语义闸门：报价/预算/到货再付/尚未付款/取消严禁作为支出草稿，自动降级为待办跟进项
    if (kind === 'finance' && UNPAID_FINANCE_RE.test(combinedRefText) && !PAID_FINANCE_RE.test(combinedRefText)) {
      kind = 'todo';
      const noteText = typeof payload.note === 'string' && payload.note.trim() ? payload.note.trim() : item.excerpt;
      const amt = typeof payload.amount === 'string' && payload.amount ? ` ${payload.amount} 元` : '';
      payload = {
        title: `${noteText}${amt}`.trim().slice(0, 200),
        note: '原消息为未付款/预算/到货再付事项，已自动转为待办（不入账）',
        dueAt: null,
        nodeAt: null,
        remindAt: null,
        assigneeHints: [],
      };
      uncertainties.delete('payer_ambiguous');
      uncertainties.delete('split_ambiguous');
    }

    if (kind === 'todo') {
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

      // 时间防盲算：缺少可靠原消息时间且文本仅含相对日期（无明确日历日期）时，强制清空日期并标 date_unanchored
      const hasAnyTimestamp = refMsgs.some((m) => Boolean(m.timestamp));
      if (!hasAnyTimestamp && RELATIVE_TIME_RE.test(combinedRefText) && !EXPLICIT_DATE_RE.test(combinedRefText)) {
        payload.dueAt = null;
        payload.nodeAt = null;
        payload.remindAt = null;
        uncertainties.add('date_unanchored');
      }
    } else if (kind === 'finance') {
      let payerHint = typeof payload.payerHint === 'string' && payload.payerHint.trim() ? payload.payerHint.trim() : null;
      let payerFromOriginalAuthor = false;
      // 若模型返回「我/本人/自己」或空，仅在原句作者可靠且唯一时匹配原发言人，严禁默认填转发人
      if (!payerHint || payerHint === '我' || payerHint === '本人' || payerHint === '自己') {
        const reliableAuthors = [...new Set(refMsgs.filter((m) => m.authorReliable).map((m) => m.author))];
        if (reliableAuthors.length === 1) {
          payerHint = reliableAuthors[0];
          payerFromOriginalAuthor = true;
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
          payload.payerFromOriginalAuthor = payerFromOriginalAuthor;
          uncertainties.delete('payer_ambiguous');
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
      kind,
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

function summarizeDupHistory(items: readonly IIntakeBatchItem[]): string {
  const confirmed = items.filter((x) => x.status === 'confirmed');
  const todoCount = confirmed.filter((x) => x.kind === 'todo').length;
  const finCount = confirmed.filter((x) => x.kind === 'finance').length;
  const parts: string[] = [];
  if (todoCount > 0) parts.push(`${todoCount} 条待办`);
  if (finCount > 0) parts.push(`${finCount} 笔账目`);
  if (parts.length === 0) return `共 ${items.length} 项待核对，已确认 0 项`;
  return `已生成 ${parts.join('、')}（共 ${items.length} 项，已确认 ${confirmed.length} 项）`;
}

export function renderBatchSummary(
  batch: Pick<IIntakeBatch, 'batchNo' | 'items' | 'truncated' | 'sourceExportFileId' | 'projectId'> & { _id?: Types.ObjectId },
  projectName: string,
  aiFailed = false,
  timezone = 'Asia/Shanghai',
): string {
  const header = `【整理第 ${batch.batchNo} 批 · ${projectName}】`;
  const lines: string[] = [];

  if (aiFailed) {
    lines.push(`${header}AI 提取暂时不可用`);
    lines.push('原 Markdown 导出文件仍可正常下载，本批次已保存为草稿，可稍后重试或在 ANON 网页手动补充候选行。');
  } else if (batch.items.length === 0) {
    lines.push(`${header}未识别到需要跟进的待办、账目或待补原件。`);
  } else {
    const pendingCount = batch.items.filter((x) => x.status === 'pending').length;
    lines.push(`${header}共 ${batch.items.length} 项待核对${pendingCount !== batch.items.length ? `（剩余 ${pendingCount} 项待处理）` : ''}`);
    lines.push('');
    for (const it of batch.items) {
      const dp = (it.draftPayload ?? {}) as Record<string, unknown>;
      const statusTag = it.status === 'confirmed' ? ' [已确认]' : it.status === 'skipped' ? ' [已跳过]' : '';
      if (it.kind === 'todo') {
        const title = String(dp.title ?? it.excerpt);
        const assignees = Array.isArray(dp.resolvedAssignees)
          ? (dp.resolvedAssignees as RosterEntry[]).map((x) => x.name).join('、')
          : '';
        const extra: string[] = [];
        const dueText = formatDateInTz((dp.dueAt as string | null) ?? (dp.nodeAt as string | null), timezone);
        if (dueText) extra.push(dueText);
        else if (it.uncertainties.includes('date_unanchored')) extra.push('日期未锚定');
        extra.push(assignees ? `负责人：${assignees}` : '负责人待选');
        lines.push(`${it.seq}　[待办] ${title}（${extra.join(' · ')}）${statusTag}`);
      } else if (it.kind === 'finance') {
        const dir = dp.type === 'income' ? '收入草稿' : '支出草稿';
        const amt = String(dp.amount ?? '');
        const note = String(dp.note ?? '');
        const payer = (dp.resolvedPayer as RosterEntry | null)?.name;
        const payerText = payer ? `${payer}${dp.type === 'income' ? '收款' : '垫付'}` : '付款/收款人待确认';
        const splits = Array.isArray(dp.resolvedSplits) ? (dp.resolvedSplits as RosterEntry[]) : [];
        const allocText =
          dp.type === 'income'
            ? ''
            : it.uncertainties.includes('split_ambiguous')
              ? ' · 分摊待确认'
              : splits.length > 0
                ? ` · 均摊：${splits.map((s) => s.name).join('、')}`
                : ' · 公款池';
        lines.push(`${it.seq}　[${dir}] ${note ? `${note} ` : ''}${amt} 元（${payerText}${allocText} · 需「记账 ${it.seq}」单独核对）${statusTag}`);
      } else if (it.kind === 'attachment_pending') {
        const fn = String(dp.filename ?? it.excerpt);
        const size = dp.sizeText ? `（${dp.sizeText}）` : '';
        lines.push(`${it.seq}　[待补原件] ${fn}${size}（未收到文件本体，可回复「补件 ${it.seq}」）${statusTag}`);
      } else {
        lines.push(`${it.seq}　[备忘] ${String(dp.summary ?? it.excerpt)}${statusTag}`);
      }
    }

    if (pendingCount > 0) {
      lines.push('');
      lines.push('指令：确认 1、4｜确认全部（自动拦截账目）｜记账 2｜补件 3｜跳过 4｜改活动｜取消本批');
    }
  }

  if (batch.truncated) {
    lines.push('');
    lines.push('注：部分消息因超出条数或嵌套深度上限被截断，未纳入提取。');
  }
  const webLink = batch._id ? batchWebLink(batch.projectId, batch._id) : null;
  if (webLink) lines.push(`网页核对：${webLink}`);
  if (config.publicBaseUrl && batch.sourceExportFileId) {
    lines.push(`原导出文件：${config.publicBaseUrl}/dl/${batch.sourceExportFileId}`);
  }
  return lines.join('\n');
}

/** 对已有或新建批次在指定活动上下文下执行 AI 提取与落库（单活动花名册隔离） */
export async function extractBatchForProject(
  batch: IntakeBatchDoc,
  project: ProjectDoc,
): Promise<{ batch: IntakeBatchDoc; aiFailed: boolean }> {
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
      pendingDuplicates.set(openid, {
        candidate,
        projectId: String(project._id),
        existingBatchNo: dup.batchNo,
        expiresAt: Date.now() + SELECTION_TTL_MS,
      });
      await reply(
        `【整理第 ${dup.batchNo} 批 · ${project.name}】该段聊天记录此前已整理过（第 ${dup.batchNo} 批，${summarizeDupHistory(dup.items ?? [])}），未重复建批。\n如确需重新提取为新批次，请回复「仍新建」；回复「取消」放弃。`,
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
  activeBatchByOpenid.set(openid, String(done._id));
  pendingFinanceConfirms.delete(openid);
  pendingAttachmentBinds.delete(openid);
  await reply(renderBatchSummary(done, project.name, aiFailed, project.timezone));
}

// --- Q2：FerretDB v2 安全的顶层 rev 乐观锁原子抢占与收口 ---

type ClaimOutcome =
  | { outcome: 'claimed'; batch: IIntakeBatch & { _id: Types.ObjectId }; item: IIntakeBatchItem }
  | { outcome: 'already_confirmed'; targetRef: IIntakeTargetRef | null; item: IIntakeBatchItem }
  | { outcome: 'in_progress'; item: IIntakeBatchItem }
  | { outcome: 'skipped'; item: IIntakeBatchItem }
  | { outcome: 'version_mismatch'; currentVersion: number; item: IIntakeBatchItem }
  | { outcome: 'not_found' };

/** 按 (batchId, seq, confirmVersion) 经 rev 乐观锁原子抢占 pending → confirming（避开 FerretDB 定位符风险） */
export async function claimBatchItemAtomically(
  batchId: Types.ObjectId | string,
  ownerUserId: Types.ObjectId,
  seq: number,
  expectedConfirmVersion: number,
): Promise<ClaimOutcome> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const batch = await IntakeBatch.findOne({ _id: batchId, ownerUserId }).lean();
    if (!batch) return { outcome: 'not_found' };
    const item = batch.items.find((x) => x.seq === seq);
    if (!item) return { outcome: 'not_found' };
    if (item.status === 'confirmed') return { outcome: 'already_confirmed', targetRef: item.targetRef, item };
    if (item.status === 'confirming') return { outcome: 'in_progress', item };
    if (item.status === 'skipped') return { outcome: 'skipped', item };
    if (item.confirmVersion !== expectedConfirmVersion) {
      return { outcome: 'version_mismatch', currentVersion: item.confirmVersion, item };
    }
    if (item.status !== 'pending' && item.status !== 'failed') {
      return { outcome: 'not_found' };
    }

    const nextItems = batch.items.map((x) =>
      x.seq === seq ? { ...x, status: 'confirming' as const, lastError: null } : x,
    );
    const updated = await IntakeBatch.findOneAndUpdate(
      { _id: batch._id, ownerUserId, rev: batch.rev },
      { $set: { items: nextItems, rev: batch.rev + 1 } },
      { returnDocument: 'after' },
    ).lean();
    if (updated) {
      const claimedItem = updated.items.find((x) => x.seq === seq)!;
      return { outcome: 'claimed', batch: updated as IIntakeBatch & { _id: Types.ObjectId }, item: claimedItem };
    }
  }
  return { outcome: 'in_progress', item: { seq } as IIntakeBatchItem };
}

function computeBatchStatusAfterMutation(items: readonly IIntakeBatchItem[], currentStatus: IIntakeBatch['status']): IIntakeBatch['status'] {
  if (currentStatus === 'cancelled' || currentStatus === 'expired') return currentStatus;
  const hasActionable = items.some((x) => x.status === 'pending' || x.status === 'confirming' || x.status === 'failed');
  return hasActionable ? 'ready' : 'completed';
}

export async function finalizeBatchItemAtomically(
  batchId: Types.ObjectId | string,
  ownerUserId: Types.ObjectId,
  seq: number,
  patch: {
    status: 'confirmed' | 'pending' | 'failed';
    targetRef?: IIntakeTargetRef | null;
    lastError?: string | null;
  },
): Promise<(IIntakeBatch & { _id: Types.ObjectId }) | null> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const batch = await IntakeBatch.findOne({ _id: batchId, ownerUserId }).lean();
    if (!batch) return null;
    const nextItems = batch.items.map((x) =>
      x.seq === seq
        ? {
            ...x,
            status: patch.status,
            targetRef: patch.targetRef !== undefined ? patch.targetRef : x.targetRef,
            lastError: patch.lastError !== undefined ? patch.lastError : x.lastError,
          }
        : x,
    );
    const nextStatus = computeBatchStatusAfterMutation(nextItems, batch.status);
    const updated = await IntakeBatch.findOneAndUpdate(
      { _id: batch._id, ownerUserId, rev: batch.rev },
      { $set: { items: nextItems, status: nextStatus, rev: batch.rev + 1 } },
      { returnDocument: 'after' },
    ).lean();
    if (updated) return updated as IIntakeBatch & { _id: Types.ObjectId };
  }
  return null;
}

async function resolveActiveBatchContext(
  openid: string,
  user: UserDoc,
): Promise<{ batch: IntakeBatchDoc; project: ProjectDoc } | { error: string }> {
  const now = new Date();
  const preferredId = activeBatchByOpenid.get(openid);
  let batch: IntakeBatchDoc | null = null;
  if (preferredId && Types.ObjectId.isValid(preferredId)) {
    batch = await IntakeBatch.findOne({
      _id: preferredId,
      ownerUserId: user._id,
      status: { $in: ['ready', 'completed'] },
      projectId: { $ne: null },
      expiresAt: { $gt: now },
    });
  }
  if (!batch) {
    batch = await IntakeBatch.findOne({
      ownerUserId: user._id,
      status: 'ready',
      projectId: { $ne: null },
      expiresAt: { $gt: now },
    }).sort({ updatedAt: -1 });
  }
  if (!batch || !batch.projectId) {
    return { error: '当前没有可处理的整理批次。请先转发聊天记录并回复「整理」。' };
  }
  const project = await Project.findOne({ _id: batch.projectId, status: { $in: ACTIVE_PROJECT_STATUSES } });
  if (!project) {
    return { error: '目标活动已归档或不可用，无法继续操作该批次。' };
  }
  if (!user.isSuperAdmin) {
    const member = await Membership.findOne({ ...ACTIVE_MEMBERSHIP_FILTER, projectId: project._id, userId: user._id }).lean();
    if (!member) {
      return { error: `你已不再是「${project.name}」的成员，无法操作本批次。` };
    }
  }
  activeBatchByOpenid.set(openid, String(batch._id));
  return { batch, project };
}

function isValidRosterEntry(v: unknown): v is RosterEntry {
  if (!v || typeof v !== 'object') return false;
  const o = v as Record<string, unknown>;
  return (o.kind === 'user' || o.kind === 'external') && typeof o.id === 'string' && typeof o.name === 'string';
}

function toPersonRef(entry: RosterEntry): PersonRef {
  return { kind: entry.kind, id: new Types.ObjectId(entry.id) };
}

async function handleConfirmTodoItems(
  openid: string,
  user: UserDoc,
  targetSeqs: number[] | 'all',
  reply: (text: string) => Promise<boolean>,
): Promise<void> {
  const ctx = await resolveActiveBatchContext(openid, user);
  if ('error' in ctx) {
    await reply(ctx.error);
    return;
  }
  const { batch, project } = ctx;
  const header = `${project.name} · 第 ${batch.batchNo} 批`;

  const selectedItems: IIntakeBatchItem[] = [];
  const notFoundSeqs: number[] = [];
  if (targetSeqs === 'all') {
    selectedItems.push(...batch.items.filter((x) => x.status === 'pending' || x.status === 'failed'));
    if (selectedItems.length === 0) {
      await reply(`【${header}】本批已没有待核对项。`);
      return;
    }
  } else {
    for (const seq of targetSeqs) {
      const it = batch.items.find((x) => x.seq === seq);
      if (it) selectedItems.push(it);
      else notFoundSeqs.push(seq);
    }
  }

  const financeBlocked = selectedItems.filter((x) => x.kind === 'finance' && (x.status === 'pending' || x.status === 'failed'));
  const attachNotice = selectedItems.filter((x) => x.kind === 'attachment_pending' && x.status === 'pending');
  const noteOnlyItems = selectedItems.filter((x) => x.kind === 'note_only' && x.status === 'pending');
  const alreadyConfirmed = selectedItems.filter((x) => x.status === 'confirmed');
  const alreadySkipped = selectedItems.filter((x) => x.status === 'skipped');
  const todoTargets = selectedItems.filter((x) => x.kind === 'todo' && (x.status === 'pending' || x.status === 'failed'));

  const outLines: string[] = [`【${header}】处理结果`];

  if (todoTargets.length > 0) {
    const canCreateTodo = await qqCanWrite(user, project, 'todo');
    if (!canCreateTodo) {
      outLines.push(`权限不足：你在「${project.name}」没有创建待办权限（需 todo:create / todo:manage / project:manage），已拦截待办写入。`);
    } else {
      const people = await loadProjectPeople(project._id);
      const activeUserIds = new Set([...people.entries()].map(([id]) => id));
      const activeExternalIds = new Set(
        [...people.externals.values()].filter((e) => !e.archivedAt && !e.linkedUserId).map((e) => String(e._id)),
      );
      const createdLines: string[] = [];
      const failedLines: string[] = [];

      for (const item of todoTargets) {
        const claimed = await claimBatchItemAtomically(batch._id, user._id, item.seq, item.confirmVersion);
        if (claimed.outcome === 'already_confirmed') {
          alreadyConfirmed.push(claimed.item);
          continue;
        }
        if (claimed.outcome !== 'claimed') {
          failedLines.push(`第 ${item.seq} 项状态已变更，未重复处理。`);
          continue;
        }

        const dp = (item.draftPayload ?? {}) as Record<string, unknown>;
        const title = String(dp.title ?? item.excerpt ?? '').trim().slice(0, 200);
        const note = String(dp.note ?? '').trim().slice(0, 1000);
        const dueAt = parseIsoDate(dp.dueAt);
        const nodeAt = parseIsoDate(dp.nodeAt);
        const remindAt = parseIsoDate(dp.remindAt);

        const rawAssignees = Array.isArray(dp.resolvedAssignees) ? dp.resolvedAssignees.filter(isValidRosterEntry) : [];
        const assigneeIds: string[] = [];
        const externalAssigneeIds: string[] = [];
        const assigneeNames: string[] = [];
        for (const a of rawAssignees) {
          if (a.kind === 'user' && activeUserIds.has(a.id)) {
            assigneeIds.push(a.id);
            assigneeNames.push(a.name);
          } else if (a.kind === 'external' && activeExternalIds.has(a.id)) {
            externalAssigneeIds.push(a.id);
            assigneeNames.push(a.name);
          }
        }

        try {
          const todo = await createTodo({
            projectId: project._id,
            title: title || `整理事项 #${item.seq}`,
            assigneeIds,
            externalAssigneeIds,
            dueAt,
            nodeAt,
            remindAt,
            note,
            createdBy: user._id,
            actorName: user.name,
          });
          await finalizeBatchItemAtomically(batch._id, user._id, item.seq, {
            status: 'confirmed',
            targetRef: { kind: 'todo', id: String(todo._id) },
            lastError: null,
          });
          const dateLabel =
            formatDateInTz(dueAt ?? nodeAt ?? remindAt, project.timezone) ??
            (item.uncertainties.includes('date_unanchored') ? '未设日期（日期未锚定）' : '未设日期');
          createdLines.push(
            `✓ 第 ${item.seq} 项：${todo.title}（${dateLabel} · 负责人：${assigneeNames.length ? assigneeNames.join('、') : '暂未指派'}）`,
          );
        } catch (err) {
          const msg = err instanceof Error ? err.message : '创建待办失败';
          await finalizeBatchItemAtomically(batch._id, user._id, item.seq, {
            status: 'failed',
            lastError: msg,
          });
          failedLines.push(`✗ 第 ${item.seq} 项失败：${msg}`);
        }
      }

      if (createdLines.length) {
        outLines.push(`已创建 ${createdLines.length} 条待办（归属：${project.name}）：`);
        outLines.push(...createdLines);
      }
      if (failedLines.length) outLines.push(...failedLines);
    }
  }

  // 严禁静默跳过或偷偷入账：强制明示拦截的账目项
  if (financeBlocked.length > 0) {
    const seqs = financeBlocked.map((x) => x.seq);
    outLines.push(
      `⚠️ 已拦截账目：第 ${seqs.join('、')} 项为账目，需使用「记账 ${seqs[0]}」单独核对后再确认入账（严禁随批量确认入账）。`,
    );
  }
  if (attachNotice.length > 0) {
    const seqs = attachNotice.map((x) => x.seq);
    outLines.push(`📎 第 ${seqs.join('、')} 项为待补原件，请回复「补件 ${seqs[0]}」提交原件或前往网页补充。`);
  }
  if (noteOnlyItems.length > 0) {
    outLines.push(`ℹ️ 第 ${noteOnlyItems.map((x) => x.seq).join('、')} 项为纯备忘，无需落库（可回复「跳过 编号」清除）。`);
  }
  if (alreadyConfirmed.length > 0) {
    outLines.push(`已跳过重复确认：第 ${[...new Set(alreadyConfirmed.map((x) => x.seq))].join('、')} 项此前已确认。`);
  }
  if (alreadySkipped.length > 0) {
    outLines.push(`第 ${alreadySkipped.map((x) => x.seq).join('、')} 项已标记跳过。`);
  }
  if (notFoundSeqs.length > 0) {
    outLines.push(`未找到编号：${notFoundSeqs.join('、')}。`);
  }
  const link = batchWebLink(project._id, batch._id);
  if (link && (financeBlocked.length > 0 || attachNotice.length > 0)) {
    outLines.push(`网页核对：${link}`);
  }
  await reply(outLines.join('\n'));
}

async function handleFinancePreview(
  openid: string,
  user: UserDoc,
  seq: number,
  reply: (text: string) => Promise<boolean>,
): Promise<void> {
  const ctx = await resolveActiveBatchContext(openid, user);
  if ('error' in ctx) {
    await reply(ctx.error);
    return;
  }
  const { batch, project } = ctx;
  const header = `${project.name} · 第 ${batch.batchNo} 批 第 ${seq} 项`;

  if (!(await qqCanWrite(user, project, 'finance'))) {
    await reply(`【${header}】权限不足：你在「${project.name}」没有财务录入权限（需 finance:add / finance:manage / project:manage）。`);
    return;
  }

  const item = batch.items.find((x) => x.seq === seq);
  if (!item) {
    await reply(`【${project.name} · 第 ${batch.batchNo} 批】未找到第 ${seq} 项。`);
    return;
  }
  if (item.kind !== 'finance') {
    const tip = item.kind === 'todo' ? `请使用「确认 ${seq}」创建待办` : item.kind === 'attachment_pending' ? `请使用「补件 ${seq}」` : '该项无需记账';
    await reply(`【${header}】第 ${seq} 项不是账目草稿，${tip}。`);
    return;
  }
  if (item.status === 'confirmed') {
    await reply(`【${header}】该笔账目已于此前确认入账，未重复创建。`);
    return;
  }
  if (item.status === 'skipped') {
    await reply(`【${header}】该项已标记跳过，如需入账请前往网页端恢复或重新录入。`);
    return;
  }

  const dp = (item.draftPayload ?? {}) as Record<string, unknown>;
  const fType = dp.type === 'income' ? 'income' : 'expense';
  let amountCents: number;
  try {
    amountCents = parseFinanceAmount(dp.amount);
  } catch (err) {
    await reply(`【${header}】金额格式无效（${err instanceof Error ? err.message : '无法解析'}），请前往网页修改后再记账。`);
    return;
  }

  const payer = isValidRosterEntry(dp.resolvedPayer) ? dp.resolvedPayer : null;
  const splits = Array.isArray(dp.resolvedSplits) ? dp.resolvedSplits.filter(isValidRosterEntry) : [];
  const note = String(dp.note ?? '').trim();
  const hasSplitAmbiguous = item.uncertainties.includes('split_ambiguous');
  const hasPayerAmbiguous = !payer || item.uncertainties.includes('payer_ambiguous');

  // 检索近 7 天同活动同方向同金额疑似重复账目
  const since = new Date(Date.now() - DUP_TX_WINDOW_MS);
  const recentTxs = await Transaction.find({
    projectId: project._id,
    type: fType,
    amountCents,
    createdAt: { $gte: since },
  })
    .sort({ createdAt: -1 })
    .limit(3)
    .lean();

  const lines: string[] = [
    `【记账核对卡 · ${header}】`,
    `活动：${project.name}`,
    `方向：${fType === 'income' ? '收入' : '支出'}`,
    `金额：${formatCentsYuan(amountCents)} 元`,
  ];

  if (hasPayerAmbiguous) {
    const hintStr = typeof dp.payerHint === 'string' && dp.payerHint ? `（原文本提及「${dp.payerHint}」，未在当前活动花名册唯一匹配）` : '（合并转发中缺少可靠原发言人）';
    lines.push(`${fType === 'income' ? '收款人' : '付款人'}：待确认${hintStr}，严禁自动套用转发人「${user.name}」`);
  } else {
    const roleHint =
      payer!.kind === 'user' && payer!.id === user._id.toString()
        ? '与你本人一致'
        : `原消息发言人/经手人，非转发人「${user.name}」`;
    lines.push(`${fType === 'income' ? '收款人' : '付款人'}：${payer!.name}（${roleHint}）`);
  }

  if (fType === 'expense') {
    if (hasSplitAmbiguous) {
      lines.push('分摊方式：待确认（部分分摊人未在当前活动唯一匹配，请前往网页核对）');
    } else if (splits.length > 0) {
      lines.push(`分摊方式：指定成员均摊（${splits.map((s) => s.name).join('、')}）`);
    } else {
      lines.push('分摊方式：公款池');
    }
  }

  lines.push(`事由：${note || '（无）'}`);
  if (fType === 'expense') lines.push('凭证状态：待补凭证（入账后可通过网页或补件补充）');

  if (recentTxs.length > 0) {
    const people = await loadProjectPeople(project._id);
    const userNames = new Map(people.entries());
    const dupDesc = recentTxs
      .map((t) => {
        const pn = t.payerUserId
          ? userNames.get(String(t.payerUserId)) ?? '未知'
          : t.payerExternalMemberId
            ? people.externals.get(String(t.payerExternalMemberId))?.name ?? '未知'
            : '未知';
        const samePayer =
          payer &&
          ((payer.kind === 'user' && t.payerUserId && String(t.payerUserId) === payer.id) ||
            (payer.kind === 'external' && t.payerExternalMemberId && String(t.payerExternalMemberId) === payer.id));
        return `${t.note || '无事由'}（${pn}${samePayer ? '·同经手人' : ''}）`;
      })
      .join('；');
    lines.push(`⚠️ 疑似重复账目：近 7 天已有 ${recentTxs.length} 笔同额${fType === 'income' ? '收入' : '支出'}：${dupDesc}`);
  }

  const link = batchWebLink(project._id, batch._id);
  if (hasPayerAmbiguous || hasSplitAmbiguous) {
    pendingFinanceConfirms.delete(openid);
    lines.push('');
    lines.push('当前存在待确认人员，请先到网页端选定经手人/分摊方式后再入账。');
    if (link) lines.push(`网页核对：${link}`);
    await reply(lines.join('\n'));
    return;
  }

  pendingFinanceConfirms.set(openid, {
    batchId: String(batch._id),
    batchNo: batch.batchNo,
    seq,
    confirmVersion: item.confirmVersion,
    expiresAt: Date.now() + SELECTION_TTL_MS,
  });

  lines.push(`确认码：v${item.confirmVersion}（10 分钟内有效；草稿变更后原确认码自动失效）`);
  lines.push('');
  lines.push(`核对无误请回复「确认记账 ${seq}」（或「确认记账 ${seq} v${item.confirmVersion}」）落账；回复「跳过 ${seq}」放弃。`);
  if (link) lines.push(`复杂分摊/改人请点网页：${link}`);
  await reply(lines.join('\n'));
}

async function handleFinanceConfirm(
  openid: string,
  user: UserDoc,
  seq: number,
  explicitVersion: number | undefined,
  reply: (text: string) => Promise<boolean>,
): Promise<void> {
  const ctx = await resolveActiveBatchContext(openid, user);
  if ('error' in ctx) {
    await reply(ctx.error);
    return;
  }
  const { batch, project } = ctx;
  const header = `${project.name} · 第 ${batch.batchNo} 批 第 ${seq} 项`;
  const item = batch.items.find((x) => x.seq === seq);
  if (!item) {
    await reply(`【${project.name} · 第 ${batch.batchNo} 批】未找到第 ${seq} 项。`);
    return;
  }
  if (item.kind !== 'finance') {
    await reply(`【${header}】第 ${seq} 项不是账目草稿。`);
    return;
  }

  // 幂等优先：若同一 webhook 确认指令重投时已落账，直接幂等回报绝不二次入账
  if (item.status === 'confirmed') {
    pendingFinanceConfirms.delete(openid);
    await reply(`【${header}】该笔账目已确认入账（账目编号 ${item.targetRef?.id ?? '-'}），未重复入账。`);
    return;
  }
  if (item.status === 'confirming') {
    await reply(`【${header}】正在入账处理中，请勿重复提交。`);
    return;
  }
  if (item.status === 'skipped') {
    await reply(`【${header}】该项已标记跳过，未入账。`);
    return;
  }

  // 核验二次确认前置预览状态与 confirmVersion 绑定
  const pending = pendingFinanceConfirms.get(openid);
  if (!pending || pending.expiresAt <= Date.now() || pending.batchId !== String(batch._id) || pending.seq !== seq) {
    if (pending && pending.expiresAt <= Date.now()) pendingFinanceConfirms.delete(openid);
    await reply(`【${header}】请先回复「记账 ${seq}」查看完整核对卡，核对无误后再回复「确认记账 ${seq}」。`);
    return;
  }

  const expectedVersion = explicitVersion ?? pending.confirmVersion;
  if (expectedVersion !== item.confirmVersion || pending.confirmVersion !== item.confirmVersion) {
    pendingFinanceConfirms.delete(openid);
    await reply(
      `【${header}】该项草稿已被修改（当前版本 v${item.confirmVersion}），先前核对卡已失效。请重新回复「记账 ${seq}」查看最新内容后再确认。`,
    );
    return;
  }

  // 落库瞬间复核实时财务写入权限
  if (!(await qqCanWrite(user, project, 'finance'))) {
    pendingFinanceConfirms.delete(openid);
    await reply(`【${header}】权限不足：你在「${project.name}」的财务录入权限已变更，本次入账已拦截。`);
    return;
  }

  const dp = (item.draftPayload ?? {}) as Record<string, unknown>;
  const fType = dp.type === 'income' ? 'income' : 'expense';
  const payer = isValidRosterEntry(dp.resolvedPayer) ? dp.resolvedPayer : null;
  if (!payer || item.uncertainties.includes('payer_ambiguous')) {
    pendingFinanceConfirms.delete(openid);
    await reply(`【${header}】付款/收款人尚未确认，严禁默认套用转发人。请前往网页端选定后再入账。`);
    return;
  }
  if (item.uncertainties.includes('split_ambiguous')) {
    pendingFinanceConfirms.delete(openid);
    await reply(`【${header}】分摊人员尚未确认，请前往网页端选定后再入账。`);
    return;
  }

  let amountCents: number;
  try {
    amountCents = parseFinanceAmount(dp.amount);
  } catch (err) {
    await reply(`【${header}】金额无效：${err instanceof Error ? err.message : '格式错误'}。`);
    return;
  }

  const splits = Array.isArray(dp.resolvedSplits) ? dp.resolvedSplits.filter(isValidRosterEntry) : [];
  const allocation: TransactionAllocation | undefined =
    fType === 'expense'
      ? splits.length > 0
        ? { mode: 'equal', entries: splits.map((s) => ({ person: toPersonRef(s) })) }
        : { mode: 'pool', entries: [] }
      : undefined;

  // 按 (batchId, seq, confirmVersion) 原子抢占 pending → confirming
  const claimed = await claimBatchItemAtomically(batch._id, user._id, seq, expectedVersion);
  if (claimed.outcome === 'already_confirmed') {
    pendingFinanceConfirms.delete(openid);
    await reply(`【${header}】该笔账目已确认入账（账目编号 ${claimed.targetRef?.id ?? '-'}），未重复入账。`);
    return;
  }
  if (claimed.outcome === 'in_progress') {
    await reply(`【${header}】正在入账处理中，请勿重复提交。`);
    return;
  }
  if (claimed.outcome === 'version_mismatch') {
    pendingFinanceConfirms.delete(openid);
    await reply(
      `【${header}】草稿版本已更新为 v${claimed.currentVersion}，原确认码已失效，请重新发送「记账 ${seq}」。`,
    );
    return;
  }
  if (claimed.outcome !== 'claimed') {
    await reply(`【${header}】当前状态不可入账。`);
    return;
  }

  try {
    const tx = await createFinanceEntry({
      projectId: project._id,
      userId: user._id.toString(),
      userName: user.name,
      type: fType,
      amountCents,
      note: String(dp.note ?? '').trim() || `整理第 ${batch.batchNo} 批第 ${seq} 项`,
      payer: toPersonRef(payer),
      allocation,
    });
    await finalizeBatchItemAtomically(batch._id, user._id, seq, {
      status: 'confirmed',
      targetRef: { kind: 'transaction', id: String(tx._id) },
      lastError: null,
    });
    pendingFinanceConfirms.delete(openid);
    const allocLabel =
      fType === 'income'
        ? ''
        : allocation?.mode === 'equal'
          ? `，均摊：${splits.map((s) => s.name).join('、')}`
          : '，公款池';
    await reply(
      `【${header}】已入账：${fType === 'income' ? '收入' : '支出'} ${formatCentsYuan(amountCents)} 元（${payer.name}${fType === 'income' ? '收款' : '垫付'}${allocLabel}，事由：${tx.note}）。`,
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : '入账失败';
    await finalizeBatchItemAtomically(batch._id, user._id, seq, {
      status: 'failed',
      lastError: msg,
    });
    pendingFinanceConfirms.delete(openid);
    await reply(`【${header}】入账失败：${msg}。可修正后重新回复「记账 ${seq}」重试。`);
  }
}

async function handleAttachmentBind(
  openid: string,
  user: UserDoc,
  seq: number,
  reply: (text: string) => Promise<boolean>,
): Promise<void> {
  const ctx = await resolveActiveBatchContext(openid, user);
  if ('error' in ctx) {
    await reply(ctx.error);
    return;
  }
  const { batch, project } = ctx;
  const header = `${project.name} · 第 ${batch.batchNo} 批 第 ${seq} 项`;
  const item = batch.items.find((x) => x.seq === seq);
  if (!item) {
    await reply(`【${project.name} · 第 ${batch.batchNo} 批】未找到第 ${seq} 项。`);
    return;
  }
  if (item.kind !== 'attachment_pending' && item.kind !== 'finance') {
    await reply(`【${header}】该项不支持补件，仅待补原件或账目行可绑定补件。`);
    return;
  }
  if (item.status === 'skipped') {
    await reply(`【${header}】该项已标记跳过，无需补件。`);
    return;
  }
  const dp = (item.draftPayload ?? {}) as Record<string, unknown>;
  const filename =
    item.kind === 'attachment_pending'
      ? String(dp.filename ?? item.excerpt)
      : `${String(dp.note ?? '账目')}凭证`;

  pendingAttachmentBinds.set(openid, {
    batchId: String(batch._id),
    batchNo: batch.batchNo,
    projectId: String(project._id),
    seq,
    filename,
    expiresAt: Date.now() + SELECTION_TTL_MS,
  });

  const link = batchWebLink(project._id, batch._id);
  const lines = [
    `【${header}】已绑定补件会话（10 分钟内有效）`,
    `目标：${filename}`,
    '请直接在此私聊发送原件/凭证图片，或点击网页链接上传归属（发送「取消补件」解除绑定）。',
  ];
  if (link) lines.push(`网页补交：${link}`);
  await reply(lines.join('\n'));
}

async function handleSkipItems(
  openid: string,
  user: UserDoc,
  seqs: number[],
  reply: (text: string) => Promise<boolean>,
): Promise<void> {
  const ctx = await resolveActiveBatchContext(openid, user);
  if ('error' in ctx) {
    await reply(ctx.error);
    return;
  }
  const { batch, project } = ctx;
  const header = `${project.name} · 第 ${batch.batchNo} 批`;

  const skippedNow: number[] = [];
  const preservedConfirmed: number[] = [];
  const notFound: number[] = [];

  for (let attempt = 0; attempt < 5; attempt++) {
    const fresh = await IntakeBatch.findOne({ _id: batch._id, ownerUserId: user._id }).lean();
    if (!fresh) break;
    skippedNow.length = 0;
    preservedConfirmed.length = 0;
    notFound.length = 0;
    const seqSet = new Set(seqs);
    const existingSet = new Set(fresh.items.map((x) => x.seq));
    for (const s of seqs) {
      if (!existingSet.has(s)) notFound.push(s);
    }
    const nextItems = fresh.items.map((x) => {
      if (!seqSet.has(x.seq)) return x;
      if (x.status === 'confirmed') {
        preservedConfirmed.push(x.seq);
        return x;
      }
      if (x.status === 'pending' || x.status === 'failed') {
        skippedNow.push(x.seq);
        return { ...x, status: 'skipped' as const };
      }
      return x;
    });
    const nextStatus = computeBatchStatusAfterMutation(nextItems, fresh.status);
    const updated = await IntakeBatch.findOneAndUpdate(
      { _id: fresh._id, ownerUserId: user._id, rev: fresh.rev },
      { $set: { items: nextItems, status: nextStatus, rev: fresh.rev + 1 } },
      { returnDocument: 'after' },
    ).lean();
    if (updated) break;
  }

  const pf = pendingFinanceConfirms.get(openid);
  if (pf && pf.batchId === String(batch._id) && skippedNow.includes(pf.seq)) pendingFinanceConfirms.delete(openid);
  const pa = pendingAttachmentBinds.get(openid);
  if (pa && pa.batchId === String(batch._id) && skippedNow.includes(pa.seq)) pendingAttachmentBinds.delete(openid);

  const lines: string[] = [`【${header}】`];
  if (skippedNow.length) lines.push(`已跳过第 ${skippedNow.join('、')} 项草稿。`);
  if (preservedConfirmed.length) {
    lines.push(`第 ${preservedConfirmed.join('、')} 项此前已确认生效，跳过指令不会删除已生成的待办或账目。`);
  }
  if (notFound.length) lines.push(`未找到编号：${notFound.join('、')}。`);
  if (lines.length === 1) lines.push('指定编号均无需更改。');
  await reply(lines.join('\n'));
}

async function handleCancelBatch(
  openid: string,
  user: UserDoc,
  reply: (text: string) => Promise<boolean>,
): Promise<void> {
  const ctx = await resolveActiveBatchContext(openid, user);
  if ('error' in ctx) {
    await reply(ctx.error);
    return;
  }
  const { batch, project } = ctx;
  const header = `${project.name} · 第 ${batch.batchNo} 批`;

  let cancelledPending = 0;
  let preservedConfirmed = 0;
  for (let attempt = 0; attempt < 5; attempt++) {
    const fresh = await IntakeBatch.findOne({ _id: batch._id, ownerUserId: user._id }).lean();
    if (!fresh) break;
    cancelledPending = 0;
    preservedConfirmed = 0;
    const nextItems = fresh.items.map((x) => {
      if (x.status === 'confirmed') {
        preservedConfirmed++;
        return x;
      }
      if (x.status === 'pending' || x.status === 'failed') {
        cancelledPending++;
        return { ...x, status: 'skipped' as const };
      }
      return x;
    });
    const updated = await IntakeBatch.findOneAndUpdate(
      { _id: fresh._id, ownerUserId: user._id, rev: fresh.rev },
      { $set: { items: nextItems, status: 'cancelled', rev: fresh.rev + 1 } },
      { returnDocument: 'after' },
    ).lean();
    if (updated) break;
  }

  activeBatchByOpenid.delete(openid);
  pendingFinanceConfirms.delete(openid);
  pendingAttachmentBinds.delete(openid);
  pendingProjectSwitches.delete(openid);

  const tail =
    preservedConfirmed > 0
      ? `此前已确认生效的 ${preservedConfirmed} 项正式待办/账目均保留不受影响。`
      : '本批无已落库正式记录。';
  await reply(`【${header}】已取消本批剩余 ${cancelledPending} 项待核对草稿。${tail}`);
}

async function handleStartSwitchProject(
  openid: string,
  user: UserDoc,
  reply: (text: string) => Promise<boolean>,
): Promise<void> {
  const ctx = await resolveActiveBatchContext(openid, user);
  if ('error' in ctx) {
    await reply(ctx.error);
    return;
  }
  const { batch, project } = ctx;
  const header = `${project.name} · 第 ${batch.batchNo} 批`;
  const confirmedCount = batch.items.filter((x) => x.status === 'confirmed').length;
  if (confirmedCount > 0) {
    await reply(
      `【${header}】本批已有 ${confirmedCount} 项确认落库，不支持直接切换活动；如需整理到其他活动，请重新转发并回复「整理」。`,
    );
    return;
  }

  const projects = (await listEligibleProjects(user)).filter((p) => String(p._id) !== String(project._id));
  if (projects.length === 0) {
    await reply(`【${header}】当前没有其他可切换的进行中活动。`);
    return;
  }

  pendingProjectSwitches.set(openid, {
    batchId: String(batch._id),
    batchNo: batch.batchNo,
    projectIds: projects.map((p) => String(p._id)),
    expiresAt: Date.now() + SELECTION_TTL_MS,
  });
  const listText = projects.map((p, i) => `${i + 1}. ${p.name}`).join('\n');
  await reply(
    `【${header} · 切换目标活动】\n切换后将清空已匹配人员与旧关联并按新活动花名册重新提取。请回复序号（0 取消）：\n${listText}`,
  );
}

/**
 * C2C 私聊整理入口分发：返回 true 表示本模块已消费该消息。
 * - 不消费「帮助」、绑定码、收集模式、交件、物料上传与单条录单的裸「确认」；
 * - 仅接受稳定绑定个人账号（qqOpenId）的私聊指令。
 */
export async function handleQqIntakeBatch(d: QqMessage): Promise<boolean> {
  if (d.group_openid) return false;
  const openid = d.author?.user_openid;
  if (!openid) return false;
  const content = (d.content ?? '').trim();
  const reply = (text: string) => (d.id ? sendC2CMessage(openid, text, { msgId: d.id }) : Promise.resolve(false));

  // 0. 活跃补件会话中收到附件（或取消补件）
  if (content === '取消补件') {
    const bind = getPendingAttachmentBind(openid);
    if (!bind) {
      await reply('当前没有进行中的补件绑定。');
      return true;
    }
    pendingAttachmentBinds.delete(openid);
    await reply(`已取消第 ${bind.batchNo} 批第 ${bind.seq} 项的补件绑定。`);
    return true;
  }
  const activeBind = getPendingAttachmentBind(openid);
  if (activeBind && Array.isArray(d.attachments) && d.attachments.length > 0) {
    const link = batchWebLink(activeBind.projectId, activeBind.batchId);
    pendingAttachmentBinds.delete(openid);
    const lines = [
      `【第 ${activeBind.batchNo} 批 第 ${activeBind.seq} 项】已收到你发来的附件（目标：${activeBind.filename}）。`,
      '为确保归属（物料版本/账目凭证/舞台正式件）与权限核验准确，请在网页端确认最终去向（不会自动创建空版本或全员可见文件）。',
    ];
    if (link) lines.push(`网页确认归属：${link}`);
    await reply(lines.join('\n'));
    return true;
  }

  if (!content) return false;

  // 1. 切换目标活动二次选择（「改活动」后回复序号）
  const switchPending = pendingProjectSwitches.get(openid);
  if (switchPending) {
    if (switchPending.expiresAt <= Date.now()) {
      pendingProjectSwitches.delete(openid);
    } else if (content === '0' || content === '取消') {
      pendingProjectSwitches.delete(openid);
      await reply(`已取消第 ${switchPending.batchNo} 批的活动切换，保持原活动不变。`);
      return true;
    } else if (/^\d+$/.test(content)) {
      const idx = Number(content) - 1;
      if (idx < 0 || idx >= switchPending.projectIds.length) {
        await reply(`请输入 1–${switchPending.projectIds.length} 之间的序号（回复 0 取消）。`);
        return true;
      }
      pendingProjectSwitches.delete(openid);
      const user = await resolveQqUser(d);
      if (!user) {
        await reply('账号绑定状态已变化，请重新在 ANON「个人资料」页绑定后再操作。');
        return true;
      }
      const batch = await IntakeBatch.findOne({ _id: switchPending.batchId, ownerUserId: user._id });
      if (!batch || batch.status === 'cancelled' || batch.status === 'expired') {
        await reply('该整理批次已失效或被取消。');
        return true;
      }
      if (batch.items.some((x) => x.status === 'confirmed')) {
        await reply('本批已有确认生效的记录，无法切换活动。');
        return true;
      }
      const projects = await listEligibleProjects(user);
      const targetProject = projects.find((p) => String(p._id) === switchPending.projectIds[idx]);
      if (!targetProject) {
        await reply('目标活动已不可用或你已不再是该活动成员，切换已取消。');
        return true;
      }
      pendingFinanceConfirms.delete(openid);
      pendingAttachmentBinds.delete(openid);
      const { batch: done, aiFailed } = await extractBatchForProject(batch, targetProject);
      activeBatchByOpenid.set(openid, String(done._id));
      await reply(renderBatchSummary(done, targetProject.name, aiFailed, targetProject.timezone));
      return true;
    }
  }

  // 2. 重复转发二次确认（回复「仍新建」或「取消」/0）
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
      await reply(`已取消新建，继续保留第 ${dupPending.existingBatchNo} 批记录。`);
      return true;
    }
  }

  // 3. 多活动待选状态（仅消费纯数字序号或「取消」；不抢占「帮助」等其他命令）
  const sel = pendingSelections.get(openid);
  if (sel) {
    if (sel.expiresAt <= Date.now()) {
      pendingSelections.delete(openid);
      await IntakeBatch.updateOne({ _id: sel.batchId, status: 'awaiting_project' }, { $set: { status: 'expired' } }).catch(() => {});
    } else if (content === '0' || content === '取消') {
      pendingSelections.delete(openid);
      await IntakeBatch.updateOne({ _id: sel.batchId, status: 'awaiting_project' }, { $set: { status: 'cancelled' } }).catch(() => {});
      await reply(`已取消第 ${sel.batchNo} 批整理（原导出 Markdown 文件仍保留）。`);
      return true;
    } else if (/^\d+$/.test(content)) {
      const idx = Number(content) - 1;
      if (idx < 0 || idx >= sel.projectIds.length) {
        await reply(`请输入 1–${sel.projectIds.length} 之间的序号（回复 0 取消）。`);
        return true;
      }
      pendingSelections.delete(openid);
      const user = await resolveQqUser(d);
      if (!user) {
        await reply('账号绑定状态已变化，请重新在 ANON「个人资料」页绑定后再整理。');
        return true;
      }
      const batch = await IntakeBatch.findOne({ _id: sel.batchId, ownerUserId: user._id });
      if (!batch || batch.status !== 'awaiting_project') {
        await reply('该整理批次已失效，请重新回复「整理」。');
        return true;
      }
      const projects = await listEligibleProjects(user);
      const targetProject = projects.find((p) => String(p._id) === sel.projectIds[idx]);
      if (!targetProject) {
        batch.status = 'cancelled';
        await batch.save();
        await reply('目标活动已不可用或你已不再是该活动成员，本次整理已取消。');
        return true;
      }

      // 选定活动后再做同活动源摘要查重
      const dup = await IntakeBatch.findOne({
        _id: { $ne: batch._id },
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
          `【整理第 ${dup.batchNo} 批 · ${targetProject.name}】该段聊天记录此前已整理过（第 ${dup.batchNo} 批，${summarizeDupHistory(dup.items ?? [])}），未重复建批。${cand ? '\n如确需重新提取为新批次，请回复「仍新建」；回复「取消」放弃。' : ''}`,
        );
        return true;
      }

      const { batch: done, aiFailed } = await extractBatchForProject(batch, targetProject);
      activeBatchByOpenid.set(openid, String(done._id));
      pendingFinanceConfirms.delete(openid);
      pendingAttachmentBinds.delete(openid);
      await reply(renderBatchSummary(done, targetProject.name, aiFailed, targetProject.timezone));
      return true;
    }
  }

  // 4. Q2 私聊按编号确认、账目单独核对、补件、跳过、取消本批与改活动
  const confirmFinanceMatch = /^确认记账\s*(\d+)(?:\s*[vV#](\d+))?$/.exec(content);
  if (confirmFinanceMatch) {
    const user = await resolveQqUser(d);
    if (!user) {
      await reply('请先在 ANON「个人资料」页绑定个人账号后再操作整理批次。');
      return true;
    }
    const seq = Number(confirmFinanceMatch[1]);
    const ver = confirmFinanceMatch[2] ? Number(confirmFinanceMatch[2]) : undefined;
    await handleFinanceConfirm(openid, user, seq, ver, reply);
    return true;
  }

  const previewFinanceMatch = /^记账\s*(\d+)$/.exec(content);
  if (previewFinanceMatch) {
    const user = await resolveQqUser(d);
    if (!user) {
      await reply('请先在 ANON「个人资料」页绑定个人账号后再核对账目。');
      return true;
    }
    await handleFinancePreview(openid, user, Number(previewFinanceMatch[1]), reply);
    return true;
  }

  if (content === '确认全部') {
    const user = await resolveQqUser(d);
    if (!user) {
      await reply('请先在 ANON「个人资料」页绑定个人账号后再操作整理批次。');
      return true;
    }
    await handleConfirmTodoItems(openid, user, 'all', reply);
    return true;
  }

  const confirmTodoMatch = /^确认\s+([\d\s,，、]+)$/.exec(content);
  if (confirmTodoMatch) {
    const seqs = parseSeqList(confirmTodoMatch[1]);
    if (seqs.length > 0) {
      const user = await resolveQqUser(d);
      if (!user) {
        await reply('请先在 ANON「个人资料」页绑定个人账号后再操作整理批次。');
        return true;
      }
      await handleConfirmTodoItems(openid, user, seqs, reply);
      return true;
    }
  }

  const attachBindMatch = /^补件\s*(\d+)$/.exec(content);
  if (attachBindMatch) {
    const user = await resolveQqUser(d);
    if (!user) {
      await reply('请先在 ANON「个人资料」页绑定个人账号后再绑定补件。');
      return true;
    }
    await handleAttachmentBind(openid, user, Number(attachBindMatch[1]), reply);
    return true;
  }

  const skipMatch = /^跳过\s+([\d\s,，、]+)$/.exec(content);
  if (skipMatch) {
    const seqs = parseSeqList(skipMatch[1]);
    if (seqs.length > 0) {
      const user = await resolveQqUser(d);
      if (!user) {
        await reply('请先在 ANON「个人资料」页绑定个人账号后再操作整理批次。');
        return true;
      }
      await handleSkipItems(openid, user, seqs, reply);
      return true;
    }
  }

  if (content === '取消本批') {
    const user = await resolveQqUser(d);
    if (!user) {
      await reply('请先在 ANON「个人资料」页绑定个人账号后再操作整理批次。');
      return true;
    }
    await handleCancelBatch(openid, user, reply);
    return true;
  }

  if (content === '改活动') {
    const user = await resolveQqUser(d);
    if (!user) {
      await reply('请先在 ANON「个人资料」页绑定个人账号后再操作整理批次。');
      return true;
    }
    await handleStartSwitchProject(openid, user, reply);
    return true;
  }

  // 5. 显式触发「整理」或「整理 <导出序号>」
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
