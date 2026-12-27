import { Types } from 'mongoose';
import { ExternalMember } from '../models/ExternalMember';
import { Transaction, type ITransaction, type PersonRef, type TransactionAllocation } from '../models/Transaction';
import { AppError } from '../utils/errors';
import { logActivity } from './activity';
import { assertAssignablePerson, personKey } from './personRefs';

import { allocationError, MAX_ITEM_CENTS } from './financeKernel';

export const MAX_FINANCE_CENTS = MAX_ITEM_CENTS;

export function parseFinanceAmount(value: unknown): number {
  const raw = typeof value === 'string' || typeof value === 'number' ? String(value).trim() : '';
  if (!/^\d+(?:\.\d{1,2})?$/.test(raw) || raw.length > 15) {
    throw new AppError(400, 'bad_request', '金额须为十进制数字，最多两位小数');
  }
  const [whole, fraction = ''] = raw.split('.');
  const cents = BigInt(whole) * 100n + BigInt(fraction.padEnd(2, '0'));
  if (cents < 1n || cents > BigInt(MAX_FINANCE_CENTS)) throw new AppError(400, 'bad_request', '金额必须为有效正数');
  return Number(cents);
}

export function validateNormalizedTransaction(tx: ITransaction) {
  if (!['income', 'expense'].includes(tx.type) || !Number.isSafeInteger(tx.amountCents) ||
      tx.amountCents < 1 || tx.amountCents > MAX_FINANCE_CENTS || !!tx.payerUserId === !!tx.payerExternalMemberId) {
    throw new AppError(400, 'bad_request', '收支类型、金额或付款人无效');
  }
  if (tx.type === 'income' && tx.allocation) throw new AppError(400, 'bad_request', '收入不能设置分摊');
  if (tx.allocation) validateAllocation(tx.allocation, tx.amountCents);
}

export function validateAllocation(allocation: TransactionAllocation, amountCents: number) {
  const error = allocationError(allocation, amountCents);
  if (error) throw new AppError(400, error, error === 'allocation_amount_mismatch'
    ? '各人分摊金额之和须等于账目总额，修改总额时请同步调整分摊' : '分摊配置无效');
}

export function payerFields(payer: PersonRef) {
  return {
    payerUserId: payer.kind === 'user' ? payer.id : null,
    payerExternalMemberId: payer.kind === 'external' ? payer.id : null,
  };
}

export function legacySplit(allocation?: TransactionAllocation) {
  return allocation?.mode === 'equal' && allocation.entries.every((e) => e.person.kind === 'user')
    ? allocation.entries.map((e) => e.person.id) : [];
}

export async function assertNewAllocation(projectId: Types.ObjectId, allocation: TransactionAllocation) {
  const refs = allocation.entries.flatMap(({ person }) => person.kind === 'external' ? [person.id] : []);
  const profiles = refs.length ? await ExternalMember.find({ projectId, _id: { $in: refs } }).select('linkedUserId').lean() : [];
  const links = new Map(profiles.map((p) => [String(p._id), p.linkedUserId]));
  const keys = allocation.entries.map(({ person }) => {
    const linked = person.kind === 'external' ? links.get(String(person.id)) : null;
    return personKey(linked ? { kind: 'user', id: linked } : person);
  });
  if (new Set(keys).size !== keys.length) throw new AppError(400, 'duplicate_split_person', '分摊人员重复');
  await Promise.all(allocation.entries.map(({ person }) => assertAssignablePerson(projectId, person)));
}

export async function createFinanceEntry(input: {
  id?: Types.ObjectId; projectId: Types.ObjectId; userId: string; userName: string;
  type: 'income' | 'expense'; amountCents: number; note: string;
  payer: PersonRef; allocation?: TransactionAllocation; attachments?: Types.ObjectId[];
  attachmentDeferred?: boolean;
}) {
  await assertAssignablePerson(input.projectId, input.payer);
  const allocation = input.type === 'expense' ? input.allocation ?? { mode: 'pool' as const, entries: [] } : undefined;
  if (allocation) await assertNewAllocation(input.projectId, allocation);
  const attachments = input.attachments ?? [];
  const tx = new Transaction({
    _id: input.id, projectId: input.projectId, type: input.type, amountCents: input.amountCents,
    note: input.note, createdBy: new Types.ObjectId(input.userId), ...payerFields(input.payer),
    allocation, splitAmong: legacySplit(allocation), attachments,
    attachmentDeferred: attachments.length === 0 && Boolean(input.attachmentDeferred),
  });
  validateNormalizedTransaction(tx);
  await tx.save();
  logActivity({ projectId: input.projectId, actorId: input.userId, type: 'finance:create',
    message: `${input.userName}添加了一笔${tx.type === 'income' ? '收入' : '支出'}记录`,
    sourceType: 'finance', sourceId: tx._id, permissionGate: 'finance:manage' });
  return tx;
}
