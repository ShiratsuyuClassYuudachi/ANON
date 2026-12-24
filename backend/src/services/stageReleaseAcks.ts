import { Types } from 'mongoose';
import {
  StageReleaseAck,
  type StageReleaseAckMode,
  type StageReleaseProxyChannel,
} from '../models/StageReleaseAck';
import type { StageRundownDoc } from '../models/StageRundown';
import {
  StageRundownRelease,
  type IStageReleaseChange,
  type StageReleasePost,
} from '../models/StageRundownRelease';
import { ACTIVE_USER_FILTER, User } from '../models/User';
import { logActivity } from './activity';
import { AppError } from '../utils/errors';

export type StageReleasePostAckStatus =
  | 'confirmed'
  | 'pending'
  | 'carried_over'
  | 'pending_previous'
  | 'not_affected';

export interface StageReleaseAckRecordJson {
  id: string;
  releaseId: string;
  releaseVersion: number;
  post: StageReleasePost;
  confirmedBy: string;
  confirmedByName: string;
  confirmedAt: string;
  mode: StageReleaseAckMode;
  proxyChannel: string;
  actualResponderLabel: string;
  note: string;
}

export interface StageReleasePostAckState {
  post: StageReleasePost;
  affectedInRelease: boolean;
  status: StageReleasePostAckStatus;
  effectiveVersion: number | null;
  pendingVersion: number | null;
  ack: StageReleaseAckRecordJson | null;
}

export interface StageReleaseAckSummary {
  releaseVersion: number;
  latestReleaseVersion: number;
  posts: Record<StageReleasePost, StageReleasePostAckState>;
  pendingPosts: StageReleasePost[];
  myPosts: StageReleasePost[];
  canProxyAck: boolean;
  reminderText: string;
}

export interface PublishedReleaseLean {
  _id: Types.ObjectId;
  projectId: Types.ObjectId;
  rundownId: Types.ObjectId;
  releaseVersion: number;
  status: string;
  rundownName: string;
  releaseNote: string;
  notifyPosts: StageReleasePost[];
  changes: IStageReleaseChange[];
  publishedAt: Date | null;
}

export interface AckLean {
  _id: Types.ObjectId;
  releaseId: Types.ObjectId;
  releaseVersion: number;
  post: StageReleasePost;
  confirmedBy: Types.ObjectId;
  confirmedAt: Date;
  mode: StageReleaseAckMode;
  proxyChannel: string;
  actualResponderLabel: string;
  note: string;
}

const VALID_POSTS: StageReleasePost[] = ['console', 'stagehand'];
const VALID_PROXY_CHANNELS: StageReleaseProxyChannel[] = ['qq', 'intercom', 'onsite'];
const POST_LABEL: Record<StageReleasePost, string> = {
  console: '控台岗',
  stagehand: '催场岗',
};

export class ReleaseSupersededError extends AppError {
  latestReleaseVersion: number;
  latestAffectedVersion: number;
  latestReleaseNote: string;
  latestChanges: IStageReleaseChange[];
  latestAffectedChanges: IStageReleaseChange[];

  constructor(params: {
    post: StageReleasePost;
    targetVersion: number;
    latestReleaseVersion: number;
    latestAffectedVersion: number;
    latestReleaseNote: string;
    latestChanges: IStageReleaseChange[];
    latestAffectedChanges: IStageReleaseChange[];
  }) {
    super(
      409,
      'release_superseded',
      `第 ${params.targetVersion} 版回执已过期，${POST_LABEL[params.post]}存在更新的第 ${params.latestAffectedVersion} 版定稿变更，请先核对最新差异后再确认`,
    );
    this.latestReleaseVersion = params.latestReleaseVersion;
    this.latestAffectedVersion = params.latestAffectedVersion;
    this.latestReleaseNote = params.latestReleaseNote;
    this.latestChanges = params.latestChanges;
    this.latestAffectedChanges = params.latestAffectedChanges;
  }
}

