import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { useSearchParams } from 'react-router-dom';
import {
  DndContext,
  KeyboardSensor,
  PointerSensor,
  closestCenter,
  useSensor,
  useSensors,
  type DragEndEvent,
} from '@dnd-kit/core';
import {
  SortableContext,
  arrayMove,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import {
  ArrowLeft,
  ClipboardCopy,
  Download,
  Eye,
  GripVertical,
  Image,
  Link2,
  MonitorPlay,
  MoreHorizontal,
  PackageCheck,
  Paperclip,
  Plus,
  Rocket,
  ShieldCheck,
} from 'lucide-react';
import { toast } from 'sonner';
import { api, downloadFile } from '../../../api/client';
import { useAuth } from '../../../auth';
import { fmtLocal, toLocalInput } from '../../../lib/datetime';
import type { Member, ProjectDetail, StageRundown, StageRundownItem, StageRundownSummary, StageSyncProposal } from '../../../types';
import { FormOverlay } from '@/components/FormOverlay';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Skeleton } from '@/components/ui/skeleton';
import ProgramFormDialog from './ProgramFormDialog';
import ExecutionPanel from './ExecutionPanel';
import ScreenShareDialog from './ScreenShareDialog';
import StageClaimLinksDialog from './StageClaimLinksDialog';
import StageSyncPreviewDialog from './StageSyncPreviewDialog';
import DeliverablesDrawer from './DeliverablesDrawer';
import PostAssignmentsDialog from './PostAssignmentsDialog';
import ReleasePublishDialog from './ReleasePublishDialog';
import ConsoleMediaPackDialog from './ConsoleMediaPackDialog';
import StageLookupView from './StageLookupView';
import { computeExecution, type ExecComputed } from './rundownExecution';
import { computeSchedule, copyRundownText, exportRundownImage, exportRundownText, hhmm, RUNDOWN_COLUMNS, scheduleEndLabel } from './rundownExport';

interface Props {
  project: ProjectDetail;
  members?: Member[];
  myPermissions: string[];
}

/** Rundown 新建/编辑信息表单 */
function RundownFormDialog({
  open,
  onOpenChange,
  base,
  rundown,
  lockStartAt = false,
  onSaved,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  base: string;
  rundown?: StageRundownSummary | null;
  /** 执行中锁定开始时间（提交时省略 startAt，后端对 startAt 修改 409） */
  lockStartAt?: boolean;
  onSaved: (id: string) => void;
}) {
  const [name, setName] = useState('');
  const [startAt, setStartAt] = useState('');
  const [note, setNote] = useState('');
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!open) return;
    setName(rundown?.name ?? '');
    setStartAt(rundown ? toLocalInput(rundown.startAt) : '');
    setNote(rundown?.note ?? '');
  }, [open, rundown]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    setSubmitting(true);
    try {
      const body: { name: string; startAt?: string; note: string } = { name: name.trim(), note: note.trim() };
      if (!lockStartAt) body.startAt = new Date(startAt).toISOString();
      const res = rundown
        ? await api<{ rundown: StageRundown }>(`${base}/${rundown.id}`, { method: 'PATCH', body })
        : await api<{ rundown: StageRundown }>(base, { body });
      toast.success(rundown ? '流程单已更新' : '流程单已创建');
      onOpenChange(false);
      onSaved(res.rundown.id);
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <FormOverlay open={open} onOpenChange={onOpenChange} title={rundown ? '编辑流程单信息' : '新建流程单'}>
      <form className="space-y-4" onSubmit={submit}>
        <div className="space-y-1.5">
          <Label htmlFor="rundown-name">名称</Label>
          <Input id="rundown-name" required placeholder="如 Day1 主舞台" value={name} onChange={(e) => setName(e.target.value)} />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="rundown-start">开始时间</Label>
          <Input id="rundown-start" type="datetime-local" required value={startAt} onChange={(e) => setStartAt(e.target.value)} disabled={lockStartAt} />
          {lockStartAt && (
            <p className="text-xs text-muted-foreground">执行中不可修改开始时间，请先结束或重置执行</p>
          )}
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="rundown-note">备注</Label>
          <Input id="rundown-note" value={note} onChange={(e) => setNote(e.target.value)} />
        </div>
        <Button type="submit" className="w-full" disabled={submitting}>
          {submitting ? '提交中…' : rundown ? '保存' : '创建'}
        </Button>
      </form>
    </FormOverlay>
  );
}

