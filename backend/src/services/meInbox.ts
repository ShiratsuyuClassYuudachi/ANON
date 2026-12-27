import { Types } from 'mongoose';
import { FinanceTransfer } from '../models/FinanceTransfer';
import { IntakeBatch } from '../models/IntakeBatch';
import { MaterialDelivery } from '../models/MaterialDelivery';
import { MaterialReceipt } from '../models/MaterialReceipt';
import { ACTIVE_MEMBERSHIP_FILTER, Membership } from '../models/Membership';
import { Project, type IProject } from '../models/Project';
import { StageDeliverable } from '../models/StageDeliverable';
import { StageReleaseAck } from '../models/StageReleaseAck';
import { StageRundown } from '../models/StageRundown';
import { StageRundownRelease } from '../models/StageRundownRelease';
import { StageSignup } from '../models/StageSignup';
import { Todo } from '../models/Todo';
import { WorkModule } from '../models/WorkModule';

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
  counts: {
    total: number;
    overdue_soon: number;
    confirm_me: number;
    waiting_others: number;
  };
  items: PendingActionItem[];
}

export interface PendingActionsResult {
  totals: {
    total: number;
    overdue_soon: number;
    confirm_me: number;
    waiting_others: number;
  };
  degradedModules: PendingModuleKey[];
  groups: PendingProjectGroup[];
}

interface ProjectAuthCtx {
  project: IProject & { _id: Types.ObjectId };
  projectIdStr: string;
  permissions: Set<string>;
}

type ModuleAdapter = (userId: string, projects: ProjectAuthCtx[]) => Promise<PendingActionItem[]>;

const SOON_WINDOW_MS = 3 * 24 * 60 * 60 * 1000;

let testFaultModule: PendingModuleKey | null = null;
/** 仅供单元测试注入单模块容错场景，生产始终为 null */
export function setMeInboxFaultModuleForTest(mod: PendingModuleKey | null) {
  testFaultModule = mod;
}

function classifyByDate(dueAt?: Date | null): { bucket: PendingBucket; isOverdue: boolean } {
  if (!dueAt) return { bucket: 'confirm_me', isOverdue: false };
  const diff = dueAt.getTime() - Date.now();
  if (diff < 0) return { bucket: 'overdue_soon', isOverdue: true };
  if (diff <= SOON_WINDOW_MS) return { bucket: 'overdue_soon', isOverdue: false };
  return { bucket: 'confirm_me', isOverdue: false };
}

const todosAdapter: ModuleAdapter = async (userId, projects) => {
  const projectIds = projects.map((p) => p.project._id);
  const byId = new Map(projects.map((p) => [p.projectIdStr, p]));
  const uid = new Types.ObjectId(userId);
  const todos = await Todo.find({
    projectId: { $in: projectIds },
    status: 'open',
    assigneeIds: uid,
  }).lean();
  return todos.flatMap((t) => {
    const ctx = byId.get(String(t.projectId));
    if (!ctx) return [];
    const due = t.dueAt ?? t.nodeAt ?? null;
    const { bucket, isOverdue } = classifyByDate(due);
    return [{
      id: `todo:${t._id}`,
      projectId: ctx.projectIdStr,
      projectName: ctx.project.name,
      timezone: ctx.project.timezone || 'Asia/Shanghai',
      module: 'todos' as const,
      bucket,
      sourceType: 'todo',
      sourceId: String(t._id),
      title: t.title,
      detail: isOverdue ? '待办已逾期' : due ? '临近到期' : '指派给我的待办',
      actionLabel: '去处理待办',
      href: `/p/${ctx.projectIdStr}?tab=todos`,
      dueAt: due ? due.toISOString() : null,
      isOverdue,
      subCount: 1,
    }];
  });
};

