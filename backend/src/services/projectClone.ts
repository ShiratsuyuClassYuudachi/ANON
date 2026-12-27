import { Types } from 'mongoose';
import { Membership } from '../models/Membership';
import { PhysicalCategory } from '../models/PhysicalCategory';
import { PhysicalItem } from '../models/PhysicalItem';
import { Project, defaultStages, type IProject } from '../models/Project';
import { ProjectCloneJob, type CloneModuleResult } from '../models/ProjectCloneJob';
import { ResourceType } from '../models/ResourceType';
import { StageSignup, defaultFormConfig } from '../models/StageSignup';
import { Todo } from '../models/Todo';
import { WorkModule } from '../models/WorkModule';
import { PRESET_ROLES } from './permissions';
import { applyCalendarOffset, computeCalendarOffset } from './template';
import { AppError } from '../utils/errors';

export type CloneModuleKey = 'stages' | 'work' | 'stage_signups' | 'materials' | 'physical' | 'todos';

export const ALL_CLONE_MODULES: CloneModuleKey[] = [
  'stages',
  'work',
  'stage_signups',
  'materials',
  'physical',
  'todos',
];

export const EXCLUDED_PRIVATE_ITEMS = [
  '团队成员列表、未注册人员档案（ExternalMember）与全部联系方式',
  'QQ 通知群绑定、个人绑定与舞台群授权',
  '项目邀请链接、API 密钥与自定义工具密钥',
  '全部历史财务流水、凭证附件、结算快照与实付转款',
  '全部实际文件、设计稿版本、试演视频与正式音视频',
  '历史舞台报名行、审片投票、回执令牌、流程单实际执行记录与公开分享令牌',
];

export interface CloneInput {
  name: string;
  description?: string;
  targetStartDate?: Date | null;
  targetEndDate?: Date | null;
  timezone?: string;
  modules: CloneModuleKey[];
}

export interface CloneTodoDatePreview {
  title: string;
  category: string;
  sourceDueAt: string | null;
  targetDueAt: string | null;
  anchor: 'start' | 'end' | null;
  offsetDays: number | null;
  isPastWarning: boolean;
}

export interface ClonePreviewResult {
  sourceProjectId: string;
  sourceProjectName: string;
  targetName: string;
  targetStartDate: string | null;
  targetEndDate: string | null;
  timezone: string;
  selectedModules: CloneModuleKey[];
  counts: Record<CloneModuleKey, number>;
  todoDatePreviews: CloneTodoDatePreview[];
  pastDateWarningCount: number;
  unassignedSummary: {
    todosWithoutAssignee: number;
    workModulesWithoutAssignee: number;
    physicalItemsWithoutResponsible: number;
  };
  excludedItems: string[];
}

export function parseCloneModules(raw: unknown): CloneModuleKey[] {
  if (!Array.isArray(raw)) throw new AppError(400, 'bad_request', 'modules 必须为数组');
  const set = new Set<CloneModuleKey>();
  for (const item of raw) {
    if (typeof item === 'string' && (ALL_CLONE_MODULES as string[]).includes(item)) {
      set.add(item as CloneModuleKey);
    }
  }
  return [...set];
}

function shiftDateForClone(
  srcDate: Date | undefined | null,
  sourceProject: Pick<IProject, 'startDate' | 'endDate' | 'timezone'>,
  targetStart: Date | null,
  targetEnd: Date | null,
  targetTz: string,
): { date: Date | null; anchor: 'start' | 'end' | null; offsetDays: number | null } {
  if (!srcDate) return { date: null, anchor: null, offsetDays: null };
  const srcTz = sourceProject.timezone || 'Asia/Shanghai';
  // 优先用开展日 startDate，缺失时用 endDate
  if (sourceProject.startDate && targetStart) {
    const off = computeCalendarOffset(srcDate, sourceProject.startDate, 'start', srcTz);
    return {
      date: applyCalendarOffset(targetStart, off, targetTz),
      anchor: 'start',
      offsetDays: off.offsetDays,
    };
  }
  if (sourceProject.endDate && targetEnd) {
    const off = computeCalendarOffset(srcDate, sourceProject.endDate, 'end', srcTz);
    return {
      date: applyCalendarOffset(targetEnd, off, targetTz),
      anchor: 'end',
      offsetDays: off.offsetDays,
    };
  }
  return { date: null, anchor: null, offsetDays: null };
}