/** 单个节目行（可排序） */
function SortableProgramRow({
  index,
  scheduled,
  canManage,
  locked,
  sortable,
  exec,
  onEdit,
  onDelete,
  onOpenDeliverables,
}: {
  index: number;
  scheduled: StageRundownItem & { start: Date; end: Date };
  canManage: boolean;
  /** 执行中锁定编排：不渲染编辑/删除菜单 */
  locked: boolean;
  /** 可拖拽排序：执行中仅未执行节目可拖（已演/在演位置锁定） */
  sortable: boolean;
  exec?: ExecComputed<StageRundownItem>;
  onEdit: () => void;
  onDelete: () => void;
  onOpenDeliverables?: () => void;
}) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: scheduled.id,
    disabled: !sortable,
  });
  const contacts = scheduled.participants.filter((p) => p.contact);
  // 未执行节目行时间实时级联：徽章显示推算区间（推晚琥珀描边/提前绿色描边），原计划降为下行小字基准
  const upcomingExec = exec && exec.state === 'upcoming' ? exec : null;
  const rangeStart = upcomingExec ? upcomingExec.projectedStart : scheduled.start;
  const rangeEnd = upcomingExec ? upcomingExec.projectedEnd : scheduled.end;
  const livePushed =
    upcomingExec !== null && upcomingExec.projectedStart.getTime() > upcomingExec.expectedStart.getTime();
  const liveEarlier =
    upcomingExec !== null && upcomingExec.projectedStart.getTime() < upcomingExec.expectedStart.getTime();
  return (
    <div
      ref={setNodeRef}
      style={{ transform: CSS.Transform.toString(transform), transition }}
      className={`flex items-start gap-2.5 bg-background py-3.5 ${isDragging ? 'relative z-10 opacity-80' : ''}`}
    >
      {canManage && sortable && (
        <button
          className="mt-1 shrink-0 cursor-grab touch-none text-muted-foreground hover:text-foreground"
          aria-label={`拖动排序 ${scheduled.name}`}
          {...attributes}
          {...listeners}
        >
          <GripVertical className="size-4" />
        </button>
      )}
      <span className="mt-1 w-6 shrink-0 text-center text-sm text-muted-foreground tabular-nums">{index + 1}</span>
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex flex-wrap items-center gap-2">
          <Badge
            variant="secondary"
            className={`font-mono tabular-nums ${
              livePushed
                ? 'border-warning text-warning'
                : liveEarlier
                  ? 'border-success text-success'
                  : ''
            }`}
          >
            {hhmm(rangeStart)}–{hhmm(rangeEnd)}
          </Badge>
          {scheduled.origin?.signupCode && (
            <Badge variant="outline" className="font-mono text-[11px]">
              {scheduled.origin.signupCode}
            </Badge>
          )}
          <span className="text-balance font-medium">{scheduled.name}</span>
          <span className="text-sm text-muted-foreground tabular-nums">{scheduled.durationMin} 分钟</span>
          {(scheduled.changeoverMin ?? 0) > 0 && (
            <Badge variant="outline" className="text-[11px] tabular-nums">
              换台 {scheduled.changeoverMin} 分
            </Badge>
          )}
          {exec?.state === 'current' && <Badge>执行中</Badge>}
          {exec?.state === 'done' && (
            <Badge variant="success">已完成</Badge>
          )}
        </div>
        {scheduled.cueNote && (
          <p className="text-pretty text-xs text-primary">控台：{scheduled.cueNote}</p>
        )}
        {exec?.state === 'done' && exec.actualStart && (
          <p className="text-xs text-muted-foreground tabular-nums">
            实际 {hhmm(exec.actualStart)}–{exec.actualEnd ? hhmm(exec.actualEnd) : '—'}
          </p>
        )}
        {upcomingExec !== null && upcomingExec.projectedStart.getTime() !== upcomingExec.plannedStart.getTime() && (
          <p className="text-xs text-muted-foreground tabular-nums">
            计划 {hhmm(upcomingExec.plannedStart)}–{hhmm(upcomingExec.plannedEnd)}
          </p>
        )}
        {scheduled.participants.length > 0 && (
          <p className="text-sm text-muted-foreground">
            CN：{scheduled.participants.map((p) => p.cn).join('、')}
            {contacts.length > 0 && `（${contacts.map((p) => `${p.cn} ${p.contact}`).join('；')}）`}
          </p>
        )}
        {scheduled.note && <p className="text-pretty text-sm text-muted-foreground">{scheduled.note}</p>}
        {scheduled.origin && ((scheduled.adoptedDeliverables?.length ?? 0) > 0 || onOpenDeliverables) && (
          <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
            {(scheduled.adoptedDeliverables ?? []).map((d) => (
              <Badge key={d.deliverableId} variant="success" className="font-normal">
                <PackageCheck className="mr-1 size-3" />
                {d.title} v{d.adoptedVersion}
              </Badge>
            ))}
            {onOpenDeliverables && (
              <Button type="button" variant="outline" size="sm" className="h-6 px-2 text-xs" onClick={onOpenDeliverables}>
                正式件
              </Button>
            )}
          </div>
        )}
        {scheduled.attachments.length > 0 && (
          <div className="flex flex-wrap gap-1.5">
            {scheduled.attachments.map((a) => (
              <Button key={a.id} variant="outline" size="sm" onClick={() => downloadFile(a.id, a.filename)}>
                <Paperclip className="size-3.5" /> {a.filename}
              </Button>
            ))}
          </div>
        )}
      </div>
      {canManage && !locked && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="icon" aria-label={`节目操作 ${scheduled.name}`}>
              <MoreHorizontal className="size-4" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem onClick={onEdit}>编辑</DropdownMenuItem>
            <DropdownMenuItem className="text-destructive" onClick={onDelete}>删除</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </div>
  );
}

