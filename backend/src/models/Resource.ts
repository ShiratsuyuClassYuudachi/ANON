import { Schema, model, models, type HydratedDocument, type Model, type Types } from 'mongoose';
import { visibilitySchema, type IVisibility } from './ResourceType';

export interface IResource {
  projectId: Types.ObjectId;
  typeId: Types.ObjectId;
  name: string;
  description: string;
  visibility: IVisibility;
  /** 系列稿规格组（如「主视觉宣传图」） */
  specGroup?: string;
  /** 系列稿规格标签（如「小红书 3:4」「B站封面」） */
  specTag?: string;
  /** 外部来源键（如本地相对路径或 Figma 节点 ID），辅助改名换版精准定位 */
  externalSourceKey?: string;
}

export type ResourceDoc = HydratedDocument<IResource>;

const schema = new Schema<IResource>(
  {
    projectId: { type: Schema.Types.ObjectId, ref: 'Project', required: true },
    typeId: { type: Schema.Types.ObjectId, ref: 'ResourceType', required: true },
    name: { type: String, required: true },
    description: { type: String, default: '' },
    visibility: { type: visibilitySchema, default: () => ({ userIds: [], roleNames: [] }) },
    specGroup: { type: String, default: '' },
    specTag: { type: String, default: '' },
    externalSourceKey: { type: String, default: '' },
  },
  { timestamps: true },
);
schema.index({ projectId: 1, typeId: 1 });
schema.index({ projectId: 1, externalSourceKey: 1 });

// vitest 在同一 fork 中跨测试文件复用外部化的 mongoose 实例，模型需幂等注册
export const Resource: Model<IResource> =
  models.Resource ?? model<IResource>('Resource', schema);
