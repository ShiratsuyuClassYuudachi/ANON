import { Types } from 'mongoose';
import { File } from '../models/File';
import type {
  IStageExecution,
  IStageRundownItem,
  IStageRundownItemOrigin,
  StageRundownDoc,
} from '../models/StageRundown';
import { buildRundownAdoptedDeliverablesMap, type RundownAdoptedDeliverableView } from './stageDeliverables';
import { AppError } from '../utils/errors';

export type FileMeta = { id: string; filename: string; mime: string; size: number };
export type FileMap = Map<string, FileMeta>;

/** 旧文档无 execution 字段（Mongoose hydrate 不补 default），读取一律经此归一化 */
export function execOf(doc: StageRundownDoc): IStageExecution {
  if (!doc.execution) {
    doc.execution = {
      status: 'idle',
      currentItemId: null,
      startedAt: null,
      finishedAt: null,
      shiftMin: 0,
      actuals: [],
    } as IStageExecution;
  }
  return doc.execution;
}

/** 执行中锁定编排：节目增删改/排序/startAt 修改/删除/同步应用一律 409 */
export function assertNotRunning(doc: StageRundownDoc) {
  if (execOf(doc).status === 'running') {
    throw new AppError(409, 'EXECUTION_RUNNING', '执行中，请先结束或重置执行');
  }
}

export function executionJson(doc: StageRundownDoc) {
  const e = execOf(doc);
  return {
    status: e.status,
    currentItemId: e.currentItemId ? String(e.currentItemId) : null,
    startedAt: e.startedAt ? e.startedAt.toISOString() : null,
    finishedAt: e.finishedAt ? e.finishedAt.toISOString() : null,
    shiftMin: e.shiftMin,
    actuals: e.actuals.map((a) => ({
      itemId: String(a.itemId),
      startedAt: a.startedAt.toISOString(),
      endedAt: a.endedAt ? a.endedAt.toISOString() : null,
    })),
  };
}

function serializeOrigin(origin: IStageRundownItemOrigin | null | undefined) {
  if (!origin) return null;
  return {
    signupId: origin.signupId.toString(),
    signupItemId: origin.signupItemId.toString(),
    signupCode: origin.signupCode ?? '',
    lastSyncedSource: {
      name: origin.lastSyncedSource.name,
      durationMin: origin.lastSyncedSource.durationMin,
      participantCns: [...(origin.lastSyncedSource.participantCns ?? [])],
      programType: origin.lastSyncedSource.programType ?? '',
      syncedAt: new Date(origin.lastSyncedSource.syncedAt).toISOString(),
      sourceItemRev: origin.lastSyncedSource.sourceItemRev ?? 1,
    },
    acceptedLocalOverrides: origin.acceptedLocalOverrides
      ? {
          ...(origin.acceptedLocalOverrides.name !== undefined ? { name: origin.acceptedLocalOverrides.name } : {}),
          ...(origin.acceptedLocalOverrides.durationMin !== undefined
            ? { durationMin: origin.acceptedLocalOverrides.durationMin }
            : {}),
          ...(origin.acceptedLocalOverrides.participantCns !== undefined
            ? { participantCns: [...origin.acceptedLocalOverrides.participantCns] }
            : {}),
        }
      : undefined,
  };
}

export function itemJson(
  it: IStageRundownItem,
  fileMap: FileMap,
  adoptedDeliverables?: RundownAdoptedDeliverableView[],
) {
  return {
    id: it._id.toString(),
    name: it.name,
    durationMin: it.durationMin,
    changeoverMin: it.changeoverMin ?? 0,
    cueNote: it.cueNote ?? '',
    participants: (it.participants ?? []).map((p) => ({ cn: p.cn, contact: p.contact })),
    attachments: (it.attachmentIds ?? [])
      .map((id) => fileMap.get(id.toString()))
      .filter((x): x is FileMeta => !!x),
    note: it.note ?? '',
    origin: serializeOrigin(it.origin),
    adoptedDeliverables: adoptedDeliverables ?? [],
  };
}

export async function buildFileMap(items: IStageRundownItem[]): Promise<FileMap> {
  const ids = [...new Set(items.flatMap((it) => (it.attachmentIds ?? []).map((id) => id.toString())))];
  if (ids.length === 0) return new Map();
  const files = await File.find({ _id: { $in: ids } }).lean();
  return new Map(
    files.map((f) => [
      f._id.toString(),
      { id: f._id.toString(), filename: f.filename, mime: f.mime, size: f.size },
    ]),
  );
}

export async function rundownJson(doc: StageRundownDoc) {
  const originItemIds = doc.items
    .filter((it) => Boolean(it.origin?.signupItemId))
    .map((it) => it.origin!.signupItemId);
  const [fileMap, delivMap] = await Promise.all([
    buildFileMap(doc.items),
    buildRundownAdoptedDeliverablesMap(doc.projectId, originItemIds),
  ]);
  const posts = doc.postAssignments ?? { consoleUserIds: [], stagehandUserIds: [] };
  return {
    id: doc._id.toString(),
    name: doc.name,
    startAt: doc.startAt,
    note: doc.note,
    rev: doc.rev ?? 1,
    postAssignments: {
      consoleUserIds: (posts.consoleUserIds ?? []).map((id: Types.ObjectId) => id.toString()),
      stagehandUserIds: (posts.stagehandUserIds ?? []).map((id: Types.ObjectId) => id.toString()),
    },
    items: doc.items.map((it) =>
      itemJson(
        it,
        fileMap,
        it.origin?.signupItemId ? delivMap.get(it.origin.signupItemId.toString()) ?? [] : [],
      ),
    ),
    execution: executionJson(doc),
    latestReleaseId: doc.latestReleaseId ? doc.latestReleaseId.toString() : null,
    latestReleaseVersion: doc.latestReleaseVersion ?? 0,
    createdBy: doc.createdBy.toString(),
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
}

export function summaryJson(doc: StageRundownDoc) {
  return {
    id: doc._id.toString(),
    name: doc.name,
    startAt: doc.startAt,
    note: doc.note,
    rev: doc.rev ?? 1,
    itemCount: doc.items.length,
    linkedCount: doc.items.filter((it) => Boolean(it.origin)).length,
    totalDurationMin: doc.items.reduce((sum, it) => sum + it.durationMin, 0),
    executionStatus: execOf(doc).status,
    latestReleaseId: doc.latestReleaseId ? doc.latestReleaseId.toString() : null,
    latestReleaseVersion: doc.latestReleaseVersion ?? 0,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
}
