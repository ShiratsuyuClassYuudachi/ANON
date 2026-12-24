import crypto from 'crypto';
import { Router } from 'express';
import { Types } from 'mongoose';
import { authRequired, rejectApiKey } from '../middleware/auth';
import { loadMembership, requirePermission } from '../middleware/projectAccess';
import { upload } from '../middleware/upload';
import { Announcement } from '../models/Announcement';
import { File } from '../models/File';
import { ACTIVE_MEMBERSHIP_FILTER, Membership } from '../models/Membership';
import { Project } from '../models/Project';
import { StageRundown, type IStageExecution, type IStageParticipant, type IStageRundownItem } from '../models/StageRundown';
import { StageRundownRelease } from '../models/StageRundownRelease';
import { StageScreenShare, type StageScreenShareDoc } from '../models/StageScreenShare';
import { StageSyncProposal } from '../models/StageSyncProposal';
import { ACTIVE_USER_FILTER, User } from '../models/User';
import {
  getStageReleaseAcks,
  ReleaseSupersededError,
  submitStageReleaseAck,
} from '../services/stageReleaseAcks';
import {
  buildStageReleaseMediaPack,
  findProtectedReleaseFileIds,
  getStageReleaseView,
  listStageReleases,
  previewStageRelease,
  publishStageRelease,
  ReleaseBlockedError,
  resolvePublishedReleaseForScreen,
  WarningAckRequiredError,
  type StageReleaseViewKind,
} from '../services/stageReleases';
import { assertNotRunning, buildFileMap, execOf, executionJson, itemJson, rundownJson, summaryJson } from '../services/stageRundowns';
import { applyClaimLinks, listClaimCandidates } from '../services/stageSync';
import { deleteStored, persistUploads } from '../services/storage';
import { ah } from '../utils/async';
import { AppError } from '../utils/errors';

export const stageRundownsRouter = Router({ mergeParams: true });
stageRundownsRouter.use(authRequired, loadMembership);

// ---------- helpers ----------

function assertChangeoverMin(v: unknown): number {
  if (v === undefined || v === null || String(v).trim() === '') return 0;
  const n = Number(v);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < 0 || n > 120) {
    throw new AppError(400, 'bad_request', '换台间隔必须为 0–120 分钟的整数');
  }
  return n;
}

function assertDurationMin(v: unknown): number {
  const n = Number(v);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < 1 || n > 1440) {
    throw new AppError(400, 'bad_request', '时长必须为 1–1440 分钟的整数');
  }
  return n;
}

function parseStartAt(v: unknown): Date {
  const d = new Date(String(v));
  if (Number.isNaN(d.getTime())) throw new AppError(400, 'bad_request', '开始时间格式无效');
  return d;
}

function parseParticipants(v: unknown): IStageParticipant[] {
  if (v === undefined || v === null || v === '') return [];
  let arr: unknown;
  try {
    arr = JSON.parse(String(v));
  } catch {
    throw new AppError(400, 'bad_request', 'participants 格式无效');
  }
  if (!Array.isArray(arr)) throw new AppError(400, 'bad_request', 'participants 格式无效');
  return arr
    .map((p) => {
      const o: Record<string, unknown> = p !== null && typeof p === 'object' ? p : {};
      return {
        cn: String(o.cn ?? '').trim(),
        contact: String(o.contact ?? '').trim(),
      };
    })
    .filter((p) => p.cn);
}

function parseIdArray(v: unknown, field: string): string[] {
  if (v === undefined || v === null || v === '') return [];
  let arr: unknown;
  try {
    arr = JSON.parse(String(v));
  } catch {
    throw new AppError(400, 'bad_request', `${field} 格式无效`);
  }
  if (!Array.isArray(arr) || !arr.every((x) => typeof x === 'string')) {
    throw new AppError(400, 'bad_request', `${field} 格式无效`);
  }
  return arr as string[];
}

async function loadRundown(rid: string, projectId: Types.ObjectId) {
  const doc = await StageRundown.findOne({ _id: rid, projectId });
  if (!doc) throw new AppError(404, 'not_found', '流程单不存在');
  return doc;
}

/** 删除存储对象与 File 文档；被已发布/归档定稿引用的文件严禁物理删除 */
async function deleteFiles(ids: Types.ObjectId[]) {
  if (ids.length === 0) return;
  const protectedSet = await findProtectedReleaseFileIds(ids);
  const deletable = ids.filter((id) => !protectedSet.has(id.toString()));
  if (deletable.length === 0) return;
  const files = await File.find({ _id: { $in: deletable } });
  for (const f of files) await deleteStored(f.path).catch(() => {});
  await File.deleteMany({ _id: { $in: files.map((f) => f._id) } });
}