export function myPostsOfRundown(
  postAssignments: { consoleUserIds?: Types.ObjectId[]; stagehandUserIds?: Types.ObjectId[] } | undefined,
  userId: string,
): StageReleasePost[] {
  const posts: StageReleasePost[] = [];
  const p = postAssignments ?? { consoleUserIds: [], stagehandUserIds: [] };
  if ((p.consoleUserIds ?? []).some((id) => id.toString() === userId)) posts.push('console');
  if ((p.stagehandUserIds ?? []).some((id) => id.toString() === userId)) posts.push('stagehand');
  return posts;
}

function serializeAck(doc: AckLean, userMap: Map<string, string>): StageReleaseAckRecordJson {
  return {
    id: doc._id.toString(),
    releaseId: doc.releaseId.toString(),
    releaseVersion: doc.releaseVersion,
    post: doc.post,
    confirmedBy: doc.confirmedBy.toString(),
    confirmedByName: userMap.get(doc.confirmedBy.toString()) ?? '未知用户',
    confirmedAt: new Date(doc.confirmedAt).toISOString(),
    mode: doc.mode,
    proxyChannel: doc.proxyChannel ?? '',
    actualResponderLabel: doc.actualResponderLabel ?? '',
    note: doc.note ?? '',
  };
}

/** 根据已拉取的定稿列表与回执列表纯内存计算双岗回执摘要（可供 onsite 批量复用） */
export function computeReleaseAckSummary(params: {
  rundownName: string;
  postAssignments?: { consoleUserIds?: Types.ObjectId[]; stagehandUserIds?: Types.ObjectId[] };
  release: Pick<PublishedReleaseLean, '_id' | 'releaseVersion' | 'notifyPosts'>;
  allPublishedReleases: Pick<PublishedReleaseLean, '_id' | 'releaseVersion' | 'notifyPosts'>[];
  acks: AckLean[];
  userMap: Map<string, string>;
  userId: string;
  isStageAdmin: boolean;
}): StageReleaseAckSummary {
  const { rundownName, postAssignments, release, allPublishedReleases, acks, userMap, userId, isStageAdmin } = params;
  const sorted = [...allPublishedReleases].sort((a, b) => b.releaseVersion - a.releaseVersion);
  const latestReleaseVersion = sorted[0]?.releaseVersion ?? release.releaseVersion;
  const ackByKey = new Map<string, AckLean>();
  for (const a of acks) {
    ackByKey.set(`${a.releaseId.toString()}:${a.post}`, a);
  }

  const posts = {} as Record<StageReleasePost, StageReleasePostAckState>;
  const pendingPosts: StageReleasePost[] = [];

  for (const post of VALID_POSTS) {
    const affectedInRelease = (release.notifyPosts ?? []).includes(post);
    if (affectedInRelease) {
      const hit = ackByKey.get(`${release._id.toString()}:${post}`) ?? null;
      if (hit) {
        posts[post] = {
          post,
          affectedInRelease: true,
          status: 'confirmed',
          effectiveVersion: release.releaseVersion,
          pendingVersion: null,
          ack: serializeAck(hit, userMap),
        };
      } else {
        pendingPosts.push(post);
        posts[post] = {
          post,
          affectedInRelease: true,
          status: 'pending',
          effectiveVersion: null,
          pendingVersion: release.releaseVersion,
          ack: null,
        };
      }
    } else {
      const prevAffected = sorted.find(
        (r) => r.releaseVersion < release.releaseVersion && (r.notifyPosts ?? []).includes(post),
      );
      if (!prevAffected) {
        posts[post] = {
          post,
          affectedInRelease: false,
          status: 'not_affected',
          effectiveVersion: null,
          pendingVersion: null,
          ack: null,
        };
      } else {
        const prevAck = ackByKey.get(`${prevAffected._id.toString()}:${post}`) ?? null;
        if (prevAck) {
          posts[post] = {
            post,
            affectedInRelease: false,
            status: 'carried_over',
            effectiveVersion: prevAffected.releaseVersion,
            pendingVersion: null,
            ack: serializeAck(prevAck, userMap),
          };
        } else {
          pendingPosts.push(post);
          posts[post] = {
            post,
            affectedInRelease: false,
            status: 'pending_previous',
            effectiveVersion: null,
            pendingVersion: prevAffected.releaseVersion,
            ack: null,
          };
        }
      }
    }
  }

  let reminderText = '';
  if (release.releaseVersion === latestReleaseVersion && pendingPosts.length > 0) {
    const labels = pendingPosts.map((p) => POST_LABEL[p]).join('、');
    reminderText = `【${rundownName} · 第 ${release.releaseVersion} 版定稿】尚有${labels}未确认变更，请打开 ANON 现场查表核对并确认。`;
  }

  return {
    releaseVersion: release.releaseVersion,
    latestReleaseVersion,
    posts,
    pendingPosts,
    myPosts: myPostsOfRundown(postAssignments, userId),
    canProxyAck: isStageAdmin,
    reminderText,
  };
}

