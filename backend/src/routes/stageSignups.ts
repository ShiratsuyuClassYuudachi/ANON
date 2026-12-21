import { Router } from 'express';
import { Types } from 'mongoose';
import { authRequired, rejectApiKey } from '../middleware/auth';
import { loadMembership } from '../middleware/projectAccess';
import { File } from '../models/File';
import { ACTIVE_MEMBERSHIP_FILTER, Membership } from '../models/Membership';
import { StageAuditionMedia } from '../models/StageAuditionMedia';
import { StagePublicToken } from '../models/StagePublicToken';
import { StageRundown } from '../models/StageRundown';
import { StageSignup, type StageSignupDoc } from '../models/StageSignup';
import { StageSubmissionReceipt } from '../models/StageSubmissionReceipt';
import { ACTIVE_USER_FILTER, User } from '../models/User';
import { abortUploadsByToken } from '../services/chunkUploads';
import { deleteStored } from '../services/storage';
import {
  createOrRotateBatchFormToken,
  issueItemReceiptToken,
  listItemAuditions,
  normalizeFormConfig,
  revokeBatchFormTokens,
} from '../services/stagePublic';
import { ah } from '../utils/async';
import { AppError } from '../utils/errors';
import {
  assertBatchDecider,
  assertBatchManager,
  assertBatchReviewer,
  assertStageAdmin,
  resolveSignupAccess,
} from '../services/stageAccess';
import {
  addSignupItem,
  applyTableImport,
  assertSignupDuration as assertDurationMin,
  assignMissingCodes,
  ItemRevisionConflictError,
  normalizeCodePrefix,
  parseAuditionUrl,
  parseConstraints,
  parseParticipants,
  parsePrimaryContact,
  previewTableImport,
  serializeSignupDetail,
  serializeSignupSummary,
  updateSignupItemWithLock,
} from '../services/stageSignups';

export const stageSignupsRouter = Router({ mergeParams: true });
stageSignupsRouter.use(authRequired, loadMembership);

// ---------- helpers ----------

type FileMeta = { id: string; filename: string; mime: string; size: number };

/** 导入后返回的 rundown 序列化（与 stageRundowns 路由同形；附件经 File 批量解析，缺失跳过） */
async function rundownJson(rid: Types.ObjectId) {
  const doc = await StageRundown.findById(rid);
  if (!doc) throw new AppError(404, 'not_found', '流程单不存在');
  const attachmentIds = [...new Set(doc.items.flatMap((it) => it.attachmentIds.map((id) => id.toString())))];
  const files = attachmentIds.length ? await File.find({ _id: { $in: attachmentIds } }).lean() : [];
  const fileMap = new Map<string, FileMeta>(
    files.map((f) => [f._id.toString(), { id: f._id.toString(), filename: f.filename, mime: f.mime, size: f.size }]),
  );
  return {
    id: doc._id.toString(),
    name: doc.name,
    startAt: doc.startAt,
    note: doc.note,
    items: doc.items.map((it) => ({
      id: it._id.toString(),
      name: it.name,
      durationMin: it.durationMin,
      participants: it.participants.map((p) => ({ cn: p.cn, contact: p.contact })),
      attachments: it.attachmentIds
        .map((id) => fileMap.get(id.toString()))
        .filter((x): x is FileMeta => !!x),
      note: it.note,
    })),
    createdBy: doc.createdBy.toString(),
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
}

function parseTime(v: unknown, field: string): Date {
  const d = new Date(String(v));
  if (Number.isNaN(d.getTime())) throw new AppError(400, 'bad_request', `${field}格式无效`);
  return d;
}

async function loadSignup(sid: string, projectId: Types.ObjectId) {
  const doc = await StageSignup.findOne({ _id: sid, projectId });
  if (!doc) throw new AppError(404, 'not_found', '报名批次不存在');
  return doc;
}

function loadItem(doc: StageSignupDoc, itemId: string) {
  const item = doc.items.id(itemId);
  if (!item) throw new AppError(404, 'not_found', '节目不存在');
  return item;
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
    if (!valid.has(id)) throw new AppError(400, 'bad_request', '委派成员必须为当前活动的有效成员');
  }
}

