import { Schema, model, models, type HydratedDocument, type Model, type Types } from 'mongoose';

export type MaterialReceiptKind = 'receive' | 'reversal';
export type MaterialDefectCategory = 'damaged' | 'other';
export type MaterialDefectResolution = 'open' | 'reprint' | 'refund' | 'accept_shortage';
export type MaterialReceiptStockSyncState = 'pending' | 'synced';

export const MATERIAL_DEFECT_RESOLUTIONS: MaterialDefectResolution[] = [
  'open',
  'reprint',
  'refund',
  'accept_shortage',
];

export interface IMaterialReceiptDefect {
  _id: Types.ObjectId;
  category: MaterialDefectCategory;
  qty: number;
  returnedQty: number;
  reason: string;
  photoFileIds: Types.ObjectId[];
  resolution: MaterialDefectResolution;
  resolutionNote: string;
  reprintDeliveryId: Types.ObjectId | null;
  resolvedBy: Types.ObjectId | null;
  resolvedAt: Date | null;
}

export interface IMaterialReceipt {
  projectId: Types.ObjectId;
  deliveryId: Types.ObjectId;
  physicalItemId: Types.ObjectId | null;
  clientOpId: string;
  kind: MaterialReceiptKind;
  deliveredQty: number;
  qualifiedQty: number;
  damagedQty: number;
  otherDefectQty: number;
  defectItems: IMaterialReceiptDefect[];
  photoFileIds: Types.ObjectId[];
  note: string;
  receivedAt: Date;
  receivedBy: Types.ObjectId;
  stockSyncState: MaterialReceiptStockSyncState;
  reversalOfReceiptId: Types.ObjectId | null;
  reversalReason: string;
  createdAt?: Date;
  updatedAt?: Date;
}

export type MaterialReceiptDoc = HydratedDocument<IMaterialReceipt>;

const defectSchema = new Schema<IMaterialReceiptDefect>(
  {
    category: { type: String, enum: ['damaged', 'other'], required: true },
    qty: { type: Number, required: true, min: 1 },
    returnedQty: { type: Number, default: 0, min: 0 },
    reason: { type: String, default: '', trim: true, maxlength: 300 },
    photoFileIds: { type: [Schema.Types.ObjectId], ref: 'File', default: [] },
    resolution: { type: String, enum: MATERIAL_DEFECT_RESOLUTIONS, default: 'open' },
    resolutionNote: { type: String, default: '', trim: true, maxlength: 500 },
    reprintDeliveryId: { type: Schema.Types.ObjectId, ref: 'MaterialDelivery', default: null },
    resolvedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    resolvedAt: { type: Date, default: null },
  },
  { _id: true },
);

const schema = new Schema<IMaterialReceipt>(
  {
    projectId: { type: Schema.Types.ObjectId, ref: 'Project', required: true },
    deliveryId: { type: Schema.Types.ObjectId, ref: 'MaterialDelivery', required: true },
    physicalItemId: { type: Schema.Types.ObjectId, ref: 'PhysicalItem', default: null },
    clientOpId: { type: String, required: true, trim: true, maxlength: 160 },
    kind: { type: String, enum: ['receive', 'reversal'], default: 'receive' },
    deliveredQty: { type: Number, required: true },
    qualifiedQty: { type: Number, required: true },
    damagedQty: { type: Number, required: true },
    otherDefectQty: { type: Number, required: true },
    defectItems: { type: [defectSchema], default: [] },
    photoFileIds: { type: [Schema.Types.ObjectId], ref: 'File', default: [] },
    note: { type: String, default: '', trim: true, maxlength: 1000 },
    receivedAt: { type: Date, default: () => new Date() },
    receivedBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    stockSyncState: { type: String, enum: ['pending', 'synced'], default: 'pending' },
    reversalOfReceiptId: { type: Schema.Types.ObjectId, ref: 'MaterialReceipt', default: null },
    reversalReason: { type: String, default: '', trim: true, maxlength: 500 },
  },
  { timestamps: true },
);

schema.index({ projectId: 1, clientOpId: 1 }, { unique: true });
schema.index({ projectId: 1, deliveryId: 1, createdAt: -1 });
schema.index({ projectId: 1, stockSyncState: 1 });

export const MaterialReceipt: Model<IMaterialReceipt> =
  models.MaterialReceipt ?? model<IMaterialReceipt>('MaterialReceipt', schema);
