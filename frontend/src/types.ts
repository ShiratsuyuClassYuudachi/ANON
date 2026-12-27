import type { AllocationMode, SplitAmounts, computeFinanceSummary } from './demo/financeKernel';
import type { FinanceBadge, projectRules } from './demo/financeRuleLogic';
export interface User {
  isTrial?: boolean;
  canIssueDirectRegisterInvite?: boolean;
  id: string;
  email: string;
  name: string;
  isSuperAdmin: boolean;
  contacts: { platform: string; value: string }[];
  onboardedAt: string | null;
}
export type ProjectStatus = 'draft' | 'preparing' | 'active' | 'settling' | 'completed' | 'archived' | 'cancelled';
export interface StageItem {
  id: string; name: string; order: number; completedAt: string | null; note: string;
}
export interface MilestoneItem {
  id: string; title: string; date: string; description: string;
  stageId: string | null; stageName: string | null;
  completedAt: string | null; createdBy: { userId: string; name: string };
}
export interface ProjectSummary {
  id: string; name: string; description: string; status: ProjectStatus;
  startDate: string | null; endDate: string | null; myRole: string | null;
  currentStage: string; stageProgress: { completed: number; total: number };
  health: HealthStatus; todoCompletionRate: number; activeRiskCount: number;
}
export interface Role { name: string; permissions: string[]; }
export interface ExternalMember {
  id: string; name: string; duty: string; contacts: { platform: string; value: string }[];
  archivedAt: string | null; linkedUserId: string | null; linkedAt: string | null;
}
export interface Member { userId: string; name: string; email: string; roleName: string; externalProfiles?: ExternalMember[]; }
export interface ProjectDetail {
  isTrial?: boolean;
  allowDirectRegisterInvite?: boolean;
  id: string;
  name: string;
  description: string;
  status: ProjectStatus;
  startDate: string | null;
  endDate: string | null;
  location: string;
  timezone: string;
  currentStage: string;
  stages: StageItem[];
  roles: Role[];
  createdBy: string;
  qqGroups: { groupOpenId: string; types: string[]; allowStageSignup?: boolean }[];
  qqEnabled: boolean;
}
export interface TodoUpdateItem {
  note: string; createdBy: string; createdByName: string; createdAt: string;
  attachments: { id: string; filename: string }[];
}
export interface TodoItem {
  id: string; title: string; category: string;
  assignees: { userId: string; name: string }[];
  externalAssignees?: { externalMemberId: string; name: string; archivedAt: string | null }[];
  nodeAt: string | null; dueAt: string | null; remindAt: string | null;
  status: 'open' | 'done'; note: string; createdAt: string;
  completedAt: string | null; completedBy: string | null; completionNote: string | null;
  attachments: { id: string; filename: string }[];
  updates: TodoUpdateItem[];
}
export type PersonStatus = 'bound' | 'unbound' | 'pending' | 'archived' | 'left';
export interface PersonRef { kind: 'user' | 'external'; id: string; }
export interface PersonRefView extends PersonRef { name: string; userId?: string | null; }
export interface PersonRosterItem extends PersonRefView {
  personKey: string; userId: string | null; externalMemberId: string | null;
  email: string | null; roleName: string; duty: string; contacts: User['contacts']; status: PersonStatus;
  linkedExternalCount: number; financeBadge?: FinanceBadge; inactiveFinanceRule?: boolean;
  invitation: { generation: number; issuedAt: string; expiresAt: string; allowDirectRegister: boolean } | null;
}
export interface PersonalInvitePreview {
  projectName: string; roleName: string; name: string; duty: string; expiresAt: string;
  allowDirectRegister: boolean; profileVersion: number;
}
export interface TxUser { userId: string; name: string; }
export interface TransactionItem {
  id: string; type: 'income' | 'expense'; amountCents: number; note: string;
  version?: number;
  auditCount?: number;
  attachmentDeferred?: boolean;
  payer: PersonRefView; splitAmong: TxUser[] | null;
  allocation?: { mode: AllocationMode; entries: ({ person: PersonRefView } & SplitAmounts)[] } | null;
  createdBy: string; createdByName: string; createdAt: string;
  attachments: { id: string; filename: string }[];
}
export interface TransactionAuditChange {
  field: 'type' | 'amount' | 'payer' | 'allocation' | 'note' | 'attachments' | 'attachmentDeferred';
  before: string;
  after: string;
}
export interface TransactionAuditItem {
  id: string;
  action: 'amend' | 'attach' | 'detach';
  fromVersion: number;
  toVersion: number;
  changes: TransactionAuditChange[];
  reason: string;
  operatorUserId: string;
  operatorName: string;
  createdAt: string;
}
export interface SimilarTransactionItem {
  id: string;
  type: 'income' | 'expense';
  amountCents: number;
  note: string;
  payerName: string;
  createdAt: string;
  attachmentCount: number;
}
export interface SnapshotWarnings {
  fundingGapCents: number;
  unallocatedCents: number;
  inactiveActiveCount: number;
  lossFallbackTriggered: boolean;
}
export interface FinanceSnapshotMeta {
  id: string;
  version: number;
  title: string;
  note: string;
  ruleRevision: number;
  transactionCount: number;
  incomeCents: number;
  ticketIncomeCents: number;
  expenseCents: number;
  profitCents: number;
  warnings: SnapshotWarnings;
  createdBy: string;
  createdByName: string;
  createdAt: string;
}
export interface FinanceSnapshotDetail {
  id: string;
  version: number;
  title: string;
  note: string;
  ruleRevision: number;
  transactionCount: number;
  summary: FinanceSummary;
  warnings: SnapshotWarnings;
  createdBy?: string;
  createdByName?: string;
  createdAt: string;
}
export interface SnapshotDirtyState {
  isDirty: boolean;
  latestVersion: number | null;
  changedTxCount: number;
  ruleChanged: boolean;
  ticketChanged: boolean;
  reasons: string[];
}
export interface SnapshotPrecheck {
  canSave: boolean;
  conflictCount: number;
  fundingGapCents: number;
  unallocatedCents: number;
  inactiveActiveCount: number;
  lossFallbackTriggered: boolean;
  ruleRevision: number;
  transactionCount: number;
}
export interface SnapshotPersonDiff {
  personKey: string;
  name: string;
  status: string;
  beforeNetCents: number;
  afterNetCents: number;
  deltaCents: number;
  changes: string[];
}
export interface SnapshotDiff {
  fromVersion: number;
  toVersion: number;
  incomeDeltaCents: number;
  expenseDeltaCents: number;
  profitDeltaCents: number;
  personDiffs: SnapshotPersonDiff[];
}
export interface PersonalStatement {
  projectName: string;
  snapshotVersion: number;
  snapshotTitle: string;
  snapshotCreatedAt: string;
  person: {
    personKey: string;
    kind: 'user' | 'external';
    id: string;
    name: string;
    status: 'bound' | 'unbound' | 'archived' | 'left';
  };
  advances: { txId: string; date: string; amountCents: number; note: string }[];
  collections: { txId: string; date: string; amountCents: number; note: string }[];
  specifiedSplits: { txId: string; date: string; mode: 'equal' | 'weighted' | 'amount'; ownShareCents: number; note: string }[];
  breakdown: {
    advanceCents: number;
    collectedCents: number;
    specifiedSplitCents: number;
    subsidyCents: number;
    profitShareCents: number;
    normalLossCents: number;
    fallbackLossCents: number;
    netCents: number;
  };
  transfers: {
    direction: 'receive' | 'pay';
    channel: 'member_transfer' | 'pool_payout' | 'pool_remittance' | 'unfunded_payable';
    counterpartyLabel: string;
    amountCents: number;
  }[];
}

