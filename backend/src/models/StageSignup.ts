import { Schema, model, models, type HydratedDocument, type Model, type Types } from 'mongoose';
import type { IStageParticipant } from './StageRundown';

export interface IStageSignupAssignments {
  managerUserIds: Types.ObjectId[];
  reviewerUserIds: Types.ObjectId[];
  deciderUserIds: Types.ObjectId[];
}

export interface IStageSignupPrimaryContact {
  name: string;
  contact: string;
}

export interface IStageSignupConstraints {
  unavailableSlots: string[];
  minChangeoverMin: number | null;
  propsNote: string;
  venueNote: string;
}

export type StageSignupCompleteness = 'draft_incomplete' | 'complete' | 'need_fix';
export type StageSignupSource = 'manual' | 'table_import' | 'public_form' | 'qq';
export type StageAuditionMode = 'upload' | 'external_link' | 'both';

export interface IStageFormFieldVisibility {
  showUnavailableSlots: boolean;
  showMinChangeover: boolean;
  showPropsNote: boolean;
  showVenueNote: boolean;
  showNote: boolean;
}

export interface IStageFormConfig {
  enabled: boolean;
  version: number;
  submitDeadlineAt: Date | null;
  allowedProgramTypes: string[];
  fieldVisibility: IStageFormFieldVisibility;
  auditionMode: StageAuditionMode;
  privacyNotice: string;
  retentionDays: number;
  maxBatchStorageMb: number;
}

export const DEFAULT_PROGRAM_TYPES = ['宅舞', '翻唱', '乐队', '舞台剧', '走秀', '其他'];
export const DEFAULT_PRIVACY_NOTICE =
  '你提交的节目信息、联系方式与试演视频仅用于本次活动舞台报名审核与对接联系，不对外公开，审核结束后按活动安排清理。';

export function defaultFormConfig(): IStageFormConfig {
  return {
    enabled: false,
    version: 1,
    submitDeadlineAt: null,
    allowedProgramTypes: [...DEFAULT_PROGRAM_TYPES],
    fieldVisibility: {
      showUnavailableSlots: true,
      showMinChangeover: true,
      showPropsNote: true,
      showVenueNote: true,
      showNote: true,
    },
    auditionMode: 'both',
    privacyNotice: DEFAULT_PRIVACY_NOTICE,
    retentionDays: 30,
    maxBatchStorageMb: 2048,
  };
}

export interface IStageSignupReview {
  userId: Types.ObjectId;
  decision: 'approve' | 'reject';
  comment: string;
  auditionVersion: number;
  archived: boolean;
  updatedAt: Date;
}

export type StageDecisionAction =
  | 'approve'
  | 'waitlist'
  | 'reject'
  | 'revoke_approve'
  | 'withdraw'
  | 'reset_pending';

export interface IStageDecisionLog {
  action: StageDecisionAction;
  fromStatus: string;
  toStatus: string;
  reason: string;
  operatorUserId: Types.ObjectId;
  at: Date;
}

export interface IStageProductionSpec {
  cueStart: string;
  fadeOut: string;
  micCount: number | null;
  entryDirection: string;
  changeoverNote: string;
}

export interface IStageSignupItem {
  _id: Types.ObjectId;
  code: string;
  rev: number;
  name: string;
  programType: string;
  durationMin: number;
  participants: IStageParticipant[];
  primaryContact: IStageSignupPrimaryContact;
  auditionUrl: string;
  constraints: IStageSignupConstraints;
  completeness: StageSignupCompleteness;
  isWaitlist: boolean;
  waitlistOrder: number | null;
  withdrawnAt: Date | null;
  withdrawnReason: string;
  reopenUntil: Date | null;
  currentAuditionVersion: number;
  needsReapproval: boolean;
  source: StageSignupSource;
  createdByUserId: Types.ObjectId | null;
  formVersion: number;
  note: string;
  status: 'pending' | 'approved' | 'rejected';
  reviews: IStageSignupReview[];
  decisionLogs: IStageDecisionLog[];
  productionSpec: IStageProductionSpec;
  authorizedQqOpenIds: string[];
}