const workAdapter: ModuleAdapter = async (userId, projects) => {
  const projectIds = projects.map((p) => p.project._id);
  const byId = new Map(projects.map((p) => [p.projectIdStr, p]));
  const uid = new Types.ObjectId(userId);
  const modules = await WorkModule.find({
    projectId: { $in: projectIds },
    'assignees.userId': uid,
  }).lean();
  const items: PendingActionItem[] = [];
  for (const m of modules) {
    const ctx = byId.get(String(m.projectId));
    if (!ctx) continue;
    const me = m.assignees.find((a) => String(a.userId) === userId);
    if (!me || me.confirmedAt) continue;
    const { bucket, isOverdue } = classifyByDate(m.startAt ?? null);
    items.push({
      id: `work:${m._id}`,
      projectId: ctx.projectIdStr,
      projectName: ctx.project.name,
      timezone: ctx.project.timezone || 'Asia/Shanghai',
      module: 'work',
      bucket,
      sourceType: 'work',
      sourceId: String(m._id),
      title: `现场岗位待确认：${m.name}`,
      detail: m.location ? `地点：${m.location}` : '请确认排班到岗',
      actionLabel: '去确认岗位',
      href: `/p/${ctx.projectIdStr}?tab=work`,
      dueAt: m.startAt ? m.startAt.toISOString() : null,
      isOverdue,
      subCount: 1,
    });
  }
  return items;
};

const stageSignupsAdapter: ModuleAdapter = async (userId, projects) => {
  const projectIds = projects.map((p) => p.project._id);
  const byId = new Map(projects.map((p) => [p.projectIdStr, p]));
  const signups = await StageSignup.find({ projectId: { $in: projectIds } }).lean();
  const items: PendingActionItem[] = [];
  for (const s of signups) {
    const ctx = byId.get(String(s.projectId));
    if (!ctx) continue;
    const isAdmin = ctx.permissions.has('tools:manage') || ctx.permissions.has('project:manage');
    const a = s.assignments ?? { managerUserIds: [], reviewerUserIds: [], deciderUserIds: [] };
    const isManager = isAdmin || (a.managerUserIds ?? []).some((id) => String(id) === userId);
    const isReviewer = isAdmin || (a.reviewerUserIds ?? []).some((id) => String(id) === userId);
    if (!isManager && !isReviewer) continue;

    for (const row of s.items ?? []) {
      if (row.withdrawnAt || row.status === 'rejected') continue;
      const codePrefix = row.code ? `${row.code} ` : '';
      if (isManager && (row.completeness === 'draft_incomplete' || row.completeness === 'need_fix')) {
        items.push({
          id: `signup_fix:${row._id}`,
          projectId: ctx.projectIdStr,
          projectName: ctx.project.name,
          timezone: ctx.project.timezone || 'Asia/Shanghai',
          module: 'stage_signups',
          bucket: 'waiting_others',
          sourceType: 'stage_signup_item',
          sourceId: String(row._id),
          title: `${codePrefix}${row.name} · ${row.completeness === 'need_fix' ? '试演片待补交' : '报名资料待补齐'}`,
          detail: `报名批次：${s.name}`,
          actionLabel: '去报名审核',
          href: `/p/${ctx.projectIdStr}?tab=tools`,
          dueAt: s.formConfig?.submitDeadlineAt ? new Date(s.formConfig.submitDeadlineAt).toISOString() : null,
          isOverdue: false,
          subCount: 1,
        });
      } else if (isReviewer && row.status === 'pending' && row.completeness === 'complete') {
        const ver = row.currentAuditionVersion ?? 0;
        const reviewed = (row.reviews ?? []).some(
          (r) => String(r.userId) === userId && !r.archived && (r.auditionVersion ?? 0) === ver,
        );
        if (!reviewed) {
          items.push({
            id: `signup_review:${row._id}`,
            projectId: ctx.projectIdStr,
            projectName: ctx.project.name,
            timezone: ctx.project.timezone || 'Asia/Shanghai',
            module: 'stage_signups',
            bucket: 'confirm_me',
            sourceType: 'stage_signup_item',
            sourceId: String(row._id),
            title: `${codePrefix}${row.name} · 待我评审`,
            detail: `报名批次：${s.name}`,
            actionLabel: '去审片投票',
            href: `/p/${ctx.projectIdStr}?tab=tools`,
            dueAt: null,
            isOverdue: false,
            subCount: 1,
          });
        }
      }
    }
  }
  return items;
};