export interface FinanceTransferParty {
  kind: 'user' | 'external' | 'pool';
  id: string | null;
  personKey: string;
  name: string;
}

export type FinanceTransferStatus = 'paid_pending_confirm' | 'confirmed' | 'disputed' | 'reversed';

export interface FinanceTransferItem {
  id: string;
  clientOpId: string;
  snapshotVersion: number | null;
  fromParty: FinanceTransferParty;
  toParty: FinanceTransferParty;
  amountCents: number;
  transferredAt: string;
  note: string;
  attachments: { id: string; filename: string }[];
  status: FinanceTransferStatus;
  confirmedBy: string | null;
  confirmedByName: string | null;
  confirmedAt: string | null;
  confirmMode: 'self' | 'proxy' | null;
  confirmSourceNote: string;
  disputeReason: string;
  disputedByName: string | null;
  disputedAt: string | null;
  reversalReason: string;
  reversedByName: string | null;
  reversedAt: string | null;
  createdBy: string;
  createdByName: string;
  createdAt: string;
}

export interface TransferReconciliationPerson {
  personKey: string;
  kind: 'user' | 'external';
  id: string;
  name: string;
  status: string;
  netCents: number;
  receivedCents: number;
  paidOutCents: number;
  pendingConfirmInCents: number;
  pendingConfirmOutCents: number;
  disputedCount: number;
  disputedCents: number;
  remainingNetCents: number;
  needsReview: boolean;
  reviewReason: string;
}

export interface TransferReconciliation {
  availablePoolCashCents: number;
  remainingPoolCashCents: number;
  poolRemittedInCents: number;
  poolPaidOutCents: number;
  perPerson: TransferReconciliationPerson[];
  remainingSettlement: { from: { personKey: string; name: string }; to: { personKey: string; name: string }; amountCents: number }[];
  remainingExecutablePayouts: { person: { personKey: string; name: string }; amountCents: number }[];
  remainingUnfundedPayables: { person: { personKey: string; name: string }; amountCents: number }[];
  remainingProjectRemittances: { person: { personKey: string; name: string }; amountCents: number }[];
  needsReviewCount: number;
}

export type PendingBucket = 'overdue_soon' | 'confirm_me' | 'waiting_others';
export type PendingModuleKey =
  | 'todos'
  | 'work'
  | 'stage_signups'
  | 'stage_deliverables'
  | 'stage_acks'
  | 'intake_batches'
  | 'materials_delivery'
  | 'finance_transfers';

export interface PendingActionItem {
  id: string;
  projectId: string;
  projectName: string;
  timezone: string;
  module: PendingModuleKey;
  bucket: PendingBucket;
  sourceType: string;
  sourceId: string;
  title: string;
  detail: string;
  actionLabel: string;
  href: string;
  dueAt: string | null;
  isOverdue: boolean;
  subCount: number;
}

export interface PendingProjectGroup {
  projectId: string;
  projectName: string;
  timezone: string;
  counts: { total: number; overdue_soon: number; confirm_me: number; waiting_others: number };
  items: PendingActionItem[];
}

export interface PendingActionsResponse {
  totals: { total: number; overdue_soon: number; confirm_me: number; waiting_others: number };
  degradedModules: PendingModuleKey[];
  groups: PendingProjectGroup[];
}

export type CloneModuleKey = 'stages' | 'work' | 'stage_signups' | 'materials' | 'physical' | 'todos';

export interface ClonePreviewResult {
  sourceProjectId: string;
  sourceProjectName: string;
  targetName: string;
  targetStartDate: string | null;
  targetEndDate: string | null;
  timezone: string;
  selectedModules: CloneModuleKey[];
  counts: Record<CloneModuleKey, number>;
  todoDatePreviews: {
    title: string;
    category: string;
    sourceDueAt: string | null;
    targetDueAt: string | null;
    anchor: 'start' | 'end' | null;
    offsetDays: number | null;
    isPastWarning: boolean;
  }[];
  pastDateWarningCount: number;
  unassignedSummary: {
    todosWithoutAssignee: number;
    workModulesWithoutAssignee: number;
    physicalItemsWithoutResponsible: number;
  };
  excludedItems: string[];
}
export interface TicketType { name: string; priceCents: number; count: number; }
type SettlementResult = ReturnType<typeof computeFinanceSummary>;
export type FinanceSummary = Partial<SettlementResult> & Pick<SettlementResult, 'incomeCents' | 'expenseCents' | 'profitCents'> & {
  ticketPriceCents: number; ticketCount: number; ticketIncomeCents: number; ticketTypes: TicketType[];
  conflictCount?: number; inactiveActiveCount?: number;
};
export type FinanceRuleSetView = ReturnType<typeof projectRules>;
export type FinanceRuleView = FinanceRuleSetView['rules'][number];
export interface FinancePreview {
  current: FinanceSummary;
  preview: FinanceSummary;
  diffs: { personKey: string; currentNetCents: number; previewNetCents: number }[];
}
export interface Visibility { userIds: string[]; roleNames: string[]; }
export interface ResourceTypeItem { id: string; name: string; parentId: string | null; visibility: Visibility; }
export interface ResourceActiveDeliverySummary {
  id: string;
  kind: MaterialDeliveryKind;
  lockedVersion: number;
  orderedQty: number;
  unit: string;
  status: MaterialDeliveryStatus;
  vendorName: string;
  channel: string;
  physicalItemId: string | null;
  promisedAt: string | null;
  hasNewerVersion: boolean;
}
export interface ResourceItem {
  id: string; typeId: string; name: string; description: string;
  specGroup?: string; specTag?: string; externalSourceKey?: string;
  visibility: Visibility; latestVersion: number; hasPreview: boolean;
  activeDeliveries?: ResourceActiveDeliverySummary[];
  createdAt: string;
}
export interface ResourceVersionItem {
  version: number; note: string; hasPreview: boolean; createdBy: string; createdAt: string;
  sha256?: string; width?: number | null; height?: number | null;
  source?: 'web' | 'web_batch' | 'qq' | 'api_key';
  file: { id: string; filename: string; mime: string; size: number } | null;
}

// --- Materials Batch Upload (M1) ---

export type MaterialBatchClassification = 'create' | 'append_version' | 'skip_duplicate' | 'ambiguous';
export type MaterialBatchItemStatus = 'pending' | 'committed' | 'skipped' | 'version_conflict' | 'failed';
export type MaterialBatchSource = 'web_batch' | 'qq' | 'api_key';