function parseUserIdArray(v: unknown, field: string): Types.ObjectId[] {
  if (v === undefined) return [];
  if (!Array.isArray(v)) throw new AppError(400, 'bad_request', `${field} 必须为数组`);
  const seen = new Set<string>();
  const out: Types.ObjectId[] = [];
  for (const raw of v) {
    const id = String(raw ?? '').trim();
    if (!id) continue;
    if (!Types.ObjectId.isValid(id)) throw new AppError(400, 'bad_request', `${field} 含无效用户 ID`);
    if (!seen.has(id)) {
      seen.add(id);
      out.push(new Types.ObjectId(id));
    }
  }
  return out;
}

async function assertValidProjectUsers(projectId: Types.ObjectId, userIds: Types.ObjectId[]) {
  if (userIds.length === 0) return;
  const uniqueIds = [...new Set(userIds.map((id) => id.toString()))];
  const [members, superAdmins] = await Promise.all([
    Membership.find({ ...ACTIVE_MEMBERSHIP_FILTER, projectId, userId: { $in: uniqueIds } }, { userId: 1 }).lean(),
    User.find({ ...ACTIVE_USER_FILTER, _id: { $in: uniqueIds }, isSuperAdmin: true }, { _id: 1 }).lean(),
  ]);
  const valid = new Set([...members.map((m) => m.userId.toString()), ...superAdmins.map((u) => u._id.toString())]);
  for (const id of uniqueIds) {
    if (!valid.has(id)) throw new AppError(400, 'bad_request', '岗位委派成员必须为当前活动的有效成员');
  }
}

// ---------- Rundown ----------

stageRundownsRouter.get(
  '/',
  ah(async (req, res) => {
    const docs = await StageRundown.find({ projectId: req.project!._id }).sort({ startAt: 1, createdAt: 1 });
    res.json({ rundowns: docs.map(summaryJson) });
  }),
);

stageRundownsRouter.post(
  '/',
  ...requirePermission('tools:manage'),
  ah(async (req, res) => {
    const b = req.body ?? {};
    const name = String(b.name ?? '').trim();
    if (!name) throw new AppError(400, 'bad_request', '名称不能为空');
    const startAt = parseStartAt(b.startAt);
    const doc = await StageRundown.create({
      projectId: req.project!._id,
      name,
      startAt,
      note: String(b.note ?? '').trim(),
      rev: 1,
      items: [],
      createdBy: req.userId,
    });
    res.status(201).json({ rundown: await rundownJson(doc) });
  }),
);

// 注意：待接收选单路由必须注册在 /:rid 之前，否则会被 :rid 捕获
stageRundownsRouter.get(
  '/sync-proposals',
  ...requirePermission('tools:manage'),
  ah(async (req, res) => {
    const filter: Record<string, unknown> = { projectId: req.project!._id, status: 'pending' };
    const rid = String(req.query.rundownId ?? '').trim();
    if (rid && Types.ObjectId.isValid(rid)) {
      filter.$or = [{ targetRundownId: new Types.ObjectId(rid) }, { targetRundownId: null }];
    }
    const rows = await StageSyncProposal.find(filter).sort({ createdAt: -1 }).lean();
    const userIds = [...new Set(rows.map((r) => r.createdBy.toString()))];
    const users = userIds.length ? await User.find({ _id: { $in: userIds } }, { name: 1 }).lean() : [];
    const userMap = new Map(users.map((u) => [u._id.toString(), u.name]));
    res.json({
      proposals: rows.map((p) => ({
        id: p._id.toString(),
        signupId: p.signupId.toString(),
        signupName: p.signupName,
        targetRundownId: p.targetRundownId ? p.targetRundownId.toString() : null,
        suggestedRundownName: p.suggestedRundownName ?? '',
        itemIds: (p.itemIds ?? []).map((id) => id.toString()),
        itemCount: (p.itemIds ?? []).length,
        note: p.note ?? '',
        status: p.status,
        createdBy: p.createdBy.toString(),
        createdByName: userMap.get(p.createdBy.toString()) ?? '未知用户',
        createdAt: p.createdAt,
      })),
    });
  }),
);

