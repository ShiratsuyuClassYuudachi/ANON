import type { AllocationMode, SplitAmounts } from './financeKernel';
import type { RuleState } from './financeRuleLogic';
import type { ExternalMember, IntakeBatchItem, IntakeBatchStatus, IntakeSourceMessage, MaterialDefectCategory, MaterialDefectResolution, MaterialDeliveryKind, MaterialDeliveryStatus, PersonRef, IncidentCategory, PhysicalItemStatus, ProjectStatus, TicketType, Visibility } from '../types';

// 演示站内存库：全部字段可 JSON 序列化（日期一律 ISO-8601 字符串），
// 整体持久化到 sessionStorage（key anon-demo-db），按标签页隔离。

export interface DbUser {
  canIssueDirectRegisterInvite?: boolean;
  personalInviteAccount?: boolean;
  id: string;
  email: string;
  name: string;
  isSuperAdmin: boolean;
  contacts: { platform: string; value: string }[];
  onboardedAt: string | null;
}

export interface DbStage {
  id: string;
  name: string;
  order: number;
  completedAt: string | null;
  note: string;
}

export interface DbRole {
  name: string;
  permissions: string[];
}

export interface DbProject {
  allowDirectRegisterInvite?: boolean;
  id: string;
  name: string;
  description: string;
  status: ProjectStatus;
  startDate: string | null;
  endDate: string | null;
  location: string;
  timezone: string;
  stages: DbStage[];
  roles: DbRole[];
  createdBy: string;
  ticketTypes: TicketType[];
  ticketPriceCents: number;
  ticketCount: number;
}

export interface DbMembership {
  duty?: string;
  defaultPoolParticipant?: boolean;
  dutyMergedFromIds?: string[];
  projectId: string;
  userId: string;
  roleName: string;
}

export interface DbTodoUpdate {
  note: string;
  createdBy: string;
  createdAt: string;
  attachments: string[];
}

export interface DbTodo {
  id: string;
  projectId: string;
  title: string;
  category: string;
  assigneeIds: string[];
  externalAssigneeIds?: string[];
  nodeAt: string | null;
  dueAt: string | null;
  remindAt: string | null;
  status: 'open' | 'done';
  note: string;
  createdBy: string;
  createdAt: string;
  completedAt: string | null;
  completedBy: string | null;
  completionNote: string | null;
  attachments: string[];
  updates: DbTodoUpdate[];
}

export interface DbTransaction {
  id: string;
  projectId: string;
  type: 'income' | 'expense';
  amountCents: number;
  note: string;
  version?: number;
  attachmentDeferred?: boolean;
  payerUserId: string;
  payerExternalMemberId?: string;
  allocation?: { mode: AllocationMode; entries: ({ person: PersonRef } & SplitAmounts)[] };
  splitAmong: string[];
  createdBy: string;
  createdAt: string;
  attachments: string[];
}

export interface DbTransactionAudit {
  id: string;
  projectId: string;
  transactionId: string;
  action: 'amend' | 'attach' | 'detach';
  fromVersion: number;
  toVersion: number;
  changes: { field: string; before: string; after: string }[];
  reason: string;
  operatorUserId: string;
  createdAt: string;
}

export interface DbFinanceSnapshot {
  id: string;
  projectId: string;
  version: number;
  title: string;
  note: string;
  ruleRevision: number;
  ticketSummary: {
    ticketPriceCents: number;
    ticketCount: number;
    ticketTypes: TicketType[];
    ticketIncomeCents: number;
  };
  transactionRefs: {
    txId: string;
    version: number;
    type: 'income' | 'expense';
    amountCents: number;
    note: string;
    payerKey: string;
    createdAt: string;
    allocation?: { mode: AllocationMode; entries: { key: string; weightUnits?: number; amountCents?: number }[] } | null;
  }[];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  summary: any;
  warnings: {
    fundingGapCents: number;
    unallocatedCents: number;
    inactiveActiveCount: number;
    lossFallbackTriggered: boolean;
  };
  createdBy: string;
  createdAt: string;
}