// ---------- 报名批次 ----------

stageSignupsRouter.get(
  '/',
  ah(async (req, res) => {
    const docs = await StageSignup.find({ projectId: req.project!._id }).sort({ startAt: 1, createdAt: 1 });
    const signupIds = docs.map((d) => d._id);
    const activeMedia = signupIds.length
      ? await StageAuditionMedia.find(
          { signupId: { $in: signupIds }, status: { $ne: 'superseded' } },
          { itemId: 1 },
        ).lean()
      : [];
    const itemsWithAudition = new Set(activeMedia.map((m) => m.itemId.toString()));
    res.json({
      signups: docs.map((d) => serializeSignupSummary(d, resolveSignupAccess(req, d), itemsWithAudition)),
    });
  }),
);

stageSignupsRouter.post(
  '/',
  ah(async (req, res) => {
    assertStageAdmin(resolveSignupAccess(req));
    const b = req.body ?? {};
    const name = String(b.name ?? '').trim();
    if (!name) throw new AppError(400, 'bad_request', '名称不能为空');
    const startAt = parseTime(b.startAt, '时间');
    const endAt = parseTime(b.endAt, '时间');
    if (endAt.getTime() <= startAt.getTime()) throw new AppError(400, 'bad_request', '结束时间必须晚于开始时间');
    const doc = await StageSignup.create({
      projectId: req.project!._id,
      name,
      startAt,
      endAt,
      note: String(b.note ?? '').trim(),
      rev: 1,
      codePrefix: normalizeCodePrefix(b.codePrefix),
      nextItemSeq: 1,
      assignments: { managerUserIds: [], reviewerUserIds: [], deciderUserIds: [] },
      items: [],
      createdBy: req.userId,
    });
    res.status(201).json({ signup: await serializeSignupDetail(doc, resolveSignupAccess(req, doc)) });
  }),
);

stageSignupsRouter.get(
  '/:sid',
  ah(async (req, res) => {
    const doc = await loadSignup(req.params.sid, req.project!._id);
    const access = resolveSignupAccess(req, doc);
    res.json({ signup: await serializeSignupDetail(doc, access) });
  }),
);

stageSignupsRouter.patch(
  '/:sid',
  ah(async (req, res) => {
    const doc = await loadSignup(req.params.sid, req.project!._id);
    const access = resolveSignupAccess(req, doc);
    assertStageAdmin(access);
    const b = req.body ?? {};
    if (b.name !== undefined) {
      const name = String(b.name).trim();
      if (!name) throw new AppError(400, 'bad_request', '名称不能为空');
      doc.name = name;
    }
    if (b.startAt !== undefined) doc.startAt = parseTime(b.startAt, '时间');
    if (b.endAt !== undefined) doc.endAt = parseTime(b.endAt, '时间');
    if (doc.endAt.getTime() <= doc.startAt.getTime()) {
      throw new AppError(400, 'bad_request', '结束时间必须晚于开始时间');
    }
    if (b.note !== undefined) doc.note = String(b.note).trim();
    if (b.codePrefix !== undefined) doc.codePrefix = normalizeCodePrefix(b.codePrefix);
    doc.rev = (doc.rev ?? 1) + 1;
    await doc.save();
    res.json({ signup: await serializeSignupDetail(doc, access) });
  }),
);