stageRundownsRouter.post(
  '/sync-proposals/:proposalId/dismiss',
  ...requirePermission('tools:manage'),
  ah(async (req, res) => {
    const pid = req.params.proposalId;
    if (!Types.ObjectId.isValid(pid)) throw new AppError(404, 'not_found', '待接收选单不存在');
    const updated = await StageSyncProposal.findOneAndUpdate(
      { _id: pid, projectId: req.project!._id, status: 'pending' },
      { $set: { status: 'dismissed', resolvedBy: new Types.ObjectId(req.userId!), resolvedAt: new Date() } },
      { new: true },
    );
    if (!updated) throw new AppError(404, 'not_found', '待接收选单不存在或已处理');
    res.json({ ok: true });
  }),
);

stageRundownsRouter.get(
  '/:rid',
  ah(async (req, res) => {
    const doc = await loadRundown(req.params.rid, req.project!._id);
    res.json({ rundown: await rundownJson(doc) });
  }),
);

stageRundownsRouter.patch(
  '/:rid',
  ...requirePermission('tools:manage'),
  ah(async (req, res) => {
    const doc = await loadRundown(req.params.rid, req.project!._id);
    const b = req.body ?? {};
    if (b.startAt !== undefined) assertNotRunning(doc);
    if (b.name !== undefined) {
      const name = String(b.name).trim();
      if (!name) throw new AppError(400, 'bad_request', '名称不能为空');
      doc.name = name;
    }
    if (b.startAt !== undefined) doc.startAt = parseStartAt(b.startAt);
    if (b.note !== undefined) doc.note = String(b.note).trim();
    doc.rev = (doc.rev ?? 1) + 1;
    await doc.save();
    res.json({ rundown: await rundownJson(doc) });
  }),
);

stageRundownsRouter.delete(
  '/:rid',
  ...requirePermission('tools:manage'),
  ah(async (req, res) => {
    const doc = await loadRundown(req.params.rid, req.project!._id);
    assertNotRunning(doc);
    const hasRelease = await StageRundownRelease.exists({
      projectId: req.project!._id,
      rundownId: doc._id,
      status: 'published',
    });
    if (hasRelease) {
      throw new AppError(409, 'has_published_releases', '该流程单已发布过定稿快照，禁止直接删除以保留审计与文件保护');
    }
    await deleteFiles(doc.items.flatMap((it) => it.attachmentIds));
    await StageScreenShare.deleteOne({ rundownId: doc._id });
    await doc.deleteOne();
    res.json({ ok: true });
  }),
);

// ---------- 岗位委派与定稿快照发布（A6） ----------

stageRundownsRouter.patch(
  '/:rid/post-assignments',
  rejectApiKey,
  ...requirePermission('tools:manage'),
  ah(async (req, res) => {
    const doc = await loadRundown(req.params.rid, req.project!._id);
    const b = (req.body ?? {}) as Record<string, unknown>;
    const consoleUserIds = parseUserIdArray(b.consoleUserIds, 'consoleUserIds');
    const stagehandUserIds = parseUserIdArray(b.stagehandUserIds, 'stagehandUserIds');
    await assertValidProjectUsers(req.project!._id, [...consoleUserIds, ...stagehandUserIds]);
    doc.postAssignments = { consoleUserIds, stagehandUserIds };
    doc.rev = (doc.rev ?? 1) + 1;
    await doc.save();
    res.json({
      postAssignments: {
        consoleUserIds: consoleUserIds.map((id) => id.toString()),
        stagehandUserIds: stagehandUserIds.map((id) => id.toString()),
      },
      rundown: await rundownJson(doc),
    });
  }),
);

stageRundownsRouter.get(
  '/:rid/releases',
  ah(async (req, res) => {
    const doc = await loadRundown(req.params.rid, req.project!._id);
    res.json({
      latestReleaseVersion: doc.latestReleaseVersion ?? 0,
      releases: await listStageReleases(req.project!._id, doc._id),
    });
  }),
);

stageRundownsRouter.post(
  '/:rid/releases/preview',
  ...requirePermission('tools:manage'),
  ah(async (req, res) => {
    const doc = await loadRundown(req.params.rid, req.project!._id);
    const b = (req.body ?? {}) as Record<string, unknown>;
    const basedOn =
      b.basedOnReleaseVersion !== undefined && b.basedOnReleaseVersion !== null && String(b.basedOnReleaseVersion).trim() !== ''
        ? Number(b.basedOnReleaseVersion)
        : null;
    res.json(
      await previewStageRelease({
        projectId: req.project!._id,
        rundown: doc,
        basedOnReleaseVersion: basedOn,
      }),
    );
  }),
);

