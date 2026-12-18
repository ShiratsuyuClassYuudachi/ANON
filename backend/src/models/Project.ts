import { Schema, model, models, type HydratedDocument, type Model, type Types } from 'mongoose';

export interface IRole {
  name: string;
  permissions: string[];
}

export interface ITicketType {
  name: string;
  priceCents: number;
  count: number;
}

export interface IStage {
  _id: Types.ObjectId;
  name: string;
  order: number;
  completedAt?: Date;
  note?: string;
}

export type ProjectStatus = 'draft' | 'preparing' | 'active' | 'settling' | 'completed' | 'archived' | 'cancelled';

export interface IQqGroup {
  /** QQ 群 group_openid */
  groupOpenId: string;
  /** 订阅的群消息类型（NotificationType 中 7 类群精选类型的子集；空数组 = 不接收任何群消息） */
  types: string[];
  /** 开启后，本群所有成员均可提交舞台报名节目。缺省关闭。 */
  allowStageSignup?: boolean;
}

export interface IProject {
  isTrial: boolean;
  allowDirectRegisterInvite: boolean;
  name: string;
  description: string;
  status: ProjectStatus;
  startDate?: Date;
  endDate?: Date;
  location: string;
  timezone: string;
  currentStage: string;
  stages: IStage[];
  createdBy: Types.ObjectId;
  roles: IRole[];
  ticketPriceCents: number;
  ticketCount: number;
  ticketTypes: ITicketType[];
  /** QQ 群通知绑定（可多群，逐群配置接收类型） */
  qqGroups: IQqGroup[];
}

export type ProjectDoc = HydratedDocument<IProject>;

export const DEFAULT_STAGE_NAMES = [
  '立项', '策划', '宣发与招募', '制作与采购',
  '行前准备', '现场执行', '财务结算', '复盘归档',
] as const;

export function defaultStages(): IStage[] {
  return DEFAULT_STAGE_NAMES.map((name, i) => ({ name, order: i } as unknown as IStage));
}

const stageSchema = new Schema<IStage>({
  name: { type: String, required: true },
  order: { type: Number, required: true },
  completedAt: Date,
  note: { type: String, default: '' },
});

const schema = new Schema<IProject>(
  {
    isTrial: { type: Boolean, default: false, required: true },
    allowDirectRegisterInvite: { type: Boolean, default: false, required: true },
    name: { type: String, required: true },
    description: { type: String, default: '' },
    status: { type: String, enum: ['draft', 'preparing', 'active', 'settling', 'completed', 'archived', 'cancelled'], default: 'preparing' },
    startDate: Date,
    endDate: Date,
    location: { type: String, default: '' },
    timezone: { type: String, default: 'Asia/Shanghai' },
    currentStage: { type: String, default: '' },
    stages: { type: [stageSchema], default: [] },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    roles: [{ name: String, permissions: [String], _id: false }],
    ticketPriceCents: { type: Number, default: 0 },
    ticketCount: { type: Number, default: 0 },
    ticketTypes: { type: [{ name: String, priceCents: Number, count: Number, _id: false }], default: [] },
    qqGroups: {
      type: [{
        _id: false,
        groupOpenId: { type: String, required: true },
        types: { type: [String], default: [] },
        allowStageSignup: { type: Boolean, default: false },
      }],
      default: [],
    },
  },
  { timestamps: true },
);

// vitest 在同一 fork 中跨测试文件复用外部化的 mongoose 实例，模型需幂等注册
export const Project: Model<IProject> = models.Project ?? model<IProject>('Project', schema);
