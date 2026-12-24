import { Router, type Request } from 'express';
import { rateLimit } from 'express-rate-limit';
import { Types } from 'mongoose';
import { materialChunkUpload } from '../middleware/upload';
import { File, type FileDoc } from '../models/File';
import { Project } from '../models/Project';
import { StageAuditionMedia } from '../models/StageAuditionMedia';
import { StageDeliverable } from '../models/StageDeliverable';
import { StagePublicToken } from '../models/StagePublicToken';
import { StageSignup } from '../models/StageSignup';
import { StageSubmissionReceipt } from '../models/StageSubmissionReceipt';
import {
  abortUploadsByToken,
  appendStageChunk,
  cancelStageUpload,
  getStageUploadStatus,
  STAGE_CHUNK_SIZE,
  STAGE_DELIVERABLE_EXT_TO_MIME,
  stageDeliverableMaxBytes,
  StageUploadOffsetError,
  startStageUpload,
  takeStageUpload,
} from '../services/chunkUploads';
import {
  addDeliverableCandidateVersion,
  DuplicateDeliverableFileError,
  normalizeProductionSpec,
} from '../services/stageDeliverables';
import {
  appendAuditionMediaVersion,
  computeReceiptEditability,
  issueItemReceiptToken,
  listItemAuditions,
  normalizeFormConfig,
  serializePublicFormMeta,
  serializePublicItem,
  validateExternalAuditionUrl,
  verifyPublicToken,
} from '../services/stagePublic';
import {
  addSignupItem,
  archiveReviewsForNewAudition,
  assertSignupDuration,
  parseConstraints,
  parseParticipants,
  parsePrimaryContact,
} from '../services/stageSignups';
import { deleteStored, persistUploads, sendStoredFile } from '../services/storage';
import { ah } from '../utils/async';
import { AppError } from '../utils/errors';

export const publicStageRouter = Router();

const skipTest = () => process.env.NODE_ENV === 'test';
const rateMessage = { error: { code: 'rate_limited', message: '操作过于频繁，请稍后再试' } };

const readLimiter = rateLimit({
  windowMs: 5 * 60_000,
  limit: 120,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  skip: skipTest,
  message: rateMessage,
});

const submitLimiter = rateLimit({
  windowMs: 15 * 60_000,
  limit: 20,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  skip: skipTest,
  message: rateMessage,
});

const uploadLimiter = rateLimit({
  windowMs: 5 * 60_000,
  limit: 180,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  skip: skipTest,
  message: rateMessage,
});

function readTokenFromReq(req: Request): string {
  const header = req.headers['x-stage-token'];
  if (typeof header === 'string' && header.trim()) return header.trim();
  const bodyToken = (req.body as Record<string, unknown> | undefined)?.token;
  if (typeof bodyToken === 'string' && bodyToken.trim()) return bodyToken.trim();
  return '';
}

function isDuplicateKeyError(err: unknown): boolean {
  return Boolean(
    err &&
      typeof err === 'object' &&
      ((err as { code?: number }).code === 11000 ||
        String((err as { message?: string }).message ?? '').includes('E11000')),
  );
}

// ---------- 1. 公开自助报名表 ----------

publicStageRouter.get(
  '/stage-forms/:token',
  readLimiter,
  ah(async (req, res) => {
    const tokenDoc = await verifyPublicToken(req.params.token, ['batch_form']);
    const [signup, project] = await Promise.all([
      StageSignup.findById(tokenDoc.signupId),
      Project.findById(tokenDoc.projectId, { name: 1 }).lean(),
    ]);
    if (!signup || !project) throw new AppError(404, 'not_found', '报名批次不存在');
    const cfg = normalizeFormConfig(signup.formConfig);
    if (!cfg.enabled) {
      throw new AppError(410, 'form_closed', '本批次自助报名已关闭');
    }
    const deadlinePassed = Boolean(cfg.submitDeadlineAt && cfg.submitDeadlineAt <= new Date());
    res.json({
      ...serializePublicFormMeta(project.name, signup),
      deadlinePassed,
    });
  }),
);