stageSignupsRouter.delete(
  '/:sid',
  ah(async (req, res) => {
    const doc = await loadSignup(req.params.sid, req.project!._id);
    assertStageAdmin(resolveSignupAccess(req, doc));
    const tokens = await StagePublicToken.find({ signupId: doc._id }, { _id: 1 }).lean();
    for (const t of tokens) await abortUploadsByToken(t._id.toString());
    const mediaRows = await StageAuditionMedia.find({ signupId: doc._id }).lean();
    const fileIds = mediaRows.filter((m) => m.fileId).map((m) => m.fileId!);
    const files = fileIds.length ? await File.find({ _id: { $in: fileIds } }).lean() : [];
    for (const f of files) await deleteStored(f.path).catch(() => {});
    if (fileIds.length) await File.deleteMany({ _id: { $in: fileIds } });
    await Promise.all([
      StageAuditionMedia.deleteMany({ signupId: doc._id }),
      StagePublicToken.deleteMany({ signupId: doc._id }),
      StageSubmissionReceipt.deleteMany({ signupId: doc._id }),
    ]);
    await doc.deleteOne();
    res.json({ ok: true });
  }),
);

// ---------- 自助报名表单配置与公开链接 ----------

stageSignupsRouter.put(
  '/:sid/form-config',
  rejectApiKey,
  ah(async (req, res) => {
    const doc = await loadSignup(req.params.sid, req.project!._id);
    const access = resolveSignupAccess(req, doc);
    assertBatchManager(access);
    const b = (req.body ?? {}) as Record<string, unknown>;
    const current = normalizeFormConfig(doc.formConfig);
    const nextEnabled = b.enabled !== undefined ? b.enabled === true : current.enabled;
    let submitDeadlineAt: Date | null = current.submitDeadlineAt;
    if (b.submitDeadlineAt !== undefined) {
      if (b.submitDeadlineAt === null || b.submitDeadlineAt === '') submitDeadlineAt = null;
      else submitDeadlineAt = parseTime(b.submitDeadlineAt, '截止时间');
    }
    const auditionMode =
      b.auditionMode === 'upload' || b.auditionMode === 'external_link' || b.auditionMode === 'both'
        ? b.auditionMode
        : current.auditionMode;
    let allowedProgramTypes = current.allowedProgramTypes;
    if (Array.isArray(b.allowedProgramTypes)) {
      const cleaned = [...new Set(b.allowedProgramTypes.map((s) => String(s ?? '').trim()).filter(Boolean))].slice(0, 20);
      if (cleaned.length === 0) throw new AppError(400, 'bad_request', '至少保留一种节目类型');
      allowedProgramTypes = cleaned;
    }
    const fvInput = (b.fieldVisibility ?? {}) as Record<string, unknown>;
    const fieldVisibility = {
      showUnavailableSlots:
        fvInput.showUnavailableSlots !== undefined ? fvInput.showUnavailableSlots !== false : current.fieldVisibility.showUnavailableSlots,
      showMinChangeover:
        fvInput.showMinChangeover !== undefined ? fvInput.showMinChangeover !== false : current.fieldVisibility.showMinChangeover,
      showPropsNote:
        fvInput.showPropsNote !== undefined ? fvInput.showPropsNote !== false : current.fieldVisibility.showPropsNote,
      showVenueNote:
        fvInput.showVenueNote !== undefined ? fvInput.showVenueNote !== false : current.fieldVisibility.showVenueNote,
      showNote: fvInput.showNote !== undefined ? fvInput.showNote !== false : current.fieldVisibility.showNote,
    };
    const privacyNotice =
      typeof b.privacyNotice === 'string' && b.privacyNotice.trim()
        ? b.privacyNotice.trim().slice(0, 2000)
        : current.privacyNotice;
    const retentionDays =
      b.retentionDays !== undefined ? Math.min(365, Math.max(1, Math.round(Number(b.retentionDays) || current.retentionDays))) : current.retentionDays;
    const maxBatchStorageMb =
      b.maxBatchStorageMb !== undefined
        ? Math.min(51200, Math.max(50, Math.round(Number(b.maxBatchStorageMb) || current.maxBatchStorageMb)))
        : current.maxBatchStorageMb;

    doc.formConfig = {
      enabled: nextEnabled,
      version: current.version + 1,
      submitDeadlineAt,
      allowedProgramTypes,
      fieldVisibility,
      auditionMode,
      privacyNotice,
      retentionDays,
      maxBatchStorageMb,
    };
    doc.rev = (doc.rev ?? 1) + 1;
    await doc.save();

    let formToken: string | null = null;
    if (nextEnabled) {
      const rotate = b.rotateToken === true;
      const { rawToken } = await createOrRotateBatchFormToken(doc, req.userId ?? null, rotate);
      formToken = rawToken;
    } else {
      const revokedIds = await revokeBatchFormTokens(doc._id);
      for (const tid of revokedIds) await abortUploadsByToken(tid);
    }
    res.json({ formToken, signup: await serializeSignupDetail(doc, access) });
  }),
);

