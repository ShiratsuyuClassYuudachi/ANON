import { Schema, model, models, type Model, type Types } from 'mongoose';
import type { RuleSnapshot } from '../services/financeKernel';

export interface IFinanceRule extends RuleSnapshot {
  person: { kind: 'user' | 'external'; id: Types.ObjectId };
  source: 'default' | 'explicit';
  updatedAt: Date;
}
export interface IFinanceConflict {
  conflictId: string;
  targetUserId: Types.ObjectId;
  sourceExternalMemberId: Types.ObjectId;
  sourceName: string;
  snapshot: RuleSnapshot;
  detectedAt: Date;
}
export interface IFinanceRuleSet {
  projectId: Types.ObjectId;
  revision: number;
  rules: IFinanceRule[];
  conflicts: IFinanceConflict[];
  mergedExternalIds: Types.ObjectId[];
  updatedBy: Types.ObjectId | null;
  updatedAt?: Date;
}

const fields = {
  participates: { type: Boolean, required: true },
  weightUnits: { type: Number, required: true },
  lossMode: { type: String, enum: ['normal', 'exempt', 'capped'], required: true },
  lossCapCents: { type: Number, default: null },
  subsidyCents: { type: Number, required: true },
};
const ruleSchema = new Schema<IFinanceRule>({
  ...fields,
  person: {
    kind: { type: String, enum: ['user', 'external'], required: true },
    id: { type: Schema.Types.ObjectId, required: true },
  },
  source: { type: String, enum: ['default', 'explicit'], required: true },
  updatedAt: { type: Date, required: true },
}, { _id: false });
const conflictSchema = new Schema<IFinanceConflict>({
  conflictId: { type: String, required: true },
  targetUserId: { type: Schema.Types.ObjectId, required: true },
  sourceExternalMemberId: { type: Schema.Types.ObjectId, required: true },
  sourceName: { type: String, required: true },
  snapshot: { type: new Schema<RuleSnapshot>(fields, { _id: false }), required: true },
  detectedAt: { type: Date, required: true },
}, { _id: false });
const schema = new Schema<IFinanceRuleSet>({
  projectId: { type: Schema.Types.ObjectId, required: true },
  revision: { type: Number, required: true },
  rules: { type: [ruleSchema], default: [] },
  conflicts: { type: [conflictSchema], default: [] },
  mergedExternalIds: { type: [Schema.Types.ObjectId], default: [] },
  updatedBy: { type: Schema.Types.ObjectId, default: null },
}, { timestamps: true });
schema.index({ projectId: 1 }, { unique: true });

export const FinanceRuleSet: Model<IFinanceRuleSet> =
  models.FinanceRuleSet ?? model<IFinanceRuleSet>('FinanceRuleSet', schema);