publicStageRouter.post(
  '/stage-forms/:token',
  submitLimiter,
  ah(async (req, res) => {
    const tokenDoc = await verifyPublicToken(req.params.token, ['batch_form']);
    const [signup, project] = await Promise.all([
      StageSignup.findById(tokenDoc.signupId),
      Project.findById(tokenDoc.projectId, { name: 1 }).lean(),
    ]);
    if (!signup || !project) throw new AppError(404, 'not_found', '报名批次不存在');
    const cfg = normalizeFormConfig(signup.formConfig);
    if (!cfg.enabled) {
      throw new AppError(410, 'form_closed', '本批次自助报名已关闭');
    }
    if (cfg.submitDeadlineAt && cfg.submitDeadlineAt <= new Date()) {
      throw new AppError(403, 'deadline_passed', '本批次自助报名已截止');
    }

    const b = (req.body ?? {}) as Record<string, unknown>;
    const clientSubmissionId =
      typeof b.clientSubmissionId === 'string' ? b.clientSubmissionId.trim().slice(0, 128) : '';

    // 幂等占位：双非空唯一索引确保并发三连点严格只落 1 条节目（兼容 FerretDB v2）
    let reservedReceiptId: Types.ObjectId | null = null;
    if (clientSubmissionId) {
      try {
        const rec = await StageSubmissionReceipt.create({
          projectId: signup.projectId,
          signupId: signup._id,
          clientSubmissionId,
          itemId: null,
          code: '',
        });
        reservedReceiptId = rec._id;
      } catch (err) {
        if (!isDuplicateKeyError(err)) throw err;
        // 并发请求撞唯一索引：短暂轮询等待首个请求回填 itemId
        for (let i = 0; i < 10; i++) {
          const existingRec = await StageSubmissionReceipt.findOne({
            signupId: signup._id,
            clientSubmissionId,
          }).lean();
          if (existingRec?.itemId) {
            const latestSignup = await StageSignup.findById(signup._id);
            const existingItem = latestSignup?.items.id(existingRec.itemId);
            if (existingItem) {
              const auditions = await listItemAuditions(signup._id, existingItem._id);
              res.status(200).json({
                deduplicated: true,
                code: existingItem.code,
                item: serializePublicItem(existingItem, auditions),
                receiptToken: null,
              });
              return;
            }
          }
          await new Promise((r) => setTimeout(r, 80));
        }
        throw new AppError(409, 'duplicate_submission', '正在处理相同的报名提交，请勿重复点击');
      }
    }

    let fileDoc: FileDoc | null = null;
    let stagedTmpPath: string | null = null;
    try {
      const name = String(b.name ?? '').trim();
      if (!name) throw new AppError(400, 'bad_request', '请填写节目名称');
      const programType = String(b.programType ?? '').trim().slice(0, 40);
      if (programType && cfg.allowedProgramTypes.length > 0 && !cfg.allowedProgramTypes.includes(programType)) {
        throw new AppError(400, 'bad_request', '所选节目类型不在本批次开放范围内');
      }
      const durationMin = assertSignupDuration(b.durationMin);
      const primaryContact = parsePrimaryContact(b.primaryContact);
      if (!primaryContact.name || !primaryContact.contact) {
        throw new AppError(400, 'bad_request', '请填写主要对接人姓名与联系方式');
      }
      const participants = parseParticipants(b.participants);
      const constraints = parseConstraints(b.constraints);
      const note = cfg.fieldVisibility.showNote ? String(b.note ?? '').trim().slice(0, 1000) : '';

      const uploadId = typeof b.auditionUploadId === 'string' ? b.auditionUploadId.trim() : '';
      const externalUrl = validateExternalAuditionUrl(b.auditionUrl);
      const externalNote = String(b.auditionNote ?? '').trim().slice(0, 300);

      if (cfg.auditionMode === 'upload' && !uploadId) {
        throw new AppError(400, 'bad_request', '本批次要求直接上传试演音视频文件');
      }
      if (cfg.auditionMode === 'external_link' && !externalUrl) {
        throw new AppError(400, 'bad_request', '本批次要求填写试演视频外链');
      }
      if (!uploadId && !externalUrl) {
        throw new AppError(400, 'bad_request', '请上传试演音视频文件或填写视频外链');
      }

      if (uploadId) {
        const taken = await takeStageUpload(uploadId, tokenDoc._id.toString());
        stagedTmpPath = taken.file.path;
        const expiresAt = new Date(Date.now() + cfg.retentionDays * 24 * 3600_000);
        const [saved] = await persistUploads([taken.file], signup.projectId, null, {
          purpose: 'stage_audition',
          ownerEntityId: signup._id,
          sourceType: 'public_form',
          uploaderLabel: primaryContact.name,
          sha256: taken.sha256,
          expiresAt,
        });
        fileDoc = saved;
        stagedTmpPath = null;
      }

      const itemId = new Types.ObjectId();
      const updated = await addSignupItem(signup.projectId, signup._id.toString(), {
        itemId,
        name,
        programType,
        durationMin,
        participants,
        primaryContact,
        auditionUrl: fileDoc ? '' : externalUrl,
        constraints: {
          unavailableSlots: cfg.fieldVisibility.showUnavailableSlots ? constraints.unavailableSlots : [],
          minChangeoverMin: cfg.fieldVisibility.showMinChangeover ? constraints.minChangeoverMin : null,
          propsNote: cfg.fieldVisibility.showPropsNote ? constraints.propsNote : '',
          venueNote: cfg.fieldVisibility.showVenueNote ? constraints.venueNote : '',
        },
        note,
        completeness: 'complete',
        currentAuditionVersion: 1,
        source: 'public_form',
        createdByUserId: null,
        formVersion: cfg.version,
      });
      const item = updated.items.id(itemId)!;

      await appendAuditionMediaVersion({
        projectId: signup.projectId,
        signupId: signup._id,
        itemId: item._id,
        kind: fileDoc ? 'file' : 'external_link',
        fileId: fileDoc?._id ?? null,
        externalUrl: fileDoc ? '' : externalUrl,
        externalNote: fileDoc ? '' : externalNote,
        submittedSource: 'public_form',
      });

      const { rawToken } = await issueItemReceiptToken(updated, item._id, null);
      if (reservedReceiptId) {
        await StageSubmissionReceipt.updateOne(
          { _id: reservedReceiptId },
          { $set: { itemId: item._id, code: item.code } },
        );
      }
      const auditions = await listItemAuditions(signup._id, item._id);
      res.status(201).json({
        deduplicated: false,
        code: item.code,
        item: serializePublicItem(item, auditions),
        receiptToken: rawToken,
      });
    } catch (err) {
      if (stagedTmpPath) await deleteStored(stagedTmpPath).catch(() => {});
      if (fileDoc) {
        await deleteStored(fileDoc.path).catch(() => {});
        await File.deleteOne({ _id: fileDoc._id }).catch(() => {});
      }
      if (reservedReceiptId) {
        await StageSubmissionReceipt.deleteOne({ _id: reservedReceiptId, itemId: null }).catch(() => {});
      }
      throw err;
    }
  }),
);