stageRundownsRouter.post(
  '/:rid/releases',
  ...requirePermission('tools:manage'),
  ah(async (req, res) => {
    const doc = await loadRundown(req.params.rid, req.project!._id);
    const b = (req.body ?? {}) as Record<string, unknown>;
    const expectedRundownRev = Number(b.expectedRundownRev ?? b.rundownRev);
    const basedOn =
      b.basedOnReleaseVersion !== undefined && b.basedOnReleaseVersion !== null && String(b.basedOnReleaseVersion).trim() !== ''
        ? Number(b.basedOnReleaseVersion)
        : null;
    try {
      const result = await publishStageRelease({
        projectId: req.project!._id,
        rundown: doc,
        userId: req.userId!,
        userName: req.user!.name,
        expectedRundownRev,
        clientOpId: String(b.clientOpId ?? ''),
        releaseNote: b.releaseNote !== undefined ? String(b.releaseNote) : '',
        warningAck: b.warningAck !== undefined ? String(b.warningAck) : '',
        notifyPosts: b.notifyPosts,
        basedOnReleaseVersion: basedOn,
      });
      res.status(result.deduplicated ? 200 : 201).json(result);
    } catch (err) {
      if (err instanceof ReleaseBlockedError) {
        res.status(422).json({
          error: { code: err.code, message: err.message },
          blockers: err.blockers,
        });
        return;
      }
      if (err instanceof WarningAckRequiredError) {
        res.status(422).json({
          error: { code: err.code, message: err.message },
          warnings: err.warnings,
        });
        return;
      }
      throw err;
    }
  }),
);

stageRundownsRouter.get(
  '/:rid/releases/:ver/acks',
  ah(async (req, res) => {
    const doc = await loadRundown(req.params.rid, req.project!._id);
    const perms = req.myPermissions ?? new Set<string>();
    const isStageAdmin = Boolean(req.user?.isSuperAdmin) || perms.has('project:manage') || perms.has('tools:manage');
    res.json(
      await getStageReleaseAcks({
        projectId: req.project!._id,
        rundown: doc,
        verParam: req.params.ver,
        userId: req.userId!,
        isStageAdmin,
      }),
    );
  }),
);

stageRundownsRouter.post(
  '/:rid/releases/:ver/acks',
  rejectApiKey,
  ah(async (req, res) => {
    const doc = await loadRundown(req.params.rid, req.project!._id);
    const perms = req.myPermissions ?? new Set<string>();
    const isStageAdmin = Boolean(req.user?.isSuperAdmin) || perms.has('project:manage') || perms.has('tools:manage');
    const b = (req.body ?? {}) as Record<string, unknown>;
    try {
      const result = await submitStageReleaseAck({
        projectId: req.project!._id,
        rundown: doc,
        verParam: req.params.ver,
        userId: req.userId!,
        userName: req.user!.name,
        isStageAdmin,
        post: b.post,
        clientOpId: b.clientOpId,
        mode: b.mode,
        proxyChannel: b.proxyChannel,
        actualResponderLabel: b.actualResponderLabel,
        note: b.note,
      });
      res.status(result.deduplicated ? 200 : 201).json(result);
    } catch (err) {
      if (err instanceof ReleaseSupersededError) {
        res.status(409).json({
          error: { code: err.code, message: err.message },
          latestReleaseVersion: err.latestReleaseVersion,
          latestAffectedVersion: err.latestAffectedVersion,
          latestReleaseNote: err.latestReleaseNote,
          latestChanges: err.latestChanges,
          latestAffectedChanges: err.latestAffectedChanges,
        });
        return;
      }
      throw err;
    }
  }),
);

stageRundownsRouter.get(
  '/:rid/releases/:ver/media-pack',
  ah(async (req, res) => {
    const doc = await loadRundown(req.params.rid, req.project!._id);
    const perms = req.myPermissions ?? new Set<string>();
    const isStageAdmin = Boolean(req.user?.isSuperAdmin) || perms.has('project:manage') || perms.has('tools:manage');
    const compareTo = req.query.compareTo !== undefined ? String(req.query.compareTo) : undefined;
    res.json(
      await buildStageReleaseMediaPack({
        projectId: req.project!._id,
        rundown: doc,
        verParam: req.params.ver,
        compareToParam: compareTo,
        userId: req.userId!,
        isStageAdmin,
      }),
    );
  }),
);

