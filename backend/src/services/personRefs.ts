import { isObjectIdOrHexString, Types } from 'mongoose';
import { ExternalMember } from '../models/ExternalMember';
import { ACTIVE_MEMBERSHIP_FILTER, Membership } from '../models/Membership';
import { type ITransaction, type PersonRef, type TransactionAllocation, Transaction } from '../models/Transaction';
import { ACTIVE_USER_FILTER, User } from '../models/User';
import { AppError } from '../utils/errors';

export function parsePersonRef(value: unknown): PersonRef {
  const ref = value as Partial<PersonRef>;
  if (!ref || !['user', 'external'].includes(ref.kind ?? '') || !isObjectIdOrHexString(ref.id)) {
    throw new AppError(400, 'bad_request', '人员类型或编号无效');
  }
  return { kind: ref.kind!, id: new Types.ObjectId(ref.id) };
}

export const personKey = (ref: PersonRef<Types.ObjectId | string>) =>
  (ref.kind === 'user' ? 'u:' : 'e:') + ref.id;

export function transactionPayer(tx: ITransaction): PersonRef {
  if (tx.payerExternalMemberId) return { kind: 'external', id: tx.payerExternalMemberId };
  return { kind: 'user', id: tx.payerUserId ?? tx.createdBy };
}

export function transactionAllocation(tx: ITransaction): TransactionAllocation | null {
  if (tx.type === 'income') return null;
  if (tx.allocation) return tx.allocation;
  const entries = (tx.splitAmong ?? []).map((id) => ({ person: { kind: 'user' as const, id } }));
  return { mode: entries.length ? 'equal' as const : 'pool' as const, entries };
}

export async function assertAssignablePerson(projectId: Types.ObjectId | string, ref: PersonRef) {
  const ok = ref.kind === 'user'
    ? await Membership.exists({ projectId, userId: ref.id, ...ACTIVE_MEMBERSHIP_FILTER })
    : await ExternalMember.exists({ projectId, _id: ref.id, archivedAt: null, linkedUserId: null });
  if (!ok) throw new AppError(400, 'bad_request', '请选择本活动的在列人员');
}

export function financeHistoryFilter(projectId: Types.ObjectId, ref: PersonRef) {
  return {
    projectId,
    $or: [
      ref.kind === 'user' ? { payerUserId: ref.id } : { payerExternalMemberId: ref.id },
      ...(ref.kind === 'user' ? [{ splitAmong: ref.id }] : []),
      { 'allocation.entries': { $elemMatch: { 'person.kind': ref.kind, 'person.id': ref.id } } },
    ],
  };
}

export async function loadFinancePeople(projectId: Types.ObjectId, transactions?: ITransaction[], ruleRefs?: PersonRef[]) {
  const [members, profiles, history] = await Promise.all([
    Membership.find({ projectId, ...ACTIVE_MEMBERSHIP_FILTER }).sort({ userId: 1 }).lean(),
    ExternalMember.find({ projectId }).lean(),
    transactions ?? Transaction.find({ projectId }).lean(),
  ]);
  const external = new Map(profiles.map((p) => [String(p._id), p]));
  const resolve = (ref: PersonRef): PersonRef => {
    const linked = ref.kind === 'external' ? external.get(String(ref.id))?.linkedUserId : null;
    return linked ? { kind: 'user', id: linked } : ref;
  };
  const references = new Map<string, PersonRef>();
  const add = (ref: PersonRef) => references.set(personKey(ref), ref);
  for (const m of members) add({ kind: 'user', id: m.userId });
  if (ruleRefs) {
    for (const profile of profiles) {
      if (!profile.linkedUserId && !profile.archivedAt) add({ kind: 'external', id: profile._id });
    }
    for (const ref of ruleRefs) add(resolve(ref));
  }
  for (const tx of history) {
    add(resolve(transactionPayer(tx)));
    for (const { person } of transactionAllocation(tx)?.entries ?? []) add(resolve(person));
  }
  const users = await User.find({ ...ACTIVE_USER_FILTER, _id: {
    $in: [...references.values()].filter((p) => p.kind === 'user').map((p) => p.id),
  } }).lean();
  const byUser = new Map(users.map((u) => [String(u._id), u]));
  const active = new Map(members.map((m) => [String(m.userId), m]));
  function view(ref: PersonRef): PersonRef<string> & { name: string; status: 'bound' | 'left' | 'archived' | 'unbound' } {
    const canonical = resolve(ref);
    const id = String(canonical.id);
    const profile = canonical.kind === 'external' ? external.get(id) : undefined;
    const name = canonical.kind === 'user' ? byUser.get(id)?.name : profile?.name;
    return { kind: canonical.kind, id, name: name ?? '未知人员',
      status: canonical.kind === 'user' ? (active.has(id) ? 'bound' : 'left') : (profile?.archivedAt ? 'archived' : 'unbound') };
  }
  const people = [...references.values()].map((ref) => ({
    ...view(ref), personKey: personKey(ref),
    participates: ref.kind === 'user' && active.has(String(ref.id)) && active.get(String(ref.id))?.defaultPoolParticipant !== false,
  }));
  return { resolve, view, people, users, profiles };
}