// ---------- 2. 公开 8 MB 断点续传分片上传 ----------

async function resolveUploadToken(req: Request) {
  const tokenDoc = await verifyPublicToken(readTokenFromReq(req), ['batch_form', 'item_receipt', 'deliverable_upload']);
  const signup = await StageSignup.findById(tokenDoc.signupId);
  if (!signup) {
    await abortUploadsByToken(tokenDoc._id.toString());
    throw new AppError(404, 'not_found', '报名批次不存在');
  }
  const cfg = normalizeFormConfig(signup.formConfig);
  if (tokenDoc.kind === 'deliverable_upload') {
    if (tokenDoc.usedUploads >= tokenDoc.maxUploads) {
      await abortUploadsByToken(tokenDoc._id.toString());
      throw new AppError(410, 'token_exhausted', '该补交链接已达到上传次数上限，请联系负责人重发');
    }
    const item = tokenDoc.itemId ? signup.items.id(tokenDoc.itemId) : null;
    if (!item || item.status !== 'approved' || item.withdrawnAt) {
      await abortUploadsByToken(tokenDoc._id.toString());
      throw new AppError(410, 'item_closed', '该节目已退演或撤销录用，补交链接已失效');
    }
    const deliv = tokenDoc.deliverableId ? await StageDeliverable.findById(tokenDoc.deliverableId).lean() : null;
    if (!deliv || deliv.status === 'closed' || deliv.status === 'waived') {
      await abortUploadsByToken(tokenDoc._id.toString());
      throw new AppError(410, 'deliverable_closed', '该交付项已关闭或已免交');
    }
    return { tokenDoc, signup, cfg, purpose: 'stage_deliverable' as const };
  }
  if (cfg.auditionMode === 'external_link') {
    throw new AppError(403, 'upload_disabled', '本批次仅支持填写视频外链，未开放直接上传');
  }
  if (tokenDoc.kind === 'batch_form') {
    if (!cfg.enabled) {
      await abortUploadsByToken(tokenDoc._id.toString());
      throw new AppError(410, 'form_closed', '本批次自助报名已关闭');
    }
    if (cfg.submitDeadlineAt && cfg.submitDeadlineAt <= new Date()) {
      throw new AppError(403, 'deadline_passed', '本批次自助报名已截止');
    }
  } else {
    const item = tokenDoc.itemId ? signup.items.id(tokenDoc.itemId) : null;
    if (!item) {
      await abortUploadsByToken(tokenDoc._id.toString());
      throw new AppError(404, 'not_found', '节目不存在');
    }
    const edit = computeReceiptEditability(signup, item);
    if (!edit.editable) throw new AppError(403, 'edit_closed', edit.reason);
  }
  return { tokenDoc, signup, cfg, purpose: 'stage_audition' as const };
}