stageRundownsRouter.get(
  '/:rid/releases/:ver',
  ah(async (req, res) => {
    const doc = await loadRundown(req.params.rid, req.project!._id);
    const rawView = String(req.query.view ?? 'public_summary');
    const view: StageReleaseViewKind =
      rawView === 'console' || rawView === 'stagehand' || rawView === 'public_summary' ? rawView : 'public_summary';
    const perms = req.myPermissions ?? new Set<string>();
    const isStageAdmin = Boolean(req.user?.isSuperAdmin) || perms.has('project:manage') || perms.has('tools:manage');
    res.json(
      await getStageReleaseView({
        projectId: req.project!._id,
        rundown: doc,
        verParam: req.params.ver,
        view,
        userId: req.userId!,
        isStageAdmin,
      }),
    );
  }),
);

// ---------- 节目条目 ----------

stageRundownsRouter.post(
  '/:rid/items',
  ...requirePermission('tools:manage'),
  upload.array('files', 10),
  ah(async (req, res) => {
    const doc = await loadRundown(req.params.rid, req.project!._id);
    assertNotRunning(doc);
    const b = req.body ?? {};
    const name = String(b.name ?? '').trim();
    if (!name) throw new AppError(400, 'bad_request', '节目名称不能为空');
    const durationMin = assertDurationMin(b.durationMin);
    const changeoverMin = assertChangeoverMin(b.changeoverMin);
    const participants = parseParticipants(b.participants);
    const uploaded = (req.files as Express.Multer.File[]) ?? [];
    const fileDocs = await persistUploads(uploaded, req.project!._id, req.userId);
    doc.items.push({
      name,
      durationMin,
      changeoverMin,
      cueNote: String(b.cueNote ?? '').trim().slice(0, 300),
      participants,
      attachmentIds: fileDocs.map((f) => f._id),
      note: String(b.note ?? '').trim(),
      origin: null,
    } as IStageRundownItem);
    doc.rev = (doc.rev ?? 1) + 1;
    await doc.save();
    const item = doc.items[doc.items.length - 1];
    res.status(201).json({ item: itemJson(item, await buildFileMap([item])) });
  }),
);

// 注意：/:rid/items/reorder 必须注册在 /:rid/items/:itemId 之前，否则会被 :itemId 捕获
stageRundownsRouter.patch(
  '/:rid/items/reorder',
  ...requirePermission('tools:manage'),
  ah(async (req, res) => {
    const doc = await loadRundown(req.params.rid, req.project!._id);
    const order = req.body?.order;
    const current = doc.items.map((it) => it._id.toString());
    const bad = new AppError(400, 'bad_request', 'order 必须与现有节目一一对应');
    if (!Array.isArray(order) || !order.every((x) => typeof x === 'string')) throw bad;
    if (order.length !== current.length) throw bad;
    const set = new Set(order as string[]);
    if (set.size !== current.length || !current.every((id) => set.has(id))) throw bad;
    // 执行中仅允许在未执行节目槽位内重排：有实际记录或为当前节目的位置必须原样
    const e = execOf(doc);
    if (e.status === 'running') {
      const locked = (id: string) =>
        (e.currentItemId !== null && String(e.currentItemId) === id) ||
        e.actuals.some((a) => String(a.itemId) === id);
      for (let i = 0; i < current.length; i++) {
        if (locked(current[i]) && (order as string[])[i] !== current[i]) {
          throw new AppError(409, 'EXECUTION_RUNNING', '执行中仅可调整未执行节目的顺序');
        }
      }
    }
    const byId = new Map(doc.items.map((it) => [it._id.toString(), it]));
    doc.items = (order as string[]).map((id) => byId.get(id)!) as unknown as typeof doc.items;
    doc.rev = (doc.rev ?? 1) + 1;
    await doc.save();
    res.json({ rundown: await rundownJson(doc) });
  }),
);

