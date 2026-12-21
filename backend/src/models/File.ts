import { Schema, model, models, type HydratedDocument, type Model, type Types } from 'mongoose';

export type FilePurpose = 'general' | 'finance_attachment' | 'material' | 'stage_audition' | 'stage_deliverable' | 'finance_transfer';
export type FileSourceType = 'member' | 'public_form' | 'public_receipt' | 'public_deliverable' | 'qq';

export interface IFile {
  purpose?: FilePurpose;
  ownerEntityId?: Types.ObjectId | null;
  pendingDeleteAt?: Date | null;
  /** 为空表示个人文件（如 QQ 单聊聊天记录导出）：仅上传者本人/超管可下载 */
  projectId?: Types.ObjectId;
  filename: string;
  path: string;
  mime: string;
  size: number;
  uploadedBy?: Types.ObjectId | null;
  sourceType?: FileSourceType;
  uploaderLabel?: string;
  sha256?: string;
  expiresAt?: Date | null;
  createdAt?: Date;
  updatedAt?: Date;
}

export type FileDoc = HydratedDocument<IFile>;

const schema = new Schema<IFile>(
  {
    projectId: { type: Schema.Types.ObjectId, ref: 'Project' },
    purpose: {
      type: String,
      enum: ['general', 'finance_attachment', 'material', 'stage_audition', 'stage_deliverable', 'finance_transfer'],
      default: 'general',
    },
    ownerEntityId: { type: Schema.Types.ObjectId, default: null },
    pendingDeleteAt: { type: Date, default: null },
    filename: { type: String, required: true },
    path: { type: String, required: true },
    mime: { type: String, default: 'application/octet-stream' },
    size: { type: Number, required: true },
    uploadedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    sourceType: {
      type: String,
      enum: ['member', 'public_form', 'public_receipt', 'public_deliverable', 'qq'],
      default: 'member',
    },
    uploaderLabel: { type: String, default: '' },
    sha256: { type: String, default: '' },
    expiresAt: { type: Date, default: null },
  },
  { timestamps: true },
);

schema.index({ projectId: 1, purpose: 1, ownerEntityId: 1 });
schema.index({ pendingDeleteAt: 1 });

// vitest 在同一 fork 中跨测试文件复用外部化的 mongoose 实例，模型需幂等注册
export const File: Model<IFile> = models.File ?? model<IFile>('File', schema);