stageSignupsRouter.post(
  '/:sid/items/:itemId/receipt/reissue',
  rejectApiKey,
  ah(async (req, res) => {
    const doc = await loadSignup(req.params.sid, req.project!._id);
    const access = resolveSignupAccess(req, doc);
    assertBatchManager(access);
    const item = loadItem(doc, req.params.itemId);
    const b = (req.body ?? {}) as Record<string, unknown>;
    if (b.reopenUntil !== undefined) {
      if (b.reopenUntil === null || b.reopenUntil === '') {
        item.reopenUntil = null;
      } else {
        const dt = parseTime(b.reopenUntil, '重开截止时间');
        if (dt.getTime() <= Date.now()) throw new AppError(400, 'bad_request', '重开截止时间须晚于当前时间');
        item.reopenUntil = dt;
      }
      item.rev = (item.rev ?? 1) + 1;
      doc.rev = (doc.rev ?? 1) + 1;
      await doc.save();
    }
    const { rawToken, revokedTokenIds } = await issueItemReceiptToken(doc, item._id, req.userId ?? null);
    for (const tid of revokedTokenIds) await abortUploadsByToken(tid);
    res.json({
      receiptToken: rawToken,
      reopenUntil: item.reopenUntil ?? null,
      signup: await serializeSignupDetail(doc, access),
    });
  }),
);

stageSignupsRouter.get(
  '/:sid/items/:itemId/auditions',
  ah(async (req, res) => {
    const doc = await loadSignup(req.params.sid, req.project!._id);
    const access = resolveSignupAccess(req, doc);
    if (!access.canManageBatch && !access.canReview && !access.canDecide) {
      throw new AppError(403, 'forbidden', '仅本批次负责人、评审或舞台管理者可查看试演视频');
    }
    const item = loadItem(doc, req.params.itemId);
    const auditions = await listItemAuditions(doc._id, item._id);
    res.json({ auditions });
  }),
);

// ---------- 批次级委派 ----------

stageSignupsRouter.patch(
  '/:sid/assignments',
  rejectApiKey,
  ah(async (req, res) => {
    const doc = await loadSignup(req.params.sid, req.project!._id);
    const access = resolveSignupAccess(req, doc);
    assertStageAdmin(access);
    const b = req.body ?? {};
    const managerUserIds = parseUserIdArray(b.managerUserIds, 'managerUserIds');
    const reviewerUserIds = parseUserIdArray(b.reviewerUserIds, 'reviewerUserIds');
    const deciderUserIds = parseUserIdArray(b.deciderUserIds, 'deciderUserIds');
    await assertValidProjectUsers(req.project!._id, [...managerUserIds, ...reviewerUserIds, ...deciderUserIds]);
    doc.assignments = { managerUserIds, reviewerUserIds, deciderUserIds };
    doc.rev = (doc.rev ?? 1) + 1;
    await doc.save();
    const updatedAccess = resolveSignupAccess(req, doc);
    res.json({
      assignments: {
        managerUserIds: managerUserIds.map((id) => id.toString()),
        reviewerUserIds: reviewerUserIds.map((id) => id.toString()),
        deciderUserIds: deciderUserIds.map((id) => id.toString()),
      },
      signup: await serializeSignupDetail(doc, updatedAccess),
    });
  }),
);

// ---------- 稳定编号补齐 & 表格导入 ----------

