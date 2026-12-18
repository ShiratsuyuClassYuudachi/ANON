import { type FinancePerson, type RuleSnapshot, validRule, WEIGHT_SCALE } from './financeKernel';

export interface RulePerson { kind: 'user' | 'external'; id: string }
export interface RuleInput extends RuleSnapshot { person: RulePerson; pinExplicit?: boolean }
export interface StoredRule extends RuleInput { source: 'default' | 'explicit'; updatedAt: string }
export interface RuleConflict {
  conflictId: string;
  targetUserId: string;
  sourceExternalMemberId: string;
  sourceName: string;
  snapshot: RuleSnapshot;
  detectedAt: string;
}
export interface RuleState {
  revision: number;
  rules: StoredRule[];
  conflicts: RuleConflict[];
  mergedExternalIds: string[];
}
export type RuleDirectoryPerson = Pick<FinancePerson, 'kind' | 'id' | 'name' | 'status' | 'personKey' | 'participates'>;
type RuleView = RuleDirectoryPerson & RuleSnapshot & {
  person: RulePerson;
  source: StoredRule['source'];
  inactiveRuleActive: boolean;
};

export const emptyRules = (): RuleState => ({ revision: 0, rules: [], conflicts: [], mergedExternalIds: [] });
export const ruleKey = (ref: RulePerson) => (ref.kind === 'user' ? 'u:' : 'e:') + ref.id;
export const defaultRule = (participates: boolean): RuleSnapshot => ({
  participates, weightUnits: WEIGHT_SCALE, lossMode: 'normal', lossCapCents: null, subsidyCents: 0,
});
export const ruleSnapshot = ({ participates, weightUnits, lossMode, lossCapCents, subsidyCents }: RuleSnapshot): RuleSnapshot =>
  ({ participates, weightUnits, lossMode, lossCapCents, subsidyCents });
const sameRule = (a: RuleSnapshot, b: RuleSnapshot) =>
  Object.keys(ruleSnapshot(a)).every((key) => a[key as keyof RuleSnapshot] === b[key as keyof RuleSnapshot]);

export class RuleInputError extends Error {}

export function projectRules(state: RuleState, people: RuleDirectoryPerson[]) {
  const stored = new Map(state.rules.map((rule) => [ruleKey(rule.person), rule]));
  const rules: RuleView[] = people.map((person) => {
    const saved = stored.get(person.personKey);
    const source = saved?.source ?? 'default';
    const inactive = person.status === 'left' || person.status === 'archived';
    const snapshot = saved ? ruleSnapshot(saved) : defaultRule(person.participates);
    if (inactive && source === 'default') snapshot.participates = false;
    return {
      ...person, ...snapshot, person: { kind: person.kind, id: person.id }, source,
      inactiveRuleActive: inactive && source === 'explicit' && (snapshot.participates || snapshot.subsidyCents > 0),
    };
  });
  return { revision: state.revision, rules, conflicts: state.conflicts,
    inactiveActiveCount: rules.filter((rule) => rule.inactiveRuleActive).length };
}

export function applyRuleDraft(state: RuleState, directory: RuleDirectoryPerson[], rows: unknown, now: string): RuleState {
  if (!Array.isArray(rows)) throw new RuleInputError('分账规则须为数组');
  const current = new Map(projectRules(state, directory).rules.map((rule) => [rule.personKey, rule]));
  const stored = new Map(state.rules.map((rule) => [ruleKey(rule.person), rule]));
  const seen = new Set<string>();
  for (const row of rows) {
    if (!row?.person || !['user', 'external'].includes(row.person.kind) || typeof row.person.id !== 'string' ||
        (row.pinExplicit !== undefined && typeof row.pinExplicit !== 'boolean') || !validRule(row)) {
      throw new RuleInputError('分账规则无效，请检查权重、亏损上限和固定补贴');
    }
    const key = ruleKey(row.person);
    const old = current.get(key);
    if (!old || seen.has(key)) throw new RuleInputError('分账人员无效或重复');
    seen.add(key);
    if (!sameRule(old, row) || (row.pinExplicit && old.source !== 'explicit')) {
      stored.set(key, { ...ruleSnapshot(row), person: old.person, source: 'explicit', updatedAt: now });
    }
  }
  return { ...state, rules: [...stored.values()] };
}

export function resolveRuleConflict(state: RuleState, conflictId: string, resolution: unknown, now: string) {
  const conflict = state.conflicts.find((item) => item.conflictId === conflictId);
  if (!conflict) return null;
  if (!['keep_user', 'use_external', 'manual'].some((value) => value === resolution)) {
    throw new RuleInputError('请选择要保留的分账规则');
  }
  const person = { kind: 'user' as const, id: conflict.targetUserId };
  const rules = resolution === 'use_external'
    ? [...state.rules.filter((rule) => ruleKey(rule.person) !== ruleKey(person)),
      { ...conflict.snapshot, person, source: 'explicit' as const, updatedAt: now }]
    : state.rules;
  return { ...state, rules, conflicts: state.conflicts.filter((item) => item.conflictId !== conflictId) };
}

export function mergeBoundRule(state: RuleState, input: {
  profileId: string; profileName: string; userId: string; firstMembership: boolean;
  defaultParticipant: boolean; now: string;
}): RuleState {
  if (state.mergedExternalIds.includes(input.profileId)) return state;
  const person = { kind: 'user' as const, id: input.userId };
  const account = state.rules.find((rule) => ruleKey(rule.person) === ruleKey(person));
  const external = state.rules.find((rule) => ruleKey(rule.person) === 'e:' + input.profileId);
  const rules = state.rules.filter((rule) => rule !== external);
  const conflicts = [...state.conflicts];
  if (input.firstMembership && account?.source !== 'explicit') {
    if (account) rules.splice(rules.indexOf(account), 1);
    rules.push({ ...(external ? ruleSnapshot(external) : defaultRule(false)), person,
      source: external?.source ?? 'default', updatedAt: input.now });
  } else if (external?.source === 'explicit' && !sameRule(external, account ?? defaultRule(input.defaultParticipant))) {
    conflicts.push({
      conflictId: input.profileId, targetUserId: input.userId, sourceExternalMemberId: input.profileId,
      sourceName: input.profileName, snapshot: ruleSnapshot(external), detectedAt: input.now,
    });
  }
  return { ...state, rules, conflicts, mergedExternalIds: [...state.mergedExternalIds, input.profileId] };
}

export type FinanceBadge = 'pool' | 'excluded' | 'subsidy_only' | 'conflict';

/** 花名册只投影状态，完整的配置和冲突快照留在财务接口。 */
export function rosterFinanceFlags(state: RuleState) {
  const rules = new Map(state.rules.map((rule) => [ruleKey(rule.person), rule]));
  const pending = new Set(state.conflicts.map((conflict) => 'u:' + conflict.targetUserId));
  return (personKey: string, status: string, defaultParticipation: boolean) => {
    const rule = rules.get(personKey);
    const inactive = status === 'archived' || status === 'left';
    const effective = inactive && rule?.source !== 'explicit' ? undefined : rule;
    const participates = effective?.participates ?? (!inactive && defaultParticipation);
    const hasSubsidy = (effective?.subsidyCents ?? 0) > 0;
    const financeBadge: FinanceBadge = pending.has(personKey) ? 'conflict' : participates ? 'pool' : hasSubsidy ? 'subsidy_only' : 'excluded';
    return { financeBadge, ...(inactive && (participates || hasSubsidy) ? { inactiveFinanceRule: true } : {}) };
  };
}
