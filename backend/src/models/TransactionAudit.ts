import { Schema, model, models, type HydratedDocument, type Model, type Types } from 'mongoose';

export type TransactionAuditAction = 'amend' | 'attach' | 'detach';

export type TransactionAuditField =
  | 'type'
  | 'amount'
  | 'payer'
  | 'allocation'
  | 'note'
  | 'attachments'
  | 'attachmentDeferred';

export interface ITransactionAuditChange {
  field: TransactionAuditField;
  before: string;
  after: string;
}

export interface ITransactionAudit {
  projectId: Types.ObjectId;
  transactionId: Types.ObjectId;
  action: TransactionAuditAction;
  fromVersion: number;
  toVersion: number;
  changes: ITransactionAuditChange[];
  reason: string;
  operatorUserId: Types.ObjectId;
  createdAt?: Date;
}

export type TransactionAuditDoc = HydratedDocument<ITransactionAudit>;

const changeSchema = new Schema<ITransactionAuditChange>(
  {
    field: {
      type: String,
      enum: ['type', 'amount', 'payer', 'allocation', 'note', 'attachments', 'attachmentDeferred'],
      required: true,
    },
    before: { type: String, default: '' },
    after: { type: String, default: '' },
  },
  { _id: false },
);

const schema = new Schema<ITransactionAudit>(
  {
    projectId: { type: Schema.Types.ObjectId, ref: 'Project', required: true },
    transactionId: { type: Schema.Types.ObjectId, ref: 'Transaction', required: true },
    action: { type: String, enum: ['amend', 'attach', 'detach'], required: true },
    fromVersion: { type: Number, required: true, min: 0 },
    toVersion: { type: Number, required: true, min: 0 },
    changes: { type: [changeSchema], default: [] },
    reason: { type: String, default: '' },
    operatorUserId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);

schema.index({ projectId: 1, transactionId: 1, toVersion: -1, createdAt: -1 });
schema.index({ transactionId: 1, createdAt: -1 });

// vitest 同一 fork 复用 mongoose 实例，需幂等注册
export const TransactionAudit: Model<ITransactionAudit> =
  models.TransactionAudit ?? model<ITransactionAudit>('TransactionAudit', schema);
