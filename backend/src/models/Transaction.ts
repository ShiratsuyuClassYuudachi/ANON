import type { AllocationMode, SplitAmounts } from '../services/financeKernel';
import { Schema, model, models, type HydratedDocument, type Model, type Types } from 'mongoose';

export interface PersonRef<T = Types.ObjectId> {
  kind: 'user' | 'external';
  id: T;
}

export interface TransactionAllocation<T = Types.ObjectId> {
  mode: AllocationMode;
  entries: ({ person: PersonRef<T> } & SplitAmounts)[];
}

export interface ITransaction {
  projectId: Types.ObjectId;
  type: 'income' | 'expense';
  amountCents: number;
  note: string;
  createdBy: Types.ObjectId;
  payerUserId?: Types.ObjectId | null;
  payerExternalMemberId?: Types.ObjectId | null;
  allocation?: TransactionAllocation;
  splitAmong: Types.ObjectId[];
  attachments: Types.ObjectId[];
  attachmentDeferred?: boolean;
}

export type TransactionDoc = HydratedDocument<ITransaction>;

const personSchema = new Schema<PersonRef>({
  kind: { type: String, enum: ['user', 'external'], required: true },
  id: { type: Schema.Types.ObjectId, required: true },
}, { _id: false });

const allocationSchema = new Schema<TransactionAllocation>({
  mode: { type: String, enum: ['pool', 'equal', 'weighted', 'amount'], required: true },
  entries: { type: [{ person: { type: personSchema, required: true }, weightUnits: Number, amountCents: Number, _id: false }], default: [] },
}, { _id: false });

const schema = new Schema<ITransaction>(
  {
    projectId: { type: Schema.Types.ObjectId, ref: 'Project', required: true },
    type: { type: String, enum: ['income', 'expense'], required: true },
    amountCents: { type: Number, required: true, min: 1 },
    note: { type: String, default: '' },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    payerUserId: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    payerExternalMemberId: { type: Schema.Types.ObjectId, ref: 'ExternalMember', default: null },
    allocation: { type: allocationSchema, default: undefined },
    splitAmong: [{ type: Schema.Types.ObjectId, ref: 'User' }],
    attachments: [{ type: Schema.Types.ObjectId, ref: 'File' }],
    attachmentDeferred: { type: Boolean, default: false },
  },
  { timestamps: true, optimisticConcurrency: true },
);
schema.index({ projectId: 1, createdAt: -1 });

// vitest 在同一 fork 中跨测试文件复用外部化的 mongoose 实例，模型需幂等注册
export const Transaction: Model<ITransaction> =
  models.Transaction ?? model<ITransaction>('Transaction', schema);
