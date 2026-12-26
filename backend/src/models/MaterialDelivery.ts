import { Schema, model, models, type HydratedDocument, type Model, type Types } from 'mongoose';

export type MaterialDeliveryKind = 'print_production' | 'digital_release';
export const MATERIAL_DELIVERY_KINDS: MaterialDeliveryKind[] = ['print_production', 'digital_release'];

export type MaterialDeliveryStatus =
  | 'ordered'
  | 'in_production'
  | 'partially_received'
  | 'completed'
  | 'cancelled';

export const MATERIAL_DELIVERY_STATUSES: MaterialDeliveryStatus[] = [
  'ordered',
  'in_production',
  'partially_received',
  'completed',
  'cancelled',
];

export interface IMaterialDeliveryRevision {
  fromVersion: number;
  toVersion: number;
  fromVersionId: Types.ObjectId;
  toVersionId: Types.ObjectId;
  fromFileId: Types.ObjectId | null;
  toFileId: Types.ObjectId | null;
  reason: string;
  changedBy: Types.ObjectId;
  changedAt: Date;
}

export interface IMaterialDelivery {
  projectId: Types.ObjectId;
  kind: MaterialDeliveryKind;
  resourceId: Types.ObjectId;
  resourceVersionId: Types.ObjectId;
  lockedVersion: number;
  lockedFileId: Types.ObjectId | null;
  physicalItemId: Types.ObjectId | null;
  vendorName: string;
  channel: string;
  releaseAt: Date | null;
  specNote: string;
  orderedQty: number;
  receivedQty: number;
  unit: string;
  promisedAt: Date | null;
  responsibleId: Types.ObjectId | null;
  responsibleExternalMemberId: Types.ObjectId | null;
  status: MaterialDeliveryStatus;
  depositTransactionId: Types.ObjectId | null;
  note: string;
  revisionHistory: IMaterialDeliveryRevision[];
  parentDeliveryId: Types.ObjectId | null;
  createdBy: Types.ObjectId;
  createdAt?: Date;
  updatedAt?: Date;
}

export type MaterialDeliveryDoc = HydratedDocument<IMaterialDelivery>;

const revisionSchema = new Schema<IMaterialDeliveryRevision>(
  {
    fromVersion: { type: Number, required: true },
    toVersion: { type: Number, required: true },
    fromVersionId: { type: Schema.Types.ObjectId, ref: 'ResourceVersion', required: true },
    toVersionId: { type: Schema.Types.ObjectId, ref: 'ResourceVersion', required: true },
    fromFileId: { type: Schema.Types.ObjectId, ref: 'File', default: null },
    toFileId: { type: Schema.Types.ObjectId, ref: 'File', default: null },
    reason: { type: String, default: '' },
    changedBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    changedAt: { type: Date, default: () => new Date() },
  },
  { _id: false },
);

const schema = new Schema<IMaterialDelivery>(
  {
    projectId: { type: Schema.Types.ObjectId, ref: 'Project', required: true },
    kind: { type: String, enum: MATERIAL_DELIVERY_KINDS, required: true, default: 'print_production' },
    resourceId: { type: Schema.Types.ObjectId, ref: 'Resource', required: true },
    resourceVersionId: { type: Schema.Types.ObjectId, ref: 'ResourceVersion', required: true },
    lockedVersion: { type: Number, required: true, min: 1 },
    lockedFileId: { type: Schema.Types.ObjectId, ref: 'File', default: null },
    physicalItemId: { type: Schema.Types.ObjectId, ref: 'PhysicalItem', default: null },
    vendorName: { type: String, default: '', trim: true, maxlength: 120 },
    channel: { type: String, default: '', trim: true, maxlength: 120 },
    releaseAt: { type: Date, default: null },
    specNote: { type: String, default: '', trim: true, maxlength: 500 },
    orderedQty: { type: Number, default: 0, min: 0 },
    receivedQty: { type: Number, default: 0, min: 0 },
    unit: { type: String, default: '份', trim: true, maxlength: 20 },
    promisedAt: { type: Date, default: null },
    responsibleId: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    responsibleExternalMemberId: { type: Schema.Types.ObjectId, ref: 'ExternalMember', default: null },
    status: { type: String, enum: MATERIAL_DELIVERY_STATUSES, default: 'ordered' },
    depositTransactionId: { type: Schema.Types.ObjectId, ref: 'Transaction', default: null },
    note: { type: String, default: '', trim: true, maxlength: 1000 },
    revisionHistory: { type: [revisionSchema], default: [] },
    parentDeliveryId: { type: Schema.Types.ObjectId, ref: 'MaterialDelivery', default: null },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  },
  { timestamps: true },
);

schema.index({ projectId: 1, resourceId: 1 });
schema.index({ projectId: 1, physicalItemId: 1 });
schema.index({ projectId: 1, status: 1 });
schema.index({ projectId: 1, createdAt: -1 });

export const MaterialDelivery: Model<IMaterialDelivery> =
  models.MaterialDelivery ?? model<IMaterialDelivery>('MaterialDelivery', schema);