stageRundownsRouter.patch(
  '/:rid/items/:itemId',
  ...requirePermission('tools:manage'),
  upload.array('files', 10),
  ah(async (req, res) => {
    const doc = await loadRundown(req.params.rid, req.project!._id);
    assertNotRunning(doc);
    const item = doc.items.id(req.params.itemId);
    if (!item) throw new AppError(404, 'not_found', '节目不存在');
    const b = req.body ?? {};
    if (b.name !== undefined) {
      const name = String(b.name).trim();
      if (!name) throw new AppError(400, 'bad_request', '节目名称不能为空');
      item.name = name;
    }
    if (b.durationMin !== undefined) item.durationMin = assertDurationMin(b.durationMin);
    if (b.changeoverMin !== undefined) item.changeoverMin = assertChangeoverMin(b.changeoverMin);
    if (b.cueNote !== undefined) item.cueNote = String(b.cueNote).trim().slice(0, 300);
    if (b.participants !== undefined) item.participants = parseParticipants(b.participants);
    if (b.note !== undefined) item.note = String(b.note).trim();

    const removeIds = parseIdArray(b.removeAttachmentIds, 'removeAttachmentIds');
    if (removeIds.length) {
      const removeSet = new Set(removeIds);
      const toDelete = item.attachmentIds.filter((id) => removeSet.has(id.toString()));
      item.attachmentIds = item.attachmentIds.filter((id) => !removeSet.has(id.toString())) as unknown as typeof item.attachmentIds;
      await deleteFiles(toDelete);
    }

    const uploaded = (req.files as Express.Multer.File[]) ?? [];
    if (uploaded.length) {
      const fileDocs = await persistUploads(uploaded, req.project!._id, req.userId);
      item.attachmentIds.push(...fileDocs.map((f) => f._id));
    }
    doc.rev = (doc.rev ?? 1) + 1;
    await doc.save();
    res.json({ item: itemJson(item, await buildFileMap([item])) });
  }),
);

stageRundownsRouter.delete(
  '/:rid/items/:itemId',
  ...requirePermission('tools:manage'),
  ah(async (req, res) => {
    const doc = await loadRundown(req.params.rid, req.project!._id);
    assertNotRunning(doc);
    const item = doc.items.id(req.params.itemId);
    if (!item) throw new AppError(404, 'not_found', '节目不存在');
    await deleteFiles([...item.attachmentIds]);
    doc.items.pull({ _id: item._id });
    doc.rev = (doc.rev ?? 1) + 1;
    await doc.save();
    res.json({ ok: true });
  }),
);

// ---------- 老流程单无 origin 条目认领关联 ----------

stageRundownsRouter.get(
  '/:rid/claim-candidates',
  ...requirePermission('tools:manage'),
  ah(async (req, res) => {
    const doc = await loadRundown(req.params.rid, req.project!._id);
    const signupId = req.query.signupId ? String(req.query.signupId) : undefined;
    res.json(await listClaimCandidates(req.project!._id, doc, signupId));
  }),
);

stageRundownsRouter.post(
  '/:rid/claim-links',
  ...requirePermission('tools:manage'),
  ah(async (req, res) => {
    const doc = await loadRundown(req.params.rid, req.project!._id);
    const raw = req.body?.links;
    if (!Array.isArray(raw)) throw new AppError(400, 'bad_request', 'links 必须为数组');
    const links = raw
      .map((x) => {
        const o = (x && typeof x === 'object' ? x : {}) as Record<string, unknown>;
        return {
          rundownItemId: String(o.rundownItemId ?? '').trim(),
          signupId: String(o.signupId ?? '').trim(),
          signupItemId: String(o.signupItemId ?? '').trim(),
        };
      })
      .filter((l) => l.rundownItemId && l.signupId && l.signupItemId);
    const expectedRundownRev = req.body?.expectedRundownRev !== undefined ? Number(req.body.expectedRundownRev) : undefined;
    res.json(await applyClaimLinks({ projectId: req.project!._id, rundown: doc, links, expectedRundownRev }));
  }),
);

// ---------- 执行控制 ----------

/** 当前节目对应的 actual 记录（running 时必有，防御性查找） */
function currentActual(e: IStageExecution) {
  return e.currentItemId ? e.actuals.find((a) => a.itemId.equals(e.currentItemId)) : undefined;
}

function assertRunning(e: IStageExecution) {
  if (e.status !== 'running') throw new AppError(409, 'NOT_RUNNING', '当前不在执行中');
}

stageRundownsRouter.post(
  '/:rid/execution/start',
  ...requirePermission('tools:manage'),
  ah(async (req, res) => {
    const doc = await loadRundown(req.params.rid, req.project!._id);
    const e = execOf(doc);
    if (e.status === 'running') throw new AppError(409, 'ALREADY_RUNNING', '已在执行中');
    if (doc.items.length === 0) throw new AppError(400, 'bad_request', '请先添加节目');
    let target = doc.items[0];
    if (req.body?.itemId !== undefined) {
      const found = doc.items.id(String(req.body.itemId));
      if (!found) throw new AppError(400, 'bad_request', '节目不存在');
      target = found;
    }
    // 总是重置后重记：idle→开始；finished→重新执行（清旧记录）
    const now = new Date();
    e.status = 'running';
    e.startedAt = now;
    e.finishedAt = null;
    e.shiftMin = 0;
    e.actuals = [{ itemId: target._id, startedAt: now, endedAt: null }];
    e.currentItemId = target._id;
    await doc.save();
    res.json({ rundown: await rundownJson(doc) });
  }),
);

