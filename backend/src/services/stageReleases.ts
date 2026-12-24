import path from 'path';
import { Types } from 'mongoose';
import { File } from '../models/File';
import { StageDeliverable } from '../models/StageDeliverable';
import { StageRundown, type StageRundownDoc } from '../models/StageRundown';
import {
  StageRundownRelease,
  type IStageReleaseAttachmentFile,
  type IStageReleaseChange,
  type IStageReleaseDeliverableFile,
  type IStageReleaseItem,
  type StageReleasePost,
  type StageRundownReleaseDoc,
} from '../models/StageRundownRelease';
import { StageSignup, type IStageSignupItem, type StageSignupDoc } from '../models/StageSignup';
import { ACTIVE_USER_FILTER, User } from '../models/User';
import { logActivity } from './activity';
import { notify } from './notifications';
import { buildReleaseAckSummary } from './stageReleaseAcks';
import { previewStageSync } from './stageSync';
import { AppError } from '../utils/errors';

export type StageReleaseViewKind = 'console' | 'stagehand' | 'public_summary';

export interface StageReleaseCheckItem {
  code: string;
  rundownItemId: string | null;
  signupCode: string;
  itemName: string;
  message: string;
}

export class ReleaseBlockedError extends AppError {
  blockers: StageReleaseCheckItem[];
  constructor(blockers: StageReleaseCheckItem[]) {
    super(422, 'release_blocked', `存在 ${blockers.length} 项发布阻断，请先处理后再发布定稿`);
    this.blockers = blockers;
  }
}

export class WarningAckRequiredError extends AppError {
  warnings: StageReleaseCheckItem[];
  constructor(warnings: StageReleaseCheckItem[]) {
    super(422, 'warning_ack_required', `存在 ${warnings.length} 项警告，请填写确认说明后再继续发布`);
    this.warnings = warnings;
  }
}

const VALID_POSTS: StageReleasePost[] = ['console', 'stagehand'];