export interface MaterialBatchCandidate {
  resourceId: string;
  name: string;
  typeId: string;
  latestVersion: number;
  hasPreview: boolean;
  width: number | null;
  height: number | null;
  specGroup: string;
  specTag: string;
  score: number;
}

export interface MaterialBatchItemResult {
  resourceId?: string;
  versionId?: string;
  version?: number;
  sha256?: string;
  latestVersion?: number;
  error?: string;
}

export interface MaterialBatchItem {
  rowId: string;
  uploadId: string;
  filename: string;
  mime: string;
  size: number;
  sha256: string;
  width: number | null;
  height: number | null;
  hasTempPreview: boolean;
  externalSourceKey: string;
  specGroup: string;
  specTag: string;
  classification: MaterialBatchClassification;
  duplicateOfResourceId: string | null;
  duplicateOfVersion: number | null;
  matchedResourceId: string | null;
  expectedCurrentVersion: number | null;
  candidates: MaterialBatchCandidate[];
  suggestedTypeId: string | null;
  suggestedName: string;
  status: MaterialBatchItemStatus;
  result: MaterialBatchItemResult | null;
}

export interface MaterialBatchSummary {
  create: number;
  append_version: number;
  skip_duplicate: number;
  ambiguous: number;
  committed: number;
  skipped: number;
  version_conflict: number;
  failed: number;
}

export interface MaterialBatchDetail {
  id: string;
  projectId: string;
  source: MaterialBatchSource;
  status: 'previewing' | 'partial' | 'committed' | 'cancelled';
  defaultNote: string;
  defaultTypeId: string | null;
  summary: MaterialBatchSummary;
  items: MaterialBatchItem[];
  expiresAt: string;
  createdAt: string;
}

export interface MaterialBatchCommitRowOverride {
  rowId: string;
  action?: 'create' | 'append_version' | 'skip';
  typeId?: string;
  resourceId?: string;
  expectedCurrentVersion?: number;
  name?: string;
  note?: string;
  specGroup?: string;
  specTag?: string;
  externalSourceKey?: string;
}

export interface MaterialBatchCommitResponse {
  deduplicated: boolean;
  batch: MaterialBatchDetail;
  results: Array<{ rowId: string; status: string } & MaterialBatchItemResult>;
}
export interface PlatformAccountItem {
  id: string; platform: string; account: string;
  mode: 'full' | 'otp' | 'contact';
  cipherKeySource: 'user' | 'server' | null;
  hasPassword: boolean; note: string;
  addedBy: { userId: string; name: string; contacts: { platform: string; value: string }[] } | null;
  visibility: { userIds: string[]; roleNames: string[] };
  createdAt: string;
}
export interface WorkAssignee {
  userId: string; name: string;
  confirmedAt: string | null; confirmedBy: string | null;
  checkedInAt?: string | null; completedAt?: string | null;
}
export interface ExternalWorkAssignee extends Omit<WorkAssignee, 'userId'> { externalMemberId: string; archivedAt: string | null; }
export interface WorkModuleItem {
  id: string; name: string; description: string; location: string;
  startAt: string | null; endAt: string | null; requiredCount: number;
  externalAssignees?: ExternalWorkAssignee[];
  assignees: WorkAssignee[]; createdBy: string; createdAt: string;
}
export interface WorkSheetData {
  project: { id: string; name: string };
  user: { id: string; name: string; externalMemberId?: string };
  generatedAt: string;
  items: WorkModuleItem[];
}

// --- Dashboard ---

export interface DashboardMetrics {
  todoCompletionRate: number;
  overdueCount: number;
  budgetUsageRate: number | null;
  pendingMaterialCount: number;
  workConfirmationRate: number;
  memberCount: number;
  activeRiskCount: number;
}
export interface DashboardSummary {
  metrics: DashboardMetrics;
  modules: {
    todos: { total: number; done: number; open: number; overdue: number; dueThisWeek: number; completionRate: number };
    finance: { ticketIncomeCents: number; incomeCents: number; expenseCents: number; profitCents: number } | null;
    materials: { totalResources: number; noVersionCount: number; recentCount: number } | null;
    work: { totalModules: number; totalRequired: number; totalAssigned: number; confirmedCount: number; shortageCount: number } | null;
  };
}
export interface DashboardActionItem {
  id: string; sourceType: 'todo' | 'work'; title: string; detail: string;
  dueAt: string | null; isOverdue: boolean; action: 'complete' | 'confirm';
}
export interface ScheduleItem {
  id: string; sourceType: 'todo' | 'work' | 'project' | 'milestone'; title: string; time: string; allDay: boolean;
}
export interface ScheduleGroup { date: string; label: string; items: ScheduleItem[]; }
export interface RiskItem {
  id: string; ruleCode: string; level: 'info' | 'warning' | 'critical';
  sourceType: string; sourceId: string | null; title: string; description: string;
  status: string; firstDetectedAt: string; lastDetectedAt: string;
  ignoredBy?: string | null; ignoredUntil?: string | null; ignoreReason?: string | null;
}
export type HealthStatus = 'normal' | 'attention' | 'at_risk' | 'critical';
export interface AnnouncementItem {
  id: string; title: string; content: string;
  type: 'normal' | 'important' | 'emergency';
  isPinned: boolean; requireConfirmation: boolean;
  publishedBy: { userId: string; name: string };
  publishedAt: string; expiresAt: string | null;
  confirmedByMe: boolean;
}
export interface AnnouncementListResponse { announcements: AnnouncementItem[]; total: number; page: number; }
export interface AnnouncementConfirmations {
  confirmed: { userId: string; name: string }[];
  unconfirmed: { userId: string; name: string }[];
}
export interface ActivityItem {
  id: string; actor: { userId: string; name: string };
  type: string; message: string;
  sourceType: string; sourceId: string | null;
  createdAt: string;
}
export interface DashboardPreferences {
  defaultView: 'personal' | 'project';
  collapsedCards: string[];
  hiddenCards: string[];
  scheduleRange: 7 | 30;
  cardOrder: string[];
}
// --- Onsite (现场模式) ---

