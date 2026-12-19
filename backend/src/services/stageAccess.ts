import type { Request } from 'express';
import type { IStageSignupAssignments, StageSignupDoc } from '../models/StageSignup';
import { AppError } from '../utils/errors';

export interface StageSignupAccess {
  isStageAdmin: boolean;
  canManageBatch: boolean;
  canReview: boolean;
  canDecide: boolean;
  canSeeContacts: boolean;
  canSeeReviews: boolean;
}

type LeanSignupAccessSource = Pick<StageSignupDoc, 'assignments'> | { assignments?: Partial<IStageSignupAssignments> | null };

function hasUserId(list: unknown, userId: string | undefined): boolean {
  if (!userId || !Array.isArray(list)) return false;
  return list.some((id) => String(id) === userId);
}

/** 计算当前请求对某个报名批次的双轨权限（角色权限 + 批次级对象委派） */
export function resolveSignupAccess(req: Request, signup?: LeanSignupAccessSource | null): StageSignupAccess {
  const perms = req.myPermissions ?? new Set<string>();
  const isStageAdmin = perms.has('project:manage') || perms.has('tools:manage');
  const userId = req.userId;
  const assignments = signup?.assignments ?? {};
  const canManageBatch = isStageAdmin || hasUserId(assignments.managerUserIds, userId);
  const canReview = isStageAdmin || hasUserId(assignments.reviewerUserIds, userId);
  const canDecide = isStageAdmin || hasUserId(assignments.deciderUserIds, userId);
  return {
    isStageAdmin,
    canManageBatch,
    canReview,
    canDecide,
    canSeeContacts: canManageBatch,
    canSeeReviews: canManageBatch || canReview || canDecide,
  };
}

export function assertStageAdmin(access: StageSignupAccess) {
  if (!access.isStageAdmin) throw new AppError(403, 'forbidden', '需要舞台工具管理权限');
}

export function assertBatchManager(access: StageSignupAccess) {
  if (!access.canManageBatch) throw new AppError(403, 'forbidden', '仅本批次报名负责人或舞台管理者可操作');
}

export function assertBatchReviewer(access: StageSignupAccess) {
  if (!access.canReview && !access.canManageBatch) throw new AppError(403, 'forbidden', '仅本批次评审或报名负责人可投票');
}

export function assertBatchDecider(access: StageSignupAccess) {
  if (!access.canDecide) throw new AppError(403, 'forbidden', '仅本批次拍板人或舞台管理者可拍板');
}
