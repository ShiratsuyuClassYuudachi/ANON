import { ACTIVE_MEMBERSHIP_FILTER, Membership } from '../models/Membership';
import { Project, type ProjectDoc, type ProjectStatus } from '../models/Project';
import { ACTIVE_USER_FILTER, User, type IUser, type UserDoc } from '../models/User';
import { AppError } from '../utils/errors';
import { config } from '../config';

export interface QqMessage {
  id?: string;
  group_openid?: string;
  content?: string;
  author?: { user_openid?: string; member_openid?: string; union_openid?: string; username?: string };
  mentions?: { member_openid?: string; union_openid?: string; username?: string; bot?: boolean }[];
  attachments?: unknown[];
  message_type?: number;
}

export type QqIdentity = NonNullable<QqMessage['author']>;
export type QqMemberIdentity = Pick<IUser, 'name' | 'qqUnionOpenId' | 'qqMemberIds'>;

/** 剥离消息首尾的机器人提及，不改写普通正文中的人员提及。 */
export function qqMessageText(d: QqMessage): string | null {
  if (typeof d.content !== 'string') return null;
  let text = d.content.trim();
  if (d.group_openid) {
    const tokens = new Set<string>();
    const addId = (id: string) => {
      tokens.add(`<@${id}>`);
      tokens.add(`<@!${id}>`);
      tokens.add(`@${id}`);
    };
    if (config.qq.appId) addId(config.qq.appId);
    for (const mention of Array.isArray(d.mentions) ? d.mentions : []) {
      if (!mention.bot) continue;
      for (const id of [mention.member_openid, mention.union_openid]) {
        if (typeof id === 'string' && id) addId(id);
      }
      if (typeof mention.username === 'string' && mention.username.trim()) tokens.add(`@${mention.username.trim()}`);
    }
    // 最长标记优先，避免昵称前缀相同或连续提及留下部分标记。
    const ordered = [...tokens].sort((a, b) => b.length - a.length);
    let previous: string;
    do {
      previous = text;
      for (const token of ordered) {
        if (text.startsWith(token)) text = text.slice(token.length).trim();
        if (text.endsWith(token)) text = text.slice(0, -token.length).trim();
      }
    } while (text !== previous);
  }
  return text;
}

/** 仅识别完整控制回复，普通正文继续交给原有录入流程。 */
export function qqControlText(d: QqMessage): string | null {
  const text = qqMessageText(d);
  return text !== null && /^(确认|取消|节目报名|待办|记账|\d+)$/.test(text) ? text : null;
}

/** 待办指派与记账目标共用三层对照；仅用于成员映射，录入者授权仍需稳定绑定。 */
export function resolveQqMember<T extends QqMemberIdentity>(members: readonly T[], groupOpenid: string | undefined, identity: QqIdentity): T | null {
  if (groupOpenid && identity.member_openid) {
    const hits = members.filter((u) => u.qqMemberIds?.some((m) => m.groupOpenId === groupOpenid && m.memberOpenId === identity.member_openid));
    if (hits.length) return hits.length === 1 ? hits[0] : null;
  }
  if (identity.union_openid) {
    const hits = members.filter((u) => u.qqUnionOpenId === identity.union_openid);
    if (hits.length) return hits.length === 1 ? hits[0] : null;
  }
  const name = identity.username?.trim();
  const hits = name ? members.filter((u) => u.name === name) : [];
  return hits.length === 1 ? hits[0] : null;
}

export function qqSessionKey(d: QqMessage): string | null {
  if (!d.group_openid) return d.author?.user_openid ? JSON.stringify(['c2c', d.author.user_openid]) : null;
  const sender = d.author?.member_openid || d.author?.union_openid;
  return sender ? JSON.stringify(['group', d.group_openid, sender]) : null;
}

/** 写操作只接受稳定绑定身份，不以昵称或项目创建者兜底。 */
export async function resolveQqUser(d: QqMessage): Promise<UserDoc | null> {
  if (!d.group_openid) {
    if (!d.author?.user_openid) return null;
    const users = await User.find({ ...ACTIVE_USER_FILTER, qqOpenId: d.author.user_openid }).limit(2);
    return users.length === 1 ? users[0] : null;
  }
  if (d.author?.member_openid) {
    const users = await User.find({ ...ACTIVE_USER_FILTER, qqMemberIds: { $elemMatch: {
      groupOpenId: d.group_openid, memberOpenId: d.author.member_openid,
    } } }).limit(2);
    if (users.length) return users.length === 1 ? users[0] : null;
  }
  if (d.author?.union_openid) {
    const users = await User.find({ ...ACTIVE_USER_FILTER, qqUnionOpenId: d.author.union_openid }).limit(2);
    return users.length === 1 ? users[0] : null;
  }
  return null;
}

export type QqWriteKind = 'signup' | 'finance' | 'material' | 'todo';
export async function qqCanWrite(user: UserDoc, project: ProjectDoc, kind: QqWriteKind): Promise<boolean> {
  if (user.isSuperAdmin) return true;
  const member = await Membership.findOne({ ...ACTIVE_MEMBERSHIP_FILTER, projectId: project._id, userId: user._id }).lean();
  const permissions = project.roles.find((r) => r.name === member?.roleName)?.permissions ?? [];
  const required =
    kind === 'signup'
      ? ['tools:manage']
      : kind === 'material'
        ? ['materials:manage']
        : kind === 'todo'
          ? ['todo:create', 'todo:manage']
          : ['finance:add', 'finance:manage'];
  return !!member && ['project:manage', ...required].some((p) => permissions.includes(p));
}

const ACTIVE_STATUSES: readonly ProjectStatus[] = ['preparing', 'active', 'settling'];
export async function qqProjects(d: QqMessage, user: UserDoc, kind: QqWriteKind): Promise<ProjectDoc[]> {
  const memberships = d.group_openid ? [] : await Membership.find({ ...ACTIVE_MEMBERSHIP_FILTER, userId: user._id }).lean();
  const projects = await Project.find(d.group_openid
    ? { 'qqGroups.groupOpenId': d.group_openid }
    : { _id: { $in: memberships.map((m) => m.projectId) }, status: { $in: ACTIVE_STATUSES } });
  const eligible: ProjectDoc[] = [];
  for (const p of projects) if (await qqCanWrite(user, p, kind)) eligible.push(p);
  return eligible.sort((a, b) => (a.startDate?.getTime() ?? Infinity) - (b.startDate?.getTime() ?? Infinity)
    || a.name.localeCompare(b.name, 'zh') || String(a._id).localeCompare(String(b._id)));
}

export async function checkedQqProject(d: QqMessage, user: UserDoc, id: string, kind: QqWriteKind): Promise<ProjectDoc> {
  const project = await Project.findOne(d.group_openid
    ? { _id: id, 'qqGroups.groupOpenId': d.group_openid }
    : { _id: id, status: { $in: ACTIVE_STATUSES } });
  if (!project || !await qqCanWrite(user, project, kind)) {
    throw new AppError(403, 'forbidden', '活动已不可用或你没有操作权限，请重新开始录入。');
  }
  return project;
}

const queues = new Map<string, Promise<void>>();
/** 同一发送者的附件、结束、确认及绑定串行，避免异步下载与提交互相越过。 */
export async function serializeQqMessage(d: QqMessage, run: () => Promise<void>): Promise<void> {
  const key = qqSessionKey(d);
  if (!key) return run();
  const task = (queues.get(key) ?? Promise.resolve()).catch(() => {}).then(run);
  queues.set(key, task);
  try { await task; } finally { if (queues.get(key) === task) queues.delete(key); }
}