const stageDeliverablesAdapter: ModuleAdapter = async (userId, projects) => {
  const projectIds = projects.map((p) => p.project._id);
  const byId = new Map(projects.map((p) => [p.projectIdStr, p]));
  const [signups, rundowns, deliverables] = await Promise.all([
    StageSignup.find({ projectId: { $in: projectIds } }).select('projectId name assignments items').lean(),
    StageRundown.find({ projectId: { $in: projectIds } }).select('projectId postAssignments').lean(),
    StageDeliverable.find({
      projectId: { $in: projectIds },
      required: true,
      waivedReason: { $in: ['', null] },
    }).lean(),
  ]);

  const consoleProjects = new Set<string>();
  for (const rd of rundowns) {
    if ((rd.postAssignments?.consoleUserIds ?? []).some((id) => String(id) === userId)) {
      consoleProjects.add(String(rd.projectId));
    }
  }
  const signupMeta = new Map<string, { isManager: boolean; itemNames: Map<string, string> }>();
  for (const s of signups) {
    const ctx = byId.get(String(s.projectId));
    if (!ctx) continue;
    const isAdmin = ctx.permissions.has('tools:manage') || ctx.permissions.has('project:manage');
    const isManager = isAdmin || (s.assignments?.managerUserIds ?? []).some((id) => String(id) === userId);
    const itemNames = new Map<string, string>();
    for (const it of s.items ?? []) {
      itemNames.set(String(it._id), `${it.code ? it.code + ' ' : ''}${it.name}`);
    }
    signupMeta.set(String(s._id), { isManager, itemNames });
  }

  // 按 (projectId, signupItemId) 聚合去重
  const grouped = new Map<string, {
    ctx: ProjectAuthCtx;
    signupItemId: string;
    label: string;
    missingCount: number;
    toCheckCount: number;
    earliestDue: Date | null;
  }>();

  for (const d of deliverables) {
    if (d.adoptedVersion) continue;
    const ctx = byId.get(String(d.projectId));
    if (!ctx) continue;
    const meta = signupMeta.get(String(d.signupId));
    const isConsole = consoleProjects.has(ctx.projectIdStr);
    if (!meta?.isManager && !isConsole) continue;
    const key = `${ctx.projectIdStr}:${d.signupItemId}`;
    let entry = grouped.get(key);
    if (!entry) {
      entry = {
        ctx,
        signupItemId: String(d.signupItemId),
        label: meta?.itemNames.get(String(d.signupItemId)) ?? '舞台节目',
        missingCount: 0,
        toCheckCount: 0,
        earliestDue: null,
      };
      grouped.set(key, entry);
    }
    const latestVer = d.versions?.length ? d.versions[d.versions.length - 1] : null;
    if (!latestVer) entry.missingCount += 1;
    else if (latestVer.checkStatus !== 'passed') entry.toCheckCount += 1;
    if (d.dueAt && (!entry.earliestDue || d.dueAt < entry.earliestDue)) {
      entry.earliestDue = d.dueAt;
    }
  }

  const items: PendingActionItem[] = [];
  for (const g of grouped.values()) {
    const totalSub = g.missingCount + g.toCheckCount;
    if (totalSub === 0) continue;
    const dueInfo = classifyByDate(g.earliestDue);
    const bucket: PendingBucket = g.toCheckCount > 0
      ? (dueInfo.isOverdue ? 'overdue_soon' : 'confirm_me')
      : (dueInfo.bucket === 'overdue_soon' ? 'overdue_soon' : 'waiting_others');
    const detailParts: string[] = [];
    if (g.missingCount > 0) detailParts.push(`缺 ${g.missingCount} 项正式件`);
    if (g.toCheckCount > 0) detailParts.push(`${g.toCheckCount} 项待试播核验`);
    items.push({
      id: `deliverable:${g.signupItemId}`,
      projectId: g.ctx.projectIdStr,
      projectName: g.ctx.project.name,
      timezone: g.ctx.project.timezone || 'Asia/Shanghai',
      module: 'stage_deliverables',
      bucket,
      sourceType: 'stage_deliverable',
      sourceId: g.signupItemId,
      title: `${g.label} · ${detailParts.join('，')}`,
      detail: '舞台正式件交付与试播',
      actionLabel: '去查看正式件',
      href: `/p/${g.ctx.projectIdStr}?tab=tools`,
      dueAt: g.earliestDue ? g.earliestDue.toISOString() : null,
      isOverdue: dueInfo.isOverdue,
      subCount: totalSub,
    });
  }
  return items;
};