/** 只读预览：严禁写任何集合 */
export async function previewProjectClone(
  sourceProject: IProject & { _id: Types.ObjectId },
  input: CloneInput,
): Promise<ClonePreviewResult> {
  const pid = sourceProject._id;
  const tz = input.timezone?.trim() || sourceProject.timezone || 'Asia/Shanghai';
  const targetStart = input.targetStartDate ?? null;
  const targetEnd = input.targetEndDate ?? null;
  const selected = new Set(input.modules);

  const [workList, signupList, resTypes, physCats, physItems, todos] = await Promise.all([
    selected.has('work') ? WorkModule.find({ projectId: pid }).lean() : Promise.resolve([]),
    selected.has('stage_signups') ? StageSignup.find({ projectId: pid }).lean() : Promise.resolve([]),
    selected.has('materials') ? ResourceType.find({ projectId: pid }).lean() : Promise.resolve([]),
    selected.has('physical') ? PhysicalCategory.find({ projectId: pid }).lean() : Promise.resolve([]),
    selected.has('physical') ? PhysicalItem.find({ projectId: pid }).lean() : Promise.resolve([]),
    selected.has('todos') ? Todo.find({ projectId: pid }).sort({ createdAt: 1 }).lean() : Promise.resolve([]),
  ]);

  const nowMs = Date.now();
  const todoDatePreviews: CloneTodoDatePreview[] = todos.map((t) => {
    const srcDue = t.dueAt ?? t.nodeAt ?? null;
    const shifted = shiftDateForClone(srcDue, sourceProject, targetStart, targetEnd, tz);
    const isPastWarning = !!shifted.date && shifted.date.getTime() < nowMs;
    return {
      title: t.title,
      category: t.category ?? '',
      sourceDueAt: srcDue ? srcDue.toISOString() : null,
      targetDueAt: shifted.date ? shifted.date.toISOString() : null,
      anchor: shifted.anchor,
      offsetDays: shifted.offsetDays,
      isPastWarning,
    };
  });

  return {
    sourceProjectId: String(pid),
    sourceProjectName: sourceProject.name,
    targetName: input.name,
    targetStartDate: targetStart ? targetStart.toISOString() : null,
    targetEndDate: targetEnd ? targetEnd.toISOString() : null,
    timezone: tz,
    selectedModules: input.modules,
    counts: {
      stages: selected.has('stages') ? (sourceProject.stages?.length ?? 0) : 0,
      work: workList.length,
      stage_signups: signupList.length,
      materials: resTypes.length,
      physical: physCats.length + physItems.length,
      todos: todos.length,
    },
    todoDatePreviews,
    pastDateWarningCount: todoDatePreviews.filter((x) => x.isPastWarning).length,
    unassignedSummary: {
      todosWithoutAssignee: todos.length,
      workModulesWithoutAssignee: workList.length,
      physicalItemsWithoutResponsible: physItems.length,
    },
    excludedItems: EXCLUDED_PRIVATE_ITEMS,
  };
}