function sanitizeSegment(raw: string): string {
  return raw
    .trim()
    .replace(/[\\/:*?"<>|\r\n\t]+/g, '_')
    .replace(/\s+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 40);
}

/** 按出场序生成标准化播放包文件名，如 02_S1_宅歌连唱_正式伴奏音频_v2.wav */
export function buildPackFilename(
  order: number,
  signupCode: string,
  itemName: string,
  title: string,
  version: number | null,
  originalFilename: string,
): string {
  const padOrder = String(order).padStart(2, '0');
  const ext = path.extname(path.basename(originalFilename)).toLowerCase().replace(/[^a-z0-9.]/g, '') || '.bin';
  const parts = [padOrder];
  const code = sanitizeSegment(signupCode);
  if (code) parts.push(code);
  const name = sanitizeSegment(itemName);
  if (name) parts.push(name);
  const label = sanitizeSegment(title);
  if (label && label !== name) parts.push(label);
  if (version !== null) parts.push(`v${version}`);
  return `${parts.join('_')}${ext}`;
}

/** 文件删除保护：查询被已发布/已归档定稿快照引用的全部 fileId */
export async function findProtectedReleaseFileIds(fileIds: Types.ObjectId[]): Promise<Set<string>> {
  if (fileIds.length === 0) return new Set();
  const strIds = new Set(fileIds.map((id) => id.toString()));
  const releases = await StageRundownRelease.find(
    {
      status: { $in: ['published', 'archived'] },
      $or: [
        { 'items.deliverables.fileId': { $in: fileIds } },
        { 'items.manualAttachments.fileId': { $in: fileIds } },
      ],
    },
    { 'items.deliverables.fileId': 1, 'items.manualAttachments.fileId': 1 },
  ).lean();
  const protectedIds = new Set<string>();
  for (const rel of releases) {
    for (const it of rel.items ?? []) {
      for (const d of it.deliverables ?? []) {
        const k = d.fileId.toString();
        if (strIds.has(k)) protectedIds.add(k);
      }
      for (const a of it.manualAttachments ?? []) {
        const k = a.fileId.toString();
        if (strIds.has(k)) protectedIds.add(k);
      }
    }
  }
  return protectedIds;
}

function normalizeSpec(raw?: Partial<IStageReleaseItem['productionSpec']> | null) {
  return {
    cueStart: String(raw?.cueStart ?? ''),
    fadeOut: String(raw?.fadeOut ?? ''),
    micCount: raw?.micCount ?? null,
    entryDirection: String(raw?.entryDirection ?? ''),
    changeoverNote: String(raw?.changeoverNote ?? ''),
  };
}

function specEqual(a: IStageReleaseItem['productionSpec'], b: IStageReleaseItem['productionSpec']) {
  return (
    (a.cueStart ?? '') === (b.cueStart ?? '') &&
    (a.fadeOut ?? '') === (b.fadeOut ?? '') &&
    (a.micCount ?? null) === (b.micCount ?? null) &&
    (a.entryDirection ?? '') === (b.entryDirection ?? '') &&
    (a.changeoverNote ?? '') === (b.changeoverNote ?? '')
  );
}

function deliverablesSignature(it: IStageReleaseItem): string {
  const delivs = [...(it.deliverables ?? [])]
    .sort((a, b) => a.deliverableId.toString().localeCompare(b.deliverableId.toString()))
    .map((d) => `${d.deliverableId.toString()}:v${d.version}:${d.sha256 || d.fileId.toString()}`);
  const atts = [...(it.manualAttachments ?? [])]
    .sort((a, b) => a.fileId.toString().localeCompare(b.fileId.toString()))
    .map((a) => `att:${a.sha256 || a.fileId.toString()}`);
  return [...delivs, ...atts].join('|');
}

function samePosts(list: StageReleasePost[]): StageReleasePost[] {
  return [...new Set(list)];
}

/** 对比上一版定稿生成结构化差异卡、建议通知岗位及受影响的后续节目数 */
export function computeReleaseDiff(
  prev: IStageReleaseItem[] | null,
  next: IStageReleaseItem[],
): {
  changes: IStageReleaseChange[];
  suggestedNotifyPosts: StageReleasePost[];
  affectedFollowingCount: number;
} {
  if (!prev) {
    const changes: IStageReleaseChange[] = next.map((it) => ({
      kind: 'added',
      rundownItemId: it.rundownItemId.toString(),
      signupCode: it.signupCode,
      itemName: it.name,
      summary: `首次定稿纳入 #${it.order} ${it.name}`,
      affectedPosts: ['console', 'stagehand'],
      oldOrder: null,
      newOrder: it.order,
      detail: `${it.durationMin} 分钟 · 正式件 ${it.deliverables.length} 份`,
    }));
    return {
      changes,
      suggestedNotifyPosts: next.length > 0 ? ['console', 'stagehand'] : [],
      affectedFollowingCount: 0,
    };
  }

  const prevMap = new Map(prev.map((x) => [x.rundownItemId.toString(), x]));
  const nextMap = new Map(next.map((x) => [x.rundownItemId.toString(), x]));
  const changes: IStageReleaseChange[] = [];
  const posts = new Set<StageReleasePost>();
  let earliestTimeShiftOrder: number | null = null;

  for (const oldIt of prev) {
    const key = oldIt.rundownItemId.toString();
    if (!nextMap.has(key)) {
      changes.push({
        kind: 'removed',
        rundownItemId: key,
        signupCode: oldIt.signupCode,
        itemName: oldIt.name,
        summary: `移出节目：${oldIt.signupCode ? `${oldIt.signupCode} ` : ''}${oldIt.name}`,
        affectedPosts: ['console', 'stagehand'],
        oldOrder: oldIt.order,
        newOrder: null,
        detail: `原出场序 #${oldIt.order}`,
      });
      posts.add('console');
      posts.add('stagehand');
      earliestTimeShiftOrder =
        earliestTimeShiftOrder === null ? oldIt.order : Math.min(earliestTimeShiftOrder, oldIt.order);
    }
  }

  for (const curIt of next) {
    const key = curIt.rundownItemId.toString();
    const oldIt = prevMap.get(key);
    if (!oldIt) {
      changes.push({
        kind: 'added',
        rundownItemId: key,
        signupCode: curIt.signupCode,
        itemName: curIt.name,
        summary: `新增节目：#${curIt.order} ${curIt.signupCode ? `${curIt.signupCode} ` : ''}${curIt.name}`,
        affectedPosts: ['console', 'stagehand'],
        oldOrder: null,
        newOrder: curIt.order,
        detail: `${curIt.durationMin} 分钟 · 正式件 ${curIt.deliverables.length} 份`,
      });
      posts.add('console');
      posts.add('stagehand');
      earliestTimeShiftOrder =
        earliestTimeShiftOrder === null ? curIt.order : Math.min(earliestTimeShiftOrder, curIt.order);
      continue;
    }

    if (oldIt.order !== curIt.order) {
      changes.push({
        kind: 'reordered',
        rundownItemId: key,
        signupCode: curIt.signupCode,
        itemName: curIt.name,
        summary: `出场序调整：#${oldIt.order} → #${curIt.order}`,
        affectedPosts: ['console', 'stagehand'],
        oldOrder: oldIt.order,
        newOrder: curIt.order,
        detail: `${curIt.name}（播放包仅需重命名，无需重下）`,
      });
      posts.add('console');
      posts.add('stagehand');
      const minOrd = Math.min(oldIt.order, curIt.order);
      earliestTimeShiftOrder = earliestTimeShiftOrder === null ? minOrd : Math.min(earliestTimeShiftOrder, minOrd);
    }

    if (oldIt.durationMin !== curIt.durationMin || oldIt.changeoverMin !== curIt.changeoverMin) {
      changes.push({
        kind: 'duration_changed',
        rundownItemId: key,
        signupCode: curIt.signupCode,
        itemName: curIt.name,
        summary: `时长/换台变更：${oldIt.durationMin}(+${oldIt.changeoverMin}) → ${curIt.durationMin}(+${curIt.changeoverMin}) 分钟`,
        affectedPosts: ['console', 'stagehand'],
        oldOrder: oldIt.order,
        newOrder: curIt.order,
        detail: `影响后续预计时刻`,
      });
      posts.add('console');
      posts.add('stagehand');
      earliestTimeShiftOrder =
        earliestTimeShiftOrder === null ? curIt.order : Math.min(earliestTimeShiftOrder, curIt.order);
    }

    if (deliverablesSignature(oldIt) !== deliverablesSignature(curIt)) {
      const oldDesc = oldIt.deliverables.map((d) => `${d.title} v${d.version}`).join('、') || '无';
      const curDesc = curIt.deliverables.map((d) => `${d.title} v${d.version}`).join('、') || '无';
      changes.push({
        kind: 'media_replaced',
        rundownItemId: key,
        signupCode: curIt.signupCode,
        itemName: curIt.name,
        summary: `正式件更新：${oldDesc} → ${curDesc}`,
        affectedPosts: ['console'],
        oldOrder: oldIt.order,
        newOrder: curIt.order,
        detail: `需控台按增量清单核对并更新文件`,
      });
      posts.add('console');
    }

    const cueChanged =
      (oldIt.cueNote ?? '') !== (curIt.cueNote ?? '') ||
      (oldIt.name ?? '') !== (curIt.name ?? '') ||
      (oldIt.participantCns ?? []).join('|') !== (curIt.participantCns ?? []).join('|') ||
      !specEqual(oldIt.productionSpec, curIt.productionSpec);
    if (cueChanged) {
      const affected: StageReleasePost[] = [];
      if (
        (oldIt.cueNote ?? '') !== (curIt.cueNote ?? '') ||
        (oldIt.productionSpec.cueStart ?? '') !== (curIt.productionSpec.cueStart ?? '') ||
        (oldIt.productionSpec.fadeOut ?? '') !== (curIt.productionSpec.fadeOut ?? '') ||
        (oldIt.productionSpec.micCount ?? null) !== (curIt.productionSpec.micCount ?? null)
      ) {
        affected.push('console');
      }
      if (
        (oldIt.name ?? '') !== (curIt.name ?? '') ||
        (oldIt.participantCns ?? []).join('|') !== (curIt.participantCns ?? []).join('|') ||
        (oldIt.productionSpec.entryDirection ?? '') !== (curIt.productionSpec.entryDirection ?? '') ||
        (oldIt.productionSpec.changeoverNote ?? '') !== (curIt.productionSpec.changeoverNote ?? '')
      ) {
        affected.push('stagehand');
      }
      const finalAffected = affected.length > 0 ? samePosts(affected) : (['console'] as StageReleasePost[]);
      for (const p of finalAffected) posts.add(p);
      changes.push({
        kind: 'cue_changed',
        rundownItemId: key,
        signupCode: curIt.signupCode,
        itemName: curIt.name,
        summary: `控台/上台提示变更`,
        affectedPosts: finalAffected,
        oldOrder: oldIt.order,
        newOrder: curIt.order,
        detail: curIt.cueNote || curIt.productionSpec.cueStart || curIt.productionSpec.changeoverNote || curIt.name,
      });
    }
  }

  const affectedFollowingCount =
    earliestTimeShiftOrder === null ? 0 : next.filter((it) => it.order >= earliestTimeShiftOrder!).length;

  return {
    changes,
    suggestedNotifyPosts: [...posts],
    affectedFollowingCount,
  };
}

/** 构造不可变候选快照、阻断项、警告项与差异卡（纯只读，绝不写业务表） */
export async function buildCandidateRelease(params: {
  projectId: Types.ObjectId;
  rundown: StageRundownDoc;
  basedOnReleaseVersion?: number | null;
}) {
  const { projectId, rundown, basedOnReleaseVersion } = params;
  const blockers: StageReleaseCheckItem[] = [];
  const warnings: StageReleaseCheckItem[] = [];

  const prevRelease = rundown.latestReleaseId
    ? await StageRundownRelease.findOne({ _id: rundown.latestReleaseId, projectId, status: 'published' }).lean()
    : await StageRundownRelease.findOne({ projectId, rundownId: rundown._id, status: 'published' })
        .sort({ releaseVersion: -1 })
        .lean();

  let candidateItems: IStageReleaseItem[] = [];
  let baseVersionUsed: number | null = null;

  if (basedOnReleaseVersion !== undefined && basedOnReleaseVersion !== null) {
    const verNum = Number(basedOnReleaseVersion);
    if (!Number.isInteger(verNum) || verNum < 1) {
      throw new AppError(400, 'bad_request', '回退源版本号无效');
    }
    const baseDoc = await StageRundownRelease.findOne({
      projectId,
      rundownId: rundown._id,
      releaseVersion: verNum,
      status: 'published',
    }).lean();
    if (!baseDoc) throw new AppError(404, 'not_found', `未找到已发布的第 ${verNum} 版定稿`);
    baseVersionUsed = verNum;
    candidateItems = (baseDoc.items ?? []).map((it) => ({
      ...it,
      productionSpec: normalizeSpec(it.productionSpec),
      deliverables: (it.deliverables ?? []).map((d) => ({ ...d })),
      manualAttachments: (it.manualAttachments ?? []).map((a) => ({ ...a })),
    }));

    // 校验回退快照锁定的全部 File 仍存在且未标记删除
    const lockedIds = candidateItems.flatMap((it) => [
      ...it.deliverables.map((d) => d.fileId),
      ...it.manualAttachments.map((a) => a.fileId),
    ]);
    if (lockedIds.length > 0) {
      const existingFiles = await File.find(
        { _id: { $in: lockedIds }, pendingDeleteAt: null },
        { _id: 1 },
      ).lean();
      const existSet = new Set(existingFiles.map((f) => f._id.toString()));
      for (const it of candidateItems) {
        for (const d of it.deliverables) {
          if (!existSet.has(d.fileId.toString())) {
            blockers.push({
              code: 'unverified_adopted_file',
              rundownItemId: it.rundownItemId.toString(),
              signupCode: it.signupCode,
              itemName: it.name,
              message: `第 ${verNum} 版引用的正式件「${d.title} v${d.version}」文件已缺失`,
            });
          }
        }
        for (const a of it.manualAttachments) {
          if (!existSet.has(a.fileId.toString())) {
            blockers.push({
              code: 'unverified_adopted_file',
              rundownItemId: it.rundownItemId.toString(),
              signupCode: it.signupCode,
              itemName: it.name,
              message: `第 ${verNum} 版引用的附件「${a.filename}」文件已缺失`,
            });
          }
        }
      }
    }
  } else {
    if (rundown.items.length === 0) {
      blockers.push({
        code: 'empty_rundown',
        rundownItemId: null,
        signupCode: '',
        itemName: rundown.name,
        message: '流程单暂无节目，无法发布定稿',
      });
    }

    const signupIds = [
      ...new Set(rundown.items.filter((it) => it.origin?.signupId).map((it) => it.origin!.signupId.toString())),
    ];
    const signupItemIds = rundown.items
      .filter((it) => it.origin?.signupItemId)
      .map((it) => it.origin!.signupItemId);
    const attFileIds = rundown.items.flatMap((it) => it.attachmentIds ?? []);

    const [signups, delivs] = await Promise.all([
      signupIds.length ? StageSignup.find({ _id: { $in: signupIds }, projectId }) : Promise.resolve([] as StageSignupDoc[]),
      signupItemIds.length
        ? StageDeliverable.find({ projectId, signupItemId: { $in: signupItemIds } }).lean()
        : Promise.resolve([]),
    ]);

    const signupMap = new Map(signups.map((s) => [s._id.toString(), s]));
    const delivByItem = new Map<string, typeof delivs>();
    for (const d of delivs) {
      const k = d.signupItemId.toString();
      const arr = delivByItem.get(k) ?? [];
      arr.push(d);
      delivByItem.set(k, arr);
    }

    const delivFileIds = delivs.flatMap((d) => {
      if (d.status !== 'adopted' || d.adoptedVersion === null) return [];
      const v = (d.versions ?? []).find((x) => x.version === d.adoptedVersion);
      return v ? [v.fileId] : [];
    });
    const allFileIds = [...new Set([...attFileIds, ...delivFileIds].map((id) => id.toString()))];
    const fileRows = allFileIds.length
      ? await File.find({ _id: { $in: allFileIds }, pendingDeleteAt: null }).lean()
      : [];
    const fileMap = new Map(fileRows.map((f) => [f._id.toString(), f]));

    let cursor = new Date(rundown.startAt);
    const actorIntervals = new Map<string, Array<{ name: string; code: string; start: Date; end: Date; minGap: number }>>();

    for (let idx = 0; idx < rundown.items.length; idx++) {
      const it = rundown.items[idx];
      const order = idx + 1;
      if (idx > 0) {
        const gap = Math.max(0, rundown.items[idx - 1].changeoverMin ?? 0);
        if (gap > 0) cursor = new Date(cursor.getTime() + gap * 60_000);
      }
      const plannedStartAt = new Date(cursor);
      const plannedEndAt = new Date(cursor.getTime() + it.durationMin * 60_000);
      cursor = plannedEndAt;

      const participantCns = (it.participants ?? []).map((p) => p.cn.trim()).filter(Boolean);
      let signupItem: IStageSignupItem | null = null;
      let signupCode = it.origin?.signupCode ?? '';
      let programType = it.origin?.lastSyncedSource?.programType ?? '';
      const lockedDeliverables: IStageReleaseDeliverableFile[] = [];
      let deliverableReadyCount = 0;
      let deliverableRequiredCount = 0;

      if (it.origin) {
        const signup = signupMap.get(it.origin.signupId.toString());
        signupItem = signup?.items.id(it.origin.signupItemId) ?? null;
        if (!signupItem || signupItem.withdrawnAt || signupItem.status !== 'approved') {
          blockers.push({
            code: 'withdrawn_or_revoked',
            rundownItemId: it._id.toString(),
            signupCode,
            itemName: it.name,
            message: !signupItem
              ? '关联报名节目已删除，请先从草稿移除'
              : signupItem.withdrawnAt
                ? '关联节目已退演，请先从草稿移除'
                : '关联节目已撤销录用，请先从草稿移除',
          });
        } else {
          signupCode = signupItem.code || signupCode;
          programType = signupItem.programType || programType;
          const itemDelivs = delivByItem.get(signupItem._id.toString()) ?? [];
          for (const d of itemDelivs) {
            if (d.required) deliverableRequiredCount += 1;
            if (d.status === 'waived') {
              if (d.required) deliverableReadyCount += 1;
              continue;
            }
            if (d.status !== 'adopted' || d.adoptedVersion === null) {
              if (d.required) {
                blockers.push({
                  code: 'missing_required_deliverable',
                  rundownItemId: it._id.toString(),
                  signupCode,
                  itemName: it.name,
                  message: `必交正式件「${d.title}」尚未采纳通过（无须提交请标记免交）`,
                });
              }
              continue;
            }
            const verObj = (d.versions ?? []).find((v) => v.version === d.adoptedVersion);
            if (!verObj || verObj.checkStatus !== 'passed') {
              blockers.push({
                code: 'unverified_adopted_file',
                rundownItemId: it._id.toString(),
                signupCode,
                itemName: it.name,
                message: `正式件「${d.title} v${d.adoptedVersion}」未通过控台试播校验`,
              });
              continue;
            }
            const fileDoc = fileMap.get(verObj.fileId.toString());
            if (!fileDoc) {
              blockers.push({
                code: 'unverified_adopted_file',
                rundownItemId: it._id.toString(),
                signupCode,
                itemName: it.name,
                message: `正式件「${d.title} v${verObj.version}」文件已缺失或待删除`,
              });
              continue;
            }
            if (d.required) deliverableReadyCount += 1;
            lockedDeliverables.push({
              deliverableId: d._id,
              kind: d.kind,
              title: d.title,
              version: verObj.version,
              fileId: fileDoc._id,
              filename: verObj.filename || fileDoc.filename,
              mime: verObj.mime || fileDoc.mime,
              size: verObj.size || fileDoc.size,
              sha256: verObj.sha256 || fileDoc.sha256 || '',
              packFilename: buildPackFilename(
                order,
                signupCode,
                it.name,
                d.title,
                verObj.version,
                verObj.filename || fileDoc.filename,
              ),
            });
          }
        }
      }

      const manualAttachments: IStageReleaseAttachmentFile[] = [];
      for (const fid of it.attachmentIds ?? []) {
        const f = fileMap.get(fid.toString());
        if (!f) continue;
        manualAttachments.push({
          fileId: f._id,
          filename: f.filename,
          mime: f.mime,
          size: f.size,
          sha256: f.sha256 || '',
          packFilename: buildPackFilename(order, signupCode, it.name, path.basename(f.filename, path.extname(f.filename)), null, f.filename),
        });
      }

      const minGap = signupItem?.constraints?.minChangeoverMin ?? 0;
      for (const cn of participantCns) {
        const arr = actorIntervals.get(cn) ?? [];
        arr.push({ name: it.name, code: signupCode, start: plannedStartAt, end: plannedEndAt, minGap });
        actorIntervals.set(cn, arr);
      }

      candidateItems.push({
        order,
        rundownItemId: it._id,
        signupId: it.origin?.signupId ?? null,
        signupItemId: it.origin?.signupItemId ?? null,
        signupCode,
        name: it.name,
        programType,
        durationMin: it.durationMin,
        changeoverMin: it.changeoverMin ?? 0,
        plannedStartAt,
        plannedEndAt,
        participantCns,
        cueNote: it.cueNote ?? '',
        productionSpec: normalizeSpec(signupItem?.productionSpec),
        deliverables: lockedDeliverables,
        manualAttachments,
        deliverableReadyCount,
        deliverableRequiredCount,
      });
    }

    // 软警告 1：总时长超过关联报名批次容量
    if (candidateItems.length > 0 && signups.length > 0) {
      const totalSpanMin =
        (candidateItems[candidateItems.length - 1].plannedEndAt.getTime() - candidateItems[0].plannedStartAt.getTime()) /
        60_000;
      for (const s of signups) {
        const availMin = (s.endAt.getTime() - s.startAt.getTime()) / 60_000;
        if (availMin > 0 && totalSpanMin > availMin) {
          warnings.push({
            code: 'over_batch_duration',
            rundownItemId: null,
            signupCode: '',
            itemName: s.name,
            message: `当前排期总跨度 ${Math.round(totalSpanMin)} 分钟，超出批次「${s.name}」可用时段 ${Math.round(availMin)} 分钟`,
          });
        }
      }
    }

    // 软警告 2：同演员换装间隔不足
    for (const [cn, list] of actorIntervals.entries()) {
      for (let i = 1; i < list.length; i++) {
        const a = list[i - 1];
        const b = list[i];
        const reqGap = Math.max(a.minGap, b.minGap);
        if (reqGap <= 0) continue;
        const actualGap = (b.start.getTime() - a.end.getTime()) / 60_000;
        if (actualGap < reqGap) {
          warnings.push({
            code: 'actor_changeover_tight',
            rundownItemId: null,
            signupCode: b.code || a.code,
            itemName: cn,
            message: `演员「${cn}」在「${a.name}」与「${b.name}」之间间隔 ${Math.round(actualGap)} 分钟，低于要求 ${reqGap} 分钟`,
          });
        }
      }
    }

    // 软警告 3：存在未处理的报名同步差异
    for (const s of signups) {
      const linkedItemIds = rundown.items
        .filter((it) => it.origin && it.origin.signupId.equals(s._id))
        .map((it) => it.origin!.signupItemId.toString());
      if (linkedItemIds.length === 0) continue;
      const syncPv = previewStageSync({ signup: s, rundown, itemIds: linkedItemIds });
      const diffCount =
        syncPv.summary.sourceChangedCount + syncPv.summary.conflictCount + syncPv.summary.lifecycleAlertCount;
      if (diffCount > 0) {
        warnings.push({
          code: 'pending_sync_diff',
          rundownItemId: null,
          signupCode: '',
          itemName: s.name,
          message: `报名批次「${s.name}」有 ${diffCount} 项未处理同步差异`,
        });
      }
    }
  }

  const diff = computeReleaseDiff(prevRelease ? prevRelease.items : null, candidateItems);

  return {
    rundownRev: rundown.rev ?? 1,
    latestReleaseVersion: prevRelease?.releaseVersion ?? 0,
    basedOnReleaseVersion: baseVersionUsed,
    candidateItems,
    blockers,
    warnings,
    changes: diff.changes,
    suggestedNotifyPosts: diff.suggestedNotifyPosts,
    affectedFollowingCount: diff.affectedFollowingCount,
  };
}

export async function previewStageRelease(params: {
  projectId: Types.ObjectId;
  rundown: StageRundownDoc;
  basedOnReleaseVersion?: number | null;
}) {
  const built = await buildCandidateRelease(params);
  return {
    rundownId: params.rundown._id.toString(),
    rundownName: params.rundown.name,
    rundownRev: built.rundownRev,
    latestReleaseVersion: built.latestReleaseVersion,
    nextReleaseVersion: built.latestReleaseVersion + 1,
    basedOnReleaseVersion: built.basedOnReleaseVersion,
    canPublish: built.blockers.length === 0,
    blockers: built.blockers,
    warnings: built.warnings,
    changes: built.changes,
    suggestedNotifyPosts: built.suggestedNotifyPosts,
    affectedFollowingCount: built.affectedFollowingCount,
    itemCount: built.candidateItems.length,
    totalFileCount: built.candidateItems.reduce(
      (sum, it) => sum + it.deliverables.length + it.manualAttachments.length,
      0,
    ),
  };
}

function serializeReleaseSummary(doc: Pick<
  StageRundownReleaseDoc,
  '_id' | 'releaseVersion' | 'releaseNote' | 'warningAck' | 'notifyPosts' | 'basedOnReleaseVersion' | 'items' | 'changes' | 'affectedFollowingCount' | 'publishedBy' | 'publishedAt'
>, userMap: Map<string, string>) {
  return {
    id: doc._id.toString(),
    releaseVersion: doc.releaseVersion,
    releaseNote: doc.releaseNote ?? '',
    warningAck: doc.warningAck ?? '',
    notifyPosts: doc.notifyPosts ?? [],
    basedOnReleaseVersion: doc.basedOnReleaseVersion ?? null,
    itemCount: (doc.items ?? []).length,
    fileCount: (doc.items ?? []).reduce(
      (sum, it) => sum + (it.deliverables?.length ?? 0) + (it.manualAttachments?.length ?? 0),
      0,
    ),
    changeCount: (doc.changes ?? []).length,
    affectedFollowingCount: doc.affectedFollowingCount ?? 0,
    publishedBy: doc.publishedBy.toString(),
    publishedByName: userMap.get(doc.publishedBy.toString()) ?? '未知用户',
    publishedAt: doc.publishedAt ? new Date(doc.publishedAt).toISOString() : null,
  };
}

/** FerretDB 安全的两阶段原子定稿发布（支持 beforeCommitHook 注入故障） */
export async function publishStageRelease(params: {
  projectId: Types.ObjectId;
  rundown: StageRundownDoc;
  userId: string;
  userName: string;
  expectedRundownRev: number;
  clientOpId: string;
  releaseNote?: string;
  warningAck?: string;
  notifyPosts?: unknown;
  basedOnReleaseVersion?: number | null;
  beforeCommitHook?: () => Promise<void>;
}) {
  const { projectId, rundown, userId, userName, expectedRundownRev, clientOpId } = params;
  const opId = clientOpId.trim().slice(0, 120);
  if (!opId) throw new AppError(400, 'bad_request', '缺少 clientOpId 幂等键');

  // 1. 幂等重放检测
  const existingOp = await StageRundownRelease.findOne({
    projectId,
    rundownId: rundown._id,
    clientOpId: opId,
    status: 'published',
  }).lean();
  if (existingOp) {
    const user = await User.findById(existingOp.publishedBy, { name: 1 }).lean();
    const uMap = new Map(user ? [[user._id.toString(), user.name]] : []);
    return {
      deduplicated: true,
      release: serializeReleaseSummary(existingOp, uMap),
      latestReleaseVersion: rundown.latestReleaseVersion ?? existingOp.releaseVersion,
    };
  }

  // 2. 乐观锁版本校验
  const currentRev = rundown.rev ?? 1;
  if (!Number.isInteger(expectedRundownRev) || expectedRundownRev !== currentRev) {
    throw new AppError(409, 'release_stale', '流程单草稿已更新，请刷新预检差异后再发布');
  }

  // 3. 预检门禁
  const built = await buildCandidateRelease({
    projectId,
    rundown,
    basedOnReleaseVersion: params.basedOnReleaseVersion,
  });
  if (built.blockers.length > 0) {
    throw new ReleaseBlockedError(built.blockers);
  }
  const warningAck = String(params.warningAck ?? '').trim().slice(0, 300);
  if (built.warnings.length > 0 && !warningAck) {
    throw new WarningAckRequiredError(built.warnings);
  }

  const notifyPosts: StageReleasePost[] = Array.isArray(params.notifyPosts)
    ? [...new Set(params.notifyPosts.filter((p): p is StageReleasePost => VALID_POSTS.includes(p as StageReleasePost)))]
    : built.suggestedNotifyPosts;

  // 4. 两阶段提交：插入 staging -> 二次校验文件 & 故障钩子 -> 切换 published & 条件更新流程单指针
  const maxPub = await StageRundownRelease.findOne({
    projectId,
    rundownId: rundown._id,
    status: { $in: ['published', 'archived'] },
  })
    .sort({ releaseVersion: -1 })
    .lean();
  const nextVersion = (maxPub?.releaseVersion ?? 0) + 1;

  // 清理该版本可能残留的失败 staging 文档
  await StageRundownRelease.deleteMany({
    projectId,
    rundownId: rundown._id,
    releaseVersion: nextVersion,
    status: 'staging',
  });

  const staging = await StageRundownRelease.create({
    projectId,
    rundownId: rundown._id,
    releaseVersion: nextVersion,
    status: 'staging',
    clientOpId: opId,
    sourceRundownRev: currentRev,
    rundownName: rundown.name,
    startAt: rundown.startAt,
    note: rundown.note ?? '',
    releaseNote: String(params.releaseNote ?? '').trim().slice(0, 500),
    warningAck,
    notifyPosts,
    basedOnReleaseVersion: built.basedOnReleaseVersion,
    items: built.candidateItems,
    changes: built.changes,
    affectedFollowingCount: built.affectedFollowingCount,
    publishedBy: new Types.ObjectId(userId),
    publishedAt: null,
  });

  try {
    // 复核所有锁定文件未消失
    const allLockedIds = built.candidateItems.flatMap((it) => [
      ...it.deliverables.map((d) => d.fileId),
      ...it.manualAttachments.map((a) => a.fileId),
    ]);
    if (allLockedIds.length > 0) {
      const uniqueIds = [...new Set(allLockedIds.map((id) => id.toString()))];
      const count = await File.countDocuments({ _id: { $in: uniqueIds }, pendingDeleteAt: null });
      if (count !== uniqueIds.length) {
        throw new AppError(422, 'release_blocked', '部分正式件文件在发布途中被移除，发布已中止');
      }
    }

    // 供单测注入故障验证 staging 不可见且旧定稿完好
    if (params.beforeCommitHook) await params.beforeCommitHook();

    const now = new Date();
    const updatedRundown = await StageRundown.findOneAndUpdate(
      { _id: rundown._id, projectId, rev: expectedRundownRev },
      { $set: { latestReleaseId: staging._id, latestReleaseVersion: nextVersion } },
      { returnDocument: 'after' },
    );
    if (!updatedRundown) {
      throw new AppError(409, 'release_stale', '流程单草稿在发布途中已被修改，请刷新重试');
    }

    staging.status = 'published';
    staging.publishedAt = now;
    await staging.save();

    // 若指针更新成功，记录动态与非阻塞岗位通知
    logActivity({
      projectId,
      actorId: userId,
      type: 'stage_rundown:release',
      message: `${userName}发布了流程单「${rundown.name}」第 ${nextVersion} 版定稿${built.basedOnReleaseVersion ? `（基于 v${built.basedOnReleaseVersion} 回退发布）` : ''}`,
      sourceType: 'stage_rundown',
      sourceId: rundown._id,
    });

    const targetIds: string[] = [];
    const posts = rundown.postAssignments ?? { consoleUserIds: [], stagehandUserIds: [] };
    if (notifyPosts.includes('console')) {
      for (const id of posts.consoleUserIds ?? []) targetIds.push(id.toString());
    }
    if (notifyPosts.includes('stagehand')) {
      for (const id of posts.stagehandUserIds ?? []) targetIds.push(id.toString());
    }
    if (targetIds.length > 0) {
      void notify({
        projectId,
        type: 'stage:release_published',
        title: `舞台流程单已发布第 ${nextVersion} 版定稿`,
        body: `「${rundown.name}」已发布第 ${nextVersion} 版定稿（变更 ${built.changes.length} 项）${staging.releaseNote ? `：${staging.releaseNote}` : ''}。请及时核对播放包或催场表。`,
        link: `/p/${projectId.toString()}?tab=tools&tool=stage-rundown&rid=${rundown._id.toString()}`,
        actorId: userId,
        recipients: [...new Set(targetIds)],
      });
    }

    const uMap = new Map([[userId, userName]]);
    return {
      deduplicated: false,
      release: serializeReleaseSummary(staging, uMap),
      latestReleaseVersion: nextVersion,
    };
  } catch (err) {
    // 回滚 staging 文档，确保未发布草稿对所有读路径完全不可见
    await StageRundownRelease.deleteOne({ _id: staging._id, status: 'staging' }).catch(() => {});
    throw err;
  }
}

export async function listStageReleases(projectId: Types.ObjectId, rundownId: Types.ObjectId) {
  const docs = await StageRundownRelease.find({
    projectId,
    rundownId,
    status: 'published',
  })
    .sort({ releaseVersion: -1 })
    .lean();
  const userIds = [...new Set(docs.map((d) => d.publishedBy.toString()))];
  const users = userIds.length ? await User.find({ ...ACTIVE_USER_FILTER, _id: { $in: userIds } }, { name: 1 }).lean() : [];
  const uMap = new Map(users.map((u) => [u._id.toString(), u.name]));
  return docs.map((d) => serializeReleaseSummary(d, uMap));
}

async function resolvePublishedRelease(projectId: Types.ObjectId, rundown: StageRundownDoc, verParam: string) {
  if (verParam === 'latest') {
    const doc = rundown.latestReleaseId
      ? await StageRundownRelease.findOne({ _id: rundown.latestReleaseId, projectId, status: 'published' }).lean()
      : await StageRundownRelease.findOne({ projectId, rundownId: rundown._id, status: 'published' })
          .sort({ releaseVersion: -1 })
          .lean();
    if (!doc) throw new AppError(404, 'not_found', '该流程单尚未发布定稿');
    return doc;
  }
  const ver = Number(verParam);
  if (!Number.isInteger(ver) || ver < 1) throw new AppError(400, 'bad_request', '定稿版本号无效');
  const doc = await StageRundownRelease.findOne({
    projectId,
    rundownId: rundown._id,
    releaseVersion: ver,
    status: 'published',
  }).lean();
  if (!doc) throw new AppError(404, 'not_found', `未找到第 ${ver} 版定稿`);
  return doc;
}

function assertReleasePostAccess(
  rundown: StageRundownDoc,
  userId: string,
  isStageAdmin: boolean,
  view: StageReleaseViewKind,
) {
  if (isStageAdmin || view === 'public_summary') return;
  const posts = rundown.postAssignments ?? { consoleUserIds: [], stagehandUserIds: [] };
  const isConsole = (posts.consoleUserIds ?? []).some((id) => id.toString() === userId);
  const isStagehand = (posts.stagehandUserIds ?? []).some((id) => id.toString() === userId);
  if (view === 'console' && !isConsole) {
    throw new AppError(403, 'forbidden', '仅控台岗位或舞台管理者可查看控台定稿视图');
  }
  if (view === 'stagehand' && !isStagehand && !isConsole) {
    throw new AppError(403, 'forbidden', '仅催场、控台岗位或舞台管理者可查看催场定稿视图');
  }
}

/** 按岗位严格脱敏返回定稿快照（绝不返回联系方式、内部备注、评审意见或试演视频） */
export async function getStageReleaseView(params: {
  projectId: Types.ObjectId;
  rundown: StageRundownDoc;
  verParam: string;
  view: StageReleaseViewKind;
  userId: string;
  isStageAdmin: boolean;
}) {
  const { projectId, rundown, verParam, view, userId, isStageAdmin } = params;
  assertReleasePostAccess(rundown, userId, isStageAdmin, view);
  const doc = await resolvePublishedRelease(projectId, rundown, verParam);
  const [publisher, ackSummary] = await Promise.all([
    User.findById(doc.publishedBy, { name: 1 }).lean(),
    buildReleaseAckSummary({
      projectId,
      rundown,
      release: {
        _id: doc._id,
        releaseVersion: doc.releaseVersion,
        notifyPosts: doc.notifyPosts ?? [],
      },
      userId,
      isStageAdmin,
    }),
  ]);

  const items = (doc.items ?? []).map((it, idx) => {
    const prevIt = idx > 0 ? doc.items[idx - 1] : null;
    const nextIt = idx + 1 < doc.items.length ? doc.items[idx + 1] : null;
    if (view === 'public_summary') {
      return {
        order: it.order,
        rundownItemId: it.rundownItemId.toString(),
        signupCode: it.signupCode ?? '',
        name: it.name,
        durationMin: it.durationMin,
        changeoverMin: it.changeoverMin ?? 0,
        plannedStartAt: new Date(it.plannedStartAt).toISOString(),
        plannedEndAt: new Date(it.plannedEndAt).toISOString(),
        participantCns: [...(it.participantCns ?? [])],
      };
    }
    if (view === 'stagehand') {
      return {
        order: it.order,
        rundownItemId: it.rundownItemId.toString(),
        signupCode: it.signupCode ?? '',
        name: it.name,
        programType: it.programType ?? '',
        durationMin: it.durationMin,
        changeoverMin: it.changeoverMin ?? 0,
        plannedStartAt: new Date(it.plannedStartAt).toISOString(),
        plannedEndAt: new Date(it.plannedEndAt).toISOString(),
        participantCns: [...(it.participantCns ?? [])],
        entryDirection: it.productionSpec?.entryDirection ?? '',
        changeoverNote: it.productionSpec?.changeoverNote ?? '',
        prevItemName: prevIt?.name ?? '',
        nextItemName: nextIt?.name ?? '',
        deliverableReadyCount: it.deliverableReadyCount ?? 0,
        deliverableRequiredCount: it.deliverableRequiredCount ?? 0,
      };
    }
    return {
      order: it.order,
      rundownItemId: it.rundownItemId.toString(),
      signupCode: it.signupCode ?? '',
      name: it.name,
      programType: it.programType ?? '',
      durationMin: it.durationMin,
      changeoverMin: it.changeoverMin ?? 0,
      plannedStartAt: new Date(it.plannedStartAt).toISOString(),
      plannedEndAt: new Date(it.plannedEndAt).toISOString(),
      participantCns: [...(it.participantCns ?? [])],
      cueNote: it.cueNote ?? '',
      productionSpec: normalizeSpec(it.productionSpec),
      deliverables: (it.deliverables ?? []).map((d) => ({
        deliverableId: d.deliverableId.toString(),
        kind: d.kind,
        title: d.title,
        version: d.version,
        fileId: d.fileId.toString(),
        filename: d.filename,
        mime: d.mime,
        size: d.size,
        sha256: d.sha256 ?? '',
        packFilename: d.packFilename,
      })),
      manualAttachments: (it.manualAttachments ?? []).map((a) => ({
        fileId: a.fileId.toString(),
        filename: a.filename,
        mime: a.mime,
        size: a.size,
        sha256: a.sha256 ?? '',
        packFilename: a.packFilename,
      })),
    };
  });

  return {
    release: {
      id: doc._id.toString(),
      rundownId: doc.rundownId.toString(),
      rundownName: doc.rundownName,
      startAt: new Date(doc.startAt).toISOString(),
      releaseVersion: doc.releaseVersion,
      releaseNote: doc.releaseNote ?? '',
      warningAck: doc.warningAck ?? '',
      notifyPosts: doc.notifyPosts ?? [],
      basedOnReleaseVersion: doc.basedOnReleaseVersion ?? null,
      publishedByName: publisher?.name ?? '未知用户',
      publishedAt: doc.publishedAt ? new Date(doc.publishedAt).toISOString() : null,
      changes: doc.changes ?? [],
      affectedFollowingCount: doc.affectedFollowingCount ?? 0,
    },
    view,
    items,
    ackSummary,
  };
}

/** 构建按出场序增量播放包清单与 0 字节重命名脚本（.sh / .bat） */
export async function buildStageReleaseMediaPack(params: {
  projectId: Types.ObjectId;
  rundown: StageRundownDoc;
  verParam: string;
  compareToParam?: string;
  userId: string;
  isStageAdmin: boolean;
}) {
  const { projectId, rundown, verParam, compareToParam, userId, isStageAdmin } = params;
  assertReleasePostAccess(rundown, userId, isStageAdmin, 'console');
  const current = await resolvePublishedRelease(projectId, rundown, verParam);

  let compareDoc = null;
  const cmpVer =
    compareToParam !== undefined && compareToParam.trim() !== ''
      ? Number(compareToParam)
      : current.releaseVersion > 1
        ? current.releaseVersion - 1
        : null;
  if (cmpVer !== null && Number.isInteger(cmpVer) && cmpVer >= 1 && cmpVer !== current.releaseVersion) {
    compareDoc = await StageRundownRelease.findOne({
      projectId,
      rundownId: rundown._id,
      releaseVersion: cmpVer,
      status: 'published',
    }).lean();
  }

  const prevByHash = new Map<string, string>();
  if (compareDoc) {
    for (const it of compareDoc.items ?? []) {
      for (const d of it.deliverables ?? []) {
        const key = d.sha256 || d.fileId.toString();
        if (!prevByHash.has(key)) prevByHash.set(key, d.packFilename);
      }
      for (const a of it.manualAttachments ?? []) {
        const key = a.sha256 || a.fileId.toString();
        if (!prevByHash.has(key)) prevByHash.set(key, a.packFilename);
      }
    }
  }

  const files: Array<{
    order: number;
    signupCode: string;
    itemName: string;
    entryType: 'deliverable' | 'attachment';
    title: string;
    version: number | null;
    fileId: string;
    filename: string;
    packFilename: string;
    previousPackFilename: string | null;
    mime: string;
    size: number;
    sha256: string;
    cueStart: string;
    fadeOut: string;
    syncAction: 'download' | 'rename_only' | 'unchanged';
  }> = [];

  for (const it of current.items ?? []) {
    for (const d of it.deliverables ?? []) {
      const hashKey = d.sha256 || d.fileId.toString();
      const prevName = prevByHash.get(hashKey) ?? null;
      const syncAction = !compareDoc
        ? 'download'
        : prevName === null
          ? 'download'
          : prevName === d.packFilename
            ? 'unchanged'
            : 'rename_only';
      files.push({
        order: it.order,
        signupCode: it.signupCode ?? '',
        itemName: it.name,
        entryType: 'deliverable',
        title: d.title,
        version: d.version,
        fileId: d.fileId.toString(),
        filename: d.filename,
        packFilename: d.packFilename,
        previousPackFilename: prevName,
        mime: d.mime,
        size: d.size,
        sha256: d.sha256 ?? '',
        cueStart: it.productionSpec?.cueStart ?? '',
        fadeOut: it.productionSpec?.fadeOut ?? '',
        syncAction,
      });
    }
    for (const a of it.manualAttachments ?? []) {
      const hashKey = a.sha256 || a.fileId.toString();
      const prevName = prevByHash.get(hashKey) ?? null;
      const syncAction = !compareDoc
        ? 'download'
        : prevName === null
          ? 'download'
          : prevName === a.packFilename
            ? 'unchanged'
            : 'rename_only';
      files.push({
        order: it.order,
        signupCode: it.signupCode ?? '',
        itemName: it.name,
        entryType: 'attachment',
        title: a.filename,
        version: null,
        fileId: a.fileId.toString(),
        filename: a.filename,
        packFilename: a.packFilename,
        previousPackFilename: prevName,
        mime: a.mime,
        size: a.size,
        sha256: a.sha256 ?? '',
        cueStart: it.productionSpec?.cueStart ?? '',
        fadeOut: it.productionSpec?.fadeOut ?? '',
        syncAction,
      });
    }
  }

  const renames = files.filter((f) => f.syncAction === 'rename_only' && f.previousPackFilename);
  const shLines = ['#!/usr/bin/env bash', 'set -euo pipefail', `# ${current.rundownName} 第 ${current.releaseVersion} 版增量重命名脚本`];
  const batLines = ['@echo off', 'chcp 65001 >nul', `rem ${current.rundownName} v${current.releaseVersion} rename script`];
  for (const r of renames) {
    const oldEsc = r.previousPackFilename!.replace(/'/g, "'\\''");
    const newEsc = r.packFilename.replace(/'/g, "'\\''");
    shLines.push(`[ -f '${oldEsc}' ] && mv -n '${oldEsc}' '${newEsc}'`);
    const oldBat = r.previousPackFilename!.replace(/"/g, '');
    const newBat = r.packFilename.replace(/"/g, '');
    batLines.push(`if exist "${oldBat}" ren "${oldBat}" "${newBat}"`);
  }
  if (renames.length === 0) {
    shLines.push('echo "无需重命名任何文件"');
    batLines.push('echo No files need renaming');
  }

  return {
    rundownId: current.rundownId.toString(),
    rundownName: current.rundownName,
    releaseVersion: current.releaseVersion,
    compareToVersion: compareDoc?.releaseVersion ?? null,
    summary: {
      totalFiles: files.length,
      downloadCount: files.filter((f) => f.syncAction === 'download').length,
      renameOnlyCount: renames.length,
      unchangedCount: files.filter((f) => f.syncAction === 'unchanged').length,
      downloadBytes: files.filter((f) => f.syncAction === 'download').reduce((s, f) => s + f.size, 0),
    },
    files,
    renameScripts: {
      sh: shLines.join('\n') + '\n',
      bat: batLines.join('\r\n') + '\r\n',
    },
  };
}

/** 供公开大屏读取最新已发布定稿（若从未发布过则返回 null 以兼容老流程单） */
export async function resolvePublishedReleaseForScreen(doc: StageRundownDoc) {
  if (!doc.latestReleaseId) return null;
  return StageRundownRelease.findOne({ _id: doc.latestReleaseId, projectId: doc.projectId, status: 'published' }).lean();
}