const stageAcksAdapter: ModuleAdapter = async (userId, projects) => {
  const projectIds = projects.map((p) => p.project._id);
  const byId = new Map(projects.map((p) => [p.projectIdStr, p]));
  const rundowns = await StageRundown.find({
    projectId: { $in: projectIds },
    latestReleaseId: { $ne: null },
  }).lean();
  if (!rundowns.length) return [];
  const releaseIds = rundowns.map((r) => r.latestReleaseId!).filter(Boolean);
  const [releases, acks] = await Promise.all([
    StageRundownRelease.find({ _id: { $in: releaseIds }, status: 'published' }).lean(),
    StageReleaseAck.find({ releaseId: { $in: releaseIds } }).lean(),
  ]);
  const relById = new Map(releases.map((r) => [String(r._id), r]));
  const ackSet = new Set(acks.map((a) => `${a.releaseId}:${a.post}`));

  const items: PendingActionItem[] = [];
  for (const rd of rundowns) {
    const ctx = byId.get(String(rd.projectId));
    if (!ctx || !rd.latestReleaseId) continue;
    const rel = relById.get(String(rd.latestReleaseId));
    if (!rel) continue;
    const notifyPosts = rel.notifyPosts ?? [];
    if (!notifyPosts.length) continue;

    const isConsole = (rd.postAssignments?.consoleUserIds ?? []).some((id) => String(id) === userId);
    const isStagehand = (rd.postAssignments?.stagehandUserIds ?? []).some((id) => String(id) === userId);
    const isAdmin = ctx.permissions.has('tools:manage') || ctx.permissions.has('project:manage');
    const pendingPosts: string[] = [];
    if (notifyPosts.includes('console') && (isConsole || isAdmin) && !ackSet.has(`${rel._id}:console`)) {
      pendingPosts.push('控台');
    }
    if (notifyPosts.includes('stagehand') && (isStagehand || isAdmin) && !ackSet.has(`${rel._id}:stagehand`)) {
      pendingPosts.push('催场');
    }
    if (!pendingPosts.length) continue;
    items.push({
      id: `stage_ack:${rd._id}`,
      projectId: ctx.projectIdStr,
      projectName: ctx.project.name,
      timezone: ctx.project.timezone || 'Asia/Shanghai',
      module: 'stage_acks',
      bucket: 'confirm_me',
      sourceType: 'stage_release_ack',
      sourceId: String(rd._id),
      title: `${rd.name} 第 ${rel.releaseVersion} 版定稿待确认回执`,
      detail: `待确认岗位：${pendingPosts.join('、')}`,
      actionLabel: '去核对定稿',
      href: `/p/${ctx.projectIdStr}/onsite?lookup=${rd._id}`,
      dueAt: rd.startAt ? rd.startAt.toISOString() : null,
      isOverdue: false,
      subCount: pendingPosts.length,
    });
  }
  return items;
};

const intakeBatchesAdapter: ModuleAdapter = async (userId, projects) => {
  const projectIds = projects.map((p) => p.project._id);
  const byId = new Map(projects.map((p) => [p.projectIdStr, p]));
  const batches = await IntakeBatch.find({
    projectId: { $in: projectIds },
    ownerUserId: new Types.ObjectId(userId),
    status: 'ready',
  }).lean();
  const items: PendingActionItem[] = [];
  for (const b of batches) {
    const ctx = byId.get(String(b.projectId));
    if (!ctx) continue;
    const pendingCount = (b.items ?? []).filter((it) => it.status === 'pending' || it.status === 'failed').length;
    if (pendingCount === 0) continue;
    items.push({
      id: `intake:${b._id}`,
      projectId: ctx.projectIdStr,
      projectName: ctx.project.name,
      timezone: ctx.project.timezone || 'Asia/Shanghai',
      module: 'intake_batches',
      bucket: 'confirm_me',
      sourceType: 'intake_batch',
      sourceId: String(b._id),
      title: `QQ 整理第 ${b.batchNo} 批 · ${pendingCount} 项待核对`,
      detail: '点击进入整理工作台处理待办、账目或后发原件',
      actionLabel: '去核对草稿',
      href: `/p/${ctx.projectIdStr}/intake/${b._id}`,
      dueAt: null,
      isOverdue: false,
      subCount: pendingCount,
    });
  }
  return items;
};

