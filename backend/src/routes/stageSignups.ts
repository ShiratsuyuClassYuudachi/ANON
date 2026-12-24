import { Router } from 'express';
import { Types } from 'mongoose';
import { authRequired, rejectApiKey } from '../middleware/auth';
import { loadMembership } from '../middleware/projectAccess';
import { fixFilename, materialUpload } from '../middleware/upload';
import { File, type FileDoc } from '../models/File';
import { ACTIVE_MEMBERSHIP_FILTER, Membership } from '../models/Membership';
import { Project } from '../models/Project';
import { StageAuditionMedia } from '../models/StageAuditionMedia';
import { StageDeliverable, type StageDeliverableKind } from '../models/StageDeliverable';
import { StagePublicToken } from '../models/StagePublicToken';
import { StageRundown } from '../models/StageRundown';
import { StageSignup, type StageDecisionAction, type StageSignupDoc } from '../models/StageSignup';
import { StageSubmissionReceipt } from '../models/StageSubmissionReceipt';
import { StageSyncProposal } from '../models/StageSyncProposal';
import { ACTIVE_USER_FILTER, User } from '../models/User';
import { logActivity } from '../services/activity';
import {
  abortUploadsByToken,
  computeFileSha256,
  resolveStageDeliverableMime,
  stageDeliverableMaxBytes,
} from '../services/chunkUploads';
import {
  addDeliverableCandidateVersion,
  adoptDeliverableVersion,
  buildDeliverableReminders,
  checkDeliverableVersion,
  closeDeliverablesForItem,
  deleteDeliverablesForItems,
  DuplicateDeliverableFileError,
  ensureDefaultDeliverablesForApprovedItem,
  issueDeliverableToken,
  normalizeProductionSpec,
  resolveDeliverableAccess,
  revokeDeliverableTokens,
  serializeDeliverableList,
} from '../services/stageDeliverables';
import { assertNotRunning, rundownJson as formatRundownJson } from '../services/stageRundowns';
import { applyStageSync, previewStageSync } from '../services/stageSync';
import { deleteStored, persistUploads } from '../services/storage';
import {
  createOrRotateBatchFormToken,
  issueItemReceiptToken,
  listItemAuditions,
  normalizeFormConfig,
  revokeBatchFormTokens,
  serializeAuditionMediaList,
  type SerializedAuditionMedia,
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
  exportStageSignupCsv,
  ItemRevisionConflictError,
  normalizeCodePrefix,
  parseAuditionUrl,
  parseConstraints,
  parseParticipants,
  parsePrimaryContact,
  previewTableImport,
  resolveCurrentAuditionVersion,
  serializeSignupDetail,
  serializeSignupSummary,
  updateSignupItemWithLock,
} from '../services/stageSignups';

export const stageSignupsRouter = Router({ mergeParams: true });
stageSignupsRouter.use(authRequired, loadMembership);

// ---------- helpers ----------

/** 导入后返回的 rundown 序列化（复用 services/stageRundowns.ts 共用函数） */
async function rundownJson(rid: Types.ObjectId) {
  const doc = await StageRundown.findById(rid);
  if (!doc) throw new AppError(404, 'not_found', '流程单不存在');
  return formatRundownJson(doc);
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
    await deleteDeliverablesForItems(req.project!._id, doc._id);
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
    await deleteDeliverablesForItems(req.project!._id, doc._id, [item._id]);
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
    const fromStatus = item.withdrawnAt ? 'withdrawn' : item.isWaitlist && item.status === 'pending' ? 'waitlist' : item.status;
    item.status = status;
    item.isWaitlist = status === 'pending' && req.body?.isWaitlist === true;
    if (!item.isWaitlist) item.waitlistOrder = null;
    if (status === 'approved') item.needsReapproval = false;
    const toStatus = item.isWaitlist ? 'waitlist' : status;
    const action: StageDecisionAction =
      status === 'approved' ? 'approve' : status === 'rejected' ? 'reject' : item.isWaitlist ? 'waitlist' : 'reset_pending';
    item.decisionLogs.push({
      action,
      fromStatus,
      toStatus,
      reason: String(req.body?.reason ?? '').trim().slice(0, 300),
      operatorUserId: new Types.ObjectId(req.userId!),
      at: new Date(),
    });
    item.rev = (item.rev ?? 1) + 1;
    doc.rev = (doc.rev ?? 1) + 1;
    await doc.save();
    if (status === 'approved' && !item.withdrawnAt) {
      await ensureDefaultDeliverablesForApprovedItem(doc, item);
    } else if (fromStatus === 'approved') {
      await closeDeliverablesForItem(req.project!._id, doc._id, item._id);
    }
    res.json({ signup: await serializeSignupDetail(doc, access) });
  }),
);

// ---------- 拍板 / 候补 / 撤销 / 退演审计 ----------