export default function StageRundownTool({ project, members = [], myPermissions }: Props) {
  const { user } = useAuth();
  const canManage = myPermissions.includes('project:manage') || myPermissions.includes('tools:manage');
  const base = `/api/projects/${project.id}/stage-rundowns`;
  const [searchParams, setSearchParams] = useSearchParams();

  const [rundowns, setRundowns] = useState<StageRundownSummary[] | null>(null);
  const selected = searchParams.get('rid');
  const setSelected = useCallback(
    (rid: string | null) => {
      setSearchParams(
        (prev) => {
          const sp = new URLSearchParams(prev);
          sp.set('tool', 'stage-rundown');
          if (rid) sp.set('rid', rid);
          else sp.delete('rid');
          return sp;
        },
        { replace: true },
      );
    },
    [setSearchParams],
  );
  const [detail, setDetail] = useState<StageRundown | null>(null);
  const [proposals, setProposals] = useState<StageSyncProposal[]>([]);
  const [activeProposal, setActiveProposal] = useState<StageSyncProposal | null>(null);
  const [claimOpen, setClaimOpen] = useState(false);
  const [postAssignOpen, setPostAssignOpen] = useState(false);
  const [publishOpen, setPublishOpen] = useState(false);
  const [rollbackFromVersion, setRollbackFromVersion] = useState<number | null>(null);
  const [mediaPackOpen, setMediaPackOpen] = useState(false);
  const [lookupMode, setLookupMode] = useState(false);
  const [deliverablesTarget, setDeliverablesTarget] = useState<{
    signupId: string;
    itemId: string;
    itemCode: string;
    itemName: string;
  } | null>(null);

  // 执行中详情页 1s 时钟：驱动节目行预计时间与头卡预计结束实时级联
  const detailRunning = detail?.execution.status === 'running';
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    if (!detailRunning) return;
    const t = setInterval(() => setNow(new Date()), 1000);
    return () => clearInterval(t);
  }, [detailRunning]);

  const [formOpen, setFormOpen] = useState(false);
  const [editingRundown, setEditingRundown] = useState<StageRundownSummary | null>(null);
  const [deleteRundown, setDeleteRundown] = useState<StageRundownSummary | null>(null);

  const [programFormOpen, setProgramFormOpen] = useState(false);
  const [editingItem, setEditingItem] = useState<StageRundownItem | null>(null);
  const [deleteItem, setDeleteItem] = useState<StageRundownItem | null>(null);
  const [exportCols, setExportCols] = useState<string[]>(RUNDOWN_COLUMNS.map((c) => c.key));
  const [screenOpen, setScreenOpen] = useState(false);

  const toggleExportCol = (key: string) => {
    setExportCols((prev) => {
      if (prev.includes(key)) {
        if (prev.length === 1) {
          toast.error('至少保留一列');
          return prev;
        }
        return prev.filter((k) => k !== key);
      }
      // 恢复时按注册表顺序插入，保持列序稳定
      const next = [...prev, key];
      return RUNDOWN_COLUMNS.map((c) => c.key).filter((k) => next.includes(k));
    });
  };

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );

  const loadList = useCallback(async () => {
    const d = await api<{ rundowns: StageRundownSummary[] }>(base);
    setRundowns(d.rundowns);
  }, [base]);

  const loadDetail = useCallback(
    async (rid: string) => {
      const d = await api<{ rundown: StageRundown }>(`${base}/${rid}`);
      setDetail(d.rundown);
    },
    [base],
  );

  const loadProposals = useCallback(async () => {
    if (!canManage) return;
    try {
      const q = selected ? `?rundownId=${encodeURIComponent(selected)}` : '';
      const res = await api<{ proposals: StageSyncProposal[] }>(`${base}/sync-proposals${q}`);
      setProposals(res.proposals);
    } catch {
      // 忽略静默拉取失败
    }
  }, [base, canManage, selected]);

  useEffect(() => {
    loadList().catch((e) => toast.error(e.message));
  }, [loadList]);

  useEffect(() => {
    void loadProposals();
  }, [loadProposals]);

  useEffect(() => {
    if (selected) loadDetail(selected).catch((e) => toast.error(e.message));
    else setDetail(null);
  }, [selected, loadDetail]);

  const dismissProposal = async (pid: string) => {
    try {
      await api(`${base}/sync-proposals/${pid}/dismiss`, { method: 'POST' });
      toast.success('已忽略该待接收选单');
      void loadProposals();
    } catch (e) {
      toast.error((e as Error).message);
    }
  };

  const openDetail = (rid: string, enterLookup = false) => {
    setLookupMode(enterLookup);
    setSelected(rid);
  };

  const removeRundown = async () => {
    if (!deleteRundown) return;
    try {
      await api(`${base}/${deleteRundown.id}`, { method: 'DELETE' });
      toast.success('流程单已删除');
      setDeleteRundown(null);
      if (selected === deleteRundown.id) setSelected(null);
      await loadList();
    } catch (e) {
      toast.error((e as Error).message);
    }
  };

  const removeItem = async () => {
    if (!deleteItem || !detail) return;
    try {
      await api(`${base}/${detail.id}/items/${deleteItem.id}`, { method: 'DELETE' });
      toast.success('节目已删除');
      setDeleteItem(null);
      await loadDetail(detail.id);
    } catch (e) {
      toast.error((e as Error).message);
    }
  };

  const onDragEnd = async (event: DragEndEvent) => {
    const { active, over } = event;
    if (!detail || !over || active.id === over.id) return;
    const ids = detail.items.map((it) => it.id);
    let order: string[];
    if (detail.execution.status === 'running') {
      // 执行中：仅在未执行节目槽位内重排，已演/在演位置原样保留
      const states = new Map(
        computeExecution(detail.startAt, detail.items, detail.execution).map((c) => [c.item.id, c.state]),
      );
      const ups = ids.filter((id) => states.get(id) === 'upcoming');
      const from = ups.indexOf(String(active.id));
      const to = ups.indexOf(String(over.id));
      if (from < 0 || to < 0) return;
      const newUps = arrayMove(ups, from, to);
      let k = 0;
      order = ids.map((id) => (states.get(id) === 'upcoming' ? newUps[k++]! : id));
    } else {
      const from = ids.indexOf(String(active.id));
      const to = ids.indexOf(String(over.id));
      if (from < 0 || to < 0) return;
      order = arrayMove(ids, from, to);
    }
    // 乐观更新，失败回滚
    const byId = new Map(detail.items.map((it) => [it.id, it]));
    setDetail({ ...detail, items: order.map((id) => byId.get(id)!) });
    try {
      const res = await api<{ rundown: StageRundown }>(`${base}/${detail.id}/items/reorder`, {
        method: 'PATCH',
        body: { order },
      });
      setDetail(res.rundown);
    } catch (e) {
      toast.error((e as Error).message);
      await loadDetail(detail.id);
    }
  };

  // ---------- 详情视图 ----------
  if (selected && detail) {
    if (lookupMode) {
      const myPosts: ('console' | 'stagehand')[] = [];
      if (user && detail.postAssignments?.consoleUserIds?.includes(user.id)) myPosts.push('console');
      if (user && detail.postAssignments?.stagehandUserIds?.includes(user.id)) myPosts.push('stagehand');
      return (
        <StageLookupView
          projectId={project.id}
          rundownId={detail.id}
          rundownName={detail.name}
          canManage={canManage}
          myPosts={myPosts}
          backLabel="返回编排视图"
          onBack={() => setLookupMode(false)}
        />
      );
    }
    const scheduled = computeSchedule(detail.startAt, detail.items);
    // 与 scheduled 同算法同序，按下标配对执行态（now 驱动实时级联）
    const execList = computeExecution(detail.startAt, detail.items, detail.execution, now);
    const running = detail.execution.status === 'running';
    const total = detail.items.reduce((sum, it) => sum + it.durationMin, 0);
    const totalChangeover = detail.items.reduce((sum, it, i) => (i < detail.items.length - 1 ? sum + (it.changeoverMin ?? 0) : sum), 0);
    const unlinkedCount = detail.items.filter((it) => !it.origin).length;
    const rows = (
      <div className="divide-y border-y">
        {scheduled.map((it, i) => (
          <SortableProgramRow
            key={it.id}
            index={i}
            scheduled={it}
            canManage={canManage}
            locked={running}
            sortable={!running || execList[i].state === 'upcoming'}
            exec={execList[i]}
            onEdit={() => {
              setEditingItem(detail.items.find((x) => x.id === it.id) ?? null);
              setProgramFormOpen(true);
            }}
            onDelete={() => setDeleteItem(it)}
            onOpenDeliverables={
              it.origin
                ? () =>
                    setDeliverablesTarget({
                      signupId: it.origin!.signupId,
                      itemId: it.origin!.signupItemId,
                      itemCode: it.origin!.signupCode,
                      itemName: it.name,
                    })
                : undefined
            }
          />
        ))}
      </div>
    );
    return (
      <div className="space-y-3">
        <Button variant="ghost" size="sm" className="-ml-2" onClick={() => setSelected(null)}>
          <ArrowLeft className="size-4" /> 返回流程单列表
        </Button>

        <div className="space-y-3 border-b pb-4">
          <div className="flex items-start justify-between gap-2">
            <div className="space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="text-balance text-xl font-semibold tracking-tight">{detail.name}</h3>
                {(detail.latestReleaseVersion ?? 0) > 0 ? (
                  <Badge variant="success">定稿 v{detail.latestReleaseVersion}</Badge>
                ) : (
                  <Badge variant="outline">未发布定稿</Badge>
                )}
              </div>
              <p className="text-sm text-muted-foreground tabular-nums">
                开始 {fmtLocal(detail.startAt, true)} ｜ 预计结束{' '}
                {running && execList.length > 0
                  ? `${hhmm(execList[execList.length - 1].projectedEnd)}（实时推算）`
                  : scheduleEndLabel(detail.startAt, detail.items)}
              </p>
              <p className="text-sm text-muted-foreground tabular-nums">
                {detail.items.length} 个节目 · 共 {total} 分钟{totalChangeover > 0 ? `（另含换台 ${totalChangeover} 分钟）` : ''}
              </p>
              {detail.note && <p className="text-pretty text-sm text-muted-foreground">{detail.note}</p>}
            </div>
            {canManage && (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button variant="ghost" size="icon" aria-label="流程单操作">
                    <MoreHorizontal className="size-4" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuItem
                    onClick={() => {
                      setEditingRundown({
                        id: detail.id,
                        name: detail.name,
                        startAt: detail.startAt,
                        note: detail.note,
                        itemCount: detail.items.length,
                        totalDurationMin: total,
                        executionStatus: detail.execution.status,
                        createdAt: detail.createdAt,
                        updatedAt: detail.updatedAt,
                      });
                      setFormOpen(true);
                    }}
                  >
                    编辑信息
                  </DropdownMenuItem>
                  {!running && (
                    <DropdownMenuItem
                      className="text-destructive"
                      onClick={() =>
                        setDeleteRundown({
                          id: detail.id,
                          name: detail.name,
                          startAt: detail.startAt,
                          note: detail.note,
                          itemCount: detail.items.length,
                          totalDurationMin: total,
                          executionStatus: detail.execution.status,
                          createdAt: detail.createdAt,
                          updatedAt: detail.updatedAt,
                        })
                      }
                    >
                      删除
                    </DropdownMenuItem>
                  )}
                </DropdownMenuContent>
              </DropdownMenu>
            )}
          </div>
          <div className="flex flex-wrap gap-2">
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="outline" size="sm">
                  <Image className="size-4" /> 导出图片
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start">
                <DropdownMenuSub>
                  <DropdownMenuSubTrigger>导出列（{exportCols.length}）</DropdownMenuSubTrigger>
                  <DropdownMenuSubContent>
                    {RUNDOWN_COLUMNS.map((c) => (
                      <DropdownMenuCheckboxItem
                        key={c.key}
                        checked={exportCols.includes(c.key)}
                        onCheckedChange={() => toggleExportCol(c.key)}
                        onSelect={(e) => e.preventDefault()}
                      >
                        {c.label}
                      </DropdownMenuCheckboxItem>
                    ))}
                  </DropdownMenuSubContent>
                </DropdownMenuSub>
                <DropdownMenuItem onClick={() => exportRundownImage(detail, exportCols)}>
                  导出 PNG
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
            <Button variant="outline" size="sm" onClick={() => exportRundownText(detail)}>
              <Download className="size-4" /> 导出文本
            </Button>
            <Button variant="outline" size="sm" onClick={() => copyRundownText(detail)}>
              <ClipboardCopy className="size-4" /> 复制文本
            </Button>
            {canManage && !running && unlinkedCount > 0 && (
              <Button variant="outline" size="sm" onClick={() => setClaimOpen(true)}>
                <Link2 className="size-4" /> 认领报名关联（{unlinkedCount}）
              </Button>
            )}
            {canManage && (
              <>
                <Button
                  size="sm"
                  onClick={() => {
                    setRollbackFromVersion(null);
                    setPublishOpen(true);
                  }}
                >
                  <Rocket className="size-4" /> 发布定稿
                </Button>
                <Button variant="outline" size="sm" onClick={() => setPostAssignOpen(true)}>
                  <ShieldCheck className="size-4" /> 岗位委派
                </Button>
              </>
            )}
            {(detail.latestReleaseVersion ?? 0) > 0 && (
              <Button variant="outline" size="sm" onClick={() => setMediaPackOpen(true)}>
                <PackageCheck className="size-4" /> 播放包 / 分岗导出
              </Button>
            )}
            <Button variant="outline" size="sm" onClick={() => setLookupMode(true)}>
              <Eye className="size-4" /> 查看定稿
            </Button>
            {canManage && (
              <Button variant="outline" size="sm" onClick={() => setScreenOpen(true)}>
                <MonitorPlay className="size-4" /> 现场大屏
              </Button>
            )}
            {canManage && !running && (
              <Button
                size="sm"
                onClick={() => {
                  setEditingItem(null);
                  setProgramFormOpen(true);
                }}
              >
                <Plus className="size-4" /> 添加节目
              </Button>
            )}
          </div>
        </div>

        <ExecutionPanel projectId={project.id} rundown={detail} canManage={canManage} onChanged={setDetail} />

        {canManage && proposals.length > 0 && (
          <div className="space-y-2 rounded-md border border-primary/30 bg-primary/5 p-3 text-xs">
            <p className="font-medium">来自报名批次的待接收同步选单（{proposals.length}）</p>
            <div className="space-y-1.5">
              {proposals.map((p) => (
                <div key={p.id} className="flex flex-wrap items-center justify-between gap-2 rounded bg-background px-2.5 py-2">
                  <div className="min-w-0">
                    <span className="font-medium">{p.signupName}</span>
                    <span className="ml-1.5 text-muted-foreground">
                      {p.itemCount} 个已录用节目 · 由 {p.createdByName} 提交
                    </span>
                    {p.note && <p className="mt-0.5 text-muted-foreground">备注：{p.note}</p>}
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <Button type="button" size="sm" className="h-7 px-2 text-xs" onClick={() => setActiveProposal(p)}>
                      打开差异预览
                    </Button>
                    <Button type="button" variant="ghost" size="sm" className="h-7 px-2 text-xs" onClick={() => void dismissProposal(p.id)}>
                      忽略
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {detail.items.length === 0 ? (
          <div className="border-y py-10 text-center text-sm text-muted-foreground">
            暂无节目{canManage ? '，点击「添加节目」开始编排' : ''}
          </div>
        ) : canManage ? (
          <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={onDragEnd}>
            <SortableContext
              items={
                running
                  ? execList.filter((c) => c.state === 'upcoming').map((c) => c.item.id)
                  : detail.items.map((it) => it.id)
              }
              strategy={verticalListSortingStrategy}
            >
              {rows}
            </SortableContext>
          </DndContext>
        ) : (
          rows
        )}

        <ProgramFormDialog
          open={programFormOpen}
          onOpenChange={setProgramFormOpen}
          base={`${base}/${detail.id}`}
          item={editingItem}
          onSaved={() => loadDetail(detail.id)}
        />

        <RundownFormDialog
          open={formOpen}
          onOpenChange={setFormOpen}
          base={base}
          rundown={editingRundown}
          lockStartAt={running}
          onSaved={(rid) => {
            setEditingRundown(null);
            loadDetail(rid);
            loadList();
          }}
        />

        <ScreenShareDialog
          open={screenOpen}
          onOpenChange={setScreenOpen}
          base={base}
          rundownId={detail.id}
          latestReleaseVersion={detail.latestReleaseVersion ?? 0}
        />

        <PostAssignmentsDialog
          open={postAssignOpen}
          onOpenChange={setPostAssignOpen}
          base={base}
          rundown={detail}
          members={members}
          onSaved={(next) => {
            setDetail(next);
            void loadList();
          }}
        />

        <ReleasePublishDialog
          open={publishOpen}
          onOpenChange={(o) => {
            setPublishOpen(o);
            if (!o) setRollbackFromVersion(null);
          }}
          base={base}
          rundownId={detail.id}
          initialBasedOnVersion={rollbackFromVersion}
          onPublished={() => {
            void loadDetail(detail.id);
            void loadList();
          }}
        />

        <ConsoleMediaPackDialog
          open={mediaPackOpen}
          onOpenChange={setMediaPackOpen}
          base={base}
          rundownId={detail.id}
          canManage={canManage}
          isConsole={Boolean(user && detail.postAssignments?.consoleUserIds?.includes(user.id))}
          isStagehand={Boolean(user && detail.postAssignments?.stagehandUserIds?.includes(user.id))}
          onRequestRollback={(ver) => {
            setRollbackFromVersion(ver);
            setPublishOpen(true);
          }}
        />

        <StageClaimLinksDialog
          open={claimOpen}
          onOpenChange={setClaimOpen}
          base={base}
          rundownId={detail.id}
          onLinked={(next) => {
            setDetail(next);
            void loadList();
          }}
        />

        {activeProposal && (
          <StageSyncPreviewDialog
            open={!!activeProposal}
            onOpenChange={(o) => { if (!o) setActiveProposal(null); }}
            projectId={project.id}
            signupId={activeProposal.signupId}
            signupName={activeProposal.signupName}
            isStageAdmin={canManage}
            initialItemIds={activeProposal.itemIds}
            initialRundownId={activeProposal.targetRundownId ?? detail.id}
            proposalId={activeProposal.id}
            onSynced={(rid) => {
              void loadProposals();
              void loadList();
              if (rid) void loadDetail(rid);
            }}
            onNavigateToRundown={(rid) => setSelected(rid)}
          />
        )}

        <AlertDialog open={!!deleteRundown} onOpenChange={(o) => { if (!o) setDeleteRundown(null); }}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>删除流程单</AlertDialogTitle>
              <AlertDialogDescription>
                确定删除「{deleteRundown?.name}」？全部节目与素材文件将一并删除，无法恢复。
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>取消</AlertDialogCancel>
              <AlertDialogAction onClick={removeRundown}>删除</AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>

        <AlertDialog open={!!deleteItem} onOpenChange={(o) => { if (!o) setDeleteItem(null); }}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>删除节目</AlertDialogTitle>
              <AlertDialogDescription>确定删除「{deleteItem?.name}」？其素材文件将一并删除。</AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>取消</AlertDialogCancel>
              <AlertDialogAction onClick={removeItem}>删除</AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>

        {deliverablesTarget && (
          <DeliverablesDrawer
            open={!!deliverablesTarget}
            onOpenChange={(o) => { if (!o) setDeliverablesTarget(null); }}
            projectId={project.id}
            signupId={deliverablesTarget.signupId}
            itemId={deliverablesTarget.itemId}
            itemCode={deliverablesTarget.itemCode}
            itemName={deliverablesTarget.itemName}
            members={members}
            onChanged={() => void loadDetail(detail.id)}
          />
        )}
      </div>
    );
  }

  // ---------- 列表视图 ----------
  if (selected) {
    return (
      <div className="space-y-3">
        <Button variant="ghost" size="sm" className="-ml-2" onClick={() => setSelected(null)}>
          <ArrowLeft className="size-4" /> 返回流程单列表
        </Button>
        <Skeleton className="h-24 w-full" />
        <Skeleton className="h-16 w-full" />
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <h3 className="text-balance text-xl font-semibold tracking-tight">舞台时间编排</h3>
        {canManage && (
          <Button
            size="sm"
            onClick={() => {
              setEditingRundown(null);
              setFormOpen(true);
            }}
          >
            <Plus className="size-4" /> 新建流程单
          </Button>
        )}
      </div>

      {canManage && proposals.length > 0 && (
        <div className="space-y-2 rounded-md border border-primary/30 bg-primary/5 p-3 text-xs">
          <p className="font-medium">来自报名批次的待接收同步选单（{proposals.length}）</p>
          <div className="space-y-1.5">
            {proposals.map((p) => (
              <div key={p.id} className="flex flex-wrap items-center justify-between gap-2 rounded bg-background px-2.5 py-2">
                <div className="min-w-0">
                  <span className="font-medium">{p.signupName}</span>
                  <span className="ml-1.5 text-muted-foreground">
                    {p.itemCount} 个已录用节目
                    {p.suggestedRundownName ? ` → 建议新建「${p.suggestedRundownName}」` : ''}
                    {' · '}由 {p.createdByName} 提交
                  </span>
                  {p.note && <p className="mt-0.5 text-muted-foreground">备注：{p.note}</p>}
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  <Button type="button" size="sm" className="h-7 px-2 text-xs" onClick={() => setActiveProposal(p)}>
                    打开差异预览
                  </Button>
                  <Button type="button" variant="ghost" size="sm" className="h-7 px-2 text-xs" onClick={() => void dismissProposal(p.id)}>
                    忽略
                  </Button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {rundowns === null ? (
        <div className="space-y-2">
          <Skeleton className="h-20 w-full" />
          <Skeleton className="h-20 w-full" />
        </div>
      ) : rundowns.length === 0 ? (
        <div className="border-y py-10 text-center text-sm text-muted-foreground">
          暂无流程单{canManage ? '，点击「新建流程单」开始编排' : ''}
        </div>
      ) : (
        <div className="divide-y border-y">
          {rundowns.map((r) => (
            <div
              key={r.id}
              role="button"
              tabIndex={0}
              className="flex cursor-pointer items-center justify-between gap-3 rounded-md -mx-2 px-2 py-3.5 transition-colors hover:bg-muted/40"
              onClick={() => openDetail(r.id)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') openDetail(r.id);
              }}
            >
              <div className="min-w-0 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <p className="text-balance font-medium">{r.name}</p>
                  {(r.latestReleaseVersion ?? 0) > 0 && (
                    <Badge variant="success">定稿 v{r.latestReleaseVersion}</Badge>
                  )}
                  {r.executionStatus === 'running' && (
                    <Badge variant="success">执行中</Badge>
                  )}
                  {r.executionStatus === 'finished' && <Badge variant="secondary">已结束</Badge>}
                </div>
                <p className="text-sm text-muted-foreground tabular-nums">
                  {fmtLocal(r.startAt, true)} ｜ {r.itemCount} 个节目 · 共 {r.totalDurationMin} 分钟
                </p>
              </div>
              <div className="flex shrink-0 items-center gap-1">
                <Button
                  variant="outline"
                  size="sm"
                  className="h-8 px-2.5 text-xs"
                  onClick={(e) => {
                    e.stopPropagation();
                    openDetail(r.id, true);
                  }}
                >
                  <Eye className="mr-1 size-3.5" /> 查看定稿
                </Button>
                {canManage && (
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <Button
                        variant="ghost"
                        size="icon"
                        aria-label={`流程单操作 ${r.name}`}
                        onClick={(e) => e.stopPropagation()}
                      >
                        <MoreHorizontal className="size-4" />
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end">
                      <DropdownMenuItem
                        onClick={(e) => {
                          e.stopPropagation();
                          setEditingRundown(r);
                          setFormOpen(true);
                        }}
                      >
                        编辑信息
                      </DropdownMenuItem>
                      <DropdownMenuItem
                        className="text-destructive"
                        onClick={(e) => {
                          e.stopPropagation();
                          setDeleteRundown(r);
                        }}
                      >
                        删除
                      </DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                )}
              </div>
            </div>
          ))}
        </div>
      )}

      <RundownFormDialog
        open={formOpen}
        onOpenChange={setFormOpen}
        base={base}
        rundown={editingRundown}
        onSaved={(rid) => {
          setEditingRundown(null);
          loadList();
          if (!rundowns?.some((r) => r.id === rid)) openDetail(rid);
        }}
      />

      {activeProposal && (
        <StageSyncPreviewDialog
          open={!!activeProposal}
          onOpenChange={(o) => { if (!o) setActiveProposal(null); }}
          projectId={project.id}
          signupId={activeProposal.signupId}
          signupName={activeProposal.signupName}
          isStageAdmin={canManage}
          initialItemIds={activeProposal.itemIds}
          initialRundownId={activeProposal.targetRundownId}
          proposalId={activeProposal.id}
          onSynced={() => {
            void loadProposals();
            void loadList();
          }}
          onNavigateToRundown={(rid) => setSelected(rid)}
        />
      )}

      <AlertDialog open={!!deleteRundown} onOpenChange={(o) => { if (!o) setDeleteRundown(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>删除流程单</AlertDialogTitle>
            <AlertDialogDescription>
              确定删除「{deleteRundown?.name}」？全部节目与素材文件将一并删除，无法恢复。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction onClick={removeRundown}>删除</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
