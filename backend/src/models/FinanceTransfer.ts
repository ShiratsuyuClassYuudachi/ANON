import { Schema, model, models, type HydratedDocument, type Model, type Types } from 'mongoose';

export type TransferPartyKind = 'user' | 'external' | 'pool';

export interface ITransferParty {
  kind: TransferPartyKind;
  id?: Types.ObjectId | null;
}

export type FinanceTransferStatus = 'paid_pending_confirm' | 'confirmed' | 'disputed' | 'reversed';

export interface IFinanceTransfer {
  projectId: Types.ObjectId;
  clientOpId: string;
  snapshotVersion: number | null;
  fromParty: ITransferParty;
  toParty: ITransferParty;
  amountCents: number;
  transferredAt: Date;
  note: string;
  attachmentFileIds: Types.ObjectId[];
  status: FinanceTransferStatus;
  confirmedBy?: Types.ObjectId | null;
  confirmedAt?: Date | null;
  confirmMode?: 'self' | 'proxy' | null;
  confirmSourceNote?: string;
  disputeReason?: string;
  disputedBy?: Types.ObjectId | null;
  disputedAt?: Date | null;
  reversalReason?: string;
  reversedBy?: Types.ObjectId | null;
  reversedAt?: Date | null;
  createdBy: Types.ObjectId;
  createdAt?: Date;
  updatedAt?: Date;
}

export type FinanceTransferDoc = HydratedDocument<IFinanceTransfer>;

const partySchema = new Schema<ITransferParty>(
  {
    kind: { type: String, enum: ['user', 'external', 'pool'], required: true },
    id: { type: Schema.Types.ObjectId, default: null },
  },
  { _id: false },
);

const schema = new Schema<IFinanceTransfer>(
  {
    projectId: { type: Schema.Types.ObjectId, ref: 'Project', required: true },
    clientOpId: { type: String, required: true },
    snapshotVersion: { type: Number, default: null },
    fromParty: { type: partySchema, required: true },
    toParty: { type: partySchema, required: true },
    amountCents: { type: Number, required: true, min: 1 },
    transferredAt: { type: Date, required: true },
    note: { type: String, default: '' },
    attachmentFileIds: [{ type: Schema.Types.ObjectId, ref: 'File' }],
    status: {
      type: String,
      enum: ['paid_pending_confirm', 'confirmed', 'disputed', 'reversed'],
      default: 'paid_pending_confirm',
    },
    confirmedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    confirmedAt: { type: Date, default: null },
    confirmMode: { type: String, enum: ['self', 'proxy', null], default: null },
    confirmSourceNote: { type: String, default: '' },
    disputeReason: { type: String, default: '' },
    disputedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    disputedAt: { type: Date, default: null },
    reversalReason: { type: String, default: '' },
    reversedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    reversedAt: { type: Date, default: null },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  },
  { timestamps: true },
);

schema.index({ projectId: 1, clientOpId: 1 }, { unique: true });
schema.index({ projectId: 1, status: 1, transferredAt: -1 });

export const FinanceTransfer: Model<IFinanceTransfer> =
  models.FinanceTransfer ?? model<IFinanceTransfer>('FinanceTransfer', schema);