export async function buildReleaseAckSummary(params: {
  projectId: Types.ObjectId;
  rundown: Pick<StageRundownDoc, '_id' | 'name' | 'postAssignments'>;
  release: Pick<PublishedReleaseLean, '_id' | 'releaseVersion' | 'notifyPosts'>;
  allPublishedReleases?: Pick<PublishedReleaseLean, '_id' | 'releaseVersion' | 'notifyPosts'>[];
  userId: string;
  isStageAdmin: boolean;
}): Promise<StageReleaseAckSummary> {
  const { projectId, rundown, release, userId, isStageAdmin } = params;
  const allPublished =
    params.allPublishedReleases ??
    ((await StageRundownRelease.find(
      { projectId, rundownId: rundown._id, status: 'published' },
      { _id: 1, releaseVersion: 1, notifyPosts: 1 },
    )
      .sort({ releaseVersion: -1 })
      .lean()) as unknown as PublishedReleaseLean[]);

  const relIds = allPublished.map((r) => r._id);
  const ackDocs = relIds.length
    ? ((await StageReleaseAck.find({ projectId, rundownId: rundown._id, releaseId: { $in: relIds } }).lean()) as unknown as AckLean[])
    : [];
  const uIds = [...new Set(ackDocs.map((a) => a.confirmedBy.toString()))];
  const users = uIds.length
    ? await User.find({ ...ACTIVE_USER_FILTER, _id: { $in: uIds } }, { name: 1 }).lean()
    : [];
  const userMap = new Map(users.map((u) => [u._id.toString(), u.name]));

  return computeReleaseAckSummary({
    rundownName: rundown.name,
    postAssignments: rundown.postAssignments,
    release,
    allPublishedReleases: allPublished,
    acks: ackDocs,
    userMap,
    userId,
    isStageAdmin,
  });
}

async function resolveTargetRelease(
  projectId: Types.ObjectId,
  rundown: StageRundownDoc,
  verParam: string,
): Promise<{
  target: PublishedReleaseLean;
  allPublished: PublishedReleaseLean[];
}> {
  const allPublished = (await StageRundownRelease.find(
    { projectId, rundownId: rundown._id, status: 'published' },
    { _id: 1, projectId: 1, rundownId: 1, releaseVersion: 1, status: 1, rundownName: 1, releaseNote: 1, notifyPosts: 1, changes: 1, publishedAt: 1 },
  )
    .sort({ releaseVersion: -1 })
    .lean()) as unknown as PublishedReleaseLean[];

  if (allPublished.length === 0) {
    throw new AppError(404, 'not_found', '该流程单尚未发布定稿');
  }
  if (verParam === 'latest') {
    const preferred = rundown.latestReleaseId
      ? allPublished.find((r) => r._id.toString() === rundown.latestReleaseId!.toString())
      : undefined;
    return { target: preferred ?? allPublished[0]!, allPublished };
  }
  const ver = Number(verParam);
  if (!Number.isInteger(ver) || ver < 1) {
    throw new AppError(400, 'bad_request', '定稿版本号无效');
  }
  const target = allPublished.find((r) => r.releaseVersion === ver);
  if (!target) {
    throw new AppError(404, 'not_found', `未找到第 ${ver} 版定稿`);
  }
  return { target, allPublished };
}