export interface IStageSignup {
  projectId: Types.ObjectId;
  name: string;
  startAt: Date;
  endAt: Date;
  note: string;
  rev: number;
  codePrefix: string;
  nextItemSeq: number;
  assignments: IStageSignupAssignments;
  formConfig: IStageFormConfig;
  items: Types.DocumentArray<IStageSignupItem>;
  createdBy: Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

export type StageSignupDoc = HydratedDocument<IStageSignup>;

const schema = new Schema<IStageSignup>(
  {
    projectId: { type: Schema.Types.ObjectId, ref: 'Project', required: true },
    name: { type: String, required: true },
    startAt: { type: Date, required: true },
    endAt: { type: Date, required: true },
    note: { type: String, default: '' },
    rev: { type: Number, default: 1 },
    codePrefix: { type: String, default: 'S' },
    nextItemSeq: { type: Number, default: 1 },
    assignments: {
      _id: false,
      type: {
        managerUserIds: { type: [Schema.Types.ObjectId], ref: 'User', default: [] },
        reviewerUserIds: { type: [Schema.Types.ObjectId], ref: 'User', default: [] },
        deciderUserIds: { type: [Schema.Types.ObjectId], ref: 'User', default: [] },
      },
      default: () => ({ managerUserIds: [], reviewerUserIds: [], deciderUserIds: [] }),
    },
    formConfig: {
      _id: false,
      type: {
        enabled: { type: Boolean, default: false },
        version: { type: Number, default: 1 },
        submitDeadlineAt: { type: Date, default: null },
        allowedProgramTypes: { type: [String], default: () => [...DEFAULT_PROGRAM_TYPES] },
        fieldVisibility: {
          _id: false,
          type: {
            showUnavailableSlots: { type: Boolean, default: true },
            showMinChangeover: { type: Boolean, default: true },
            showPropsNote: { type: Boolean, default: true },
            showVenueNote: { type: Boolean, default: true },
            showNote: { type: Boolean, default: true },
          },
          default: () => ({
            showUnavailableSlots: true,
            showMinChangeover: true,
            showPropsNote: true,
            showVenueNote: true,
            showNote: true,
          }),
        },
        auditionMode: { type: String, enum: ['upload', 'external_link', 'both'], default: 'both' },
        privacyNotice: { type: String, default: DEFAULT_PRIVACY_NOTICE },
        retentionDays: { type: Number, default: 30 },
        maxBatchStorageMb: { type: Number, default: 2048 },
      },
      default: () => defaultFormConfig(),
    },
    items: {
      type: [
        {
          code: { type: String, default: '' },
          rev: { type: Number, default: 1 },
          name: { type: String, required: true },
          programType: { type: String, default: '' },
          durationMin: { type: Number, required: true },
          participants: {
            type: [
              {
                _id: false,
                cn: { type: String, required: true },
                contact: { type: String, default: '' },
              },
            ],
            default: [],
          },
          primaryContact: {
            _id: false,
            type: {
              name: { type: String, default: '' },
              contact: { type: String, default: '' },
            },
            default: () => ({ name: '', contact: '' }),
          },
          auditionUrl: { type: String, default: '' },
          constraints: {
            _id: false,
            type: {
              unavailableSlots: { type: [String], default: [] },
              minChangeoverMin: { type: Number, default: null },
              propsNote: { type: String, default: '' },
              venueNote: { type: String, default: '' },
            },
            default: () => ({ unavailableSlots: [], minChangeoverMin: null, propsNote: '', venueNote: '' }),
          },
          completeness: {
            type: String,
            enum: ['draft_incomplete', 'complete', 'need_fix'],
            default: 'draft_incomplete',
          },
          isWaitlist: { type: Boolean, default: false },
          waitlistOrder: { type: Number, default: null },
          withdrawnAt: { type: Date, default: null },
          withdrawnReason: { type: String, default: '' },
          reopenUntil: { type: Date, default: null },
          currentAuditionVersion: { type: Number, default: 0 },
          needsReapproval: { type: Boolean, default: false },
          source: {
            type: String,
            enum: ['manual', 'table_import', 'public_form', 'qq'],
            default: 'manual',
          },
          createdByUserId: { type: Schema.Types.ObjectId, ref: 'User', default: null },
          formVersion: { type: Number, default: 0 },
          note: { type: String, default: '' },
          status: { type: String, enum: ['pending', 'approved', 'rejected'], default: 'pending' },
          reviews: {
            type: [
              {
                _id: false,
                userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
                decision: { type: String, enum: ['approve', 'reject'], required: true },
                comment: { type: String, default: '' },
                auditionVersion: { type: Number, default: 0 },
                archived: { type: Boolean, default: false },
                updatedAt: { type: Date, default: Date.now },
              },
            ],
            default: [],
          },
          decisionLogs: {
            type: [
              {
                _id: false,
                action: {
                  type: String,
                  enum: ['approve', 'waitlist', 'reject', 'revoke_approve', 'withdraw', 'reset_pending'],
                  required: true,
                },
                fromStatus: { type: String, default: '' },
                toStatus: { type: String, default: '' },
                reason: { type: String, default: '' },
                operatorUserId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
                at: { type: Date, default: Date.now },
              },
            ],
            default: [],
          },
          productionSpec: {
            _id: false,
            type: {
              cueStart: { type: String, default: '' },
              fadeOut: { type: String, default: '' },
              micCount: { type: Number, default: null },
              entryDirection: { type: String, default: '' },
              changeoverNote: { type: String, default: '' },
            },
            default: () => ({
              cueStart: '',
              fadeOut: '',
              micCount: null,
              entryDirection: '',
              changeoverNote: '',
            }),
          },
          authorizedQqOpenIds: { type: [String], default: [] },
        },
      ],
      default: [],
    },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  },
  { timestamps: true },
);
schema.index({ projectId: 1, startAt: 1 });

// vitest 在同一 fork 中跨测试文件复用外部化的 mongoose 实例，模型需幂等注册
export const StageSignup: Model<IStageSignup> = models.StageSignup ?? model<IStageSignup>('StageSignup', schema);