publicStageRouter.post(
  '/stage-uploads',
  uploadLimiter,
  ah(async (req, res) => {
    const { tokenDoc, signup, cfg, purpose } = await resolveUploadToken(req);
    const b = (req.body ?? {}) as Record<string, unknown>;
    const session = await startStageUpload({
      tokenId: tokenDoc._id.toString(),
      projectId: signup.projectId.toString(),
      signupId: signup._id.toString(),
      itemId: tokenDoc.itemId ? tokenDoc.itemId.toString() : null,
      purpose,
      ip: req.ip || 'unknown',
      filename: b.filename,
      mime: b.mime,
      size: b.size,
      maxBatchStorageMb: cfg.maxBatchStorageMb,
    });
    res.status(201).json(session);
  }),
);

publicStageRouter.get(
  '/stage-uploads/:uploadId',
  uploadLimiter,
  ah(async (req, res) => {
    const { tokenDoc } = await resolveUploadToken(req);
    res.json(getStageUploadStatus(req.params.uploadId, tokenDoc._id.toString()));
  }),
);

publicStageRouter.put(
  '/stage-uploads/:uploadId',
  uploadLimiter,
  materialChunkUpload.single('file'),
  ah(async (req, res) => {
    try {
      const { tokenDoc } = await resolveUploadToken(req);
      if (!req.file) throw new AppError(400, 'bad_request', '缺少文件分片');
      try {
        const result = await appendStageChunk(
          req.params.uploadId,
          tokenDoc._id.toString(),
          Number(req.body?.offset),
          req.file,
        );
        res.json(result);
      } catch (err) {
        if (err instanceof StageUploadOffsetError) {
          res.status(409).json({ error: { code: err.code, message: err.message }, received: err.received });
          return;
        }
        throw err;
      }
    } finally {
      if (req.file) await deleteStored(req.file.path).catch(() => {});
    }
  }),
);

publicStageRouter.delete(
  '/stage-uploads/:uploadId',
  uploadLimiter,
  ah(async (req, res) => {
    const tokenDoc = await verifyPublicToken(readTokenFromReq(req), ['batch_form', 'item_receipt', 'deliverable_upload']);
    await cancelStageUpload(req.params.uploadId, tokenDoc._id.toString());
    res.json({ ok: true });
  }),
);

// ---------- 3. 私人回执查看与修改（严格绑定单条目） ----------