export interface OnsiteAssignee {
  confirmedAt: string | null;
  checkedInAt: string | null;
  completedAt: string | null;
}
export type OnsiteModuleState = 'current' | 'upcoming' | 'done';
export interface OnsiteModule {
  id: string; name: string; location: string | null;
  startAt: string | null; endAt: string | null;
  myAssignee: OnsiteAssignee | null;
  state: OnsiteModuleState;
}
export interface OnsiteAnnouncement {
  id: string; title: string; content: string;
  type: 'emergency' | 'important'; publishedAt: string;
}
export interface OnsiteContact {
  userId: string | null;
  externalMemberId?: string;
  duty?: string;
  name: string; roleName: string | null;
  contacts: { platform: string; value: string }[];
}
export type IncidentCategory = 'equipment' | 'staff' | 'material' | 'venue' | 'safety' | 'other';
export interface OnsiteIncident {
  id: string; category: IncidentCategory; note: string;
  moduleId: string | null; moduleName: string | null;
  reporter: { userId: string; name: string };
  status: 'open' | 'resolved'; createdAt: string;
}
export interface OnsiteRundown {
  id: string; name: string; status: 'idle' | 'running'; startAt: string; itemCount: number;
  currentIndex: number | null; currentItemId: string | null; currentItemName: string | null;
  currentPlannedStart: string | null; currentActualStart: string | null; shiftMin: number;
}
export interface OnsiteStageLookupItem {
  id: string;
  name: string;
  startAt: string;
  itemCount: number;
  executionStatus: StageExecutionStatus;
  latestReleaseId: string | null;
  latestReleaseVersion: number;
  latestPublishedAt: string | null;
  latestReleaseNote: string;
  latestChangeCount: number;
  notifyPosts: StageReleasePost[];
  myPosts: StageReleasePost[];
  canManage: boolean;
  ackSummary: StageReleaseAckSummary | null;
}
export interface OnsiteData {
  now: string;
  myModules: OnsiteModule[];
  emergency: OnsiteAnnouncement[];
  contacts: OnsiteContact[];
  incidents: OnsiteIncident[];
  rundowns: OnsiteRundown[];
  publishedRundowns?: OnsiteStageLookupItem[];
  myPermissions: string[];
}

export interface DashboardData {
  summary: DashboardSummary;
  myActions: { items: DashboardActionItem[] };
  risks: { risks: RiskItem[]; health: HealthStatus };
  schedule: { groups: ScheduleGroup[] };
  announcements: { items: AnnouncementItem[] };
  activities: { items: ActivityItem[] };
  preferences: DashboardPreferences;
}

// --- Physical Inventory (实物清单) ---

export interface PhysicalCategoryItem { id: string; name: string; order: number; }
export type PhysicalItemStatus = 'planned' | 'in_stock' | 'in_use' | 'returned' | 'disposed';
export const PHYSICAL_STATUS_LABELS: Record<PhysicalItemStatus, string> = {
  planned: '计划中', in_stock: '已入库', in_use: '使用中', returned: '已归还', disposed: '已处置',
};
export type PhysicalItemRef = PersonRefView;
export interface PhysicalItemItem {
  id: string; categoryId: string; name: string; spec: string; unit: string;
  plannedQty: number; onHandQty: number; usedQty: number; lostQty: number;
  status: PhysicalItemStatus; responsible: PhysicalItemRef | null;
  location: string; tags: string[]; note: string;
  createdBy: string; createdAt: string; updatedAt: string;
}
export interface PhysicalLogItem {
  id: string; type: string; qty: number; status: PhysicalItemStatus | null; note: string;
  operator: PhysicalItemRef; createdAt: string;
}
export interface PhysicalSummary {
  total: { planned: number; onHand: number; used: number; lost: number; count: number };
  byCategory: { categoryId: string; planned: number; onHand: number; used: number; lost: number; count: number }[];
}

// --- Material Deliveries (M2 送印 / 交付版本锁定) ---

export type MaterialDeliveryKind = 'print_production' | 'digital_release';
export type MaterialDeliveryStatus =
  | 'ordered'
  | 'in_production'
  | 'partially_received'
  | 'completed'
  | 'cancelled';

export const MATERIAL_DELIVERY_STATUS_LABELS: Record<MaterialDeliveryStatus, string> = {
  ordered: '已下单',
  in_production: '制作/印制中',
  partially_received: '部分到货',
  completed: '已完成',
  cancelled: '已取消',
};

export interface MaterialDeliveryRevisionItem {
  fromVersion: number;
  toVersion: number;
  reason: string;
  changedBy: string;
  changedByName: string;
  changedAt: string;
}

export type MaterialDeliveryDepositSummary =
  | { id: string; restricted: false; type: string; amountCents: number; note: string; createdAt?: string }
  | { id: null; restricted: true; summary: string };