const materialsDeliveryAdapter: ModuleAdapter = async (_userId, projects) => {
  // 严格权限：仅持有 materials:manage 或 project:manage 的项目才查询，零泄露
  const allowed = projects.filter((p) => p.permissions.has('materials:manage') || p.permissions.has('project:manage'));
  if (!allowed.length) return [];
  const projectIds = allowed.map((p) => p.project._id);
  const byId = new Map(allowed.map((p) => [p.projectIdStr, p]));
  const [deliveries, receipts] = await Promise.all([
    MaterialDelivery.find({
      projectId: { $in: projectIds },
      status: { $in: ['ordered', 'in_production', 'partially_received'] },
    }).lean(),
    MaterialReceipt.find({ projectId: { $in: projectIds }, kind: 'receive' }).lean(),
  ]);

  const openDefectsByDelivery = new Map<string, number>();
  for (const r of receipts) {
    for (const d of r.defectItems ?? []) {
      if (d.resolution === 'open') {
        const key = String(r.deliveryId);
        openDefectsByDelivery.set(key, (openDefectsByDelivery.get(key) ?? 0) + d.qty);
      }
    }
  }

  const items: PendingActionItem[] = [];
  for (const deliv of deliveries) {
    const ctx = byId.get(String(deliv.projectId));
    if (!ctx) continue;
    const openDefectQty = openDefectsByDelivery.get(String(deliv._id)) ?? 0;
    const dueInfo = classifyByDate(deliv.promisedAt ?? null);
    if (openDefectQty === 0 && dueInfo.bucket !== 'overdue_soon') continue;
    const detailParts: string[] = [];
    if (openDefectQty > 0) detailParts.push(`破损待处理 ${openDefectQty} ${deliv.unit || '件'}`);
    if (dueInfo.isOverdue) detailParts.push('承诺交付日已逾期');
    else if (dueInfo.bucket === 'overdue_soon') detailParts.push('临近承诺交付日');
    items.push({
      id: `delivery:${deliv._id}`,
      projectId: ctx.projectIdStr,
      projectName: ctx.project.name,
      timezone: ctx.project.timezone || 'Asia/Shanghai',
      module: 'materials_delivery',
      bucket: dueInfo.bucket === 'overdue_soon' ? 'overdue_soon' : 'confirm_me',
      sourceType: 'material_delivery',
      sourceId: String(deliv._id),
      title: `跟货验收：${deliv.vendorName || '送印单'}（${deliv.orderedQty}${deliv.unit || '件'}）`,
      detail: detailParts.join(' · '),
      actionLabel: '去物料验收',
      href: `/p/${ctx.projectIdStr}?tab=materials`,
      dueAt: deliv.promisedAt ? deliv.promisedAt.toISOString() : null,
      isOverdue: dueInfo.isOverdue,
      subCount: openDefectQty > 0 ? openDefectQty : 1,
    });
  }
  return items;
};