publicStageRouter.get(
  '/stage-submissions/:receiptToken',
  readLimiter,
  ah(async (req, res) => {
    const tokenDoc = await verifyPublicToken(req.params.receiptToken, ['item_receipt']);
    const [signup, project] = await Promise.all([
      StageSignup.findById(tokenDoc.signupId),
      Project.findById(tokenDoc.projectId, { name: 1 }).lean(),
    ]);
    if (!signup || !project || !tokenDoc.itemId) throw new AppError(404, 'not_found', '报名记录不存在');
    const item = signup.items.id(tokenDoc.itemId);
    if (!item) throw new AppError(404, 'not_found', '报名记录不存在');
    const auditions = await listItemAuditions(signup._id, item._id);
    const edit = computeReceiptEditability(signup, item);
    res.json({
      ...serializePublicFormMeta(project.name, signup),
      editable: edit.editable,
      editClosedReason: edit.reason,
      effectiveDeadlineAt: edit.effectiveDeadlineAt,
      item: serializePublicItem(item, auditions),
    });
  }),
);

publicStageRouter.patch(
  '/stage-submissions/:receiptToken',
  submitLimiter,
  ah(async (req, res) => {
    const tokenDoc = await verifyPublicToken(req.params.receiptToken, ['item_receipt']);
    const signup = await StageSignup.findById(tokenDoc.signupId);
    if (!signup || !tokenDoc.itemId) throw new AppError(404, 'not_found', '报名记录不存在');
    const b = (req.body ?? {}) as Record<string, unknown>;
    if (b.itemId !== undefined && String(b.itemId) !== tokenDoc.itemId.toString()) {
      throw new AppError(403, 'forbidden', '无权修改其他节目的报名信息');
    }
    const item = signup.items.id(tokenDoc.itemId);
    if (!item) throw new AppError(404, 'not_found', '报名记录不存在');
    const edit = computeReceiptEditability(signup, item);
    if (!edit.editable) throw new AppError(403, 'edit_closed', edit.reason);
    const cfg = normalizeFormConfig(signup.formConfig);

    let fileDoc: FileDoc | null = null;
    let stagedTmpPath: string | null = null;
    try {
      const uploadId = typeof b.auditionUploadId === 'string' ? b.auditionUploadId.trim() : '';
      const hasExternalUrl = b.auditionUrl !== undefined;
      const externalUrl = hasExternalUrl ? validateExternalAuditionUrl(b.auditionUrl) : '';
      const externalNote = String(b.auditionNote ?? '').trim().slice(0, 300);

      if (uploadId && cfg.auditionMode === 'external_link') {
        throw new AppError(403, 'upload_disabled', '本批次仅支持填写视频外链');
      }

      if (uploadId) {
        const taken = await takeStageUpload(uploadId, tokenDoc._id.toString());
        stagedTmpPath = taken.file.path;
        const expiresAt = new Date(Date.now() + cfg.retentionDays * 24 * 3600_000);
        const [saved] = await persistUploads([taken.file], signup.projectId, null, {
          purpose: 'stage_audition',
          ownerEntityId: signup._id,
          sourceType: 'public_receipt',
          uploaderLabel: String(item.primaryContact?.name ?? ''),
          sha256: taken.sha256,
          expiresAt,
        });
        fileDoc = saved;
        stagedTmpPath = null;
      }

      const oldRev = signup.rev ?? 1;
      const fresh = await StageSignup.findById(signup._id);
      if (!fresh) throw new AppError(404, 'not_found', '报名批次不存在');
      const target = fresh.items.id(tokenDoc.itemId);
      if (!target) throw new AppError(404, 'not_found', '报名记录不存在');

      let keyChanged = false;
      if (b.name !== undefined) {
        const nextName = String(b.name).trim();
        if (!nextName) throw new AppError(400, 'bad_request', '节目名称不能为空');
        if (nextName !== target.name) keyChanged = true;
        target.name = nextName;
      }
      if (b.programType !== undefined) {
        const pt = String(b.programType).trim().slice(0, 40);
        if (pt && cfg.allowedProgramTypes.length > 0 && !cfg.allowedProgramTypes.includes(pt)) {
          throw new AppError(400, 'bad_request', '所选节目类型不在开放范围内');
        }
        target.programType = pt;
      }
      if (b.durationMin !== undefined) {
        const nextDur = assertSignupDuration(b.durationMin);
        if (nextDur !== target.durationMin) keyChanged = true;
        target.durationMin = nextDur;
      }
      if (b.primaryContact !== undefined) {
        const pc = parsePrimaryContact(b.primaryContact);
        if (!pc.name || !pc.contact) throw new AppError(400, 'bad_request', '主要对接人姓名与联系方式必填');
        target.primaryContact = pc;
      }
      if (b.participants !== undefined) {
        target.participants = parseParticipants(b.participants) as never;
      }
      if (b.constraints !== undefined) {
        const c = parseConstraints(b.constraints);
        target.constraints = {
          unavailableSlots: cfg.fieldVisibility.showUnavailableSlots ? c.unavailableSlots : (target.constraints?.unavailableSlots ?? []),
          minChangeoverMin: cfg.fieldVisibility.showMinChangeover ? c.minChangeoverMin : (target.constraints?.minChangeoverMin ?? null),
          propsNote: cfg.fieldVisibility.showPropsNote ? c.propsNote : (target.constraints?.propsNote ?? ''),
          venueNote: cfg.fieldVisibility.showVenueNote ? c.venueNote : (target.constraints?.venueNote ?? ''),
        };
      }
      if (b.note !== undefined && cfg.fieldVisibility.showNote) {
        target.note = String(b.note).trim().slice(0, 1000);
      }
      const replacingMedia = Boolean(fileDoc) || Boolean(hasExternalUrl && externalUrl);
      if (replacingMedia) {
        const existingMedia = await StageAuditionMedia.find({ signupId: signup._id, itemId: target._id }).sort({ version: -1 }).lean();
        const nextVer = Math.max(existingMedia[0]?.version ?? 0, target.currentAuditionVersion ?? 0) + 1;
        archiveReviewsForNewAudition(target, nextVer);
      } else if (keyChanged && target.status === 'approved') {
        target.needsReapproval = true;
      }
      if (fileDoc) {
        target.auditionUrl = '';
        target.completeness = 'complete';
      } else if (hasExternalUrl && externalUrl) {
        target.auditionUrl = externalUrl;
        target.completeness = 'complete';
      }
      target.rev = (target.rev ?? 1) + 1;

      const savedDoc = await StageSignup.findOneAndUpdate(
        { _id: fresh._id, $or: [{ rev: oldRev }, { rev: { $exists: false } }] },
        { $set: { items: fresh.items, rev: oldRev + 1 } },
        { new: true },
      );
      if (!savedDoc) {
        // 并发冲突重试一次（简化：直接抛 409 让用户重试，不丢失已上传文件先清理）
        throw new AppError(409, 'conflict', '报名记录正在更新，请稍后重试');
      }

      if (fileDoc) {
        await appendAuditionMediaVersion({
          projectId: signup.projectId,
          signupId: signup._id,
          itemId: target._id,
          kind: 'file',
          fileId: fileDoc._id,
          submittedSource: 'public_receipt',
        });
      } else if (hasExternalUrl && externalUrl) {
        await appendAuditionMediaVersion({
          projectId: signup.projectId,
          signupId: signup._id,
          itemId: target._id,
          kind: 'external_link',
          externalUrl,
          externalNote,
          submittedSource: 'public_receipt',
        });
      }

      const finalItem = savedDoc.items.id(tokenDoc.itemId)!;
      const auditions = await listItemAuditions(savedDoc._id, finalItem._id);
      const nextEdit = computeReceiptEditability(savedDoc, finalItem);
      res.json({
        editable: nextEdit.editable,
        editClosedReason: nextEdit.reason,
        effectiveDeadlineAt: nextEdit.effectiveDeadlineAt,
        item: serializePublicItem(finalItem, auditions),
      });
    } catch (err) {
      if (stagedTmpPath) await deleteStored(stagedTmpPath).catch(() => {});
      if (fileDoc) {
        await deleteStored(fileDoc.path).catch(() => {});
        await File.deleteOne({ _id: fileDoc._id }).catch(() => {});
      }
      throw err;
    }
  }),
);