/** 幂等应用：按 clientOpId 防重，仅复制白名单结构，绝不带入私密/历史业务数据 */
export async function applyProjectClone(input: {
  sourceProject: IProject & { _id: Types.ObjectId };
  userId: Types.ObjectId;
  isTrial: boolean;
  clientOpId: string;
  clone: CloneInput;
}) {
  const { sourceProject, userId, isTrial, clientOpId, clone } = input;
  const existingJob = await ProjectCloneJob.findOne({ createdBy: userId, clientOpId });
  if (existingJob && existingJob.targetProjectId) {
    const existingProj = await Project.findById(existingJob.targetProjectId);
    if (existingProj) {
      return { deduplicated: true, job: existingJob, project: existingProj };
    }
  }

  const selected = new Set(clone.modules);
  const tz = clone.timezone?.trim() || sourceProject.timezone || 'Asia/Shanghai';
  const targetStart = clone.targetStartDate ?? null;
  const targetEnd = clone.targetEndDate ?? null;

  // 创建幂等任务占位（唯一索引拦截并发双建）
  let job = existingJob;
  if (!job) {
    try {
      job = await ProjectCloneJob.create({
        createdBy: userId,
        clientOpId,
        sourceProjectId: sourceProject._id,
        targetProjectId: null,
        status: 'running',
        modules: {},
      });
    } catch (error) {
      if ((error as { code?: number })?.code === 11000) {
        const dup = await ProjectCloneJob.findOne({ createdBy: userId, clientOpId });
        if (dup?.targetProjectId) {
          const proj = await Project.findById(dup.targetProjectId);
          if (proj) return { deduplicated: true, job: dup, project: proj };
        }
        throw new AppError(409, 'clone_in_progress', '相同复制请求正在执行中，请稍候刷新');
      }
      throw error;
    }
  }

  const stages = selected.has('stages') && sourceProject.stages?.length
    ? [...sourceProject.stages]
        .sort((a, b) => a.order - b.order)
        .map((s, idx) => ({ name: s.name, order: idx, completedAt: undefined, note: s.note ?? '' }))
    : defaultStages();

  // 角色名映射沿用预置角色结构（不复制任何成员与群绑定）
  const newProject = await Project.create({
    name: clone.name,
    description: clone.description !== undefined ? clone.description : '',
    startDate: targetStart ?? undefined,
    endDate: targetEnd ?? undefined,
    timezone: tz,
    createdBy: userId,
    isTrial,
    roles: PRESET_ROLES.map((r) => ({ ...r, permissions: [...r.permissions] })),
    stages,
    qqGroups: [],
  });
  await Membership.create({ projectId: newProject._id, userId, roleName: '主办' });

  job.targetProjectId = newProject._id;
  const moduleResults: Record<string, CloneModuleResult> = {
    stages: { status: selected.has('stages') ? 'completed' : 'skipped', count: selected.has('stages') ? stages.length : 0 },
  };
  const validRoleNames = new Set(newProject.roles.map((r) => r.name));

  // 1. 现场岗位结构（清空人员与签到）
  if (selected.has('work')) {
    try {
      const srcWorks = await WorkModule.find({ projectId: sourceProject._id }).lean();
      if (srcWorks.length) {
        await WorkModule.insertMany(
          srcWorks.map((w) => ({
            projectId: newProject._id,
            name: w.name,
            description: w.description ?? '',
            location: w.location ?? '',
            requiredCount: w.requiredCount ?? 1,
            startAt: shiftDateForClone(w.startAt, sourceProject, targetStart, targetEnd, tz).date ?? undefined,
            endAt: shiftDateForClone(w.endAt, sourceProject, targetStart, targetEnd, tz).date ?? undefined,
            assignees: [],
            externalAssignees: [],
            createdBy: userId,
          })),
        );
      }
      moduleResults.work = { status: 'completed', count: srcWorks.length };
    } catch (error) {
      moduleResults.work = { status: 'failed', count: 0, error: (error as Error).message };
    }
  } else {
    moduleResults.work = { status: 'skipped', count: 0 };
  }

  // 2. 舞台报名结构（默认强制关闭对外报名，清空报名行、委派与授权）
  if (selected.has('stage_signups')) {
    try {
      const srcSignups = await StageSignup.find({ projectId: sourceProject._id }).lean();
      for (const s of srcSignups) {
        const baseCfg = s.formConfig ?? defaultFormConfig();
        const shiftedStart = shiftDateForClone(s.startAt, sourceProject, targetStart, targetEnd, tz).date ?? targetStart ?? s.startAt;
        const durationMs = Math.max(60_000, new Date(s.endAt).getTime() - new Date(s.startAt).getTime());
        const shiftedEnd = shiftDateForClone(s.endAt, sourceProject, targetStart, targetEnd, tz).date ?? new Date(shiftedStart.getTime() + durationMs);
        await StageSignup.create({
          projectId: newProject._id,
          name: s.name,
          startAt: shiftedStart,
          endAt: shiftedEnd,
          codePrefix: s.codePrefix || 'S',
          nextItemSeq: 1,
          note: s.note ?? '',
          rev: 1,
          assignments: { managerUserIds: [], reviewerUserIds: [], deciderUserIds: [] },
          formConfig: {
            enabled: false, // 强制关闭对外报名
            version: 1,
            submitDeadlineAt: null,
            allowedProgramTypes: [...(baseCfg.allowedProgramTypes ?? [])],
            fieldVisibility: { ...baseCfg.fieldVisibility },
            auditionMode: baseCfg.auditionMode ?? 'both',
            privacyNotice: baseCfg.privacyNotice ?? defaultFormConfig().privacyNotice,
            retentionDays: baseCfg.retentionDays ?? 30,
            maxBatchStorageMb: baseCfg.maxBatchStorageMb ?? 2048,
          },
          items: [],
          createdBy: userId,
        });
      }
      moduleResults.stage_signups = { status: 'completed', count: srcSignups.length };
    } catch (error) {
      moduleResults.stage_signups = { status: 'failed', count: 0, error: (error as Error).message };
    }
  } else {
    moduleResults.stage_signups = { status: 'skipped', count: 0 };
  }

  // 3. 物料两层分类结构（oldId -> newId 重映射 parentId，仅保留匹配角色名可见性，清空 userIds，不复制文件）
  if (selected.has('materials')) {
    try {
      const srcTypes = await ResourceType.find({ projectId: sourceProject._id }).lean();
      const idMap = new Map<string, Types.ObjectId>();
      const roots = srcTypes.filter((t) => !t.parentId);
      const children = srcTypes.filter((t) => !!t.parentId);
      for (const t of roots) {
        const nid = new Types.ObjectId();
        idMap.set(String(t._id), nid);
        await ResourceType.create({
          _id: nid,
          projectId: newProject._id,
          name: t.name,
          parentId: null,
          visibility: {
            userIds: [],
            roleNames: (t.visibility?.roleNames ?? []).filter((rn) => validRoleNames.has(rn)),
          },
        });
      }
      for (const t of children) {
        const nid = new Types.ObjectId();
        const mappedParent = idMap.get(String(t.parentId)) ?? null;
        idMap.set(String(t._id), nid);
        await ResourceType.create({
          _id: nid,
          projectId: newProject._id,
          name: t.name,
          parentId: mappedParent,
          visibility: {
            userIds: [],
            roleNames: (t.visibility?.roleNames ?? []).filter((rn) => validRoleNames.has(rn)),
          },
        });
      }
      moduleResults.materials = { status: 'completed', count: srcTypes.length };
    } catch (error) {
      moduleResults.materials = { status: 'failed', count: 0, error: (error as Error).message };
    }
  } else {
    moduleResults.materials = { status: 'skipped', count: 0 };
  }

  // 4. 实物分类与计划清单（在库/使用/损耗全归零，状态置 planned，清空负责人）
  if (selected.has('physical')) {
    try {
      const [srcCats, srcItems] = await Promise.all([
        PhysicalCategory.find({ projectId: sourceProject._id }).sort({ order: 1 }).lean(),
        PhysicalItem.find({ projectId: sourceProject._id }).lean(),
      ]);
      const catMap = new Map<string, Types.ObjectId>();
      for (const c of srcCats) {
        const nid = new Types.ObjectId();
        catMap.set(String(c._id), nid);
        await PhysicalCategory.create({
          _id: nid,
          projectId: newProject._id,
          name: c.name,
          order: c.order,
        });
      }
      let itemCount = 0;
      for (const it of srcItems) {
        const mappedCat = catMap.get(String(it.categoryId));
        if (!mappedCat) continue;
        await PhysicalItem.create({
          projectId: newProject._id,
          categoryId: mappedCat,
          name: it.name,
          spec: it.spec ?? '',
          unit: it.unit || '件',
          plannedQty: it.plannedQty ?? 0,
          onHandQty: 0,
          usedQty: 0,
          lostQty: 0,
          status: 'planned',
          responsibleId: null,
          responsibleExternalMemberId: null,
          appliedReceiptIds: [],
          location: it.location ?? '',
          tags: [...(it.tags ?? [])],
          note: '',
          createdBy: userId,
        });
        itemCount++;
      }
      moduleResults.physical = { status: 'completed', count: srcCats.length + itemCount };
    } catch (error) {
      moduleResults.physical = { status: 'failed', count: 0, error: (error as Error).message };
    }
  } else {
    moduleResults.physical = { status: 'skipped', count: 0 };
  }

  // 5. 待办结构与时区日历偏移换算（清空负责人、进度与附件）
  if (selected.has('todos')) {
    try {
      const srcTodos = await Todo.find({ projectId: sourceProject._id }).sort({ createdAt: 1 }).lean();
      if (srcTodos.length) {
        await Todo.insertMany(
          srcTodos.map((t) => ({
            projectId: newProject._id,
            title: t.title,
            category: t.category ?? '',
            note: t.note ?? '',
            assigneeIds: [],
            externalAssigneeIds: [],
            nodeAt: shiftDateForClone(t.nodeAt, sourceProject, targetStart, targetEnd, tz).date ?? undefined,
            dueAt: shiftDateForClone(t.dueAt, sourceProject, targetStart, targetEnd, tz).date ?? undefined,
            remindAt: shiftDateForClone(t.remindAt, sourceProject, targetStart, targetEnd, tz).date ?? undefined,
            status: 'open',
            attachments: [],
            updates: [],
            createdBy: userId,
          })),
        );
      }
      moduleResults.todos = { status: 'completed', count: srcTodos.length };
    } catch (error) {
      moduleResults.todos = { status: 'failed', count: 0, error: (error as Error).message };
    }
  } else {
    moduleResults.todos = { status: 'skipped', count: 0 };
  }

  const anyFailed = Object.values(moduleResults).some((r) => r.status === 'failed');
  job.modules = moduleResults;
  job.status = anyFailed ? 'partial' : 'completed';
  await job.save();

  return { deduplicated: false, job, project: newProject };
}