const financeTransfersAdapter: ModuleAdapter = async (userId, projects) => {
  // 严格权限：仅持有 finance:manage 或 finance:add 或 project:manage 的项目才查询，撤权后连角标数字都归零
  const financeProjects = projects.filter(
    (p) => p.permissions.has('finance:manage') || p.permissions.has('finance:add'),
  );
  if (!financeProjects.length) return [];
  const projectIds = financeProjects.map((p) => p.project._id);
  const byId = new Map(financeProjects.map((p) => [p.projectIdStr, p]));
  const transfers = await FinanceTransfer.find({
    projectId: { $in: projectIds },
    status: { $in: ['paid_pending_confirm', 'disputed'] },
  }).lean();

  const items: PendingActionItem[] = [];
  for (const tr of transfers) {
    const ctx = byId.get(String(tr.projectId));
    if (!ctx) continue;
    const isStrict = ctx.permissions.has('finance:manage');
    const isToMe = tr.toParty.kind === 'user' && String(tr.toParty.id) === userId;
    const isFromMe = tr.fromParty.kind === 'user' && String(tr.fromParty.id) === userId;
    if (!isStrict && !isToMe && !isFromMe) continue;

    const amtText = `¥${(tr.amountCents / 100).toFixed(2)}`;
    if (tr.status === 'disputed') {
      items.push({
        id: `transfer:${tr._id}`,
        projectId: ctx.projectIdStr,
        projectName: ctx.project.name,
        timezone: ctx.project.timezone || 'Asia/Shanghai',
        module: 'finance_transfers',
        bucket: 'confirm_me',
        sourceType: 'finance_transfer',
        sourceId: String(tr._id),
        title: `争议转款待核对（${amtText}）`,
        detail: tr.disputeReason || '请核对并裁决或冲销',
        actionLabel: '去财务核对',
        href: `/p/${ctx.projectIdStr}?tab=finance`,
        dueAt: null,
        isOverdue: false,
        subCount: 1,
      });
    } else if (isToMe) {
      items.push({
        id: `transfer:${tr._id}`,
        projectId: ctx.projectIdStr,
        projectName: ctx.project.name,
        timezone: ctx.project.timezone || 'Asia/Shanghai',
        module: 'finance_transfers',
        bucket: 'confirm_me',
        sourceType: 'finance_transfer',
        sourceId: String(tr._id),
        title: `待我确认收讫（${amtText}）`,
        detail: tr.note || '请核对收款并确认收讫',
        actionLabel: '去确认收讫',
        href: `/p/${ctx.projectIdStr}?tab=finance`,
        dueAt: null,
        isOverdue: false,
        subCount: 1,
      });
    } else if (isFromMe || isStrict) {
      items.push({
        id: `transfer:${tr._id}`,
        projectId: ctx.projectIdStr,
        projectName: ctx.project.name,
        timezone: ctx.project.timezone || 'Asia/Shanghai',
        module: 'finance_transfers',
        bucket: 'waiting_others',
        sourceType: 'finance_transfer',
        sourceId: String(tr._id),
        title: `待对方确认收讫（${amtText}）`,
        detail: tr.note || '已登记实付，等待对方收讫',
        actionLabel: '查看转款',
        href: `/p/${ctx.projectIdStr}?tab=finance`,
        dueAt: null,
        isOverdue: false,
        subCount: 1,
      });
    }
  }
  return items;
};

const ADAPTERS: [PendingModuleKey, ModuleAdapter][] = [
  ['todos', todosAdapter],
  ['work', workAdapter],
  ['stage_signups', stageSignupsAdapter],
  ['stage_deliverables', stageDeliverablesAdapter],
  ['stage_acks', stageAcksAdapter],
  ['intake_batches', intakeBatchesAdapter],
  ['materials_delivery', materialsDeliveryAdapter],
  ['finance_transfers', financeTransfersAdapter],
];