publicStageRouter.get(
  '/stage-submissions/:receiptToken/media/:mediaId',
  readLimiter,
  ah(async (req, res) => {
    const tokenDoc = await verifyPublicToken(req.params.receiptToken, ['item_receipt']);
    if (!tokenDoc.itemId) throw new AppError(404, 'not_found', '媒体不存在');
    const media = await StageAuditionMedia.findOne({
      _id: req.params.mediaId,
      signupId: tokenDoc.signupId,
      itemId: tokenDoc.itemId,
      kind: 'file',
    }).lean();
    if (!media || !media.fileId) throw new AppError(404, 'not_found', '试演视频不存在');
    const file = await File.findById(media.fileId).lean();
    if (!file || file.pendingDeleteAt) throw new AppError(404, 'not_found', '试演视频文件不存在');
    await sendStoredFile(res, file.path, undefined, { rangeHeader: req.headers.range, mime: file.mime });
  }),
);

// ---------- 4. 专属正式件免注册补交链（严格单交付项，禁下载已采用文件） ----------

publicStageRouter.get(
  '/stage-deliverables/:token',
  readLimiter,
  ah(async (req, res) => {
    const tokenDoc = await verifyPublicToken(req.params.token, ['deliverable_upload']);
    if (tokenDoc.usedUploads >= tokenDoc.maxUploads) {
      throw new AppError(410, 'token_exhausted', '该补交链接已达到上传次数上限，请联系活动负责人重发');
    }
    const [signup, project, deliv] = await Promise.all([
      StageSignup.findById(tokenDoc.signupId),
      Project.findById(tokenDoc.projectId, { name: 1 }).lean(),
      tokenDoc.deliverableId ? StageDeliverable.findById(tokenDoc.deliverableId).lean() : Promise.resolve(null),
    ]);
    if (!signup || !project || !deliv || !tokenDoc.itemId) {
      throw new AppError(404, 'not_found', '补交链接对应内容不存在');
    }
    const item = signup.items.id(tokenDoc.itemId);
    if (!item || item.status !== 'approved' || item.withdrawnAt) {
      throw new AppError(410, 'item_closed', '该节目已退演或撤销录用，补交链接已失效');
    }
    if (deliv.status === 'closed' || deliv.status === 'waived') {
      throw new AppError(410, 'deliverable_closed', '该交付项已关闭或已免交');
    }
    const latest = (deliv.versions ?? []).reduce<(typeof deliv.versions)[number] | null>(
      (best, v) => (!best || v.version > best.version ? v : best),
      null,
    );
    const maxBytes = stageDeliverableMaxBytes();
    res.json({
      projectName: project.name,
      batchName: signup.name,
      itemCode: item.code ?? '',
      itemName: item.name,
      deliverable: {
        id: deliv._id.toString(),
        kind: deliv.kind,
        title: deliv.title,
        required: deliv.required,
        dueAt: deliv.dueAt ?? null,
        specNote: deliv.specNote ?? '',
        status: deliv.status,
        hasAdoptedVersion: deliv.adoptedVersion !== null,
        latestFeedback:
          latest && latest.checkStatus === 'failed'
            ? { version: latest.version, checkNote: latest.checkNote, checkedAt: latest.checkedAt }
            : null,
        versionCount: (deliv.versions ?? []).length,
      },
      productionSpec: {
        cueStart: item.productionSpec?.cueStart ?? '',
        fadeOut: item.productionSpec?.fadeOut ?? '',
        micCount: item.productionSpec?.micCount ?? null,
        entryDirection: item.productionSpec?.entryDirection ?? '',
        changeoverNote: item.productionSpec?.changeoverNote ?? '',
      },
      tokenMeta: {
        maxUploads: tokenDoc.maxUploads,
        usedUploads: tokenDoc.usedUploads,
        remainingUploads: Math.max(0, tokenDoc.maxUploads - tokenDoc.usedUploads),
        expiresAt: tokenDoc.expiresAt ?? null,
      },
      limits: {
        maxFileSizeBytes: maxBytes,
        maxFileSizeMb: Math.round(maxBytes / 1024 / 1024),
        chunkSizeBytes: STAGE_CHUNK_SIZE,
        allowedExtensions: Object.keys(STAGE_DELIVERABLE_EXT_TO_MIME),
      },
    });
  }),
);