export interface DbFinanceTransfer {
  id: string;
  projectId: string;
  clientOpId: string;
  snapshotVersion: number | null;
  fromParty: { kind: 'user' | 'external' | 'pool'; id?: string | null };
  toParty: { kind: 'user' | 'external' | 'pool'; id?: string | null };
  amountCents: number;
  transferredAt: string;
  note: string;
  attachmentFileIds: string[];
  status: 'paid_pending_confirm' | 'confirmed' | 'disputed' | 'reversed';
  confirmedBy?: string | null;
  confirmedAt?: string | null;
  confirmMode?: 'self' | 'proxy' | null;
  confirmSourceNote?: string;
  disputeReason?: string;
  disputedBy?: string | null;
  disputedAt?: string | null;
  reversalReason?: string;
  reversedBy?: string | null;
  reversedAt?: string | null;
  createdBy: string;
  createdAt: string;
}

export interface DbResourceType {
  id: string;
  projectId: string;
  name: string;
  parentId?: string | null;
  visibility: Visibility;
  createdAt: string;
}

export interface DbResource {
  id: string;
  projectId: string;
  typeId: string;
  name: string;
  description: string;
  specGroup?: string;
  specTag?: string;
  externalSourceKey?: string;
  visibility: Visibility;
  createdAt: string;
}

export interface DbResourceVersion {
  id: string;
  resourceId: string;
  version: number;
  note: string;
  fileId: string;
  hasPreview: boolean;
  sha256?: string;
  width?: number | null;
  height?: number | null;
  source?: 'web' | 'web_batch' | 'qq' | 'api_key';
  createdBy: string;
  createdAt: string;
}

/** asset = public/ 下的静态资产路径；dataUrl = 会话内上传转存的 base64 */
export interface DbFile {
  purpose?: 'finance_attachment';
  projectId?: string;
  ownerEntityId?: string;
  filename: string;
  mime: string;
  size: number;
  asset?: string;
  dataUrl?: string;
}

export interface DbAccount {
  id: string;
  projectId: string;
  platform: string;
  account: string;
  mode: 'full' | 'otp' | 'contact';
  cipherKeySource: 'user' | 'server' | null;
  /** user 模式存浏览器密文（ANONv2 格式）；server 模式 mock 直接存明文模拟服务端加解密 */
  passwordCipher: string | null;
  plainPassword: string | null;
  note: string;
  addedBy: string;
  visibility: Visibility;
  createdAt: string;
}

export interface DbWorkAssignee {
  userId: string;
  confirmedAt: string | null;
  confirmedBy: string | null;
  checkedInAt: string | null;
  completedAt: string | null;
}

export interface DbWorkModule {
  id: string;
  projectId: string;
  name: string;
  description: string;
  location: string;
  startAt: string | null;
  endAt: string | null;
  requiredCount: number;
  assignees: DbWorkAssignee[];
  externalAssignees?: (Omit<DbWorkAssignee, 'userId'> & { externalMemberId: string })[];
  createdBy: string;
  createdAt: string;
}

export interface DbPhysicalCategory {
  id: string;
  projectId: string;
  name: string;
  order: number;
  createdAt: string;
}