export async function buildMyPendingActions(input: {
  userId: string;
  isSuperAdmin: boolean;
  projectIdFilter?: string;
  bucketFilter?: PendingBucket;
  moduleFilter?: PendingModuleKey;
}): Promise<PendingActionsResult> {
  const memberships = await Membership.find({
    userId: new Types.ObjectId(input.userId),
    ...ACTIVE_MEMBERSHIP_FILTER,
  }).lean();
  if (!memberships.length) {
    return {
      totals: { total: 0, overdue_soon: 0, confirm_me: 0, waiting_others: 0 },
      degradedModules: [],
      groups: [],
    };
  }

  let projectIds = memberships.map((m) => m.projectId);
  if (input.projectIdFilter) {
    if (!Types.ObjectId.isValid(input.projectIdFilter)) {
      return {
        totals: { total: 0, overdue_soon: 0, confirm_me: 0, waiting_others: 0 },
        degradedModules: [],
        groups: [],
      };
    }
    projectIds = projectIds.filter((id) => String(id) === input.projectIdFilter);
  }
  if (!projectIds.length) {
    return {
      totals: { total: 0, overdue_soon: 0, confirm_me: 0, waiting_others: 0 },
      degradedModules: [],
      groups: [],
    };
  }

  const projects = await Project.find({
    _id: { $in: projectIds },
    status: { $nin: ['archived'] },
  }).lean();
  const roleByProject = new Map(memberships.map((m) => [String(m.projectId), m.roleName]));

  const projectContexts: ProjectAuthCtx[] = projects.map((proj) => {
    const roleName = roleByProject.get(String(proj._id));
    const role = proj.roles.find((r) => r.name === roleName);
    const perms = new Set<string>(role?.permissions ?? []);
    if (input.isSuperAdmin) {
      for (const p of ['project:manage', 'member:manage', 'role:manage', 'todo:create', 'todo:manage', 'todo:complete', 'file:upload', 'finance:manage', 'finance:add', 'materials:manage', 'accounts:manage', 'work:manage', 'announcement:manage', 'tools:manage', 'lostfound:manage']) {
        perms.add(p);
      }
    }
    return {
      project: proj as IProject & { _id: Types.ObjectId },
      projectIdStr: String(proj._id),
      permissions: perms,
    };
  });

  if (!projectContexts.length) {
    return {
      totals: { total: 0, overdue_soon: 0, confirm_me: 0, waiting_others: 0 },
      degradedModules: [],
      groups: [],
    };
  }

  const targetAdapters = input.moduleFilter
    ? ADAPTERS.filter(([k]) => k === input.moduleFilter)
    : ADAPTERS;

  const settled = await Promise.allSettled(
    targetAdapters.map(async ([mod, fn]) => {
      if (testFaultModule === mod) throw new Error(`Injected test fault for ${mod}`);
      return { mod, items: await fn(input.userId, projectContexts) };
    }),
  );

  const degradedModules: PendingModuleKey[] = [];
  const rawItems: PendingActionItem[] = [];

  settled.forEach((res, idx) => {
    const mod = targetAdapters[idx][0];
    if (res.status === 'fulfilled') {
      rawItems.push(...res.value.items);
    } else {
      degradedModules.push(mod);
    }
  });

  // 按 (projectId, sourceType, sourceId) 去重
  const dedup = new Map<string, PendingActionItem>();
  for (const item of rawItems) {
    const key = `${item.projectId}:${item.sourceType}:${item.sourceId}`;
    if (!dedup.has(key)) dedup.set(key, item);
  }

  let finalItems = [...dedup.values()];
  if (input.bucketFilter) {
    finalItems = finalItems.filter((it) => it.bucket === input.bucketFilter);
  }

  const bucketRank: Record<PendingBucket, number> = { overdue_soon: 0, confirm_me: 1, waiting_others: 2 };
  finalItems.sort((a, b) => {
    const br = bucketRank[a.bucket] - bucketRank[b.bucket];
    if (br !== 0) return br;
    if (a.isOverdue !== b.isOverdue) return a.isOverdue ? -1 : 1;
    if (a.dueAt && b.dueAt) return a.dueAt.localeCompare(b.dueAt);
    if (a.dueAt) return -1;
    if (b.dueAt) return 1;
    return a.title.localeCompare(b.title);
  });

  const groupMap = new Map<string, PendingProjectGroup>();
  for (const ctx of projectContexts) {
    groupMap.set(ctx.projectIdStr, {
      projectId: ctx.projectIdStr,
      projectName: ctx.project.name,
      timezone: ctx.project.timezone || 'Asia/Shanghai',
      counts: { total: 0, overdue_soon: 0, confirm_me: 0, waiting_others: 0 },
      items: [],
    });
  }

  const totals = { total: 0, overdue_soon: 0, confirm_me: 0, waiting_others: 0 };
  for (const item of finalItems) {
    const grp = groupMap.get(item.projectId);
    if (!grp) continue;
    grp.items.push(item);
    grp.counts.total += 1;
    grp.counts[item.bucket] += 1;
    totals.total += 1;
    totals[item.bucket] += 1;
  }

  const groups = [...groupMap.values()].filter((g) => g.items.length > 0);
  return { totals, degradedModules, groups };
}