publicStageRouter.post(
  '/stage-deliverables/:token',
  submitLimiter,
  ah(async (req, res) => {
    const tokenDoc = await verifyPublicToken(req.params.token, ['deliverable_upload']);
    if (tokenDoc.usedUploads >= tokenDoc.maxUploads) {
      throw new AppError(410, 'token_exhausted', '该补交链接已达到上传次数上限，请联系活动负责人重发');
    }
    const [signup, deliv] = await Promise.all([
      StageSignup.findById(tokenDoc.signupId),
      tokenDoc.deliverableId ? StageDeliverable.findById(tokenDoc.deliverableId) : Promise.resolve(null),
    ]);
    if (!signup || !deliv || !tokenDoc.itemId) {
      throw new AppError(404, 'not_found', '补交链接对应内容不存在');
    }
    const item = signup.items.id(tokenDoc.itemId);
    if (!item || item.status !== 'approved' || item.withdrawnAt) {
      throw new AppError(410, 'item_closed', '该节目已退演或撤销录用，补交链接已失效');
    }
    if (deliv.status === 'closed' || deliv.status === 'waived') {
      throw new AppError(410, 'deliverable_closed', '该交付项已关闭或已免交');
    }

    const b = (req.body ?? {}) as Record<string, unknown>;
    const uploadId = typeof b.uploadId === 'string' ? b.uploadId.trim() : '';
    if (!uploadId) throw new AppError(400, 'bad_request', '请先上传正式交付文件');

    const { file: stagedFile, sha256 } = await takeStageUpload(uploadId, tokenDoc._id.toString());
    let fileDoc: FileDoc | null = null;
    try {
      const allowDuplicate = b.allowDuplicate === true;
      if (sha256 && !allowDuplicate) {
        const dup = (deliv.versions ?? []).find((v) => v.sha256 && v.sha256 === sha256);
        if (dup) {
          await deleteStored(stagedFile.path).catch(() => {});
          throw new DuplicateDeliverableFileError(dup.version, dup.filename);
        }
      }

      const [created] = await persistUploads([stagedFile], signup.projectId, null, {
        purpose: 'stage_deliverable',
        ownerEntityId: signup._id,
        sourceType: 'public_deliverable',
        uploaderLabel: `补交链 ${item.code || item.name}`,
        sha256,
      });
      fileDoc = created;

      const version = await addDeliverableCandidateVersion({
        deliverable: deliv,
        fileId: fileDoc._id,
        filename: fileDoc.filename,
        mime: fileDoc.mime,
        size: fileDoc.size,
        sha256,
        source: 'public_deliverable',
        submittedByUserId: null,
        submittedByLabel: `补交链 ${item.code || item.name}`,
        durationSec: b.durationSec ? Number(b.durationSec) : null,
        allowDuplicate,
      });

      if (b.productionSpec && typeof b.productionSpec === 'object') {
        item.productionSpec = normalizeProductionSpec(b.productionSpec as Record<string, unknown>);
        item.rev = (item.rev ?? 1) + 1;
        signup.rev = (signup.rev ?? 1) + 1;
        await signup.save();
      }

      const bumped = await StagePublicToken.findByIdAndUpdate(
        tokenDoc._id,
        { $inc: { usedUploads: 1 } },
        { new: true },
      );

      res.status(201).json({
        version,
        filename: fileDoc.filename,
        size: fileDoc.size,
        sha256,
        remainingUploads: bumped ? Math.max(0, bumped.maxUploads - bumped.usedUploads) : 0,
        message: `已提交候选版 v${version}，等待控台试播与舞台负责人采纳`,
      });
    } catch (err) {
      await deleteStored(stagedFile.path).catch(() => {});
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
