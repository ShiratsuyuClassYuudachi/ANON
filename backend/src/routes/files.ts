import { Router } from 'express';
import { authRequired, rejectApiKey } from '../middleware/auth';
import { requirePermission } from '../middleware/projectAccess';
import { upload } from '../middleware/upload';
import { File } from '../models/File';
import { ACTIVE_MEMBERSHIP_FILTER, Membership } from '../models/Membership';
import { Project } from '../models/Project';
import { Transaction } from '../models/Transaction';
import { Resource } from '../models/Resource';
import { ResourceType } from '../models/ResourceType';
import { ResourceVersion } from '../models/ResourceVersion';
import { StageAuditionMedia } from '../models/StageAuditionMedia';
import { StageDeliverable } from '../models/StageDeliverable';
import { StageRundown } from '../models/StageRundown';
import { StageSignup } from '../models/StageSignup';
import { canDownloadTransferFile } from '../services/financeTransfers';
import { canSeeMaterialResource, indexMaterialCategories } from '../services/materialVisibility';
import { persistUploads, sendStoredFile } from '../services/storage';
import { ah } from '../utils/async';
import { AppError } from '../utils/errors';

export const projectFilesRouter = Router({ mergeParams: true });
projectFilesRouter.use(authRequired);

projectFilesRouter.post(
  '/',
  ...requirePermission('file:upload'),
  upload.single('file'),
  ah(async (req, res) => {
    if (!req.file) throw new AppError(400, 'bad_request', '缺少文件');
    const [doc] = await persistUploads([req.file], req.project!._id, req.userId);
    res.status(201).json({
      file: { id: doc._id.toString(), filename: doc.filename, mime: doc.mime, size: doc.size },
    });
  }),
);

export const filesRouter = Router();
filesRouter.use(authRequired, rejectApiKey);