export async function getStageReleaseAcks(params: {
  projectId: Types.ObjectId;
  rundown: StageRundownDoc;
  verParam: string;
  userId: string;
  isStageAdmin: boolean;
}) {
  const { projectId, rundown, verParam, userId, isStageAdmin } = params;
  const { target, allPublished } = await resolveTargetRelease(projectId, rundown, verParam);
  const ackSummary = await buildReleaseAckSummary({
    projectId,
    rundown,
    release: target,
    allPublishedReleases: allPublished,
    userId,
    isStageAdmin,
  });
  const posts = rundown.postAssignments ?? { consoleUserIds: [], stagehandUserIds: [] };
  return {
    rundownId: rundown._id.toString(),
    releaseId: target._id.toString(),
    releaseVersion: target.releaseVersion,
    latestReleaseVersion: allPublished[0]!.releaseVersion,
    postAssignments: {
      consoleUserIds: (posts.consoleUserIds ?? []).map((id) => id.toString()),
      stagehandUserIds: (posts.stagehandUserIds ?? []).map((id) => id.toString()),
    },
    ackSummary,
  };
}

export async function submitStageReleaseAck(params: {
  projectId: Types.ObjectId;
  rundown: StageRundownDoc;
  verParam: string;
  userId: string;
  userName: string;
  isStageAdmin: boolean;
  post: unknown;
  clientOpId: unknown;
  mode: unknown;
  proxyChannel?: unknown;
  actualResponderLabel?: unknown;
  note?: unknown;
}) {
  const { projectId, rundown, verParam, userId, userName, isStageAdmin } = params;
  const postRaw = String(params.post ?? '').trim() as StageReleasePost;
  if (!VALID_POSTS.includes(postRaw)) {
    throw new AppError(400, 'bad_request', 'post 须为 console 或 stagehand');
  }
  const opId = String(params.clientOpId ?? '').trim().slice(0, 120);
  if (!opId) {
    throw new AppError(400, 'bad_request', '缺少 clientOpId 幂等键');
  }
  const modeRaw = String(params.mode ?? 'self').trim() as StageReleaseAckMode;
  if (modeRaw !== 'self' && modeRaw !== 'proxy') {
    throw new AppError(400, 'bad_request', 'mode 须为 self 或 proxy');
  }

  let proxyChannel = '';
  let actualResponderLabel = '';
  if (modeRaw === 'proxy') {
    if (!isStageAdmin) {
      throw new AppError(403, 'forbidden', '仅舞台管理者可代记岗位回执');
    }
    const ch = String(params.proxyChannel ?? '').trim() as StageReleaseProxyChannel;
    if (!VALID_PROXY_CHANNELS.includes(ch)) {
      throw new AppError(400, 'bad_request', '代记回执须选择回复渠道（qq / intercom / onsite）');
    }
    const label = String(params.actualResponderLabel ?? '').trim().slice(0, 80);
    if (!label) {
      throw new AppError(400, 'bad_request', '代记回执须填写实际回复人姓名');
    }
    proxyChannel = ch;
    actualResponderLabel = label;
  } else if (!isStageAdmin) {
    const posts = rundown.postAssignments ?? { consoleUserIds: [], stagehandUserIds: [] };
    const assigned =
      postRaw === 'console'
        ? (posts.consoleUserIds ?? []).some((id) => id.toString() === userId)
        : (posts.stagehandUserIds ?? []).some((id) => id.toString() === userId);
    if (!assigned) {
      throw new AppError(403, 'forbidden', `仅${POST_LABEL[postRaw]}成员或舞台管理者可确认该岗位回执`);
    }
  }

  const note = String(params.note ?? '').trim().slice(0, 300);
  const { target, allPublished } = await resolveTargetRelease(projectId, rundown, verParam);
  const latestRelease = allPublished[0]!;
  const latestAffected = allPublished.find((r) => (r.notifyPosts ?? []).includes(postRaw));

  // 旧版回执失效拦截：若该岗位存在更新的受影响版本，拒绝旧版回执清除新版本待确认提醒
  if (latestAffected && target.releaseVersion < latestAffected.releaseVersion) {
    throw new ReleaseSupersededError({
      post: postRaw,
      targetVersion: target.releaseVersion,
      latestReleaseVersion: latestRelease.releaseVersion,
      latestAffectedVersion: latestAffected.releaseVersion,
      latestReleaseNote: latestRelease.releaseNote ?? '',
      latestChanges: latestRelease.changes ?? [],
      latestAffectedChanges: latestAffected.changes ?? [],
    });
  }

  if (!(target.notifyPosts ?? []).includes(postRaw)) {
    throw new AppError(400, 'post_not_affected', `第 ${target.releaseVersion} 版定稿未涉及${POST_LABEL[postRaw]}变更，无需重复确认`);
  }

  // 幂等校验：同一 releaseId + post 仅计首次确认，绝不覆盖历史确认时间与人
  const existing = (await StageReleaseAck.findOne({ releaseId: target._id, post: postRaw }).lean()) as unknown as AckLean | null;
  if (existing) {
    const user = await User.findById(existing.confirmedBy, { name: 1 }).lean();
    const uMap = new Map(user ? [[user._id.toString(), user.name]] : []);
    const ackSummary = await buildReleaseAckSummary({
      projectId,
      rundown,
      release: target,
      allPublishedReleases: allPublished,
      userId,
      isStageAdmin,
    });
    return { deduplicated: true, ack: serializeAck(existing, uMap), ackSummary };
  }

  let saved: AckLean;
  let deduplicated = false;
  try {
    const doc = await StageReleaseAck.create({
      projectId,
      rundownId: rundown._id,
      releaseId: target._id,
      releaseVersion: target.releaseVersion,
      post: postRaw,
      clientOpId: opId,
      confirmedBy: new Types.ObjectId(userId),
      confirmedAt: new Date(),
      mode: modeRaw,
      proxyChannel,
      actualResponderLabel,
      note,
    });
    saved = doc.toObject() as unknown as AckLean;
  } catch (err) {
    if ((err as { code?: number }).code === 11000) {
      const winner = (await StageReleaseAck.findOne({ releaseId: target._id, post: postRaw }).lean()) as unknown as AckLean | null;
      if (!winner) throw err;
      saved = winner;
      deduplicated = true;
    } else {
      throw err;
    }
  }

  if (!deduplicated) {
    const channelText = proxyChannel === 'qq' ? 'QQ' : proxyChannel === 'intercom' ? '对讲机' : '现场口头';
    logActivity({
      projectId,
      actorId: userId,
      type: 'stage_release:ack',
      message:
        modeRaw === 'proxy'
          ? `${userName}代记「${rundown.name}」第 ${target.releaseVersion} 版${POST_LABEL[postRaw]}回执（${channelText} · ${actualResponderLabel}）`
          : `${userName}确认已核对「${rundown.name}」第 ${target.releaseVersion} 版${POST_LABEL[postRaw]}变更`,
      sourceType: 'stage_rundown',
      sourceId: rundown._id,
    });
  }

  const confUser = deduplicated ? await User.findById(saved.confirmedBy, { name: 1 }).lean() : { _id: new Types.ObjectId(userId), name: userName };
  const uMap = new Map(confUser ? [[confUser._id.toString(), confUser.name]] : []);
  const ackSummary = await buildReleaseAckSummary({
    projectId,
    rundown,
    release: target,
    allPublishedReleases: allPublished,
    userId,
    isStageAdmin,
  });

  return { deduplicated, ack: serializeAck(saved, uMap), ackSummary };
}