stageSignupsRouter.post(
  '/:sid/items/:itemId/decision',
  ah(async (req, res) => {
    const doc = await loadSignup(req.params.sid, req.project!._id);
    const access = resolveSignupAccess(req, doc);
    assertBatchDecider(access);
    const item = loadItem(doc, req.params.itemId);
    const b = (req.body ?? {}) as Record<string, unknown>;
    const action = String(b.action ?? '') as StageDecisionAction;
    const allowedActions: StageDecisionAction[] = [
      'approve', 'waitlist', 'reject', 'revoke_approve', 'withdraw', 'reset_pending',
    ];
    if (!allowedActions.includes(action)) {
      throw new AppError(400, 'bad_request', '无效的拍板动作');
    }
    const reason = String(b.reason ?? '').trim().slice(0, 300);
    const fromStatus = item.withdrawnAt ? 'withdrawn' : item.isWaitlist && item.status === 'pending' ? 'waitlist' : item.status;

    if (action === 'approve') {
      const latestMedia = await StageAuditionMedia.findOne({ signupId: doc._id, itemId: item._id }).sort({ version: -1 }).lean();
      const hasUsable =
        (latestMedia && latestMedia.status === 'active') ||
        (!latestMedia && Boolean(item.auditionUrl?.trim()));
      if (!hasUsable && b.forceWithoutAudition !== true) {
        throw new AppError(422, 'audition_required', '该节目尚无可用试演视频，无法直接录用');
      }
      item.status = 'approved';
      item.isWaitlist = false;
      item.waitlistOrder = null;
      item.withdrawnAt = null;
      item.withdrawnReason = '';
      item.needsReapproval = false;
    } else if (action === 'waitlist') {
      item.status = 'pending';
      item.isWaitlist = true;
      item.withdrawnAt = null;
      item.withdrawnReason = '';
      item.needsReapproval = false;
      if (b.waitlistOrder !== undefined && b.waitlistOrder !== null && String(b.waitlistOrder).trim() !== '') {
        const order = Number(b.waitlistOrder);
        if (!Number.isInteger(order) || order < 1 || order > 9999) {
          throw new AppError(400, 'bad_request', '候补顺位须为 1–9999 的整数');
        }
        item.waitlistOrder = order;
      } else {
        const maxOrder = doc.items.reduce(
          (mx, x) => (x._id.equals(item._id) || !x.isWaitlist ? mx : Math.max(mx, x.waitlistOrder ?? 0)),
          0,
        );
        item.waitlistOrder = maxOrder + 1;
      }
    } else if (action === 'reject') {
      item.status = 'rejected';
      item.isWaitlist = false;
      item.waitlistOrder = null;
      item.needsReapproval = false;
    } else if (action === 'revoke_approve') {
      if (item.status !== 'approved') {
        throw new AppError(400, 'bad_request', '仅已录用节目可执行撤销录用');
      }
      item.status = 'pending';
      item.isWaitlist = false;
      item.waitlistOrder = null;
      item.needsReapproval = false;
      const tokens = await StagePublicToken.find({
        signupId: doc._id, itemId: item._id, kind: 'deliverable_upload', revokedAt: null,
      });
      for (const t of tokens) {
        t.revokedAt = new Date();
        await t.save();
        await abortUploadsByToken(t._id.toString());
      }
    } else if (action === 'withdraw') {
      item.withdrawnAt = new Date();
      item.withdrawnReason = reason;
      item.isWaitlist = false;
      item.waitlistOrder = null;
      item.needsReapproval = false;
      const tokens = await StagePublicToken.find({
        signupId: doc._id, itemId: item._id, kind: { $in: ['item_receipt', 'deliverable_upload'] }, revokedAt: null,
      });
      for (const t of tokens) {
        t.revokedAt = new Date();
        await t.save();
        await abortUploadsByToken(t._id.toString());
      }
    } else if (action === 'reset_pending') {
      item.status = 'pending';
      item.isWaitlist = false;
      item.waitlistOrder = null;
      item.withdrawnAt = null;
      item.withdrawnReason = '';
      item.needsReapproval = false;
    }

    const toStatus = item.withdrawnAt ? 'withdrawn' : item.isWaitlist && item.status === 'pending' ? 'waitlist' : item.status;
    item.decisionLogs.push({
      action,
      fromStatus,
      toStatus,
      reason,
      operatorUserId: new Types.ObjectId(req.userId!),
      at: new Date(),
    });
    item.rev = (item.rev ?? 1) + 1;
    doc.rev = (doc.rev ?? 1) + 1;
    await doc.save();

    if (action === 'approve') {
      await ensureDefaultDeliverablesForApprovedItem(doc, item);
    } else if (action === 'revoke_approve' || action === 'withdraw') {
      await closeDeliverablesForItem(req.project!._id, doc._id, item._id);
    }

    logActivity({
      projectId: req.project!._id,
      actorId: req.userId!,
      type: 'stage_signup:decision',
      message: `${req.user!.name}对节目「${item.code || item.name}」执行了 ${action}${reason ? `（${reason}）` : ''}`,
      sourceType: 'stage_signup',
      sourceId: doc._id,
    });

    res.json({ signup: await serializeSignupDetail(doc, access) });
  }),
);

