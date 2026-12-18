import type { Types } from 'mongoose';
import { TrialSession } from '../models/TrialSession';
import { AppError } from '../utils/errors';

export async function isTrialUser(user: { _id: Types.ObjectId; isTrial?: boolean }) {
  return user.isTrial === true || !!await TrialSession.exists({ userIds: user._id });
}

export async function isTrialProject(project: { _id: Types.ObjectId; createdBy: Types.ObjectId; isTrial?: boolean }) {
  return project.isTrial === true || !!await TrialSession.exists({
    $or: [{ projectId: project._id }, { userIds: project.createdBy }],
  });
}

export async function assertSameTrialEnvironment(
  user: Parameters<typeof isTrialUser>[0], project: Parameters<typeof isTrialProject>[0],
) {
  const [trialUser, trialProject] = await Promise.all([isTrialUser(user), isTrialProject(project)]);
  if (trialUser !== trialProject || (trialUser && String(user._id) !== String(project.createdBy) &&
    !await TrialSession.exists({ userIds: { $all: [user._id, project.createdBy] } }))) {
    throw new AppError(403, 'trial_isolated', '试用账号与正式活动不能互相绑定');
  }
}
