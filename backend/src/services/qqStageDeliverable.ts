import crypto from 'crypto';
import path from 'path';
import type { Types } from 'mongoose';
import { File } from '../models/File';
import { ACTIVE_MEMBERSHIP_FILTER, Membership } from '../models/Membership';
import { Project } from '../models/Project';
import { StageDeliverable } from '../models/StageDeliverable';
import { StageSignup } from '../models/StageSignup';
import { ACTIVE_USER_FILTER, User } from '../models/User';
import { downloadQqAttachment, QQ_FILE_LIMIT } from './qqAttachments';
import { sendC2CMessage } from './qqApi';
import { addDeliverableCandidateVersion } from './stageDeliverables';
import { storeBuffer } from './storage';

const TTL = 15 * 60 * 1000;
const TRIGGER_WORDS = new Set(['交件', '舞台收件', '提交正式件']);
const CANCEL_WORDS = new Set(['取消交件', '取消']);

type Step = 'pick_project' | 'pick_batch' | 'input_code' | 'pick_deliverable' | 'wait_file' | 'confirm';

interface StagedFile {
  filename: string;
  mime: string;
  buffer: Buffer;
  sha256: string;
}

interface Session {
  openid: string;
  userId: Types.ObjectId | null;
  userName: string;
  isAuthorizedActor: boolean;
  step: Step;
  projectOptions: Array<{ id: string; name: string }>;
  projectId?: string;
  projectName?: string;
  batchOptions: Array<{ id: string; name: string }>;
  signupId?: string;
  signupName?: string;
  itemId?: string;
  itemCode?: string;
  itemName?: string;
  deliverableOptions: Array<{ id: string; title: string; adoptedVersion: number | null }>;
  deliverableId?: string;
  deliverableTitle?: string;
  stagedFile?: StagedFile;
  expiresAt: number;
}

const sessions = new Map<string, Session>();

export interface QqC2cPayloadLike {
  id?: string;
  author?: { user_openid?: string };
  content?: string;
  attachments?: unknown[];
}

export function clearQqStageDeliverable(d: QqC2cPayloadLike): void {
  const openid = d.author?.user_openid;
  if (openid) sessions.delete(openid);
}

export function hasQqStageDeliverable(d: QqC2cPayloadLike): boolean {
  const openid = d.author?.user_openid;
  if (!openid) return false;
  const s = sessions.get(openid);
  if (!s) return false;
  if (s.expiresAt <= Date.now()) {
    sessions.delete(openid);
    return false;
  }
  return true;
}