// ---------- 标记试演视频打不开 ----------

stageSignupsRouter.post(
  '/:sid/items/:itemId/audition/:ver/mark-broken',
  ah(async (req, res) => {
    const doc = await loadSignup(req.params.sid, req.project!._id);
    const access = resolveSignupAccess(req, doc);
    assertBatchReviewer(access);
    const item = loadItem(doc, req.params.itemId);
    const ver = Number(req.params.ver);
    if (!Number.isInteger(ver) || ver < 1) {
      throw new AppError(400, 'bad_request', '试演视频版本号无效');
    }
    const reason = String(req.body?.reason ?? '').trim().slice(0, 200);
    if (!reason) {
      throw new AppError(400, 'bad_request', '请填写打不开的原因');
    }
    let media = await StageAuditionMedia.findOne({ signupId: doc._id, itemId: item._id, version: ver });
    if (!media) {
      if (ver === 1 && item.auditionUrl?.trim()) {
        media = await StageAuditionMedia.create({
          projectId: doc.projectId,
          signupId: doc._id,
          itemId: item._id,
          version: 1,
          kind: 'external_link',
          fileId: null,
          externalUrl: item.auditionUrl.trim(),
          externalNote: '',
          status: 'broken',
          brokenReason: reason,
          reportedBy: new Types.ObjectId(req.userId!),
          reportedAt: new Date(),
          submittedSource: item.source === 'manual' || item.source === 'table_import' || item.source === 'qq' ? item.source : 'public_form',
        });
      } else {
        throw new AppError(404, 'not_found', '指定版本的试演视频不存在');
      }
    } else {
      media.status = 'broken';
      media.brokenReason = reason;
      media.reportedBy = new Types.ObjectId(req.userId!);
      media.reportedAt = new Date();
      await media.save();
    }

    item.completeness = 'need_fix';
    item.rev = (item.rev ?? 1) + 1;
    doc.rev = (doc.rev ?? 1) + 1;
    await doc.save();

    const project = await Project.findById(doc.projectId, { name: 1 }).lean();
    const [serializedMedia] = await serializeAuditionMediaList([media]);
    res.json({
      signup: await serializeSignupDetail(doc, access),
      brokenMedia: serializedMedia,
      reminder: {
        projectName: project?.name ?? '',
        batchName: doc.name,
        itemCode: item.code ?? '',
        itemName: item.name,
        reason,
        deadlineAt: doc.formConfig?.submitDeadlineAt ?? null,
        groupNotice: '部分节目审核视频打不开，已私聊对接人，请查收',
      },
    });
  }),
);

// ---------- 按版本投票 ----------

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
    const latestMedia = await StageAuditionMedia.findOne({ signupId: doc._id, itemId: item._id }).sort({ version: -1 }).lean();
    const currentVer = resolveCurrentAuditionVersion(item, latestMedia);
    if (b.auditionVersion !== undefined && b.auditionVersion !== null && Number(b.auditionVersion) !== currentVer) {
      throw new AppError(409, 'audition_version_stale', `试演视频已更新至 v${currentVer}，请查看最新版本后再投票`);
    }
    const userId = req.userId!;
    const existing = item.reviews.find((r) => !r.archived && r.userId.toString() === userId && (r.auditionVersion ?? 0) === currentVer);
    if (existing) {
      existing.decision = decision;
      existing.comment = comment;
      existing.updatedAt = new Date();
    } else {
      item.reviews.push({
        userId: new Types.ObjectId(userId),
        decision,
        comment,
        auditionVersion: currentVer,
        archived: false,
        updatedAt: new Date(),
      });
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
    const idx = item.reviews.findIndex((r) => !r.archived && r.userId.toString() === req.userId!);
    if (idx >= 0) {
      item.reviews.splice(idx, 1);
      item.rev = (item.rev ?? 1) + 1;
      doc.rev = (doc.rev ?? 1) + 1;
      await doc.save();
    }
    res.json({ signup: await serializeSignupDetail(doc, access) });
  }),
);

// ---------- 双导出通道（onsite 脱敏 / internal 仅管理权） ----------