export interface DbPhysicalItem {
  id: string;
  projectId: string;
  categoryId: string;
  name: string;
  spec: string;
  unit: string;
  plannedQty: number;
  onHandQty: number;
  usedQty: number;
  lostQty: number;
  status: PhysicalItemStatus;
  responsibleId: string | null;
  responsibleExternalMemberId?: string | null;
  location: string;
  tags: string[];
  note: string;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface DbMaterialDelivery {
  id: string;
  projectId: string;
  kind: MaterialDeliveryKind;
  resourceId: string;
  resourceVersionId: string;
  lockedVersion: number;
  lockedFileId: string | null;
  physicalItemId: string | null;
  vendorName: string;
  channel: string;
  releaseAt: string | null;
  specNote: string;
  orderedQty: number;
  receivedQty: number;
  unit: string;
  promisedAt: string | null;
  responsibleId: string | null;
  responsibleExternalMemberId?: string | null;
  status: MaterialDeliveryStatus;
  depositTransactionId: string | null;
  note: string;
  revisionHistory: {
    fromVersion: number;
    toVersion: number;
    reason: string;
    changedBy: string;
    changedAt: string;
  }[];
  parentDeliveryId: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface DbMaterialReceiptDefect {
  id: string;
  category: MaterialDefectCategory;
  qty: number;
  returnedQty: number;
  reason: string;
  photoFileIds: string[];
  resolution: MaterialDefectResolution;
  resolutionNote: string;
  reprintDeliveryId: string | null;
  resolvedBy: string | null;
  resolvedAt: string | null;
}

export interface DbMaterialReceipt {
  id: string;
  projectId: string;
  deliveryId: string;
  physicalItemId: string | null;
  clientOpId: string;
  kind: 'receive' | 'reversal';
  deliveredQty: number;
  qualifiedQty: number;
  damagedQty: number;
  otherDefectQty: number;
  defectItems: DbMaterialReceiptDefect[];
  photoFileIds: string[];
  note: string;
  receivedAt: string;
  receivedBy: string;
  stockSyncState: 'pending' | 'synced';
  reversalOfReceiptId: string | null;
  reversalReason: string;
  createdAt: string;
}

export interface DbPhysicalLog {
  id: string;
  projectId: string;
  itemId: string;
  type: string;
  qty: number;
  status: PhysicalItemStatus | null;
  note: string;
  operatorId: string;
  createdAt: string;
}

export interface DbAnnouncement {
  id: string;
  projectId: string;
  title: string;
  content: string;
  type: 'normal' | 'important' | 'emergency';
  isPinned: boolean;
  requireConfirmation: boolean;
  visibility: Visibility;
  publishedBy: string;
  publishedAt: string;
  expiresAt: string | null;
  /** 已确认用户 id 列表（demo 不暴露确认名单端点，只维护 confirmedByMe） */
  confirmedBy: string[];
}

export interface DbRisk {
  id: string;
  projectId: string;
  ruleCode: string;
  level: 'info' | 'warning' | 'critical';
  sourceType: string;
  sourceId: string | null;
  title: string;
  description: string;
  status: 'active' | 'ignored' | 'resolved';
  firstDetectedAt: string;
  lastDetectedAt: string;
  resolvedAt: string | null;
  ignoredBy: string | null;
  ignoredUntil: string | null;
  ignoreReason: string | null;
}

export interface DbActivity {
  id: string;
  projectId: string;
  actorId: string;
  type: string;
  message: string;
  sourceType: string;
  sourceId: string | null;
  permissionGate: string | null;
  createdAt: string;
}

export interface DbMilestone {
  id: string;
  projectId: string;
  title: string;
  date: string;
  description: string;
  stageId: string | null;
  completedAt: string | null;
  createdBy: string;
}

export interface DbIncident {
  id: string;
  projectId: string;
  moduleId: string | null;
  category: IncidentCategory;
  note: string;
  reporterId: string;
  status: 'open' | 'resolved';
  createdAt: string;
}

export interface DbDashboardPreference {
  userId: string;
  projectId: string;
  defaultView: 'personal' | 'project';
  collapsedCards: string[];
  hiddenCards: string[];
  scheduleRange: 7 | 30;
  cardOrder: string[];
}

export interface DbStageOriginSnapshot {
  name: string;
  durationMin: number;
  participantCns: string[];
  programType: string;
  syncedAt: string;
  sourceItemRev: number;
}

export interface DbStageAcceptedOverrides {
  name?: string;
  durationMin?: number;
  participantCns?: string[];
}

export interface DbStageRundownItemOrigin {
  signupId: string;
  signupItemId: string;
  signupCode: string;
  lastSyncedSource: DbStageOriginSnapshot;
  acceptedLocalOverrides?: DbStageAcceptedOverrides;
}

export interface DbStageRundownItem {
  id: string;
  name: string;
  durationMin: number;
  changeoverMin?: number;
  cueNote?: string;
  participants: { cn: string; contact: string }[];
  attachmentIds: string[];
  note: string;
  origin?: DbStageRundownItemOrigin | null;
}

export interface DbStageActual {
  itemId: string;
  startedAt: string;
  endedAt: string | null;
}

export interface DbStageExecution {
  status: 'idle' | 'running' | 'finished';
  currentItemId: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  shiftMin: number;
  actuals: DbStageActual[];
}

export interface DbStageRundown {
  id: string;
  projectId: string;
  name: string;
  startAt: string;
  note: string;
  rev?: number;
  latestReleaseId?: string | null;
  latestReleaseVersion?: number;
  postAssignments?: { consoleUserIds: string[]; stagehandUserIds: string[] };
  items: DbStageRundownItem[];
  execution: DbStageExecution;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface DbStageSyncProposal {
  id: string;
  projectId: string;
  signupId: string;
  signupName: string;
  targetRundownId: string | null;
  suggestedRundownName: string;
  itemIds: string[];
  note: string;
  status: 'pending' | 'applied' | 'dismissed';
  createdBy: string;
  resolvedBy: string | null;
  resolvedAt: string | null;
  appliedRundownId: string | null;
  createdAt: string;
}

export interface DbStageSyncReceipt {
  projectId: string;
  signupId: string;
  rundownId: string;
  clientOpId: string;
  resultSummary: {
    createdCount: number;
    updatedCount: number;
    removedCount: number;
    unlinkedCount: number;
    skippedCount: number;
    rundownRev: number;
  };
}

/** 现场大屏公开分享：每 Rundown 一份，token 即免登录大屏链接标识 */
export interface DbScreenShare {
  id: string;
  projectId: string;
  rundownId: string;
  token: string;
  enabled: boolean;
}

export interface DbStageSignupReview {
  userId: string;
  decision: 'approve' | 'reject';
  comment: string;
  auditionVersion?: number;
  archived?: boolean;
  updatedAt: string;
}

export interface DbStageDecisionLog {
  action: 'approve' | 'waitlist' | 'reject' | 'revoke_approve' | 'withdraw' | 'reset_pending';
  fromStatus: string;
  toStatus: string;
  reason: string;
  operatorUserId: string;
  at: string;
}

export interface DbStageSignupItem {
  id: string;
  code?: string;
  rev?: number;
  name: string;
  programType?: string;
  durationMin: number;
  participants: { cn: string; contact: string }[];
  primaryContact?: { name: string; contact: string };
  auditionUrl?: string;
  constraints?: {
    unavailableSlots: string[];
    minChangeoverMin: number | null;
    propsNote: string;
    venueNote: string;
  };
  completeness?: 'draft_incomplete' | 'complete' | 'need_fix';
  isWaitlist?: boolean;
  waitlistOrder?: number | null;
  withdrawnAt?: string | null;
  withdrawnReason?: string;
  reopenUntil?: string | null;
  currentAuditionVersion?: number;
  needsReapproval?: boolean;
  productionSpec?: {
    cueStart: string;
    fadeOut: string;
    micCount: number | null;
    entryDirection: string;
    changeoverNote: string;
  };
  authorizedQqOpenIds?: string[];
  source?: 'manual' | 'table_import' | 'public_form' | 'qq';
  note: string;
  status: 'pending' | 'approved' | 'rejected';
  reviews: DbStageSignupReview[];
  decisionLogs?: DbStageDecisionLog[];
}

export interface DbStageSignup {
  id: string;
  projectId: string;
  name: string;
  startAt: string;
  endAt: string;
  note: string;
  rev?: number;
  codePrefix?: string;
  nextItemSeq?: number;
  assignments?: {
    managerUserIds: string[];
    reviewerUserIds: string[];
    deciderUserIds: string[];
  };
  formConfig?: {
    enabled: boolean;
    version: number;
    submitDeadlineAt: string | null;
    allowedProgramTypes: string[];
    fieldVisibility: {
      showUnavailableSlots: boolean;
      showMinChangeover: boolean;
      showPropsNote: boolean;
      showVenueNote: boolean;
      showNote: boolean;
    };
    auditionMode: 'upload' | 'external_link' | 'both';
    privacyNotice: string;
    retentionDays: number;
    maxBatchStorageMb: number;
  };
  items: DbStageSignupItem[];
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface DbInviteCode {
  id: string;
  code: string;
  used: boolean;
  usedAt: string | null;
  createdAt: string;
}

export interface DbProjectInvite {
  acceptedBy?: string;
  rolePermissionsSnapshot?: string[];
  token: string;
  projectId: string;
  roleName: string;
  targetUserId: string | null;
  expiresAt: string;
}

export interface DbLostFoundItem {
  id: string;
  projectId: string;
  name: string;
  note: string;
  /** demo 不持久化照片，恒为 false */
  hasPhoto: boolean;
  foundAt: string;
  foundLocation: string;
  status: 'pending' | 'claimed';
  claimedAt: string | null;
  claimNote: string;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface DbLostFoundShare {
  projectId: string;
  token: string;
  enabled: boolean;
}

export interface DbExternalMember extends ExternalMember {
  projectId: string;
  roleName?: string;
  profileVersion?: number;
  generation?: number;
  personalInvite?: {
    tokenHash: string; expiresAt: string; issuedAt: string; generation: number;
    allowDirectRegister: boolean; permissions: string[]; issuedBy: string;
  };
}

export interface DbStageDeliverableVersion {
  version: number;
  fileId: string;
  filename: string;
  mime: string;
  size: number;
  sha256: string;
  durationSec: number | null;
  source: 'member' | 'qq' | 'public_deliverable';
  submittedByUserId: string | null;
  submittedByLabel: string;
  submittedAt: string;
  checkStatus: 'pending' | 'passed' | 'failed';
  checkNote: string;
  checkedBy: string | null;
  checkedAt: string | null;
}

export interface DbStageDeliverable {
  id: string;
  projectId: string;
  signupId: string;
  signupItemId: string;
  kind: 'audio_track' | 'bg_video' | 'lighting_cue' | 'stage_plot' | 'other';
  title: string;
  required: boolean;
  assigneeUserId: string | null;
  dueAt: string | null;
  specNote: string;
  status: 'pending' | 'uploaded_pending_check' | 'check_failed' | 'checked_ok' | 'adopted' | 'waived' | 'closed';
  adoptedVersion: number | null;
  adoptedBy: string | null;
  adoptedAt: string | null;
  waivedReason: string;
  waivedBy: string | null;
  waivedAt: string | null;
  versions: DbStageDeliverableVersion[];
  rev: number;
}

export interface DbStageDeliverableToken {
  token: string;
  projectId: string;
  signupId: string;
  itemId: string;
  deliverableId: string;
  maxUploads: number;
  usedUploads: number;
  expiresAt: string | null;
  revokedAt: string | null;
  createdAt: string;
}

export interface DbStageRundownReleaseItem {
  order: number;
  rundownItemId: string;
  signupId: string | null;
  signupItemId: string | null;
  signupCode: string;
  name: string;
  programType: string;
  durationMin: number;
  changeoverMin: number;
  plannedStartAt: string;
  plannedEndAt: string;
  participantCns: string[];
  cueNote: string;
  productionSpec: {
    cueStart: string;
    fadeOut: string;
    micCount: number | null;
    entryDirection: string;
    changeoverNote: string;
  };
  deliverables: Array<{
    deliverableId: string;
    kind: 'audio_track' | 'bg_video' | 'lighting_cue' | 'stage_plot' | 'other';
    title: string;
    version: number;
    fileId: string;
    filename: string;
    mime: string;
    size: number;
    sha256: string;
    packFilename: string;
  }>;
  manualAttachments: Array<{
    fileId: string;
    filename: string;
    mime: string;
    size: number;
    sha256: string;
    packFilename: string;
  }>;
  deliverableReadyCount: number;
  deliverableRequiredCount: number;
}

export interface DbStageRundownRelease {
  id: string;
  projectId: string;
  rundownId: string;
  releaseVersion: number;
  status: 'published';
  clientOpId: string;
  sourceRundownRev: number;
  rundownName: string;
  startAt: string;
  note: string;
  releaseNote: string;
  warningAck: string;
  notifyPosts: ('console' | 'stagehand')[];
  basedOnReleaseVersion: number | null;
  items: DbStageRundownReleaseItem[];
  changes: Array<{
    kind: 'added' | 'removed' | 'reordered' | 'media_replaced' | 'duration_changed' | 'cue_changed';
    rundownItemId: string;
    signupCode: string;
    itemName: string;
    summary: string;
    affectedPosts: ('console' | 'stagehand')[];
    oldOrder: number | null;
    newOrder: number | null;
    detail: string;
  }>;
  affectedFollowingCount: number;
  publishedBy: string;
  publishedAt: string;
}

export interface DbStageReleaseAck {
  id: string;
  projectId: string;
  rundownId: string;
  releaseId: string;
  releaseVersion: number;
  post: 'console' | 'stagehand';
  clientOpId: string;
  confirmedBy: string;
  confirmedAt: string;
  mode: 'self' | 'proxy';
  proxyChannel: string;
  actualResponderLabel: string;
  note: string;
}

export interface Db {
  version: number;
  currentUserId: string | null;
  batchReceipts: Record<string, { hash: string; response: unknown; expiresAt: number }>;
  users: DbUser[];
  projects: DbProject[];
  memberships: DbMembership[];
  externalMembers: DbExternalMember[];
  todos: DbTodo[];
  transactions: DbTransaction[];
  transactionAudits?: DbTransactionAudit[];
  financeSnapshots?: DbFinanceSnapshot[];
  financeTransfers?: DbFinanceTransfer[];
  financeRules: Record<string, RuleState>;
  resourceTypes: DbResourceType[];
  resources: DbResource[];
  versions: DbResourceVersion[];
  accounts: DbAccount[];
  workModules: DbWorkModule[];
  physicalCategories: DbPhysicalCategory[];
  physicalItems: DbPhysicalItem[];
  physicalLogs: DbPhysicalLog[];
  materialDeliveries?: DbMaterialDelivery[];
  materialReceipts?: DbMaterialReceipt[];
  announcements: DbAnnouncement[];
  risks: DbRisk[];
  activities: DbActivity[];
  milestones: DbMilestone[];
  incidents: DbIncident[];
  stageRundowns: DbStageRundown[];
  stageSignups: DbStageSignup[];
  stageSyncProposals?: DbStageSyncProposal[];
  stageSyncReceipts?: DbStageSyncReceipt[];
  stageDeliverables?: DbStageDeliverable[];
  stageDeliverableTokens?: DbStageDeliverableToken[];
  stageRundownReleases?: DbStageRundownRelease[];
  stageReleaseAcks?: DbStageReleaseAck[];
  intakeBatches?: DbIntakeBatch[];
  lostFoundItems: DbLostFoundItem[];
  lostFoundShares: DbLostFoundShare[];
  screenShares: DbScreenShare[];
  dashboardPreferences: DbDashboardPreference[];
  inviteCodes: DbInviteCode[];
  invites: DbProjectInvite[];
  customTools: DbCustomTool[];
  apiKeys: DbApiKey[];
  files: Record<string, DbFile>;
}

export interface DbIntakeBatch {
  id: string;
  batchNo: number;
  ownerUserId: string;
  projectId: string;
  sourceExportFileId: string | null;
  status: IntakeBatchStatus;
  truncated: boolean;
  truncateReason: string;
  rev: number;
  sourceMessages: IntakeSourceMessage[];
  items: IntakeBatchItem[];
  expiresAt: string;
  createdAt: string;
  updatedAt: string;
}

export interface DbCustomTool {
  id: string;
  projectId: string;
  name: string;
  url: string;
  description: string;
  mode: 'embed' | 'link';
  passToken: boolean;
  scopes: string[];
  createdBy: string;
  createdAt: string;
}

export interface DbApiKey {
  id: string;
  userId: string;
  projectId: string;
  /** 工具兑换的 key 有值；手动生成的 key 无值 */
  toolId?: string;
  name: string;
  /** demo 侧直接存原文（无哈希），供 open/me 反查 */
  key: string;
  scopes: string[];
  createdAt: string;
  lastUsedAt: string | null;
  /** null = 永久有效 */
  expiresAt: string | null;
}

export interface Ctx {
  db: Db;
  params: Record<string, string>;
  query: URLSearchParams;
  body: unknown;
  /** 请求 Authorization 头（demo open/me 需要识别 Bearer anonk_demo_*） */
  authorization: string;
  origFetch: (input: string) => Promise<Response>;
}

export type Handler = (ctx: Ctx) => Promise<Response>;
