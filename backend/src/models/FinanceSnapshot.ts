import { Schema, model, models, type HydratedDocument, type Model, type Types } from 'mongoose';
import type { AllocationMode, computeFinanceSummary, ticketIncome } from '../services/financeKernel';

export type KernelSummary = ReturnType<typeof computeFinanceSummary>;
export type SnapshotTicketSummary = ReturnType<typeof ticketIncome>;

export interface SnapshotTransactionRef {
  txId: string;
  version: number;
  type: 'income' | 'expense';
  amountCents: number;
  note: string;
  payerKey: string;
  createdAt: Date;
  allocation?: {
    mode: AllocationMode;
    entries: { key: string; weightUnits?: number; amountCents?: number }[];
  } | null;
}

export interface SnapshotWarnings {
  fundingGapCents: number;
  unallocatedCents: number;
  inactiveActiveCount: number;
  lossFallbackTriggered: boolean;
}

export interface IFinanceSnapshot {
  projectId: Types.ObjectId;
  version: number;
  title: string;
  note: string;
  ruleRevision: number;
  ticketSummary: SnapshotTicketSummary;
  transactionRefs: SnapshotTransactionRef[];
  summary: KernelSummary & SnapshotTicketSummary;
  warnings: SnapshotWarnings;
  createdBy: Types.ObjectId;
  createdAt?: Date;
}

export type FinanceSnapshotDoc = HydratedDocument<IFinanceSnapshot>;

const schema = new Schema<IFinanceSnapshot>(
  {
    projectId: { type: Schema.Types.ObjectId, ref: 'Project', required: true },
    version: { type: Number, required: true, min: 1 },
    title: { type: String, required: true },
    note: { type: String, default: '' },
    ruleRevision: { type: Number, required: true, min: 0 },
    ticketSummary: { type: Schema.Types.Mixed, required: true },
    transactionRefs: { type: Schema.Types.Mixed, default: [] },
    summary: { type: Schema.Types.Mixed, required: true },
    warnings: { type: Schema.Types.Mixed, required: true },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);

schema.index({ projectId: 1, version: -1 }, { unique: true });

export const FinanceSnapshot: Model<IFinanceSnapshot> =
  models.FinanceSnapshot ?? model<IFinanceSnapshot>('FinanceSnapshot', schema);