stageSignupsRouter.get(
  '/:sid/export',
  ah(async (req, res) => {
    const doc = await loadSignup(req.params.sid, req.project!._id);
    const access = resolveSignupAccess(req, doc);
    const scope = req.query.scope === 'internal' ? 'internal' : 'onsite';
    if (scope === 'internal') {
      assertBatchManager(access);
      logActivity({
        projectId: req.project!._id,
        actorId: req.userId!,
        type: 'stage_signup:export_internal',
        message: `${req.user!.name}导出了报名批次「${doc.name}」的内部联络表`,
        sourceType: 'stage_signup',
        sourceId: doc._id,
      });
    }
    const mediaRows = await StageAuditionMedia.find({ signupId: doc._id }).sort({ version: -1 }).lean();
    const serializedMedia = mediaRows.length ? await serializeAuditionMediaList(mediaRows) : [];
    const auditionMap = new Map<string, { latest: SerializedAuditionMedia | null; count: number }>();
    for (let i = 0; i < mediaRows.length; i++) {
      const key = mediaRows[i].itemId.toString();
      const sm = serializedMedia[i];
      const prev = auditionMap.get(key) ?? { latest: null, count: 0 };
      prev.count += 1;
      if (!prev.latest && sm.status !== 'superseded') prev.latest = sm;
      auditionMap.set(key, prev);
    }
    const csv = exportStageSignupCsv(doc, scope, auditionMap);
    const suffix = scope === 'internal' ? '内部联络表' : '现场审核表';
    const filename = `${doc.name}-${suffix}.csv`;
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`);
    res.send(csv);
  }),
);

// ---------- 三向差异同步与待接收选单（A4） ----------

stageSignupsRouter.post(
  '/:sid/sync/preview',
  ah(async (req, res) => {
    const doc = await loadSignup(req.params.sid, req.project!._id);
    const access = resolveSignupAccess(req, doc);
    if (!access.canManageBatch && !access.isStageAdmin) {
      throw new AppError(403, 'forbidden', '仅本批次负责人或舞台管理者可预览同步差异');
    }
    const b = (req.body ?? {}) as Record<string, unknown>;
    let rundown = null;
    if (b.rundownId !== undefined && b.rundownId !== null && String(b.rundownId).trim() !== '') {
      const rid = String(b.rundownId).trim();
      if (!Types.ObjectId.isValid(rid)) throw new AppError(404, 'not_found', '流程单不存在');
      rundown = await StageRundown.findOne({ _id: rid, projectId: req.project!._id });
      if (!rundown) throw new AppError(404, 'not_found', '流程单不存在');
    }
    const itemIds = Array.isArray(b.itemIds) ? b.itemIds.map((x) => String(x)) : undefined;
    res.json(previewStageSync({ signup: doc, rundown, itemIds }));
  }),
);

stageSignupsRouter.post(
  '/:sid/sync/apply',
  ah(async (req, res) => {
    const doc = await loadSignup(req.params.sid, req.project!._id);
    assertStageAdmin(resolveSignupAccess(req, doc));
    const result = await applyStageSync({
      projectId: req.project!._id,
      userId: req.userId!,
      userName: req.user!.name,
      signup: doc,
      body: (req.body ?? {}) as Record<string, unknown>,
    });
    res.json(result);
  }),
);

stageSignupsRouter.post(
  '/:sid/sync/proposals',
  ah(async (req, res) => {
    const doc = await loadSignup(req.params.sid, req.project!._id);
    assertBatchManager(resolveSignupAccess(req, doc));
    const b = (req.body ?? {}) as Record<string, unknown>;
    const rawIds = Array.isArray(b.itemIds) ? [...new Set(b.itemIds.map((x) => String(x ?? '').trim()).filter(Boolean))] : [];
    if (rawIds.length === 0) throw new AppError(400, 'bad_request', '请至少选择一个已录用节目');
    const validIds: Types.ObjectId[] = [];
    for (const id of rawIds) {
      const it = doc.items.id(id);
      if (!it || it.status !== 'approved' || it.withdrawnAt) {
        throw new AppError(400, 'bad_request', '待接收选单仅能包含已录用且未退演的节目');
      }
      validIds.push(it._id);
    }
    let targetRundownId: Types.ObjectId | null = null;
    if (b.targetRundownId !== undefined && b.targetRundownId !== null && String(b.targetRundownId).trim() !== '') {
      const rid = String(b.targetRundownId).trim();
      if (!Types.ObjectId.isValid(rid)) throw new AppError(404, 'not_found', '目标流程单不存在');
      const exists = await StageRundown.exists({ _id: rid, projectId: req.project!._id });
      if (!exists) throw new AppError(404, 'not_found', '目标流程单不存在');
      targetRundownId = new Types.ObjectId(rid);
    }
    const proposal = await StageSyncProposal.create({
      projectId: req.project!._id,
      signupId: doc._id,
      signupName: doc.name,
      targetRundownId,
      suggestedRundownName: String(b.suggestedRundownName ?? '').trim().slice(0, 80),
      itemIds: validIds,
      note: String(b.note ?? '').trim().slice(0, 300),
      status: 'pending',
      createdBy: new Types.ObjectId(req.userId!),
    });
    res.status(201).json({
      proposal: {
        id: proposal._id.toString(),
        signupId: proposal.signupId.toString(),
        signupName: proposal.signupName,
        targetRundownId: proposal.targetRundownId ? proposal.targetRundownId.toString() : null,
        suggestedRundownName: proposal.suggestedRundownName,
        itemIds: proposal.itemIds.map((id) => id.toString()),
        itemCount: proposal.itemIds.length,
        note: proposal.note,
        status: proposal.status,
        createdAt: proposal.createdAt,
      },
    });
  }),
);

// ---------- 导入 Rundown（兼容旧入口，已收口） ----------

stageSignupsRouter.post(
  '/:sid/import',
  ah(async (req, res) => {
    const doc = await loadSignup(req.params.sid, req.project!._id);
    assertStageAdmin(resolveSignupAccess(req, doc));
    const rundown = await StageRundown.findOne({ _id: String(req.body?.rundownId ?? ''), projectId: req.project!._id });
    if (!rundown) throw new AppError(404, 'not_found', '流程单不存在');
    assertNotRunning(rundown);
    if (doc.formConfig?.enabled === true || rundown.items.some((it) => Boolean(it.origin))) {
      throw new AppError(
        409,
        'use_sync_preview',
        '该批次或流程单已启用差异同步，请使用「同步到流程单」预览并核对变化',
      );
    }
    const approved = doc.items.filter((it) => it.status === 'approved');
    if (approved.length === 0) throw new AppError(400, 'bad_request', '没有已通过的节目可导入');
    const existingKeys = new Set(rundown.items.map((it) => `${it.name.trim().toLowerCase()}|${it.durationMin}`));
    const warnings: string[] = [];
    for (const it of approved) {
      const key = `${it.name.trim().toLowerCase()}|${it.durationMin}`;
      if (existingKeys.has(key)) warnings.push(`疑似重复节目：${it.name}（${it.durationMin} 分钟）`);
      existingKeys.add(key);
      rundown.items.push({
        name: it.name,
        durationMin: it.durationMin,
        changeoverMin: 0,
        cueNote: '',
        participants: it.participants.map((p) => ({ cn: p.cn, contact: p.contact })),
        note: it.note,
        attachmentIds: [],
        origin: null,
      } as never);
    }
    rundown.rev = (rundown.rev ?? 1) + 1;
    await rundown.save();
    res.json({ rundown: await rundownJson(rundown._id), warnings });
  }),
);

// ---------- 正式交付件管理（A5） ----------

const DELIVERABLE_KINDS: StageDeliverableKind[] = [
  'audio_track',
  'bg_video',
  'lighting_cue',
  'stage_plot',
  'other',
];

async function loadDeliverable(projectId: Types.ObjectId, signupId: Types.ObjectId, itemId: Types.ObjectId, did: string) {
  if (!Types.ObjectId.isValid(did)) throw new AppError(404, 'not_found', '正式交付项不存在');
  const deliv = await StageDeliverable.findOne({ _id: did, projectId, signupId, signupItemId: itemId });
  if (!deliv) throw new AppError(404, 'not_found', '正式交付项不存在');
  return deliv;
}

stageSignupsRouter.get(
  '/:sid/deliverables/reminders',
  ah(async (req, res) => {
    const doc = await loadSignup(req.params.sid, req.project!._id);
    const access = await resolveDeliverableAccess(req, doc);
    if (!access.canManage && !access.isConsole) {
      throw new AppError(403, 'forbidden', '仅本批次负责人、控台或舞台管理者可查看正式件催补清单');
    }
    const result = await buildDeliverableReminders(req.project!._id, doc);
    res.json(result);
  }),
);

stageSignupsRouter.patch(
  '/:sid/items/:itemId/production-spec',
  ah(async (req, res) => {
    const doc = await loadSignup(req.params.sid, req.project!._id);
    const delivAccess = await resolveDeliverableAccess(req, doc);
    if (!delivAccess.canManage && !delivAccess.isConsole) {
      throw new AppError(403, 'forbidden', '仅本批次负责人、控台或舞台管理者可编辑演出规格');
    }
    const item = loadItem(doc, req.params.itemId);
    const b = (req.body ?? {}) as Record<string, unknown>;
    if (b.productionSpec !== undefined) {
      item.productionSpec = normalizeProductionSpec(b.productionSpec as Record<string, unknown>);
    }
    if (b.authorizedQqOpenIds !== undefined) {
      if (!delivAccess.canManage) {
        throw new AppError(403, 'forbidden', '仅本批次负责人或舞台管理者可维护 QQ 授权交件人');
      }
      if (!Array.isArray(b.authorizedQqOpenIds)) {
        throw new AppError(400, 'bad_request', 'authorizedQqOpenIds 须为数组');
      }
      item.authorizedQqOpenIds = [
        ...new Set(b.authorizedQqOpenIds.map((x) => String(x ?? '').trim()).filter(Boolean)),
      ].slice(0, 20);
    }
    item.rev = (item.rev ?? 1) + 1;
    doc.rev = (doc.rev ?? 1) + 1;
    await doc.save();
    const access = resolveSignupAccess(req, doc);
    res.json({
      productionSpec: item.productionSpec,
      authorizedQqOpenIds: delivAccess.canManage ? item.authorizedQqOpenIds ?? [] : [],
      signup: await serializeSignupDetail(doc, access),
    });
  }),
);

stageSignupsRouter.get(
  '/:sid/items/:itemId/deliverables',
  ah(async (req, res) => {
    const doc = await loadSignup(req.params.sid, req.project!._id);
    const access = await resolveDeliverableAccess(req, doc);
    if (!access.canView) {
      throw new AppError(403, 'forbidden', '仅本批次负责人、控台或舞台管理者可查看正式交付件');
    }
    const item = loadItem(doc, req.params.itemId);
    const rows = await StageDeliverable.find({
      projectId: req.project!._id,
      signupId: doc._id,
      signupItemId: item._id,
    }).sort({ required: -1, createdAt: 1 });
    res.json({
      deliverables: await serializeDeliverableList(rows),
      access,
      productionSpec: item.productionSpec ?? {
        cueStart: '',
        fadeOut: '',
        micCount: null,
        entryDirection: '',
        changeoverNote: '',
      },
      authorizedQqOpenIds: access.canManage ? item.authorizedQqOpenIds ?? [] : [],
    });
  }),
);

stageSignupsRouter.post(
  '/:sid/items/:itemId/deliverables',
  ah(async (req, res) => {
    const doc = await loadSignup(req.params.sid, req.project!._id);
    const access = await resolveDeliverableAccess(req, doc);
    if (!access.canManage) {
      throw new AppError(403, 'forbidden', '仅本批次负责人或舞台管理者可新增交付项');
    }
    const item = loadItem(doc, req.params.itemId);
    if (item.status !== 'approved' || item.withdrawnAt) {
      throw new AppError(400, 'bad_request', '仅已录用且未退演的节目可新增正式交付项');
    }
    const b = (req.body ?? {}) as Record<string, unknown>;
    const title = String(b.title ?? '').trim().slice(0, 80);
    if (!title) throw new AppError(400, 'bad_request', '请填写交付项名称');
    const kind = DELIVERABLE_KINDS.includes(b.kind as StageDeliverableKind)
      ? (b.kind as StageDeliverableKind)
      : 'other';
    let dueAt: Date | null = null;
    if (b.dueAt !== undefined && b.dueAt !== null && String(b.dueAt).trim() !== '') {
      dueAt = parseTime(b.dueAt, '截止时间');
    }
    let assigneeUserId: Types.ObjectId | null = null;
    if (b.assigneeUserId !== undefined && b.assigneeUserId !== null && String(b.assigneeUserId).trim() !== '') {
      const uid = String(b.assigneeUserId).trim();
      if (!Types.ObjectId.isValid(uid)) throw new AppError(400, 'bad_request', '负责人 ID 无效');
      assigneeUserId = new Types.ObjectId(uid);
      await assertValidProjectUsers(req.project!._id, [assigneeUserId]);
    }
    const created = await StageDeliverable.create({
      projectId: req.project!._id,
      signupId: doc._id,
      signupItemId: item._id,
      kind,
      title,
      required: b.required !== false,
      assigneeUserId,
      dueAt,
      specNote: String(b.specNote ?? '').trim().slice(0, 500),
      status: 'pending',
      adoptedVersion: null,
      adoptedBy: null,
      adoptedAt: null,
      waivedReason: '',
      waivedBy: null,
      waivedAt: null,
      versions: [],
      rev: 1,
    });
    const rows = await StageDeliverable.find({
      projectId: req.project!._id,
      signupId: doc._id,
      signupItemId: item._id,
    }).sort({ required: -1, createdAt: 1 });
    const serialized = await serializeDeliverableList(rows);
    res.status(201).json({
      deliverable: serialized.find((x) => x.id === created._id.toString()) ?? null,
      deliverables: serialized,
    });
  }),
);

stageSignupsRouter.patch(
  '/:sid/items/:itemId/deliverables/:did',
  ah(async (req, res) => {
    const doc = await loadSignup(req.params.sid, req.project!._id);
    const access = await resolveDeliverableAccess(req, doc);
    if (!access.canManage) {
      throw new AppError(403, 'forbidden', '仅本批次负责人或舞台管理者可修改交付项');
    }
    const item = loadItem(doc, req.params.itemId);
    const deliv = await loadDeliverable(req.project!._id, doc._id, item._id, req.params.did);
    const b = (req.body ?? {}) as Record<string, unknown>;
    if (b.title !== undefined) {
      const title = String(b.title).trim().slice(0, 80);
      if (!title) throw new AppError(400, 'bad_request', '交付项名称不能为空');
      deliv.title = title;
    }
    if (b.kind !== undefined && DELIVERABLE_KINDS.includes(b.kind as StageDeliverableKind)) {
      deliv.kind = b.kind as StageDeliverableKind;
    }
    if (b.required !== undefined) deliv.required = b.required === true;
    if (b.specNote !== undefined) deliv.specNote = String(b.specNote).trim().slice(0, 500);
    if (b.dueAt !== undefined) {
      if (b.dueAt === null || String(b.dueAt).trim() === '') deliv.dueAt = null;
      else deliv.dueAt = parseTime(b.dueAt, '截止时间');
    }
    if (b.assigneeUserId !== undefined) {
      if (b.assigneeUserId === null || String(b.assigneeUserId).trim() === '') {
        deliv.assigneeUserId = null;
      } else {
        const uid = String(b.assigneeUserId).trim();
        if (!Types.ObjectId.isValid(uid)) throw new AppError(400, 'bad_request', '负责人 ID 无效');
        const oid = new Types.ObjectId(uid);
        await assertValidProjectUsers(req.project!._id, [oid]);
        deliv.assigneeUserId = oid;
      }
    }
    deliv.rev = (deliv.rev ?? 1) + 1;
    await deliv.save();
    const rows = await StageDeliverable.find({
      projectId: req.project!._id,
      signupId: doc._id,
      signupItemId: item._id,
    }).sort({ required: -1, createdAt: 1 });
    const serialized = await serializeDeliverableList(rows);
    res.json({
      deliverable: serialized.find((x) => x.id === deliv._id.toString()) ?? null,
      deliverables: serialized,
    });
  }),
);

stageSignupsRouter.post(
  '/:sid/items/:itemId/deliverables/:did/versions',
  materialUpload.single('file'),
  ah(async (req, res) => {
    const uploaded = req.file;
    let fileDoc: FileDoc | null = null;
    let persisted = false;
    try {
      const doc = await loadSignup(req.params.sid, req.project!._id);
      const access = await resolveDeliverableAccess(req, doc);
      if (!access.canManage && !access.isConsole) {
        throw new AppError(403, 'forbidden', '仅本批次负责人、控台或舞台管理者可上传正式件候选版');
      }
      const item = loadItem(doc, req.params.itemId);
      const deliv = await loadDeliverable(req.project!._id, doc._id, item._id, req.params.did);
      if (deliv.status === 'closed') {
        throw new AppError(410, 'deliverable_closed', '该节目已退演或撤销录用，不再接收正式件');
      }
      if (deliv.status === 'waived') {
        throw new AppError(409, 'deliverable_waived', '该交付项已标记免交，如需接收请先取消免交');
      }
      if (!uploaded) throw new AppError(400, 'bad_request', '请上传正式交付文件');
      const maxBytes = stageDeliverableMaxBytes();
      if (uploaded.size <= 0 || uploaded.size > maxBytes) {
        throw new AppError(
          400,
          'file_too_large',
          `文件大小须在 1 字节至 ${Math.round(maxBytes / 1024 / 1024)} MB 之间`,
        );
      }
      const originalName = fixFilename(uploaded.originalname);
      const normalizedMime = resolveStageDeliverableMime(originalName, uploaded.mimetype);
      uploaded.mimetype = normalizedMime;
      const sha256 = await computeFileSha256(uploaded.path);
      const allowDuplicate = req.body?.allowDuplicate === true || req.body?.allowDuplicate === 'true';
      if (sha256 && !allowDuplicate) {
        const dup = (deliv.versions ?? []).find((v) => v.sha256 && v.sha256 === sha256);
        if (dup) {
          throw new DuplicateDeliverableFileError(dup.version, dup.filename);
        }
      }
      const [created] = await persistUploads([uploaded], req.project!._id, req.userId!, {
        purpose: 'stage_deliverable',
        ownerEntityId: doc._id,
        sourceType: 'member',
        uploaderLabel: req.user!.name,
        sha256,
      });
      persisted = true;
      fileDoc = created;
      const durationSec =
        req.body?.durationSec !== undefined && String(req.body.durationSec).trim() !== ''
          ? Number(req.body.durationSec)
          : null;
      const version = await addDeliverableCandidateVersion({
        deliverable: deliv,
        fileId: fileDoc._id,
        filename: fileDoc.filename,
        mime: fileDoc.mime,
        size: fileDoc.size,
        sha256,
        source: 'member',
        submittedByUserId: req.userId!,
        submittedByLabel: req.user!.name,
        durationSec: durationSec !== null && Number.isFinite(durationSec) ? durationSec : null,
        allowDuplicate,
      });
      const rows = await StageDeliverable.find({
        projectId: req.project!._id,
        signupId: doc._id,
        signupItemId: item._id,
      }).sort({ required: -1, createdAt: 1 });
      const serialized = await serializeDeliverableList(rows);
      res.status(201).json({
        version,
        deliverable: serialized.find((x) => x.id === deliv._id.toString()) ?? null,
        deliverables: serialized,
      });
    } catch (err) {
      if (uploaded && !persisted) {
        await deleteStored(uploaded.path).catch(() => {});
      }
      if (fileDoc) {
        await deleteStored(fileDoc.path).catch(() => {});
        await File.deleteOne({ _id: fileDoc._id }).catch(() => {});
      }
      if (err instanceof DuplicateDeliverableFileError) {
        res.status(409).json({
          error: { code: err.code, message: err.message },
          data: err.data,
        });
        return;
      }
      throw err;
    }
  }),
);

stageSignupsRouter.post(
  '/:sid/items/:itemId/deliverables/:did/check',
  ah(async (req, res) => {
    const doc = await loadSignup(req.params.sid, req.project!._id);
    const access = await resolveDeliverableAccess(req, doc);
    if (!access.canCheck) {
      throw new AppError(403, 'forbidden', '仅控台或舞台管理者可记录试播核验结论');
    }
    const item = loadItem(doc, req.params.itemId);
    const deliv = await loadDeliverable(req.project!._id, doc._id, item._id, req.params.did);
    const b = (req.body ?? {}) as Record<string, unknown>;
    const checkStatus = b.checkStatus;
    if (checkStatus !== 'passed' && checkStatus !== 'failed') {
      throw new AppError(400, 'bad_request', 'checkStatus 须为 passed 或 failed');
    }
    const version = Number(b.version);
    if (!Number.isInteger(version) || version < 1) {
      throw new AppError(400, 'bad_request', '版本号无效');
    }
    await checkDeliverableVersion({
      deliverable: deliv,
      version,
      checkStatus,
      checkNote: String(b.checkNote ?? ''),
      checkedBy: req.userId!,
      durationSec: b.durationSec !== undefined && b.durationSec !== null ? Number(b.durationSec) : null,
    });
    const rows = await StageDeliverable.find({
      projectId: req.project!._id,
      signupId: doc._id,
      signupItemId: item._id,
    }).sort({ required: -1, createdAt: 1 });
    const serialized = await serializeDeliverableList(rows);
    res.json({
      deliverable: serialized.find((x) => x.id === deliv._id.toString()) ?? null,
      deliverables: serialized,
    });
  }),
);

stageSignupsRouter.post(
  '/:sid/items/:itemId/deliverables/:did/adopt',
  ah(async (req, res) => {
    const doc = await loadSignup(req.params.sid, req.project!._id);
    const access = await resolveDeliverableAccess(req, doc);
    if (!access.canAdopt) {
      throw new AppError(403, 'forbidden', '仅舞台管理者可采纳正式版或标记免交');
    }
    const item = loadItem(doc, req.params.itemId);
    const deliv = await loadDeliverable(req.project!._id, doc._id, item._id, req.params.did);
    const b = (req.body ?? {}) as Record<string, unknown>;
    await adoptDeliverableVersion({
      deliverable: deliv,
      userId: req.userId!,
      version: b.version !== undefined ? Number(b.version) : undefined,
      waive: b.waive === true,
      unwaive: b.unwaive === true,
      reason: b.reason !== undefined ? String(b.reason) : '',
    });
    const rows = await StageDeliverable.find({
      projectId: req.project!._id,
      signupId: doc._id,
      signupItemId: item._id,
    }).sort({ required: -1, createdAt: 1 });
    const serialized = await serializeDeliverableList(rows);
    res.json({
      deliverable: serialized.find((x) => x.id === deliv._id.toString()) ?? null,
      deliverables: serialized,
    });
  }),
);

stageSignupsRouter.post(
  '/:sid/items/:itemId/deliverables/:did/token',
  rejectApiKey,
  ah(async (req, res) => {
    const doc = await loadSignup(req.params.sid, req.project!._id);
    const access = await resolveDeliverableAccess(req, doc);
    if (!access.canManage) {
      throw new AppError(403, 'forbidden', '仅本批次负责人或舞台管理者可签发补交链接');
    }
    const item = loadItem(doc, req.params.itemId);
    const deliv = await loadDeliverable(req.project!._id, doc._id, item._id, req.params.did);
    const b = (req.body ?? {}) as Record<string, unknown>;
    const { rawToken, tokenDoc } = await issueDeliverableToken({
      deliverable: deliv,
      createdBy: req.userId!,
      maxUploads: b.maxUploads !== undefined ? Number(b.maxUploads) : undefined,
      expiresInDays: b.expiresInDays !== undefined ? Number(b.expiresInDays) : undefined,
    });
    const rows = await StageDeliverable.find({
      projectId: req.project!._id,
      signupId: doc._id,
      signupItemId: item._id,
    }).sort({ required: -1, createdAt: 1 });
    const serialized = await serializeDeliverableList(rows);
    res.status(201).json({
      token: rawToken,
      expiresAt: tokenDoc.expiresAt,
      maxUploads: tokenDoc.maxUploads,
      usedUploads: tokenDoc.usedUploads,
      deliverable: serialized.find((x) => x.id === deliv._id.toString()) ?? null,
      deliverables: serialized,
    });
  }),
);

stageSignupsRouter.delete(
  '/:sid/items/:itemId/deliverables/:did/token',
  rejectApiKey,
  ah(async (req, res) => {
    const doc = await loadSignup(req.params.sid, req.project!._id);
    const access = await resolveDeliverableAccess(req, doc);
    if (!access.canManage) {
      throw new AppError(403, 'forbidden', '仅本批次负责人或舞台管理者可吊销补交链接');
    }
    const item = loadItem(doc, req.params.itemId);
    const deliv = await loadDeliverable(req.project!._id, doc._id, item._id, req.params.did);
    await revokeDeliverableTokens(deliv._id);
    const rows = await StageDeliverable.find({
      projectId: req.project!._id,
      signupId: doc._id,
      signupItemId: item._id,
    }).sort({ required: -1, createdAt: 1 });
    res.json({ ok: true, deliverables: await serializeDeliverableList(rows) });
  }),
);