stageRundownsRouter.post(
  '/:rid/execution/advance',
  ...requirePermission('tools:manage'),
  ah(async (req, res) => {
    const doc = await loadRundown(req.params.rid, req.project!._id);
    const e = execOf(doc);
    assertRunning(e);
    const now = new Date();
    const cur = currentActual(e);
    if (cur) cur.endedAt = now;
    const idx = e.currentItemId ? doc.items.findIndex((it) => it._id.equals(e.currentItemId!)) : -1;
    if (idx >= 0 && idx + 1 < doc.items.length) {
      const next = doc.items[idx + 1];
      e.currentItemId = next._id;
      e.actuals = e.actuals.filter((a) => !a.itemId.equals(next._id));
      e.actuals.push({ itemId: next._id, startedAt: now, endedAt: null });
    } else {
      e.status = 'finished';
      e.finishedAt = now;
      e.currentItemId = null;
    }
    await doc.save();
    res.json({ rundown: await rundownJson(doc) });
  }),
);

stageRundownsRouter.post(
  '/:rid/execution/jump',
  ...requirePermission('tools:manage'),
  ah(async (req, res) => {
    const doc = await loadRundown(req.params.rid, req.project!._id);
    const itemId = String(req.body?.itemId ?? '');
    if (!itemId) throw new AppError(400, 'bad_request', '缺少节目');
    const e = execOf(doc);
    assertRunning(e);
    const target = doc.items.id(itemId);
    if (!target) throw new AppError(400, 'bad_request', '节目不存在');
    if (e.currentItemId && target._id.equals(e.currentItemId)) {
      res.json({ rundown: await rundownJson(doc) }); // 幂等，不写库
      return;
    }
    const now = new Date();
    const cur = currentActual(e);
    if (cur) cur.endedAt = now;
    e.actuals = e.actuals.filter((a) => !a.itemId.equals(target._id));
    e.actuals.push({ itemId: target._id, startedAt: now, endedAt: null });
    e.currentItemId = target._id;
    await doc.save();
    res.json({ rundown: await rundownJson(doc) });
  }),
);

stageRundownsRouter.post(
  '/:rid/execution/shift',
  ...requirePermission('tools:manage'),
  ah(async (req, res) => {
    const doc = await loadRundown(req.params.rid, req.project!._id);
    const e = execOf(doc);
    assertRunning(e);
    const minutes = Number(req.body?.minutes);
    if (!Number.isInteger(minutes) || Math.abs(minutes) > 240) {
      throw new AppError(400, 'bad_request', '顺延分钟数必须为 ±240 内的整数');
    }
    const next = e.shiftMin + minutes;
    if (Math.abs(next) > 1440) throw new AppError(400, 'bad_request', '顺延累计超出 ±1440 分钟');
    e.shiftMin = next;
    await doc.save();
    res.json({ rundown: await rundownJson(doc) });
  }),
);

stageRundownsRouter.post(
  '/:rid/execution/finish',
  ...requirePermission('tools:manage'),
  ah(async (req, res) => {
    const doc = await loadRundown(req.params.rid, req.project!._id);
    const e = execOf(doc);
    assertRunning(e);
    const now = new Date();
    const cur = currentActual(e);
    if (cur && !cur.endedAt) cur.endedAt = now;
    e.status = 'finished';
    e.finishedAt = now;
    e.currentItemId = null;
    await doc.save();
    res.json({ rundown: await rundownJson(doc) });
  }),
);

stageRundownsRouter.post(
  '/:rid/execution/reset',
  ...requirePermission('tools:manage'),
  ah(async (req, res) => {
    const doc = await loadRundown(req.params.rid, req.project!._id);
    const e = execOf(doc);
    e.status = 'idle';
    e.currentItemId = null;
    e.startedAt = null;
    e.finishedAt = null;
    e.shiftMin = 0;
    e.actuals = [];
    await doc.save();
    res.json({ rundown: await rundownJson(doc) });
  }),
);