export interface MaterialDeliveryItem {
  id: string;
  projectId: string;
  kind: MaterialDeliveryKind;
  resourceId: string;
  resource: {
    id: string;
    name: string;
    typeId: string | null;
    visible: boolean;
    latestVersion: number | null;
  };
  resourceVersionId: string;
  lockedVersion: number;
  lockedFile: { id: string; filename: string; mime: string; size: number } | null;
  hasNewerVersion: boolean;
  physicalItemId: string | null;
  physicalItem: {
    id: string;
    name: string;
    unit: string;
    plannedQty: number;
    onHandQty: number;
    status: PhysicalItemStatus;
  } | null;
  vendorName: string;
  channel: string;
  releaseAt: string | null;
  specNote: string;
  orderedQty: number;
  receivedQty: number;
  unit: string;
  promisedAt: string | null;
  responsible: PhysicalItemRef | null;
  status: MaterialDeliveryStatus;
  depositTransaction: MaterialDeliveryDepositSummary | null;
  note: string;
  revisionHistory: MaterialDeliveryRevisionItem[];
  parentDeliveryId: string | null;
  progress?: DeliveryProgressMetrics | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

// --- Material Receipts & Defect Resolution (M3 分批验收与差异结案) ---

export type MaterialDefectCategory = 'damaged' | 'other';
export type MaterialDefectResolution = 'open' | 'reprint' | 'refund' | 'accept_shortage';

export const MATERIAL_DEFECT_RESOLUTION_LABELS: Record<MaterialDefectResolution, string> = {
  open: '待处理',
  reprint: '补印结案',
  refund: '退款结案',
  accept_shortage: '接受差异',
};

export interface DeliveryProgressMetrics {
  orderedQty: number;
  deliveredQty: number;
  ownQualifiedQty: number;
  effectiveQualifiedQty: number;
  undeliveredQty: number;
  openDefectQty: number;
  shortageQty: number;
  refundClosedQty: number;
  acceptedShortageQty: number;
  reprintClosedQty: number;
  returnedQty: number;
  currentOnHandQty: number | null;
  readyForFinalPaymentCheck: boolean;
  needsAttention: boolean;
}

export interface MaterialReceiptDefectItem {
  id: string;
  category: MaterialDefectCategory;
  qty: number;
  returnedQty: number;
  reason: string;
  photos: { id: string; filename: string; mime: string; size: number }[];
  resolution: MaterialDefectResolution;
  resolutionNote: string;
  reprintDeliveryId: string | null;
  resolvedBy: string | null;
  resolvedByName: string | null;
  resolvedAt: string | null;
}

export interface MaterialReceiptItem {
  id: string;
  projectId: string;
  deliveryId: string;
  physicalItemId: string | null;
  clientOpId: string;
  kind: 'receive' | 'reversal';
  isReversed: boolean;
  deliveredQty: number;
  qualifiedQty: number;
  damagedQty: number;
  otherDefectQty: number;
  defectItems: MaterialReceiptDefectItem[];
  photos: { id: string; filename: string; mime: string; size: number }[];
  note: string;
  receivedAt: string;
  receivedBy: string;
  receivedByName: string;
  stockSyncState: 'pending' | 'synced';
  reversalOfReceiptId: string | null;
  reversalReason: string;
  createdAt: string;
}

// --- Tools (实用工具) · 舞台 Rundown ---

export interface StageParticipant { cn: string; contact: string }
export interface StageRundownAttachment { id: string; filename: string; mime: string; size: number }
export interface StageOriginSnapshot {
  name: string;
  durationMin: number;
  participantCns: string[];
  programType: string;
  syncedAt: string;
  sourceItemRev: number;
}
export interface StageAcceptedOverrides {
  name?: string;
  durationMin?: number;
  participantCns?: string[];
}
export interface StageRundownItemOrigin {
  signupId: string;
  signupItemId: string;
  signupCode: string;
  lastSyncedSource: StageOriginSnapshot;
  acceptedLocalOverrides?: StageAcceptedOverrides;
}
export interface StagePostAssignments {
  consoleUserIds: string[];
  stagehandUserIds: string[];
}
export interface StageRundownAdoptedDeliverable {
  deliverableId: string;
  kind: StageDeliverableKind;
  title: string;
  adoptedVersion: number;
  fileId: string;
  filename: string;
  size: number;
  sha256: string;
  mime: string;
}
export interface StageRundownItem {
  id: string; name: string; durationMin: number;
  changeoverMin?: number;
  cueNote?: string;
  participants: StageParticipant[]; attachments: StageRundownAttachment[]; note: string;
  origin?: StageRundownItemOrigin | null;
  adoptedDeliverables?: StageRundownAdoptedDeliverable[];
}
export type StageExecutionStatus = 'idle' | 'running' | 'finished';
export interface StageActual { itemId: string; startedAt: string; endedAt: string | null }
export interface StageExecution {
  status: StageExecutionStatus; currentItemId: string | null;
  startedAt: string | null; finishedAt: string | null;
  shiftMin: number; actuals: StageActual[];
}
export interface StageRundown {
  id: string; name: string; startAt: string; note: string;
  rev?: number;
  latestReleaseId?: string | null;
  latestReleaseVersion?: number;
  postAssignments?: StagePostAssignments;
  items: StageRundownItem[]; execution: StageExecution;
  createdBy: string; createdAt: string; updatedAt: string;
}
export interface StageRundownSummary {
  id: string; name: string; startAt: string; note: string;
  rev?: number;
  latestReleaseId?: string | null;
  latestReleaseVersion?: number;
  itemCount: number; linkedCount?: number; totalDurationMin: number; executionStatus: StageExecutionStatus;
  createdAt: string; updatedAt: string;
}

export type StageReleasePost = 'console' | 'stagehand';
export type StageReleaseChangeKind =
  | 'added'
  | 'removed'
  | 'reordered'
  | 'media_replaced'
  | 'duration_changed'
  | 'cue_changed';
export type StageReleaseViewKind = 'console' | 'stagehand' | 'public_summary';

export interface StageReleaseCheckItem {
  code: string;
  rundownItemId: string | null;
  signupCode: string;
  itemName: string;
  message: string;
}

export interface StageReleaseChange {
  kind: StageReleaseChangeKind;
  rundownItemId: string;
  signupCode: string;
  itemName: string;
  summary: string;
  affectedPosts: StageReleasePost[];
  oldOrder: number | null;
  newOrder: number | null;
  detail: string;
}

export interface StageReleaseSummary {
  id: string;
  releaseVersion: number;
  releaseNote: string;
  warningAck: string;
  notifyPosts: StageReleasePost[];
  basedOnReleaseVersion: number | null;
  itemCount: number;
  fileCount: number;
  changeCount: number;
  affectedFollowingCount: number;
  publishedBy: string;
  publishedByName: string;
  publishedAt: string | null;
}

export interface StageReleasePreviewResponse {
  rundownId: string;
  rundownName: string;
  rundownRev: number;
  latestReleaseVersion: number;
  nextReleaseVersion: number;
  basedOnReleaseVersion: number | null;
  canPublish: boolean;
  blockers: StageReleaseCheckItem[];
  warnings: StageReleaseCheckItem[];
  changes: StageReleaseChange[];
  suggestedNotifyPosts: StageReleasePost[];
  affectedFollowingCount: number;
  itemCount: number;
  totalFileCount: number;
}

export interface StageReleaseDeliverableFile {
  deliverableId: string;
  kind: StageDeliverableKind;
  title: string;
  version: number;
  fileId: string;
  filename: string;
  mime: string;
  size: number;
  sha256: string;
  packFilename: string;
}

export interface StageReleaseAttachmentFile {
  fileId: string;
  filename: string;
  mime: string;
  size: number;
  sha256: string;
  packFilename: string;
}

export interface StageReleaseViewItem {
  order: number;
  rundownItemId: string;
  signupCode: string;
  name: string;
  programType?: string;
  durationMin: number;
  changeoverMin: number;
  plannedStartAt: string;
  plannedEndAt: string;
  participantCns: string[];
  // console only
  cueNote?: string;
  productionSpec?: StageProductionSpec;
  deliverables?: StageReleaseDeliverableFile[];
  manualAttachments?: StageReleaseAttachmentFile[];
  // stagehand only
  entryDirection?: string;
  changeoverNote?: string;
  prevItemName?: string;
  nextItemName?: string;
  deliverableReadyCount?: number;
  deliverableRequiredCount?: number;
}

export type StageReleaseAckMode = 'self' | 'proxy';
export type StageReleaseProxyChannel = 'qq' | 'intercom' | 'onsite';
export type StageReleasePostAckStatus =
  | 'confirmed'
  | 'pending'
  | 'carried_over'
  | 'pending_previous'
  | 'not_affected';

export interface StageReleaseAckRecord {
  id: string;
  releaseId: string;
  releaseVersion: number;
  post: StageReleasePost;
  confirmedBy: string;
  confirmedByName: string;
  confirmedAt: string;
  mode: StageReleaseAckMode;
  proxyChannel: string;
  actualResponderLabel: string;
  note: string;
}

export interface StageReleasePostAckState {
  post: StageReleasePost;
  affectedInRelease: boolean;
  status: StageReleasePostAckStatus;
  effectiveVersion: number | null;
  pendingVersion: number | null;
  ack: StageReleaseAckRecord | null;
}

export interface StageReleaseAckSummary {
  releaseVersion: number;
  latestReleaseVersion: number;
  posts: Record<StageReleasePost, StageReleasePostAckState>;
  pendingPosts: StageReleasePost[];
  myPosts: StageReleasePost[];
  canProxyAck: boolean;
  reminderText: string;
}

export interface StageReleaseAcksResponse {
  rundownId: string;
  releaseId: string;
  releaseVersion: number;
  latestReleaseVersion: number;
  postAssignments: StagePostAssignments;
  ackSummary: StageReleaseAckSummary;
}

export interface StageReleaseSupersededData {
  rundownId?: string;
  post?: StageReleasePost;
  targetVersion?: number;
  latestReleaseVersion: number;
  latestAffectedVersion: number;
  latestReleaseNote: string;
  latestChanges: StageReleaseChange[];
  latestAffectedChanges: StageReleaseChange[];
  message?: string;
}

export interface StageReleaseViewResponse {
  release: {
    id: string;
    rundownId: string;
    rundownName: string;
    startAt: string;
    releaseVersion: number;
    releaseNote: string;
    warningAck: string;
    notifyPosts: StageReleasePost[];
    basedOnReleaseVersion: number | null;
    publishedByName: string;
    publishedAt: string | null;
    changes: StageReleaseChange[];
    affectedFollowingCount: number;
  };
  view: StageReleaseViewKind;
  items: StageReleaseViewItem[];
  ackSummary?: StageReleaseAckSummary;
}

export interface StageReleaseMediaPackEntry {
  order: number;
  signupCode: string;
  itemName: string;
  entryType: 'deliverable' | 'attachment';
  title: string;
  version: number | null;
  fileId: string;
  filename: string;
  packFilename: string;
  previousPackFilename: string | null;
  mime: string;
  size: number;
  sha256: string;
  cueStart: string;
  fadeOut: string;
  syncAction: 'download' | 'rename_only' | 'unchanged';
}

export interface StageReleaseMediaPackResponse {
  rundownId: string;
  rundownName: string;
  releaseVersion: number;
  compareToVersion: number | null;
  summary: {
    totalFiles: number;
    downloadCount: number;
    renameOnlyCount: number;
    unchangedCount: number;
    downloadBytes: number;
  };
  files: StageReleaseMediaPackEntry[];
  renameScripts: {
    sh: string;
    bat: string;
  };
}

export type SyncDiffField = 'name' | 'durationMin' | 'participantCns';
export interface StageSyncFieldDiff {
  field: SyncDiffField;
  label: string;
  status: 'source_changed' | 'conflict';
  baseVal: string | number | string[];
  sourceVal: string | number | string[];
  localVal: string | number | string[];
}
export interface StageSyncTimeImpact {
  durationDeltaMin: number;
  oldStart: string;
  oldEnd: string;
  newEnd: string;
  affectedFollowingCount: number;
  affectedSamples: Array<{ name: string; oldStart: string; newStart: string }>;
}
export interface StageSyncAddEntry {
  signupItemId: string;
  signupCode: string;
  name: string;
  programType: string;
  durationMin: number;
  participantCns: string[];
  sourceItemRev: number;
}
export interface StageSyncUpdateEntry {
  rundownItemId: string;
  rundownIndex: number;
  signupItemId: string;
  signupCode: string;
  rundownItemName: string;
  sourceItemRev: number;
  fields: StageSyncFieldDiff[];
  timeImpact: StageSyncTimeImpact | null;
}
export interface StageSyncLifecycleAlertEntry {
  rundownItemId: string;
  rundownIndex: number;
  signupItemId: string;
  signupCode: string;
  rundownItemName: string;
  kind: 'source_deleted' | 'withdrawn' | 'revoked';
  reason: string;
  sourceItemRev: number | null;
}
export interface StageSyncPreviewResponse {
  signupId: string;
  signupName: string;
  rundownId: string | null;
  rundownName: string | null;
  rundownRev: number | null;
  rundownRunning: boolean;
  sourceItemRevs: Record<string, number>;
  adds: StageSyncAddEntry[];
  sourceChanges: StageSyncUpdateEntry[];
  conflicts: StageSyncUpdateEntry[];
  lifecycleAlerts: StageSyncLifecycleAlertEntry[];
  unchanged: Array<{
    rundownItemId: string;
    signupItemId: string;
    signupCode: string;
    name: string;
    autoMergeBase: boolean;
    sourceItemRev: number;
  }>;
  ineligibleItems: Array<{
    signupItemId: string;
    signupCode: string;
    name: string;
    reason: string;
  }>;
  summary: {
    addCount: number;
    sourceChangedCount: number;
    conflictCount: number;
    lifecycleAlertCount: number;
    unchangedCount: number;
    autoMergeCount: number;
    ineligibleCount: number;
  };
}
export interface StageSyncApplyResponse {
  deduplicated: boolean;
  createdCount: number;
  updatedCount: number;
  removedCount: number;
  unlinkedCount: number;
  skippedCount: number;
  rundownRev: number;
  rundown: StageRundown | null;
}
export interface StageSyncProposal {
  id: string;
  signupId: string;
  signupName: string;
  targetRundownId: string | null;
  suggestedRundownName: string;
  itemIds: string[];
  itemCount: number;
  note: string;
  status: 'pending' | 'applied' | 'dismissed';
  createdBy: string;
  createdByName: string;
  createdAt: string;
}
export interface StageClaimCandidateItem {
  rundownItemId: string;
  name: string;
  durationMin: number;
  candidates: Array<{
    signupId: string;
    signupName: string;
    signupItemId: string;
    signupCode: string;
    name: string;
    durationMin: number;
    participantCns: string[];
    status: string;
    score: number;
  }>;
}
export interface StageClaimCandidatesResponse {
  rundownId: string;
  rundownRev: number;
  items: StageClaimCandidateItem[];
}
export interface StageSignupSyncSummary {
  state: 'unscheduled' | 'synced' | 'diff_pending';
  linkedRundowns: Array<{
    rundownId: string;
    rundownName: string;
    rundownItemId: string;
    state: 'synced' | 'diff_pending';
  }>;
}
export interface StageScreenShareInfo { enabled: boolean; token: string }

// 现场大屏公开端点（白名单：无 contact/note/attachments）
export interface PublicScreenParticipant { cn: string }
export interface PublicScreenItem { id: string; name: string; durationMin: number; participants: PublicScreenParticipant[] }
export interface PublicScreenRundown {
  name: string;
  startAt: string;
  releaseVersion?: number | null;
  publishedAt?: string | null;
  items: PublicScreenItem[];
  execution: StageExecution;
}
export interface PublicScreenAnnouncement { id: string; title: string; content: string; publishedAt: string }
export interface PublicRundownScreenResponse {
  projectName: string; now: string;
  rundown: PublicScreenRundown; announcements: PublicScreenAnnouncement[];
}

// --- Tools (实用工具) · 舞台报名审核 ---

export type StageSignupCompleteness = 'draft_incomplete' | 'complete' | 'need_fix';
export type StageSignupSource = 'manual' | 'table_import' | 'public_form' | 'qq';
export type StageSignupImportColumnKey =
  | 'code'
  | 'name'
  | 'programType'
  | 'durationMin'
  | 'participants'
  | 'primaryContactName'
  | 'primaryContact'
  | 'auditionUrl'
  | 'unavailableSlots'
  | 'minChangeoverMin'
  | 'propsNote'
  | 'venueNote'
  | 'note'
  | 'ignore';

export interface StageSignupAssignments {
  managerUserIds: string[];
  reviewerUserIds: string[];
  deciderUserIds: string[];
}

export interface StageSignupBatchAccess {
  isStageAdmin: boolean;
  canManageBatch: boolean;
  canReview: boolean;
  canDecide: boolean;
  canSeeContacts: boolean;
  canSeeReviews: boolean;
}

export interface StageSignupPrimaryContact {
  name: string;
  contact: string;
}

export interface StageSignupConstraints {
  unavailableSlots: string[];
  minChangeoverMin: number | null;
  propsNote: string;
  venueNote: string;
}

export type StageDecisionAction =
  | 'approve'
  | 'waitlist'
  | 'reject'
  | 'revoke_approve'
  | 'withdraw'
  | 'reset_pending';

export interface StageDecisionLog {
  action: StageDecisionAction;
  fromStatus: string;
  toStatus: string;
  reason: string;
  operatorUserId: string;
  operatorName: string;
  at: string;
}

export interface StageActiveReviewSummary {
  currentVersion: number;
  approveCount: number;
  rejectCount: number;
  archivedCount: number;
  needsReReview: boolean;
}

export interface StageSignupReview {
  userId: string;
  userName: string;
  decision: 'approve' | 'reject';
  comment: string;
  auditionVersion?: number;
  archived?: boolean;
  updatedAt: string;
}
export type StageDeliverableKind = 'audio_track' | 'bg_video' | 'lighting_cue' | 'stage_plot' | 'other';
export type StageDeliverableStatus =
  | 'pending'
  | 'uploaded_pending_check'
  | 'check_failed'
  | 'checked_ok'
  | 'adopted'
  | 'waived'
  | 'closed';
export type StageDeliverableCheckStatus = 'pending' | 'passed' | 'failed';
export type StageDeliverableVersionSource = 'member' | 'qq' | 'public_deliverable';

export interface StageProductionSpec {
  cueStart: string;
  fadeOut: string;
  micCount: number | null;
  entryDirection: string;
  changeoverNote: string;
}

export interface StageDeliverableVersion {
  version: number;
  fileId: string;
  filename: string;
  mime: string;
  size: number;
  sha256: string;
  durationSec: number | null;
  source: StageDeliverableVersionSource;
  submittedByLabel: string;
  submittedAt: string;
  checkStatus: StageDeliverableCheckStatus;
  checkNote: string;
  checkedByName: string | null;
  checkedAt: string | null;
}

export interface StageDeliverableActiveToken {
  maxUploads: number;
  usedUploads: number;
  remainingUploads: number;
  expiresAt: string | null;
  createdAt: string;
}

export interface StageDeliverable {
  id: string;
  signupId: string;
  signupItemId: string;
  kind: StageDeliverableKind;
  title: string;
  required: boolean;
  assigneeUserId: string | null;
  assigneeName: string | null;
  dueAt: string | null;
  specNote: string;
  status: StageDeliverableStatus;
  adoptedVersion: number | null;
  adoptedByName: string | null;
  adoptedAt: string | null;
  waivedReason: string;
  waivedByName: string | null;
  waivedAt: string | null;
  activeToken: StageDeliverableActiveToken | null;
  versions: StageDeliverableVersion[];
  rev: number;
}

export interface StageDeliverableAccess {
  isStageAdmin: boolean;
  isBatchManager: boolean;
  isConsole: boolean;
  canView: boolean;
  canManage: boolean;
  canCheck: boolean;
  canAdopt: boolean;
}

export interface StageDeliverableSummary {
  state: 'locked' | 'collecting' | 'ready' | 'closed';
  totalCount: number;
  requiredCount: number;
  readyCount: number;
  pendingCheckCount: number;
  missingCount: number;
  failedCount: number;
}

export interface StageDeliverableRemindersResponse {
  reminders: Array<{
    contactKey: string;
    contactName: string;
    contactValue: string;
    entries: Array<{
      signupItemId: string;
      itemCode: string;
      itemName: string;
      deliverableId: string;
      title: string;
      kind: 'missing' | 'reupload';
      reason: string;
    }>;
    message: string;
  }>;
  pendingCheck: Array<{
    signupItemId: string;
    itemCode: string;
    itemName: string;
    deliverableId: string;
    title: string;
    version: number;
    filename: string;
    submittedAt: string;
  }>;
}

export interface PublicStageDeliverableResponse {
  projectName: string;
  batchName: string;
  itemCode: string;
  itemName: string;
  deliverable: {
    id: string;
    kind: StageDeliverableKind;
    title: string;
    required: boolean;
    dueAt: string | null;
    specNote: string;
    status: StageDeliverableStatus;
    hasAdoptedVersion: boolean;
    latestFeedback: {
      version: number;
      checkNote: string;
      checkedAt: string | null;
    } | null;
    versionCount: number;
  };
  productionSpec: StageProductionSpec;
  tokenMeta: {
    maxUploads: number;
    usedUploads: number;
    remainingUploads: number;
    expiresAt: string | null;
  };
  limits: {
    maxFileSizeBytes: number;
    maxFileSizeMb: number;
    chunkSizeBytes: number;
    allowedExtensions: string[];
  };
}

export interface StageSignupItem {
  id: string;
  code: string;
  rev: number;
  name: string;
  programType: string;
  durationMin: number;
  participants: StageParticipant[];
  primaryContact: StageSignupPrimaryContact;
  auditionUrl: string;
  latestAudition?: StageAuditionMedia | null;
  auditionMediaCount?: number;
  currentAuditionVersion?: number;
  needsReapproval?: boolean;
  constraints: StageSignupConstraints;
  productionSpec?: StageProductionSpec;
  authorizedQqOpenIds?: string[];
  deliverableSummary?: StageDeliverableSummary;
  completeness: StageSignupCompleteness;
  isWaitlist: boolean;
  waitlistOrder?: number | null;
  withdrawnAt: string | null;
  withdrawnReason: string;
  reopenUntil?: string | null;
  source: StageSignupSource;
  note: string;
  status: 'pending' | 'approved' | 'rejected';
  activeReviewSummary?: StageActiveReviewSummary;
  reviews: StageSignupReview[];
  decisionLogs?: StageDecisionLog[];
  syncSummary?: StageSignupSyncSummary;
}
export type StageAuditionMode = 'upload' | 'external_link' | 'both';
export interface StageFormFieldVisibility {
  showUnavailableSlots: boolean;
  showMinChangeover: boolean;
  showPropsNote: boolean;
  showVenueNote: boolean;
  showNote: boolean;
}
export interface StageFormConfig {
  enabled: boolean;
  version: number;
  submitDeadlineAt: string | null;
  allowedProgramTypes: string[];
  fieldVisibility: StageFormFieldVisibility;
  auditionMode: StageAuditionMode;
  privacyNotice: string;
  retentionDays: number;
  maxBatchStorageMb: number;
}
export interface StageAuditionMedia {
  id: string;
  version: number;
  kind: 'file' | 'external_link';
  fileId: string | null;
  filename: string;
  mime: string;
  size: number;
  sha256: string;
  externalUrl: string;
  externalNote: string;
  status: 'active' | 'broken' | 'superseded';
  brokenReason: string;
  submittedSource: string;
  createdAt: string;
}
export interface StageSignup {
  id: string;
  name: string;
  startAt: string;
  endAt: string;
  note: string;
  rev: number;
  codePrefix: string;
  nextItemSeq: number;
  formConfig?: StageFormConfig;
  formLinkActive?: boolean;
  formLinkUpdatedAt?: string | null;
  assignments: StageSignupAssignments;
  myBatchAccess: StageSignupBatchAccess;
  items: StageSignupItem[];
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}
export interface StageSignupSummary {
  id: string;
  name: string;
  startAt: string;
  endAt: string;
  note: string;
  rev: number;
  codePrefix: string;
  itemCount: number;
  approvedCount: number;
  missingAuditionCount: number;
  totalDurationMin: number;
  availableMin: number;
  formEnabled?: boolean;
  myBatchAccess: StageSignupBatchAccess;
  createdAt: string;
  updatedAt: string;
}
export interface PublicStageFormResponse {
  projectName: string;
  signupId: string;
  batchName: string;
  startAt: string;
  endAt: string;
  note: string;
  formConfig: StageFormConfig;
  limits: {
    maxFileMb: number;
    maxFileBytes: number;
    chunkSizeBytes: number;
    allowedExtensions: string[];
  };
  deadlinePassed: boolean;
}
export interface PublicStageItem {
  id: string;
  code: string;
  name: string;
  programType: string;
  durationMin: number;
  participants: StageParticipant[];
  primaryContact: StageSignupPrimaryContact;
  auditionUrl: string;
  constraints: StageSignupConstraints;
  note: string;
  status: 'pending' | 'approved' | 'rejected';
  withdrawnAt: string | null;
  reopenUntil: string | null;
  completeness: StageSignupCompleteness;
  auditions: StageAuditionMedia[];
}
export interface PublicStageReceiptResponse {
  projectName: string;
  signupId: string;
  batchName: string;
  startAt: string;
  endAt: string;
  note: string;
  formConfig: StageFormConfig;
  limits: PublicStageFormResponse['limits'];
  editable: boolean;
  editClosedReason: string;
  effectiveDeadlineAt: string | null;
  item: PublicStageItem;
}

export interface StageSignupImportRowError {
  field: string;
  message: string;
}

export interface StageSignupImportCandidate {
  itemId: string;
  code: string;
  name: string;
  reason: string;
}

export interface StageSignupImportRow {
  rowNo: number;
  raw: string[];
  code: string;
  name: string;
  programType: string;
  durationMin: number | null;
  participants: StageParticipant[];
  primaryContact: StageSignupPrimaryContact;
  auditionUrl: string;
  constraints: Partial<StageSignupConstraints>;
  note: string;
  classification: 'create' | 'update' | 'duplicate_suspect' | 'invalid';
  errors: StageSignupImportRowError[];
  matchedItemId: string | null;
  matchedCode: string | null;
  candidates: StageSignupImportCandidate[];
  emptyFields: string[];
}

export interface StageSignupImportPreviewResponse {
  previewId: string;
  expiresAt: string;
  summary: {
    total: number;
    create: number;
    update: number;
    duplicateSuspect: number;
    invalid: number;
  };
  rows: StageSignupImportRow[];
}

export interface StageSignupImportApplyResponse {
  createdCount: number;
  updatedCount: number;
  skippedCount: number;
  results: Array<{ rowNo: number; action: 'create' | 'update' | 'skip'; itemId?: string; code?: string }>;
  signup: StageSignup;
}

export interface LostFoundItem {
  id: string;
  name: string;
  note: string;
  foundAt: string;
  foundLocation: string;
  status: 'pending' | 'claimed';
  claimedAt: string | null;
  claimNote: string;
  hasPhoto: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface LostFoundShareInfo {
  enabled: boolean;
  token: string;
}

/** 公开查找页物品（后端白名单字段，无 claimNote） */
export interface PublicLostFoundItem {
  id: string;
  name: string;
  note: string;
  foundAt: string;
  foundLocation: string;
  status: 'pending' | 'claimed';
  claimedAt: string | null;
  hasPhoto: boolean;
}

export interface PublicLostFoundResponse {
  projectName: string;
  items: PublicLostFoundItem[];
}

export type CustomToolMode = 'embed' | 'link';

export interface CustomTool {
  id: string;
  name: string;
  url: string;
  description: string;
  mode: CustomToolMode;
  passToken: boolean;
  scopes: string[];
  createdBy: { userId: string; name: string };
  createdAt: string;
}

export interface ApiKeyInfo {
  id: string;
  name: string;
  projectId: string;
  projectName: string;
  toolId: string | null;
  toolName: string | null;
  scopes: string[];
  createdAt: string;
  lastUsedAt: string | null;
  expiresAt: string | null;
}

// --- QQ 聊天记录整理工作台（Q3） ---

export type IntakeBatchStatus =
  | 'awaiting_project'
  | 'extracting'
  | 'ready'
  | 'completed'
  | 'cancelled'
  | 'expired';

export type IntakeItemKind = 'todo' | 'finance' | 'attachment_pending' | 'note_only';
export type IntakeItemStatus = 'pending' | 'confirming' | 'confirmed' | 'skipped' | 'failed';

export interface IntakeAttachmentMeta {
  kind: 'image' | 'video' | 'file' | 'audio';
  name: string;
  sizeText?: string;
  hasDownloadUrl: boolean;
}

export interface IntakeSourceMessage {
  index: number;
  author: string;
  authorReliable: boolean;
  timestamp: string | null;
  text: string;
  attachmentMetas: IntakeAttachmentMeta[];
}

export interface IntakeRosterPerson {
  kind: 'user' | 'external';
  id: string;
  name: string;
}

export interface IntakeTargetRef {
  kind: string;
  id: string;
}

export interface IntakeBatchItem {
  seq: number;
  kind: IntakeItemKind;
  sourceIndices: number[];
  excerpt: string;
  uncertainties: string[];
  draftPayload: Record<string, unknown>;
  confirmVersion: number;
  status: IntakeItemStatus;
  targetRef: IntakeTargetRef | null;
  lastError: string | null;
}

export interface IntakeBatchSummary {
  id: string;
  batchNo: number;
  status: IntakeBatchStatus;
  totalItems: number;
  pendingItems: number;
  confirmedItems: number;
  truncated: boolean;
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
}

export interface IntakeBatchDetail {
  id: string;
  batchNo: number;
  projectId: string | null;
  projectName: string;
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

export interface IntakeWorkbenchContext {
  myPermissions: string[];
  canCreateTodo: boolean;
  canAddFinance: boolean;
  canManageFinance: boolean;
  canManageMaterials: boolean;
  people: IntakeRosterPerson[];
  eligibleProjects: { id: string; name: string }[];
  openTodos: { id: string; title: string; dueAt: string | null }[];
  transactions: { id: string; type: string; amountCents: number; note: string; createdAt: string }[];
  materialTypes: { id: string; name: string }[];
  resources: { id: string; typeId: string; name: string; latestVersion: number }[];
  stageDeliverables: {
    id: string;
    signupId: string;
    signupTitle: string;
    itemId: string;
    itemCode: string;
    itemTitle: string;
    kind: string;
    label: string;
    status: string;
    adoptedVersion: number | null;
  }[];
}

export interface IntakeBatchDetailResponse {
  batch: IntakeBatchDetail;
  context: IntakeWorkbenchContext;
}