stageSignupsRouter.post(
  '/:sid/assign-codes',
  ah(async (req, res) => {
    const doc = await loadSignup(req.params.sid, req.project!._id);
    const access = resolveSignupAccess(req, doc);
    assertBatchManager(access);
    const { assignedCount, doc: updated } = await assignMissingCodes(req.project!._id, req.params.sid);
    res.json({ assignedCount, signup: await serializeSignupDetail(updated, access) });
  }),
);

stageSignupsRouter.post(
  '/:sid/import-table/preview',
  ah(async (req, res) => {
    const doc = await loadSignup(req.params.sid, req.project!._id);
    const access = resolveSignupAccess(req, doc);
    assertBatchManager(access);
    const result = await previewTableImport(req.project!._id, req.params.sid, req.userId!, req.body ?? {});
    res.json(result);
  }),
);

stageSignupsRouter.post(
  '/:sid/import-table/apply',
  ah(async (req, res) => {
    const doc = await loadSignup(req.params.sid, req.project!._id);
    const access = resolveSignupAccess(req, doc);
    assertBatchManager(access);
    const result = await applyTableImport(req.project!._id, req.params.sid, req.userId!, access, req.body ?? {});
    res.json(result);
  }),
);

// ---------- 报名节目 ----------

stageSignupsRouter.post(
  '/:sid/items',
  ah(async (req, res) => {
    const existing = await loadSignup(req.params.sid, req.project!._id);
    const access = resolveSignupAccess(req, existing);
    assertBatchManager(access);
    const b = req.body ?? {};
    const name = String(b.name ?? '').trim();
    if (!name) throw new AppError(400, 'bad_request', '节目名称不能为空');
    const doc = await addSignupItem(req.project!._id, req.params.sid, {
      name,
      programType: b.programType !== undefined ? String(b.programType) : '',
      durationMin: assertDurationMin(b.durationMin),
      participants: parseParticipants(b.participants),
      primaryContact: parsePrimaryContact(b.primaryContact),
      auditionUrl: parseAuditionUrl(b.auditionUrl),
      constraints: parseConstraints(b.constraints),
      note: String(b.note ?? '').trim(),
      source: 'manual',
      createdByUserId: req.userId ?? null,
    });
    res.status(201).json({ signup: await serializeSignupDetail(doc, access) });
  }),
);

stageSignupsRouter.patch(
  '/:sid/items/:itemId',
  ah(async (req, res) => {
    const existing = await loadSignup(req.params.sid, req.project!._id);
    const access = resolveSignupAccess(req, existing);
    assertBatchManager(access);
    try {
      const doc = await updateSignupItemWithLock(req.project!._id, req.params.sid, req.params.itemId, req.body ?? {}, access);
      res.json({ signup: await serializeSignupDetail(doc, access) });
    } catch (err) {
      if (err instanceof ItemRevisionConflictError) {
        res.status(409).json({
          error: { code: err.code, message: err.message },
          currentItem: err.currentItem,
        });
        return;
      }
      throw err;
    }
  }),
);

stageSignupsRouter.delete(
  '/:sid/items/:itemId',
  ah(async (req, res) => {
    const doc = await loadSignup(req.params.sid, req.project!._id);
    const access = resolveSignupAccess(req, doc);
    assertBatchManager(access);
    const item = loadItem(doc, req.params.itemId);
    const itemTokens = await StagePublicToken.find({ signupId: doc._id, itemId: item._id }, { _id: 1 }).lean();
    for (const t of itemTokens) await abortUploadsByToken(t._id.toString());
    const mediaRows = await StageAuditionMedia.find({ signupId: doc._id, itemId: item._id }).lean();
    const fileIds = mediaRows.filter((m) => m.fileId).map((m) => m.fileId!);
    const files = fileIds.length ? await File.find({ _id: { $in: fileIds } }).lean() : [];
    for (const f of files) await deleteStored(f.path).catch(() => {});
    if (fileIds.length) await File.deleteMany({ _id: { $in: fileIds } });
    await Promise.all([
      StageAuditionMedia.deleteMany({ signupId: doc._id, itemId: item._id }),
      StagePublicToken.deleteMany({ signupId: doc._id, itemId: item._id }),
    ]);
    doc.items.pull({ _id: item._id });
    doc.rev = (doc.rev ?? 1) + 1;
    await doc.save();
    res.json({ signup: await serializeSignupDetail(doc, access) });
  }),
);

