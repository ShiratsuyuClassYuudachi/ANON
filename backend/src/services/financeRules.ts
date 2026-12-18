import { setTimeout as delay } from 'node:timers/promises';
import type { Types } from 'mongoose';
import { FinanceRuleSet, type IFinanceRuleSet } from '../models/FinanceRuleSet';
import { Membership } from '../models/Membership';
import { AppError } from '../utils/errors';
import { emptyRules, mergeBoundRule, type RuleState } from './financeRuleLogic';

export async function loadRuleState(projectId: Types.ObjectId): Promise<RuleState> {
  const state = await FinanceRuleSet.findOne({ projectId }).lean();
  if (!state) return emptyRules();
  return {
    revision: state.revision,
    rules: state.rules.map((rule) => ({ ...rule, person: { kind: rule.person.kind, id: String(rule.person.id) },
      updatedAt: rule.updatedAt.toISOString() })),
    conflicts: state.conflicts.map((conflict) => ({ ...conflict,
      targetUserId: String(conflict.targetUserId), sourceExternalMemberId: String(conflict.sourceExternalMemberId),
      detectedAt: conflict.detectedAt.toISOString() })),
    mergedExternalIds: (state.mergedExternalIds ?? []).map(String),
  };
}

export async function saveRuleState(projectId: Types.ObjectId, state: RuleState, updatedBy: Types.ObjectId | null) {
  const fields = { rules: state.rules, conflicts: state.conflicts, mergedExternalIds: state.mergedExternalIds, updatedBy };
  if (!state.revision) {
    await FinanceRuleSet.init();
    try {
      await FinanceRuleSet.create({ projectId, revision: 1, ...fields });
      return true;
    } catch (error) {
      if ((error as { code?: number }).code === 11000) return false;
      throw error;
    }
  }
  const update = await FinanceRuleSet.updateOne({ projectId, revision: state.revision },
    { $set: fields, $inc: { revision: 1 } });
  return update.matchedCount === 1;
}

export async function mergeFinanceRules(profile: {
  _id: Types.ObjectId; projectId: Types.ObjectId; name: string; linkedBy: Types.ObjectId | null;
}, userId: Types.ObjectId, opId: string) {
  const { projectId } = profile;
  const member = await Membership.findOne({ projectId, userId }).lean();
  const input = {
    profileId: String(profile._id), profileName: profile.name, userId: String(userId),
    firstMembership: member?.status === 'pending_bind' && member.bindingOpId === opId,
    defaultParticipant: !!member && member.defaultPoolParticipant !== false, now: new Date().toISOString(),
  };
  for (let attempt = 0; attempt < 5; attempt++) {
    const state = await loadRuleState(projectId);
    const merged = mergeBoundRule(state, input);
    if (state === merged || await saveRuleState(projectId, merged, profile.linkedBy)) return;
    await delay(5 * 2 ** attempt);
  }
  throw new AppError(409, 'rule_revision_conflict', '分账规则已被他人更新，请重试');
}

export function hasExplicitFinanceRule(projectId: Types.ObjectId, person: IFinanceRuleSet['rules'][number]['person']) {
  return FinanceRuleSet.exists({ projectId, rules: { $elemMatch: {
    'person.kind': person.kind, 'person.id': person.id, source: 'explicit',
  } } });
}