filesRouter.get(
  '/:id',
  ah(async (req, res) => {
    const doc = await File.findById(req.params.id);
    if (!doc) throw new AppError(404, 'not_found', '文件不存在');
    if (doc.pendingDeleteAt) throw new AppError(404, 'not_found', '文件不存在');
    const transaction = doc.purpose === 'finance_attachment'
      ? (doc.ownerEntityId ? await Transaction.findOne({ _id: doc.ownerEntityId, projectId: doc.projectId, attachments: doc._id }).lean() : null)
      : await Transaction.findOne({ projectId: doc.projectId, attachments: doc._id }).lean();
    if (doc.purpose === 'finance_attachment' || transaction) {
      const member = await Membership.findOne({ projectId: doc.projectId, userId: req.userId, ...ACTIVE_MEMBERSHIP_FILTER }).lean();
      const project = member ? await Project.findById(doc.projectId).lean() : null;
      const manager = req.user!.isSuperAdmin || !!project?.roles.find((r) => r.name === member?.roleName)?.permissions.includes('finance:manage');
      if ((!member && !req.user!.isSuperAdmin) || !transaction || (!manager && String(transaction.createdBy) !== req.userId)) {
        throw new AppError(403, 'forbidden', '没有权限访问该凭证');
      }
      await sendStoredFile(res, doc.path, doc.filename);
      return;
    }
    if (doc.purpose === 'finance_transfer') {
      const member = doc.projectId
        ? await Membership.findOne({ projectId: doc.projectId, userId: req.userId, ...ACTIVE_MEMBERSHIP_FILTER }).lean()
        : null;
      const project = member ? await Project.findById(doc.projectId).lean() : null;
      const manager = req.user!.isSuperAdmin || !!project?.roles.find((r) => r.name === member?.roleName)?.permissions.includes('finance:manage');
      if (!member && !req.user!.isSuperAdmin) {
        throw new AppError(403, 'forbidden', '没有权限访问该转款凭证');
      }
      const allowed = await canDownloadTransferFile(
        doc._id,
        doc.projectId,
        doc.ownerEntityId,
        req.userId!,
        Boolean(req.user!.isSuperAdmin),
        manager,
      );
      if (!allowed) throw new AppError(403, 'forbidden', '没有权限访问该转款凭证');
      await sendStoredFile(res, doc.path, doc.filename);
      return;
    }
    if (doc.purpose === 'stage_audition') {
      if (!req.user!.isSuperAdmin) {
        const member = doc.projectId
          ? await Membership.findOne({ projectId: doc.projectId, userId: req.userId, ...ACTIVE_MEMBERSHIP_FILTER }).lean()
          : null;
        if (!member) throw new AppError(403, 'forbidden', '没有权限访问该试演视频');
        const project = await Project.findById(doc.projectId).lean();
        const rolePerms = new Set(project?.roles.find((r) => r.name === member.roleName)?.permissions ?? []);
        const isStageAdmin = rolePerms.has('project:manage') || rolePerms.has('tools:manage');
        if (!isStageAdmin) {
          const media = await StageAuditionMedia.findOne({ fileId: doc._id }).lean();
          const signupId = media?.signupId ?? doc.ownerEntityId;
          const signup = signupId ? await StageSignup.findById(signupId, { assignments: 1 }).lean() : null;
          const a = signup?.assignments ?? { managerUserIds: [], reviewerUserIds: [], deciderUserIds: [] };
          const allowed = [...(a.managerUserIds ?? []), ...(a.reviewerUserIds ?? []), ...(a.deciderUserIds ?? [])].some(
            (id) => String(id) === req.userId,
          );
          if (!allowed) throw new AppError(403, 'forbidden', '没有权限访问该试演视频');
        }
      }
      const inline = req.query.inline === '1';
      await sendStoredFile(
        res,
        doc.path,
        inline ? undefined : doc.filename,
        inline ? { rangeHeader: req.headers.range, mime: doc.mime } : undefined,
      );
      return;
    }
    if (doc.purpose === 'stage_deliverable') {
      if (!req.user!.isSuperAdmin) {
        const member = doc.projectId
          ? await Membership.findOne({ projectId: doc.projectId, userId: req.userId, ...ACTIVE_MEMBERSHIP_FILTER }).lean()
          : null;
        if (!member) throw new AppError(403, 'forbidden', '没有权限访问该正式交付件');
        const project = await Project.findById(doc.projectId).lean();
        const rolePerms = new Set(project?.roles.find((r) => r.name === member.roleName)?.permissions ?? []);
        const isStageAdmin = rolePerms.has('project:manage') || rolePerms.has('tools:manage');
        if (!isStageAdmin) {
          const deliv = await StageDeliverable.findOne({ 'versions.fileId': doc._id }).lean();
          const signupId = deliv?.signupId ?? doc.ownerEntityId;
          const signup = signupId ? await StageSignup.findById(signupId, { assignments: 1 }).lean() : null;
          const isBatchManager = Boolean(
            signup?.assignments?.managerUserIds?.some((id) => String(id) === req.userId),
          );
          const isConsole = doc.projectId
            ? Boolean(
                await StageRundown.exists({
                  projectId: doc.projectId,
                  'postAssignments.consoleUserIds': req.userId,
                }),
              )
            : false;
          if (!isBatchManager && !isConsole) {
            throw new AppError(403, 'forbidden', '没有权限访问该正式交付件');
          }
        }
      }
      const inline = req.query.inline === '1';
      await sendStoredFile(
        res,
        doc.path,
        inline ? undefined : doc.filename,
        inline ? { rangeHeader: req.headers.range, mime: doc.mime } : undefined,
      );
      return;
    }
    if (!req.user!.isSuperAdmin) {
      // 个人文件（无项目归属，如 QQ 单聊导出）：仅上传者本人可下载
      if (!doc.projectId) {
        if (doc.uploadedBy?.toString() !== req.userId) throw new AppError(403, 'forbidden', '没有权限访问该文件');
        await sendStoredFile(res, doc.path, doc.filename);
        return;
      }
      const m = await Membership.findOne({ ...ACTIVE_MEMBERSHIP_FILTER, projectId: doc.projectId, userId: req.userId });
      if (!m) throw new AppError(403, 'forbidden', '没有权限访问该文件');
      // 资源版本的文件还需过可见范围校验，否则撤销可见性后仍可下载
      const rv = await ResourceVersion.findOne({ fileId: doc._id }).lean();
      if (rv) {
        const resource = await Resource.findById(rv.resourceId).lean();
        const [type, categories] = resource ? await Promise.all([
          ResourceType.findOne({ _id: resource.typeId, projectId: doc.projectId }).lean(),
          ResourceType.find({ projectId: doc.projectId }).lean(),
        ]) : [null, []];
        const visible = canSeeMaterialResource(
          { userId: req.userId!, roleName: m.roleName, isSuperAdmin: false },
          resource?.visibility ?? null,
          type,
          indexMaterialCategories(categories),
        );
        if (!visible) throw new AppError(403, 'forbidden', '没有权限访问该文件');
      }
    }
    await sendStoredFile(res, doc.path, doc.filename);
  }),
);