stageSignupsRouter.patch(
  '/:sid/items/:itemId/status',
  ah(async (req, res) => {
    const doc = await loadSignup(req.params.sid, req.project!._id);
    const access = resolveSignupAccess(req, doc);
    assertBatchDecider(access);
    const item = loadItem(doc, req.params.itemId);
    const status = req.body?.status;
    if (status !== 'pending' && status !== 'approved' && status !== 'rejected') {
      throw new AppError(400, 'bad_request', '无效的状态');
    }
    item.status = status;
    item.isWaitlist = status === 'pending' && req.body?.isWaitlist === true;
    item.rev = (item.rev ?? 1) + 1;
    doc.rev = (doc.rev ?? 1) + 1;
    await doc.save();
    res.json({ signup: await serializeSignupDetail(doc, access) });
  }),
);

// ---------- 投票 ----------

stageSignupsRouter.put(
  '/:sid/items/:itemId/review',
  ah(async (req, res) => {
    const doc = await loadSignup(req.params.sid, req.project!._id);
    const access = resolveSignupAccess(req, doc);
    assertBatchReviewer(access);
    const item = loadItem(doc, req.params.itemId);
    const b = req.body ?? {};
    const decision = b.decision;
    if (decision !== 'approve' && decision !== 'reject') throw new AppError(400, 'bad_request', '无效的投票');
    const comment = String(b.comment ?? '').trim();
    const userId = req.userId!;
    const existing = item.reviews.find((r) => r.userId.toString() === userId);
    if (existing) {
      existing.decision = decision;
      existing.comment = comment;
      existing.updatedAt = new Date();
    } else {
      item.reviews.push({ userId: new Types.ObjectId(userId), decision, comment, updatedAt: new Date() });
    }
    item.rev = (item.rev ?? 1) + 1;
    doc.rev = (doc.rev ?? 1) + 1;
    await doc.save();
    res.json({ signup: await serializeSignupDetail(doc, access) });
  }),
);

stageSignupsRouter.delete(
  '/:sid/items/:itemId/review',
  ah(async (req, res) => {
    const doc = await loadSignup(req.params.sid, req.project!._id);
    const access = resolveSignupAccess(req, doc);
    assertBatchReviewer(access);
    const item = loadItem(doc, req.params.itemId);
    const idx = item.reviews.findIndex((r) => r.userId.toString() === req.userId!);
    if (idx >= 0) {
      item.reviews.splice(idx, 1);
      item.rev = (item.rev ?? 1) + 1;
      doc.rev = (doc.rev ?? 1) + 1;
      await doc.save();
    }
    res.json({ signup: await serializeSignupDetail(doc, access) });
  }),
);

// ---------- 导入 Rundown（兼容旧入口） ----------

stageSignupsRouter.post(
  '/:sid/import',
  ah(async (req, res) => {
    const doc = await loadSignup(req.params.sid, req.project!._id);
    assertStageAdmin(resolveSignupAccess(req, doc));
    const rundown = await StageRundown.findOne({ _id: String(req.body?.rundownId ?? ''), projectId: req.project!._id });
    if (!rundown) throw new AppError(404, 'not_found', '流程单不存在');
    const approved = doc.items.filter((it) => it.status === 'approved');
    if (approved.length === 0) throw new AppError(400, 'bad_request', '没有已通过的节目可导入');
    for (const it of approved) {
      rundown.items.push({
        name: it.name,
        durationMin: it.durationMin,
        participants: it.participants.map((p) => ({ cn: p.cn, contact: p.contact })),
        note: it.note,
        attachmentIds: [],
      } as never);
    }
    await rundown.save();
    res.json({ rundown: await rundownJson(rundown._id) });
  }),
);