function fmtSize(bytes: number): string {
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

async function resolveDeliverableChoices(projectId: string, signupId: string, itemId: string) {
  const rows = await StageDeliverable.find({
    projectId,
    signupId,
    signupItemId: itemId,
    status: { $nin: ['closed', 'waived'] },
  }).lean();
  return rows.map((d) => ({
    id: d._id.toString(),
    title: d.title,
    adoptedVersion: d.adoptedVersion ?? null,
  }));
}

async function loadAccessibleBatches(userId: Types.ObjectId, isSuperAdmin: boolean, projectId: string) {
  const project = await Project.findById(projectId).lean();
  if (!project) return [];
  const mem = await Membership.findOne({ projectId, userId, ...ACTIVE_MEMBERSHIP_FILTER }).lean();
  const perms = new Set(project.roles.find((r) => r.name === mem?.roleName)?.permissions ?? []);
  const isStageAdmin = isSuperAdmin || perms.has('project:manage') || perms.has('tools:manage');
  const batches = await StageSignup.find({ projectId }).sort({ startAt: 1 }).lean();
  return batches.filter(
    (b) => isStageAdmin || (b.assignments?.managerUserIds ?? []).some((id) => id.equals(userId)),
  );
}

async function startSession(openid: string, reply: (text: string) => Promise<boolean>): Promise<boolean> {
  const user = await User.findOne({ ...ACTIVE_USER_FILTER, qqOpenId: openid }).lean();
  if (user) {
    const memberships = await Membership.find({ userId: user._id, ...ACTIVE_MEMBERSHIP_FILTER }).lean();
    const projIds = memberships.map((m) => m.projectId);
    const projects = user.isSuperAdmin
      ? await Project.find({}, { name: 1 }).sort({ createdAt: -1 }).lean()
      : await Project.find({ _id: { $in: projIds } }, { name: 1 }).sort({ createdAt: -1 }).lean();
    const managedProjects: Array<{ id: string; name: string }> = [];
    for (const p of projects) {
      const batches = await loadAccessibleBatches(user._id, Boolean(user.isSuperAdmin), p._id.toString());
      if (batches.length > 0) managedProjects.push({ id: p._id.toString(), name: p.name });
    }
    if (managedProjects.length > 0) {
      const sess: Session = {
        openid,
        userId: user._id,
        userName: user.name,
        isAuthorizedActor: false,
        step: 'pick_project',
        projectOptions: managedProjects,
        batchOptions: [],
        deliverableOptions: [],
        expiresAt: Date.now() + TTL,
      };
      sessions.set(openid, sess);
      if (managedProjects.length === 1) {
        sess.projectId = managedProjects[0].id;
        sess.projectName = managedProjects[0].name;
        const batches = await loadAccessibleBatches(user._id, Boolean(user.isSuperAdmin), sess.projectId);
        sess.batchOptions = batches.map((b) => ({ id: b._id.toString(), name: b.name }));
        if (sess.batchOptions.length === 1) {
          sess.signupId = sess.batchOptions[0].id;
          sess.signupName = sess.batchOptions[0].name;
          sess.step = 'input_code';
          await reply(`已进入「${sess.projectName} · ${sess.signupName}」正式件收件，请发送节目编号（如 S17）。回复「取消交件」可退出。`);
          return true;
        }
        sess.step = 'pick_batch';
        const lines = sess.batchOptions.map((b, i) => `${i + 1}. ${b.name}`);
        await reply(`已选活动「${sess.projectName}」，请回复序号选择报名批次：\n${lines.join('\n')}`);
        return true;
      }
      const lines = managedProjects.map((p, i) => `${i + 1}. ${p.name}`);
      await reply(`请选择要收正式件的活动序号：\n${lines.join('\n')}\n回复「取消交件」可退出。`);
      return true;
    }
  }

  // 非负责人：仅允许「经负责人绑定进 authorizedQqOpenIds」的对接人提交本人已录用节目
  const authSignups = await StageSignup.find({ 'items.authorizedQqOpenIds': openid }).lean();
  const matched: Array<{ projectId: string; projectName: string; signupId: string; signupName: string; itemId: string; code: string; name: string }> = [];
  for (const s of authSignups) {
    const p = await Project.findById(s.projectId, { name: 1 }).lean();
    for (const it of s.items) {
      if (it.status === 'approved' && !it.withdrawnAt && (it.authorizedQqOpenIds ?? []).includes(openid)) {
        matched.push({
          projectId: s.projectId.toString(),
          projectName: p?.name ?? '',
          signupId: s._id.toString(),
          signupName: s.name,
          itemId: it._id.toString(),
          code: it.code ?? '',
          name: it.name,
        });
      }
    }
  }
  if (matched.length === 0) {
    await reply('当前 QQ 未获正式件提交授权，请向活动负责人确认绑定或索取专属补交链接提交。');
    return true;
  }
  const first = matched[0];
  const delivs = await resolveDeliverableChoices(first.projectId, first.signupId, first.itemId);
  if (delivs.length === 0) {
    await reply(`节目「${first.code || first.name}」当前没有可接收的正式交付项。`);
    return true;
  }
  sessions.set(openid, {
    openid,
    userId: user?._id ?? null,
    userName: user?.name ?? `QQ授权对接(${first.code || first.name})`,
    isAuthorizedActor: true,
    step: 'pick_deliverable',
    projectOptions: [],
    projectId: first.projectId,
    projectName: first.projectName,
    batchOptions: [],
    signupId: first.signupId,
    signupName: first.signupName,
    itemId: first.itemId,
    itemCode: first.code,
    itemName: first.name,
    deliverableOptions: delivs,
    expiresAt: Date.now() + TTL,
  });
  const lines = delivs.map((d, i) => `${i + 1}. ${d.title}${d.adoptedVersion ? `（现采用 v${d.adoptedVersion}，新交存为候选版）` : ''}`);
  await reply(`已匹配授权节目「${first.projectName} · ${first.code} ${first.name}」，请回复交付项序号：\n${lines.join('\n')}`);
  return true;
}

/** C2C 私聊正式件收件入口（独立于 qqMaterials.ts；返回 true 表示已消费消息） */
export async function handleQqStageDeliverable(d: QqC2cPayloadLike): Promise<boolean> {
  const openid = d.author?.user_openid;
  if (!openid) return false;
  const reply = (text: string) => (d.id ? sendC2CMessage(openid, text, { msgId: d.id }) : Promise.resolve(false));
  const content = (d.content ?? '').trim();

  if (CANCEL_WORDS.has(content) && hasQqStageDeliverable(d)) {
    sessions.delete(openid);
    await reply('已取消本次正式件交件。');
    return true;
  }

  if (TRIGGER_WORDS.has(content)) {
    sessions.delete(openid);
    return startSession(openid, reply);
  }

  const sess = sessions.get(openid);
  if (!sess) return false;
  if (sess.expiresAt <= Date.now()) {
    sessions.delete(openid);
    await reply('本次交件会话已过期，请重新发送「交件」。');
    return true;
  }
  sess.expiresAt = Date.now() + TTL;

  if (sess.step === 'pick_project') {
    const idx = Number(content) - 1;
    const target = Number.isInteger(idx) ? sess.projectOptions[idx] : undefined;
    if (!target) {
      await reply('请回复有效活动序号。');
      return true;
    }
    sess.projectId = target.id;
    sess.projectName = target.name;
    const batches = await loadAccessibleBatches(sess.userId!, false, target.id);
    const admin = await User.findById(sess.userId, { isSuperAdmin: 1 }).lean();
    const list = admin?.isSuperAdmin
      ? await loadAccessibleBatches(sess.userId!, true, target.id)
      : batches;
    sess.batchOptions = list.map((b) => ({ id: b._id.toString(), name: b.name }));
    if (sess.batchOptions.length === 1) {
      sess.signupId = sess.batchOptions[0].id;
      sess.signupName = sess.batchOptions[0].name;
      sess.step = 'input_code';
      await reply(`已进入「${sess.projectName} · ${sess.signupName}」，请发送节目编号（如 S17）。`);
      return true;
    }
    sess.step = 'pick_batch';
    await reply(`请回复批次序号：\n${sess.batchOptions.map((b, i) => `${i + 1}. ${b.name}`).join('\n')}`);
    return true;
  }

  if (sess.step === 'pick_batch') {
    const idx = Number(content) - 1;
    const target = Number.isInteger(idx) ? sess.batchOptions[idx] : undefined;
    if (!target) {
      await reply('请回复有效批次序号。');
      return true;
    }
    sess.signupId = target.id;
    sess.signupName = target.name;
    sess.step = 'input_code';
    await reply(`已选批次「${sess.signupName}」，请发送节目编号（如 S17）。`);
    return true;
  }

  if (sess.step === 'input_code') {
    const code = content.trim().toUpperCase();
    const signup = await StageSignup.findOne({ _id: sess.signupId, projectId: sess.projectId }).lean();
    const item = signup?.items.find((it) => (it.code ?? '').trim().toUpperCase() === code);
    if (!item) {
      await reply(`未找到编号「${code}」，请重新发送。`);
      return true;
    }
    if (item.status !== 'approved' || item.withdrawnAt) {
      await reply(`节目「${item.code} ${item.name}」当前未录用或已退演，暂不接收正式件。`);
      return true;
    }
    const delivs = await resolveDeliverableChoices(sess.projectId!, sess.signupId!, item._id.toString());
    if (delivs.length === 0) {
      await reply(`节目「${item.code} ${item.name}」暂无可接收的交付项，请先在网页添加。`);
      return true;
    }
    sess.itemId = item._id.toString();
    sess.itemCode = item.code;
    sess.itemName = item.name;
    sess.deliverableOptions = delivs;
    sess.step = 'pick_deliverable';
    const lines = delivs.map((dv, i) => `${i + 1}. ${dv.title}${dv.adoptedVersion ? `（现采用 v${dv.adoptedVersion}）` : ''}`);
    await reply(`找到「${item.code} ${item.name}」，请回复交付项序号：\n${lines.join('\n')}`);
    return true;
  }

  if (sess.step === 'pick_deliverable') {
    const idx = Number(content) - 1;
    const target = Number.isInteger(idx) ? sess.deliverableOptions[idx] : undefined;
    if (!target) {
      await reply('请回复有效交付项序号。');
      return true;
    }
    sess.deliverableId = target.id;
    sess.deliverableTitle = target.title;
    sess.step = 'wait_file';
    await reply(`请直接发送「${sess.itemCode} ${sess.itemName} · ${sess.deliverableTitle}」的正式原件。\n提示：QQ 附件单文件上限 20 MB，若超过上限或无法拉取，请改用网页生成的专属补交链接上传。`);
    return true;
  }

  if (sess.step === 'wait_file') {
    if (!d.attachments?.length) {
      await reply('未收到文件附件，请直接发送正式原件（单文件上限 20 MB，超限请改用专属补交链接）。');
      return true;
    }
    try {
      const dl = await downloadQqAttachment(d.attachments[0], QQ_FILE_LIMIT);
      const sha256 = crypto.createHash('sha256').update(dl.buffer).digest('hex');
      sess.stagedFile = { filename: dl.filename, mime: dl.mime, buffer: dl.buffer, sha256 };
      sess.step = 'confirm';
      await reply(
        `请核对正式件信息：\n活动：${sess.projectName}\n节目：${sess.itemCode} ${sess.itemName}\n交付项：${sess.deliverableTitle}\n文件：${dl.filename}（${fmtSize(dl.buffer.length)}）\n回复「确认」存为候选版本（不会自动覆盖已采纳版），回复「取消交件」放弃。`,
      );
    } catch (err) {
      await reply(`${(err as Error).message || 'QQ 未能获取附件原件'}\n请改用负责人提供的专属补交链接上传（支持更大文件与断点续传）。`);
    }
    return true;
  }

  if (sess.step === 'confirm') {
    if (content !== '确认') {
      await reply('请回复「确认」提交为候选版本，或回复「取消交件」放弃。');
      return true;
    }
    const staged = sess.stagedFile;
    const deliv = await StageDeliverable.findById(sess.deliverableId);
    if (!staged || !deliv) {
      sessions.delete(openid);
      await reply('交件会话或交付项已失效，请重新发送「交件」。');
      return true;
    }
    try {
      const safeExt = path.extname(path.basename(staged.filename)).toLowerCase().replace(/[^a-z0-9.]/g, '');
      const storedPath = await storeBuffer(
        staged.buffer,
        `${deliv.projectId.toString()}/${crypto.randomUUID()}${safeExt}`,
        staged.mime,
      );
      const fileDoc = await File.create({
        projectId: deliv.projectId,
        filename: staged.filename,
        path: storedPath,
        mime: staged.mime,
        size: staged.buffer.length,
        uploadedBy: sess.userId,
        purpose: 'stage_deliverable',
        ownerEntityId: deliv.signupId,
        sourceType: 'qq',
        uploaderLabel: sess.userName,
        sha256: staged.sha256,
        pendingDeleteAt: null,
      });
      const ver = await addDeliverableCandidateVersion({
        deliverable: deliv,
        fileId: fileDoc._id,
        filename: staged.filename,
        mime: staged.mime,
        size: staged.buffer.length,
        sha256: staged.sha256,
        source: 'qq',
        submittedByUserId: sess.userId,
        submittedByLabel: sess.userName,
        allowDuplicate: true,
      });
      sessions.delete(openid);
      await reply(
        `已收件为候选版 v${ver}：${sess.itemCode} ${sess.itemName} · ${sess.deliverableTitle}（${staged.filename}）。等待控台试播与负责人采纳，当前已采纳版不会被自动替换。`,
      );
    } catch (err) {
      sessions.delete(openid);
      await reply(`提交失败：${(err as Error).message}`);
    }
    return true;
  }

  return false;
}