// ---------- 现场大屏分享（字面量段 /:rid/screen-share 与既有路由无冲突） ----------

function newToken(): string {
  return crypto.randomBytes(24).toString('base64url');
}

function shareJson(s: StageScreenShareDoc) {
  return { enabled: s.enabled, token: s.token };
}

/** 惰性创建分享文档；token 唯一索引冲突重试至多 3 次 */
async function loadOrCreateShare(projectId: Types.ObjectId, rundownId: Types.ObjectId): Promise<StageScreenShareDoc> {
  const existing = await StageScreenShare.findOne({ rundownId });
  if (existing) return existing;
  for (let i = 0; i < 3; i++) {
    try {
      return await StageScreenShare.create({ projectId, rundownId, token: newToken(), enabled: false });
    } catch (e) {
      if ((e as { code?: number }).code !== 11000 || i === 2) throw e;
    }
  }
  throw new AppError(500, 'internal', '服务器内部错误');
}

stageRundownsRouter.get(
  '/:rid/screen-share',
  ...requirePermission('tools:manage'),
  ah(async (req, res) => {
    const doc = await loadRundown(req.params.rid, req.project!._id);
    const share = await loadOrCreateShare(req.project!._id, doc._id);
    res.json({ share: shareJson(share) });
  }),
);

stageRundownsRouter.put(
  '/:rid/screen-share',
  ...requirePermission('tools:manage'),
  ah(async (req, res) => {
    const doc = await loadRundown(req.params.rid, req.project!._id);
    const share = await loadOrCreateShare(req.project!._id, doc._id);
    const { enabled, regenerate } = req.body ?? {};
    if (typeof enabled === 'boolean') share.enabled = enabled;
    if (regenerate === true) share.token = newToken();
    await share.save();
    res.json({ share: shareJson(share) });
  }),
);

// ---------- 对外免登录公开端点（不挂 authRequired） ----------

export const publicRundownScreenRouter = Router();

publicRundownScreenRouter.get(
  '/:token',
  ah(async (req, res) => {
    const share = await StageScreenShare.findOne({ token: req.params.token });
    if (!share || !share.enabled) throw new AppError(404, 'not_found', '链接不存在或已关闭');
    // rundown 必须属于该分享的项目，防跨项目猜 id
    const doc = await StageRundown.findOne({ _id: share.rundownId, projectId: share.projectId });
    if (!doc) throw new AppError(404, 'not_found', '链接不存在或已关闭');
    const project = await Project.findById(share.projectId);
    if (!project) throw new AppError(404, 'not_found', '链接不存在或已关闭');
    const now = new Date();
    // 白名单：仅紧急 + 未过期 + 全员可见（visibility 双空）的前 5 条
    const anns = await Announcement.find({
      projectId: share.projectId,
      type: 'emergency',
      $or: [{ expiresAt: { $exists: false } }, { expiresAt: null }, { expiresAt: { $gt: now } }],
      'visibility.userIds': { $size: 0 },
      'visibility.roleNames': { $size: 0 },
    })
      .sort({ isPinned: -1, publishedAt: -1 })
      .limit(5)
      .lean();
    const publishedRelease = await resolvePublishedReleaseForScreen(doc);
    res.json({
      projectName: project.name,
      now: now.toISOString(),
      rundown: publishedRelease
        ? {
            name: publishedRelease.rundownName,
            startAt: new Date(publishedRelease.startAt).toISOString(),
            releaseVersion: publishedRelease.releaseVersion,
            publishedAt: publishedRelease.publishedAt ? new Date(publishedRelease.publishedAt).toISOString() : null,
            items: (publishedRelease.items ?? []).map((it) => ({
              id: it.rundownItemId.toString(),
              name: it.name,
              durationMin: it.durationMin,
              participants: (it.participantCns ?? []).map((cn) => ({ cn })),
            })),
            execution: executionJson(doc),
          }
        : {
            name: doc.name,
            startAt: doc.startAt.toISOString(),
            releaseVersion: null,
            publishedAt: null,
            items: doc.items.map((it) => ({
              id: it._id.toString(),
              name: it.name,
              durationMin: it.durationMin,
              participants: it.participants.map((p) => ({ cn: p.cn })),
            })),
            execution: executionJson(doc),
          },
      announcements: anns.map((a) => ({
        id: String(a._id),
        title: a.title,
        content: a.content,
        publishedAt: a.publishedAt.toISOString(),
      })),
    });
  }),
);
