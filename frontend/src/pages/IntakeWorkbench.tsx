import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRightLeft,
  CheckCircle2,
  ExternalLink,
  FileUp,
  Inbox,
  Pencil,
  RefreshCw,
  SkipForward,
  Trash2,
} from 'lucide-react';
import { toast } from 'sonner';
import { api } from '../api/client';
import { FormOverlay } from '../components/FormOverlay';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { Textarea } from '@/components/ui/textarea';
import type {
  IntakeBatchDetail,
  IntakeBatchDetailResponse,
  IntakeBatchItem,
  IntakeBatchSummary,
  IntakeRosterPerson,
  IntakeWorkbenchContext,
} from '../types';

type FilterKey = 'all' | 'ambiguous' | 'attachment' | 'failed' | 'done';
type AttachDestination = 'material_append' | 'material_create' | 'finance_receipt' | 'stage_deliverable';

const KIND_LABEL: Record<IntakeBatchItem['kind'], string> = {
  todo: '待办',
  finance: '账目草稿',
  attachment_pending: '待补原件',
  note_only: '备忘',
};

const STATUS_LABEL: Record<IntakeBatchItem['status'], string> = {
  pending: '待核对',
  confirming: '处理中',
  confirmed: '已确认',
  skipped: '已跳过',
  failed: '上次失败',
};

const UNCERTAINTY_LABEL: Record<string, string> = {
  assignee_ambiguous: '待选负责人',
  payer_ambiguous: '待选经手人',
  split_ambiguous: '分摊待确认',
  date_unanchored: '日期未锚定',
  missing_binary: '未收原件',
};

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function toDatetimeLocal(iso: string | null | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function formatShortTime(iso: string | null | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

function targetJump(projectId: string, ref: IntakeBatchItem['targetRef']): { to: string; label: string } | null {
  if (!ref) return null;
  if (ref.kind === 'todo' || ref.kind === 'todo_update') return { to: `/p/${projectId}?tab=todos`, label: '查看待办' };
  if (ref.kind === 'transaction' || ref.kind === 'transaction_receipt') return { to: `/p/${projectId}?tab=finance`, label: '查看账目' };
  if (ref.kind === 'resource_version') return { to: `/p/${projectId}?tab=materials`, label: '查看资料' };
  if (ref.kind === 'stage_deliverable') return { to: `/p/${projectId}?tab=tools`, label: '查看舞台正式件' };
  return null;
}

function itemNeedsAttention(it: IntakeBatchItem): boolean {
  return (it.status === 'pending' || it.status === 'failed') && it.uncertainties.length > 0;
}

export default function IntakeWorkbench() {
  const { id: projectId, batchId } = useParams<{ id: string; batchId?: string }>();
  const nav = useNavigate();

  const [batches, setBatches] = useState<IntakeBatchSummary[]>([]);
  const [listLoading, setListLoading] = useState(true);
  const [detailLoading, setDetailLoading] = useState(false);
  const [err, setErr] = useState('');
  const [statusMessage, setStatusMessage] = useState('');

  const [batch, setBatch] = useState<IntakeBatchDetail | null>(null);
  const [context, setContext] = useState<IntakeWorkbenchContext | null>(null);
  const [selectedSeq, setSelectedSeq] = useState<number | null>(null);
  const [filter, setFilter] = useState<FilterKey>('all');
  const [busySeq, setBusySeq] = useState<number | null>(null);

  // 编辑待办弹层状态
  const [editTodoItem, setEditTodoItem] = useState<IntakeBatchItem | null>(null);
  const [todoMode, setTodoMode] = useState<'create' | 'append_update'>('create');
  const [todoTargetId, setTodoTargetId] = useState('');
  const [todoTitle, setTodoTitle] = useState('');
  const [todoNote, setTodoNote] = useState('');
  const [todoDueLocal, setTodoDueLocal] = useState('');
  const [todoAssignees, setTodoAssignees] = useState<string[]>([]);
  const [savingTodo, setSavingTodo] = useState(false);

  // 编辑账目弹层状态
  const [editFinItem, setEditFinItem] = useState<IntakeBatchItem | null>(null);
  const [finType, setFinType] = useState<'expense' | 'income'>('expense');
  const [finAmount, setFinAmount] = useState('');
  const [finNote, setFinNote] = useState('');
  const [finPayerKey, setFinPayerKey] = useState('');
  const [finAllocMode, setFinAllocMode] = useState<'pool' | 'equal'>('pool');
  const [finSplitKeys, setFinSplitKeys] = useState<string[]>([]);
  const [savingFin, setSavingFin] = useState(false);

  // 后发文件回挂弹层状态
  const [attachItem, setAttachItem] = useState<IntakeBatchItem | null>(null);
  const [attachDest, setAttachDest] = useState<AttachDestination>('material_append');
  const [attachFile, setAttachFile] = useState<File | null>(null);
  const [attachResourceId, setAttachResourceId] = useState('');
  const [attachTypeId, setAttachTypeId] = useState('');
  const [attachNewName, setAttachNewName] = useState('');
  const [attachNote, setAttachNote] = useState('');
  const [attachTxId, setAttachTxId] = useState('');
  const [attachDelivId, setAttachDelivId] = useState('');
  const [uploadingAttach, setUploadingAttach] = useState(false);

  // 切换活动弹层状态
  const [switchOpen, setSwitchOpen] = useState(false);
  const [targetProjectId, setTargetProjectId] = useState('');
  const [switching, setSwitching] = useState(false);

  const loadList = useCallback(async () => {
    if (!projectId) return;
    setListLoading(true);
    try {
      const res = await api<{ batches: IntakeBatchSummary[]; pendingItemCount: number }>(
        `/api/projects/${projectId}/intake-batches`,
      );
      setBatches(res.batches);
      if (!batchId && res.batches.length > 0) {
        const preferred = res.batches.find((b) => b.status === 'ready') ?? res.batches[0];
        nav(`/p/${projectId}/intake/${preferred.id}`, { replace: true });
      }
    } catch (e) {
      setErr(e instanceof Error ? e.message : '加载整理批次列表失败');
    } finally {
      setListLoading(false);
    }
  }, [projectId, batchId, nav]);

  const loadDetail = useCallback(async () => {
    if (!projectId || !batchId) return;
    setDetailLoading(true);
    setErr('');
    try {
      const res = await api<IntakeBatchDetailResponse>(`/api/projects/${projectId}/intake-batches/${batchId}`);
      setBatch(res.batch);
      setContext(res.context);
      setSelectedSeq((prev) => prev ?? res.batch.items[0]?.seq ?? null);
    } catch (e) {
      setBatch(null);
      setContext(null);
      setErr(e instanceof Error ? e.message : '无法加载整理草稿');
    } finally {
      setDetailLoading(false);
    }
  }, [projectId, batchId]);

  useEffect(() => {
    void loadList();
  }, [loadList]);

  useEffect(() => {
    void loadDetail();
  }, [loadDetail]);

  const highlightedIndices = useMemo(() => {
    const active = batch?.items.find((x) => x.seq === selectedSeq);
    return new Set(active?.sourceIndices ?? []);
  }, [batch, selectedSeq]);

  const filteredItems = useMemo(() => {
    if (!batch) return [];
    return batch.items.filter((it) => {
      if (filter === 'all') return true;
      if (filter === 'ambiguous') return itemNeedsAttention(it) && it.kind !== 'attachment_pending';
      if (filter === 'attachment') return it.kind === 'attachment_pending' && it.status !== 'confirmed' && it.status !== 'skipped';
      if (filter === 'failed') return it.status === 'failed';
      return it.status === 'confirmed' || it.status === 'skipped';
    });
  }, [batch, filter]);

  const counts = useMemo(() => {
    const items = batch?.items ?? [];
    return {
      all: items.length,
      ambiguous: items.filter((it) => itemNeedsAttention(it) && it.kind !== 'attachment_pending').length,
      attachment: items.filter((it) => it.kind === 'attachment_pending' && it.status !== 'confirmed' && it.status !== 'skipped').length,
      failed: items.filter((it) => it.status === 'failed').length,
      done: items.filter((it) => it.status === 'confirmed' || it.status === 'skipped').length,
      confirmed: items.filter((it) => it.status === 'confirmed').length,
      pending: items.filter((it) => it.status === 'pending' || it.status === 'failed').length,
    };
  }, [batch]);

  const openTodoDialog = (it: IntakeBatchItem) => {
    const dp = it.draftPayload ?? {};
    const assignees = Array.isArray(dp.resolvedAssignees) ? (dp.resolvedAssignees as IntakeRosterPerson[]) : [];
    setEditTodoItem(it);
    setTodoMode(dp.mode === 'append_update' ? 'append_update' : 'create');
    setTodoTargetId(typeof dp.targetTodoId === 'string' ? dp.targetTodoId : context?.openTodos[0]?.id ?? '');
    setTodoTitle(String(dp.title ?? it.excerpt ?? ''));
    setTodoNote(String(dp.note ?? ''));
    setTodoDueLocal(toDatetimeLocal(typeof dp.dueAt === 'string' ? dp.dueAt : null));
    setTodoAssignees(assignees.map((a) => `${a.kind}:${a.id}`));
  };

  const openFinDialog = (it: IntakeBatchItem) => {
    const dp = it.draftPayload ?? {};
    const payer = dp.resolvedPayer as IntakeRosterPerson | null | undefined;
    const splits = Array.isArray(dp.resolvedSplits) ? (dp.resolvedSplits as IntakeRosterPerson[]) : [];
    setEditFinItem(it);
    setFinType(dp.type === 'income' ? 'income' : 'expense');
    setFinAmount(String(dp.amount ?? ''));
    setFinNote(String(dp.note ?? ''));
    setFinPayerKey(payer ? `${payer.kind}:${payer.id}` : '');
    setFinAllocMode(splits.length > 0 ? 'equal' : 'pool');
    setFinSplitKeys(splits.map((s) => `${s.kind}:${s.id}`));
  };

  const openAttachDialog = (it: IntakeBatchItem) => {
    const dp = it.draftPayload ?? {};
    setAttachItem(it);
    setAttachFile(null);
    setAttachNote(String(dp.purposeHint ?? ''));
    setAttachNewName(String(dp.filename ?? it.excerpt ?? '').replace(/\.[^.]+$/, ''));
    setAttachResourceId(context?.resources[0]?.id ?? '');
    setAttachTypeId(context?.materialTypes[0]?.id ?? '');
    const linkedTxId = it.targetRef?.kind === 'transaction' ? it.targetRef.id : context?.transactions[0]?.id ?? '';
    setAttachTxId(linkedTxId);
    setAttachDelivId(context?.stageDeliverables[0]?.id ?? '');

    if (it.kind === 'finance' && linkedTxId) {
      setAttachDest('finance_receipt');
    } else if (context?.canManageMaterials && (context?.resources.length ?? 0) > 0) {
      setAttachDest('material_append');
    } else if (context?.canManageMaterials && (context?.materialTypes.length ?? 0) > 0) {
      setAttachDest('material_create');
    } else if (context?.canAddFinance && (context?.transactions.length ?? 0) > 0) {
      setAttachDest('finance_receipt');
    } else if ((context?.stageDeliverables.length ?? 0) > 0) {
      setAttachDest('stage_deliverable');
    } else {
      setAttachDest('material_append');
    }
  };

  const handleSaveTodo = async (e: FormEvent, alsoConfirm: boolean) => {
    e.preventDefault();
    if (!projectId || !batch || !editTodoItem || savingTodo) return;
    setSavingTodo(true);
    try {
      const assignees = todoAssignees.map((key) => {
        const [kind, id] = key.split(':');
        return { kind, id };
      });
      const dueAt = todoDueLocal ? new Date(todoDueLocal).toISOString() : null;
      const patched = await api<{ batch: IntakeBatchDetail }>(
        `/api/projects/${projectId}/intake-batches/${batch.id}/items/${editTodoItem.seq}`,
        {
          method: 'PATCH',
          body: {
            mode: todoMode,
            targetTodoId: todoMode === 'append_update' ? todoTargetId || null : null,
            title: todoTitle.trim(),
            note: todoNote.trim(),
            dueAt,
            assignees,
          },
        },
      );
      let latestBatch = patched.batch;
      if (alsoConfirm) {
        const updatedItem = latestBatch.items.find((x) => x.seq === editTodoItem.seq);
        const confirmed = await api<{ batch: IntakeBatchDetail }>(
          `/api/projects/${projectId}/intake-batches/${batch.id}/items/${editTodoItem.seq}/confirm`,
          {
            method: 'POST',
            body: {
              mode: todoMode,
              targetTodoId: todoMode === 'append_update' ? todoTargetId : undefined,
              updateNote: todoNote.trim() || todoTitle.trim(),
              expectedConfirmVersion: updatedItem?.confirmVersion,
            },
          },
        );
        latestBatch = confirmed.batch;
        toast.success(todoMode === 'append_update' ? '已追加到已有待办进度' : '已创建待办');
        setStatusMessage(`第 ${editTodoItem.seq} 项待办已确认生效`);
      } else {
        toast.success('已保存草稿修改（旧 QQ 确认码已作废）');
        setStatusMessage(`第 ${editTodoItem.seq} 项草稿已保存`);
      }
      setBatch(latestBatch);
      setEditTodoItem(null);
      await loadDetail();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '操作失败');
    } finally {
      setSavingTodo(false);
    }
  };

  const handleSaveFinance = async (e: FormEvent, alsoConfirm: boolean) => {
    e.preventDefault();
    if (!projectId || !batch || !editFinItem || savingFin) return;
    setSavingFin(true);
    try {
      const payer = finPayerKey
        ? { kind: finPayerKey.split(':')[0], id: finPayerKey.split(':')[1] }
        : null;
      const splits =
        finType === 'expense' && finAllocMode === 'equal'
          ? finSplitKeys.map((k) => ({ kind: k.split(':')[0], id: k.split(':')[1] }))
          : [];
      const patched = await api<{ batch: IntakeBatchDetail }>(
        `/api/projects/${projectId}/intake-batches/${batch.id}/items/${editFinItem.seq}`,
        {
          method: 'PATCH',
          body: {
            type: finType,
            amount: finAmount.trim(),
            note: finNote.trim(),
            payer,
            splits,
          },
        },
      );
      let latestBatch = patched.batch;
      if (alsoConfirm) {
        const updatedItem = latestBatch.items.find((x) => x.seq === editFinItem.seq);
        const confirmed = await api<{ batch: IntakeBatchDetail }>(
          `/api/projects/${projectId}/intake-batches/${batch.id}/items/${editFinItem.seq}/confirm`,
          {
            method: 'POST',
            body: { expectedConfirmVersion: updatedItem?.confirmVersion },
          },
        );
        latestBatch = confirmed.batch;
        toast.success('账目已确认入账');
        setStatusMessage(`第 ${editFinItem.seq} 项账目已确认入账`);
      } else {
        toast.success('已保存账目草稿（旧 QQ 确认码已作废）');
        setStatusMessage(`第 ${editFinItem.seq} 项账目草稿已更新`);
      }
      setBatch(latestBatch);
      setEditFinItem(null);
      await loadDetail();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '入账失败');
    } finally {
      setSavingFin(false);
    }
  };

  const handleQuickConfirm = async (it: IntakeBatchItem) => {
    if (!projectId || !batch || busySeq !== null) return;
    setBusySeq(it.seq);
    try {
      const res = await api<{ batch: IntakeBatchDetail; deduplicated: boolean }>(
        `/api/projects/${projectId}/intake-batches/${batch.id}/items/${it.seq}/confirm`,
        { method: 'POST', body: { expectedConfirmVersion: it.confirmVersion } },
      );
      setBatch(res.batch);
      toast.success(res.deduplicated ? '该项此前已确认' : '已确认生效');
      setStatusMessage(`第 ${it.seq} 项已确认生效`);
      await loadDetail();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '确认失败');
      await loadDetail();
    } finally {
      setBusySeq(null);
    }
  };

  const handleSkipItem = async (it: IntakeBatchItem) => {
    if (!projectId || !batch || busySeq !== null) return;
    setBusySeq(it.seq);
    try {
      const res = await api<{ batch: IntakeBatchDetail }>(
        `/api/projects/${projectId}/intake-batches/${batch.id}/items/${it.seq}/skip`,
        { method: 'POST', body: {} },
      );
      setBatch(res.batch);
      toast.success(`已跳过第 ${it.seq} 项`);
      setStatusMessage(`已跳过第 ${it.seq} 项`);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '跳过失败');
    } finally {
      setBusySeq(null);
    }
  };

  const handleUploadAttach = async (e: FormEvent) => {
    e.preventDefault();
    if (!projectId || !batch || !attachItem || !attachFile || uploadingAttach) return;
    setUploadingAttach(true);
    try {
      const fd = new FormData();
      fd.append('file', attachFile);
      fd.append('destination', attachDest);
      if (attachDest === 'material_append') {
        fd.append('resourceId', attachResourceId);
        fd.append('note', attachNote);
      } else if (attachDest === 'material_create') {
        fd.append('typeId', attachTypeId);
        fd.append('name', attachNewName.trim() || attachFile.name);
        fd.append('note', attachNote);
      } else if (attachDest === 'finance_receipt') {
        fd.append('transactionId', attachTxId);
      } else if (attachDest === 'stage_deliverable') {
        fd.append('deliverableId', attachDelivId);
      }

      const res = await api<{ batch: IntakeBatchDetail; deduplicated: boolean; version?: number }>(
        `/api/projects/${projectId}/intake-batches/${batch.id}/items/${attachItem.seq}/attach`,
        { method: 'POST', formData: fd },
      );
      setBatch(res.batch);
      setAttachItem(null);
      if (res.deduplicated) {
        toast.info('检测到相同凭证已挂载，未重复新增');
        setStatusMessage(`第 ${attachItem.seq} 项相同文件已去重`);
      } else {
        toast.success(res.version ? `文件已归档为 v${res.version}` : '文件已成功送回原记录');
        setStatusMessage(`第 ${attachItem.seq} 项文件已成功归属`);
      }
      await loadDetail();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '上传归属失败');
    } finally {
      setUploadingAttach(false);
    }
  };

  const handleSwitchProject = async (e: FormEvent) => {
    e.preventDefault();
    if (!projectId || !batch || !targetProjectId || switching) return;
    setSwitching(true);
    try {
      const res = await api<{ projectId: string; projectName: string; batch: IntakeBatchDetail }>(
        `/api/projects/${projectId}/intake-batches/${batch.id}/switch-project`,
        { method: 'POST', body: { targetProjectId } },
      );
      toast.success(`已切换到「${res.projectName}」，原选人与旧关联已清空`);
      setSwitchOpen(false);
      nav(`/p/${res.projectId}/intake/${res.batch.id}`, { replace: true });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '切换活动失败');
    } finally {
      setSwitching(false);
    }
  };

  const handleCancelBatch = async () => {
    if (!projectId || !batch) return;
    try {
      const res = await api<{ batch: IntakeBatchDetail }>(
        `/api/projects/${projectId}/intake-batches/${batch.id}/cancel`,
        { method: 'POST', body: {} },
      );
      setBatch(res.batch);
      toast.success('已取消本批剩余待处理项（已确认记录保持不变）');
      setStatusMessage('已取消本批剩余草稿');
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '取消失败');
    }
  };

  const attachPreviewTargetLabel = useMemo(() => {
    if (!context) return '未选择';
    if (attachDest === 'material_append') {
      const r = context.resources.find((x) => x.id === attachResourceId);
      return r ? `物料资料「${r.name}」→ 追加为 v${r.latestVersion + 1}` : '请选择目标资料';
    }
    if (attachDest === 'material_create') {
      const t = context.materialTypes.find((x) => x.id === attachTypeId);
      return t ? `物料分类「${t.name}」→ 新建资料「${attachNewName.trim() || attachFile?.name || '未命名'}」v1` : '请选择分类';
    }
    if (attachDest === 'finance_receipt') {
      const tx = context.transactions.find((x) => x.id === attachTxId);
      return tx ? `账目「${tx.note || '无事由'} · ¥${(tx.amountCents / 100).toFixed(2)}」→ 挂载为付款凭证` : '请选择目标账目';
    }
    const d = context.stageDeliverables.find((x) => x.id === attachDelivId);
    return d ? `舞台正式件「${d.itemCode} ${d.itemTitle} · ${d.label}」→ 提交候选版` : '请选择目标舞台交付项';
  }, [context, attachDest, attachResourceId, attachTypeId, attachNewName, attachFile, attachTxId, attachDelivId]);

  const otherProjects = (context?.eligibleProjects ?? []).filter((p) => p.id !== projectId);

  return (
    <div className="mx-auto w-full max-w-6xl space-y-4 pb-10">
      <div role="status" aria-live="polite" className="sr-only">
        {statusMessage}
      </div>

      {/* 顶部栏 */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <Button asChild variant="outline" size="sm">
              <Link to={`/p/${projectId}`}>
                <ArrowLeft className="size-4" aria-hidden="true" />
                返回活动
              </Link>
            </Button>
            <h1 className="text-lg font-semibold tracking-tight sm:text-xl">
              整理草稿工作台
              {batch ? ` · 第 ${batch.batchNo} 批` : ''}
            </h1>
            {batch && (
              <Badge variant={batch.status === 'ready' ? 'default' : 'secondary'}>
                {batch.status === 'ready' ? `待核对 ${counts.pending} 项` : batch.status === 'completed' ? '已完成' : batch.status}
              </Badge>
            )}
          </div>
          <p className="text-xs text-muted-foreground">
            草稿仅发起人本人可见；所有写入与文件归属均在提交瞬间复核实时活动权限，绝不跨活动串写或降级为公开文件。
          </p>
        </div>

        {batch && (
          <div className="flex flex-wrap items-center gap-2">
            {counts.confirmed === 0 && otherProjects.length > 0 && batch.status === 'ready' && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => {
                  setTargetProjectId(otherProjects[0]?.id ?? '');
                  setSwitchOpen(true);
                }}
              >
                <ArrowRightLeft className="size-4" aria-hidden="true" />
                切换活动
              </Button>
            )}
            {batch.status === 'ready' && counts.pending > 0 && (
              <Button type="button" variant="outline" size="sm" onClick={() => void handleCancelBatch()}>
                <Trash2 className="size-4" aria-hidden="true" />
                取消剩余草稿
              </Button>
            )}
            <Button type="button" variant="ghost" size="sm" onClick={() => void loadDetail()}>
              <RefreshCw className="size-4" aria-hidden="true" />
              刷新
            </Button>
          </div>
        )}
      </div>

      {/* 批次快速切换条 */}
      {batches.length > 1 && (
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs text-muted-foreground">我的整理批次：</span>
          {batches.map((b) => (
            <Button
              key={b.id}
              type="button"
              size="sm"
              variant={b.id === batch?.id ? 'default' : 'outline'}
              onClick={() => nav(`/p/${projectId}/intake/${b.id}`)}
            >
              第 {b.batchNo} 批（待 {b.pendingItems} / 共 {b.totalItems}）
            </Button>
          ))}
        </div>
      )}

      {/* 加载与错误态 */}
      {err && (
        <Card className="border-destructive/40">
          <CardContent className="flex flex-col items-start gap-3 py-6 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex items-start gap-2.5 text-sm text-destructive">
              <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
              <span>{err}</span>
            </div>
            <Button asChild variant="outline" size="sm">
              <Link to={`/p/${projectId}`}>回到活动首页</Link>
            </Button>
          </CardContent>
        </Card>
      )}

      {!err && (listLoading || detailLoading) && !batch && (
        <div className="grid gap-4 lg:grid-cols-12">
          <Skeleton className="hidden h-72 lg:col-span-5 lg:block" />
          <div className="space-y-3 lg:col-span-7">
            <Skeleton className="h-32 w-full" />
            <Skeleton className="h-32 w-full" />
          </div>
        </div>
      )}

      {!err && !listLoading && !detailLoading && !batch && (
        <Card>
          <CardContent className="flex flex-col items-center gap-3 py-12 text-center">
            <Inbox className="size-10 text-muted-foreground/60" aria-hidden="true" />
            <p className="text-sm font-medium">当前活动暂无待核对的整理草稿</p>
            <p className="max-w-md text-xs text-muted-foreground">
              将 QQ 群聊合并转发给机器人并在私聊回复「整理」后，生成的待核对批次会出现在这里。
            </p>
          </CardContent>
        </Card>
      )}

      {/* 主工作台：桌面左原文右卡片，移动先卡片后原句折叠 */}
      {batch && context && (
        <div className="grid gap-5 lg:grid-cols-12">
          {/* 桌面左侧：原消息摘录（高亮当前候选行关联的原句序号） */}
          <aside className="hidden lg:col-span-5 lg:block">
            <Card className="sticky top-4">
              <CardHeader className="pb-3">
                <CardTitle className="flex items-center justify-between text-sm">
                  <span>原消息摘录（{batch.sourceMessages.length} 条）</span>
                  {selectedSeq !== null && (
                    <span className="text-xs font-normal text-muted-foreground">已关联第 {selectedSeq} 项</span>
                  )}
                </CardTitle>
              </CardHeader>
              <CardContent className="max-h-[70vh] space-y-2 overflow-y-auto pr-2">
                {batch.sourceMessages.length === 0 ? (
                  <p className="text-xs text-muted-foreground">暂无原始消息摘录。</p>
                ) : (
                  batch.sourceMessages.map((msg) => {
                    const active = highlightedIndices.has(msg.index);
                    return (
                      <div
                        key={msg.index}
                        className={`rounded-lg border p-2.5 text-xs transition-colors ${
                          active ? 'border-primary bg-accent/60 ring-1 ring-primary/40' : 'bg-muted/20'
                        }`}
                      >
                        <div className="mb-1 flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
                          <span className="font-mono font-semibold text-foreground">#{msg.index}</span>
                          <span className="font-medium text-foreground">
                            {msg.author}
                            {!msg.authorReliable && '（不可靠）'}
                          </span>
                          {msg.timestamp && <span>{formatShortTime(msg.timestamp)}</span>}
                        </div>
                        <p className="whitespace-pre-wrap break-words text-foreground/90">{msg.text}</p>
                        {msg.attachmentMetas.length > 0 && (
                          <div className="mt-1.5 flex flex-wrap gap-1">
                            {msg.attachmentMetas.map((a, i) => (
                              <Badge key={i} variant="outline" className="text-[11px]">
                                📎 {a.name}
                                {a.sizeText ? `（${a.sizeText}）` : ''}
                              </Badge>
                            ))}
                          </div>
                        )}
                      </div>
                    );
                  })
                )}
              </CardContent>
            </Card>
          </aside>

          {/* 右侧（移动端首屏）：分组筛选与候选行卡片 */}
          <section className="space-y-3 lg:col-span-7">
            <div className="flex flex-wrap gap-1.5" role="group" aria-label="候选项分组筛选">
              {(
                [
                  ['all', `全部 (${counts.all})`],
                  ['ambiguous', `待选人/歧义 (${counts.ambiguous})`],
                  ['attachment', `待补原件 (${counts.attachment})`],
                  ['failed', `失败重试 (${counts.failed})`],
                  ['done', `已处理 (${counts.done})`],
                ] as const
              ).map(([key, label]) => (
                <Button
                  key={key}
                  type="button"
                  size="sm"
                  variant={filter === key ? 'default' : 'outline'}
                  aria-pressed={filter === key}
                  onClick={() => setFilter(key)}
                >
                  {label}
                </Button>
              ))}
            </div>

            {filteredItems.length === 0 ? (
              <Card>
                <CardContent className="py-8 text-center text-sm text-muted-foreground">
                  当前分组暂无候选项。
                </CardContent>
              </Card>
            ) : (
              filteredItems.map((it) => {
                const dp = it.draftPayload ?? {};
                const isConfirmed = it.status === 'confirmed';
                const isSkipped = it.status === 'skipped';
                const isFailed = it.status === 'failed';
                const jump = projectId ? targetJump(projectId, it.targetRef) : null;
                const refMsgs = batch.sourceMessages.filter((m) => it.sourceIndices.includes(m.index));
                const assignees = Array.isArray(dp.resolvedAssignees) ? (dp.resolvedAssignees as IntakeRosterPerson[]) : [];
                const payer = dp.resolvedPayer as IntakeRosterPerson | null | undefined;
                const splits = Array.isArray(dp.resolvedSplits) ? (dp.resolvedSplits as IntakeRosterPerson[]) : [];

                return (
                  <Card
                    key={it.seq}
                    onClick={() => setSelectedSeq(it.seq)}
                    className={`transition-colors ${
                      selectedSeq === it.seq ? 'border-primary/70 ring-1 ring-primary/30' : ''
                    } ${isSkipped ? 'opacity-65' : ''}`}
                  >
                    <CardContent className="space-y-3 p-4">
                      {/* 顶部徽章 */}
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="inline-flex size-6 items-center justify-center rounded-full bg-muted font-mono text-xs font-semibold">
                          {it.seq}
                        </span>
                        <Badge variant="outline">{KIND_LABEL[it.kind]}</Badge>
                        <Badge variant={isConfirmed ? 'default' : isFailed ? 'destructive' : 'secondary'}>
                          {isConfirmed && <CheckCircle2 className="mr-1 size-3" aria-hidden="true" />}
                          {STATUS_LABEL[it.status]}
                        </Badge>
                        {!isConfirmed &&
                          !isSkipped &&
                          it.uncertainties.map((u) => (
                            <Badge key={u} variant="outline" className="border-amber-500/50 text-amber-700 dark:text-amber-300">
                              {UNCERTAINTY_LABEL[u] ?? u}
                            </Badge>
                          ))}
                        {it.sourceIndices.length > 0 && (
                          <span className="ml-auto text-[11px] text-muted-foreground">
                            原句 #{it.sourceIndices.join('、#')}
                          </span>
                        )}
                      </div>

                      {/* 候选内容摘要 */}
                      <div className="space-y-1">
                        {it.kind === 'todo' && (
                          <>
                            <p className="font-medium">{String(dp.title ?? it.excerpt)}</p>
                            <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
                              <span>
                                方式：{dp.mode === 'append_update' ? '追加到已有待办进度' : '新建待办'}
                              </span>
                              <span>
                                负责人：{assignees.length > 0 ? assignees.map((a) => a.name).join('、') : '暂未指派'}
                              </span>
                              {typeof dp.dueAt === 'string' && dp.dueAt && (
                                <span>截止：{formatShortTime(dp.dueAt)}</span>
                              )}
                            </div>
                            {typeof dp.note === 'string' && dp.note && (
                              <p className="text-xs text-muted-foreground">{dp.note}</p>
                            )}
                          </>
                        )}

                        {it.kind === 'finance' && (
                          <>
                            <p className="font-medium">
                              {dp.type === 'income' ? '收入' : '支出'} ¥{String(dp.amount ?? '0.00')} · {String(dp.note ?? it.excerpt)}
                            </p>
                            <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
                              <span>
                                {dp.type === 'income' ? '收款人' : '付款人'}：{payer ? payer.name : '待确认（不默认转发人）'}
                              </span>
                              {dp.type !== 'income' && (
                                <span>
                                  分摊：{splits.length > 0 ? `均摊（${splits.map((s) => s.name).join('、')}）` : '公款池'}
                                </span>
                              )}
                              {typeof dp.lastAttachedReceiptName === 'string' && (
                                <span className="text-emerald-700 dark:text-emerald-400">
                                  已补凭证：{dp.lastAttachedReceiptName}
                                </span>
                              )}
                            </div>
                          </>
                        )}

                        {it.kind === 'attachment_pending' && (
                          <>
                            <p className="font-medium">
                              📎 {String(dp.filename ?? it.excerpt)}
                              {typeof dp.sizeText === 'string' && dp.sizeText ? `（${dp.sizeText}）` : ''}
                            </p>
                            <p className="text-xs text-muted-foreground">
                              {isConfirmed
                                ? `已归档文件：${String(dp.uploadedFilename ?? dp.filename ?? '')}${dp.uploadedVersion ? `（v${dp.uploadedVersion}）` : ''}`
                                : `${String(dp.purposeHint ?? '尚未收到原件，未在物料库创建空版本')}`}
                            </p>
                          </>
                        )}

                        {it.kind === 'note_only' && (
                          <p className="text-sm text-foreground/90">{String(dp.summary ?? it.excerpt)}</p>
                        )}

                        {it.lastError && (
                          <p className="rounded bg-destructive/10 px-2.5 py-1.5 text-xs text-destructive">
                            上次执行失败：{it.lastError}
                          </p>
                        )}
                      </div>

                      {/* 移动端原生 <details> 按需展开原句（桌面端由左栏常驻展示） */}
                      {refMsgs.length > 0 && (
                        <details className="rounded-md border bg-muted/25 px-3 py-2 text-xs lg:hidden">
                          <summary className="cursor-pointer font-medium text-muted-foreground select-none">
                            展开关联原句（#{it.sourceIndices.join('、#')}）
                          </summary>
                          <div className="mt-2 space-y-1.5 border-t pt-2">
                            {refMsgs.map((m) => (
                              <div key={m.index} className="space-y-0.5">
                                <div className="text-[11px] text-muted-foreground">
                                  #{m.index} {m.author}
                                  {m.timestamp ? ` · ${formatShortTime(m.timestamp)}` : ''}
                                </div>
                                <p className="whitespace-pre-wrap break-words">{m.text}</p>
                              </div>
                            ))}
                          </div>
                        </details>
                      )}

                      {/* 操作按钮区 */}
                      <div className="flex flex-wrap items-center gap-2 pt-1">
                        {isConfirmed ? (
                          <>
                            {jump && (
                              <Button asChild size="sm" variant="outline">
                                <Link to={jump.to}>
                                  <ExternalLink className="size-3.5" aria-hidden="true" />
                                  {jump.label}
                                </Link>
                              </Button>
                            )}
                            {it.kind === 'finance' && it.targetRef?.kind === 'transaction' && (
                              <Button
                                type="button"
                                size="sm"
                                variant="secondary"
                                disabled={!context.canAddFinance}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  openAttachDialog(it);
                                }}
                              >
                                <FileUp className="size-3.5" aria-hidden="true" />
                                补传凭证
                              </Button>
                            )}
                          </>
                        ) : !isSkipped ? (
                          <>
                            {it.kind === 'todo' && (
                              <>
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="outline"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    openTodoDialog(it);
                                  }}
                                >
                                  <Pencil className="size-3.5" aria-hidden="true" />
                                  编辑 / 选人 / 关联旧待办
                                </Button>
                                <Button
                                  type="button"
                                  size="sm"
                                  disabled={busySeq === it.seq || !context.canCreateTodo}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    void handleQuickConfirm(it);
                                  }}
                                >
                                  {isFailed ? '重试确认' : '确认待办'}
                                </Button>
                              </>
                            )}

                            {it.kind === 'finance' && (
                              <Button
                                type="button"
                                size="sm"
                                disabled={!context.canAddFinance}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  openFinDialog(it);
                                }}
                              >
                                <Pencil className="size-3.5" aria-hidden="true" />
                                {isFailed ? '修改并重试入账' : '核对并确认入账'}
                              </Button>
                            )}

                            {it.kind === 'attachment_pending' && (
                              <Button
                                type="button"
                                size="sm"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  openAttachDialog(it);
                                }}
                              >
                                <FileUp className="size-3.5" aria-hidden="true" />
                                上传并归属原件
                              </Button>
                            )}

                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              disabled={busySeq === it.seq}
                              onClick={(e) => {
                                e.stopPropagation();
                                void handleSkipItem(it);
                              }}
                            >
                              <SkipForward className="size-3.5" aria-hidden="true" />
                              跳过
                            </Button>
                          </>
                        ) : null}
                      </div>
                    </CardContent>
                  </Card>
                );
              })
            )}
          </section>
        </div>
      )}

      {/* 弹层 1：编辑待办 / 选人 / 追加已有待办 */}
      <FormOverlay
        open={Boolean(editTodoItem)}
        onOpenChange={(open) => !open && setEditTodoItem(null)}
        title={editTodoItem ? `编辑第 ${editTodoItem.seq} 项待办` : '编辑待办'}
        description="可新建待办或作为进度更新追加到已有待办；保存后将自动递增草稿版本，使先前 QQ 确认码失效。"
      >
        <form onSubmit={(e) => void handleSaveTodo(e, true)} className="space-y-4">
          <fieldset className="space-y-2">
            <legend className="text-sm font-medium">处理方式</legend>
            <div className="flex flex-wrap gap-4 text-sm">
              <label className="flex items-center gap-2">
                <input
                  type="radio"
                  name="todoMode"
                  checked={todoMode === 'create'}
                  onChange={() => setTodoMode('create')}
                />
                新建待办
              </label>
              <label className="flex items-center gap-2">
                <input
                  type="radio"
                  name="todoMode"
                  disabled={(context?.openTodos.length ?? 0) === 0}
                  checked={todoMode === 'append_update'}
                  onChange={() => setTodoMode('append_update')}
                />
                追加到已有待办进度
              </label>
            </div>
          </fieldset>

          {todoMode === 'append_update' ? (
            <div className="space-y-1.5">
              <label htmlFor="intake-target-todo" className="block text-sm font-medium">
                目标待办
              </label>
              <select
                id="intake-target-todo"
                value={todoTargetId}
                onChange={(e) => setTodoTargetId(e.target.value)}
                required
                className="flex h-10 w-full rounded-md border border-input bg-background px-3 text-sm"
              >
                {(context?.openTodos ?? []).map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.title}
                  </option>
                ))}
              </select>
            </div>
          ) : (
            <>
              <div className="space-y-1.5">
                <label htmlFor="intake-todo-title" className="block text-sm font-medium">
                  待办标题
                </label>
                <Input
                  id="intake-todo-title"
                  value={todoTitle}
                  onChange={(e) => setTodoTitle(e.target.value)}
                  required
                  maxLength={200}
                />
              </div>

              <div className="space-y-1.5">
                <label htmlFor="intake-todo-due" className="block text-sm font-medium">
                  截止时间（可选）
                </label>
                <Input
                  id="intake-todo-due"
                  type="datetime-local"
                  value={todoDueLocal}
                  onChange={(e) => setTodoDueLocal(e.target.value)}
                />
              </div>

              <fieldset className="space-y-2">
                <legend className="text-sm font-medium">负责人（仅限当前活动花名册，可留空）</legend>
                <div className="flex max-h-40 flex-wrap gap-2 overflow-y-auto rounded-md border p-2.5">
                  {(context?.people ?? []).map((p) => {
                    const key = `${p.kind}:${p.id}`;
                    const checked = todoAssignees.includes(key);
                    return (
                      <label key={key} className="inline-flex items-center gap-1.5 rounded border px-2.5 py-1 text-xs">
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={(ev) =>
                            setTodoAssignees((prev) =>
                              ev.target.checked ? [...prev, key] : prev.filter((x) => x !== key),
                            )
                          }
                        />
                        {p.name}
                        {p.kind === 'external' && <span className="text-muted-foreground">（档案）</span>}
                      </label>
                    );
                  })}
                </div>
              </fieldset>
            </>
          )}

          <div className="space-y-1.5">
            <label htmlFor="intake-todo-note" className="block text-sm font-medium">
              {todoMode === 'append_update' ? '进度说明' : '备注'}
            </label>
            <Textarea
              id="intake-todo-note"
              rows={3}
              value={todoNote}
              onChange={(e) => setTodoNote(e.target.value)}
            />
          </div>

          <div className="flex flex-wrap justify-end gap-2 pt-2">
            <Button type="button" variant="outline" disabled={savingTodo} onClick={() => setEditTodoItem(null)}>
              取消
            </Button>
            <Button type="button" variant="secondary" disabled={savingTodo} onClick={(e) => void handleSaveTodo(e, false)}>
              仅保存草稿
            </Button>
            <Button type="submit" disabled={savingTodo}>
              {todoMode === 'append_update' ? '保存并追加进度' : '保存并创建待办'}
            </Button>
          </div>
        </form>
      </FormOverlay>

      {/* 弹层 2：核对并编辑账目草稿 */}
      <FormOverlay
        open={Boolean(editFinItem)}
        onOpenChange={(open) => !open && setEditFinItem(null)}
        title={editFinItem ? `核对第 ${editFinItem.seq} 项账目草稿` : '核对账目'}
        description="核对金额、经手人与分摊方式后入账；若原发言人不可靠，必须手动选定经手人。"
      >
        <form onSubmit={(e) => void handleSaveFinance(e, true)} className="space-y-4">
          <fieldset className="space-y-2">
            <legend className="text-sm font-medium">收支方向</legend>
            <div className="flex gap-4 text-sm">
              <label className="flex items-center gap-2">
                <input type="radio" name="finType" checked={finType === 'expense'} onChange={() => setFinType('expense')} />
                支出
              </label>
              <label className="flex items-center gap-2">
                <input type="radio" name="finType" checked={finType === 'income'} onChange={() => setFinType('income')} />
                收入
              </label>
            </div>
          </fieldset>

          <div className="space-y-1.5">
            <label htmlFor="intake-fin-amount" className="block text-sm font-medium">
              金额（人民币元）
            </label>
            <Input
              id="intake-fin-amount"
              type="text"
              inputMode="decimal"
              value={finAmount}
              onChange={(e) => setFinAmount(e.target.value)}
              required
              placeholder="例如 300.00"
            />
          </div>

          <div className="space-y-1.5">
            <label htmlFor="intake-fin-payer" className="block text-sm font-medium">
              {finType === 'income' ? '收款人' : '付款人'}
            </label>
            <select
              id="intake-fin-payer"
              value={finPayerKey}
              onChange={(e) => setFinPayerKey(e.target.value)}
              required
              className="flex h-10 w-full rounded-md border border-input bg-background px-3 text-sm"
            >
              <option value="">请选择经手人（不默认转发人）</option>
              {(context?.people ?? []).map((p) => (
                <option key={`${p.kind}:${p.id}`} value={`${p.kind}:${p.id}`}>
                  {p.name}
                  {p.kind === 'external' ? '（外部档案）' : ''}
                </option>
              ))}
            </select>
          </div>

          {finType === 'expense' && (
            <fieldset className="space-y-2">
              <legend className="text-sm font-medium">分摊方式</legend>
              <div className="flex gap-4 text-sm">
                <label className="flex items-center gap-2">
                  <input type="radio" name="finAlloc" checked={finAllocMode === 'pool'} onChange={() => setFinAllocMode('pool')} />
                  公款池
                </label>
                <label className="flex items-center gap-2">
                  <input type="radio" name="finAlloc" checked={finAllocMode === 'equal'} onChange={() => setFinAllocMode('equal')} />
                  指定成员均摊
                </label>
              </div>
              {finAllocMode === 'equal' && (
                <div className="flex max-h-36 flex-wrap gap-2 overflow-y-auto rounded-md border p-2.5">
                  {(context?.people ?? []).map((p) => {
                    const key = `${p.kind}:${p.id}`;
                    return (
                      <label key={key} className="inline-flex items-center gap-1.5 rounded border px-2.5 py-1 text-xs">
                        <input
                          type="checkbox"
                          checked={finSplitKeys.includes(key)}
                          onChange={(ev) =>
                            setFinSplitKeys((prev) =>
                              ev.target.checked ? [...prev, key] : prev.filter((x) => x !== key),
                            )
                          }
                        />
                        {p.name}
                      </label>
                    );
                  })}
                </div>
              )}
            </fieldset>
          )}

          <div className="space-y-1.5">
            <label htmlFor="intake-fin-note" className="block text-sm font-medium">
              事由说明
            </label>
            <Input
              id="intake-fin-note"
              value={finNote}
              onChange={(e) => setFinNote(e.target.value)}
              maxLength={500}
            />
          </div>

          <div className="flex flex-wrap justify-end gap-2 pt-2">
            <Button type="button" variant="outline" disabled={savingFin} onClick={() => setEditFinItem(null)}>
              取消
            </Button>
            <Button type="button" variant="secondary" disabled={savingFin} onClick={(e) => void handleSaveFinance(e, false)}>
              仅保存草稿
            </Button>
            <Button type="submit" disabled={savingFin}>
              确认入账 {finAmount ? `¥${finAmount}` : ''}
            </Button>
          </div>
        </form>
      </FormOverlay>

      {/* 弹层 3：后发文件上传并送回原记录（4 种受权去向 + 提交前完整预览） */}
      <FormOverlay
        open={Boolean(attachItem)}
        onOpenChange={(open) => !open && setAttachItem(null)}
        title={attachItem ? `把后发文件送回原记录 · 第 ${attachItem.seq} 项` : '上传并归属原件'}
        description="仅向你有权写入的目标位置提交，绝不降级保存为全员可见的普通文件；同一账目重传相同截图自动去重不新增支出。"
        size="wide"
      >
        <form onSubmit={(e) => void handleUploadAttach(e)} className="space-y-4">
          <div className="space-y-1.5">
            <label htmlFor="intake-attach-file" className="block text-sm font-medium">
              选择原件 / 凭证文件
            </label>
            <Input
              id="intake-attach-file"
              type="file"
              required
              onChange={(e) => setAttachFile(e.target.files?.[0] ?? null)}
            />
          </div>

          <fieldset className="space-y-2">
            <legend className="text-sm font-medium">目标归属位置（按实时权限过滤）</legend>
            <div className="grid gap-2 sm:grid-cols-2">
              <label className={`flex items-start gap-2 rounded-md border p-2.5 text-sm ${!context?.canManageMaterials || (context?.resources.length ?? 0) === 0 ? 'opacity-50' : ''}`}>
                <input
                  type="radio"
                  name="attachDest"
                  className="mt-1"
                  disabled={!context?.canManageMaterials || (context?.resources.length ?? 0) === 0}
                  checked={attachDest === 'material_append'}
                  onChange={() => setAttachDest('material_append')}
                />
                <span>
                  <span className="font-medium">追加到已有资料</span>
                  <span className="block text-xs text-muted-foreground">
                    {!context?.canManageMaterials ? '缺少物料管理权限' : '作为新版本追加，不覆盖旧版'}
                  </span>
                </span>
              </label>

              <label className={`flex items-start gap-2 rounded-md border p-2.5 text-sm ${!context?.canManageMaterials || (context?.materialTypes.length ?? 0) === 0 ? 'opacity-50' : ''}`}>
                <input
                  type="radio"
                  name="attachDest"
                  className="mt-1"
                  disabled={!context?.canManageMaterials || (context?.materialTypes.length ?? 0) === 0}
                  checked={attachDest === 'material_create'}
                  onChange={() => setAttachDest('material_create')}
                />
                <span>
                  <span className="font-medium">新建资料并保存 v1</span>
                  <span className="block text-xs text-muted-foreground">
                    {!context?.canManageMaterials ? '缺少物料管理权限' : '归档到当前可见分类'}
                  </span>
                </span>
              </label>

              <label className={`flex items-start gap-2 rounded-md border p-2.5 text-sm ${!context?.canAddFinance || (context?.transactions.length ?? 0) === 0 ? 'opacity-50' : ''}`}>
                <input
                  type="radio"
                  name="attachDest"
                  className="mt-1"
                  disabled={!context?.canAddFinance || (context?.transactions.length ?? 0) === 0}
                  checked={attachDest === 'finance_receipt'}
                  onChange={() => setAttachDest('finance_receipt')}
                />
                <span>
                  <span className="font-medium">作为已有账目凭证</span>
                  <span className="block text-xs text-muted-foreground">
                    {!context?.canAddFinance ? '缺少财务权限' : '挂到原账目，不新增支出'}
                  </span>
                </span>
              </label>

              <label className={`flex items-start gap-2 rounded-md border p-2.5 text-sm ${(context?.stageDeliverables.length ?? 0) === 0 ? 'opacity-50' : ''}`}>
                <input
                  type="radio"
                  name="attachDest"
                  className="mt-1"
                  disabled={(context?.stageDeliverables.length ?? 0) === 0}
                  checked={attachDest === 'stage_deliverable'}
                  onChange={() => setAttachDest('stage_deliverable')}
                />
                <span>
                  <span className="font-medium">交给舞台节目正式件</span>
                  <span className="block text-xs text-muted-foreground">
                    {(context?.stageDeliverables.length ?? 0) === 0 ? '无可用舞台交付项或无权' : '仅存候选版，不顶替已采纳版'}
                  </span>
                </span>
              </label>
            </div>
          </fieldset>

          {attachDest === 'material_append' && (
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <label htmlFor="intake-res-select" className="block text-sm font-medium">
                  目标资料
                </label>
                <select
                  id="intake-res-select"
                  value={attachResourceId}
                  onChange={(e) => setAttachResourceId(e.target.value)}
                  required
                  className="flex h-10 w-full rounded-md border border-input bg-background px-3 text-sm"
                >
                  {(context?.resources ?? []).map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.name}（现 v{r.latestVersion}）
                    </option>
                  ))}
                </select>
              </div>
              <div className="space-y-1.5">
                <label htmlFor="intake-mat-note" className="block text-sm font-medium">
                  版本说明
                </label>
                <Input id="intake-mat-note" value={attachNote} onChange={(e) => setAttachNote(e.target.value)} />
              </div>
            </div>
          )}

          {attachDest === 'material_create' && (
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <label htmlFor="intake-cat-select" className="block text-sm font-medium">
                  可见分类
                </label>
                <select
                  id="intake-cat-select"
                  value={attachTypeId}
                  onChange={(e) => setAttachTypeId(e.target.value)}
                  required
                  className="flex h-10 w-full rounded-md border border-input bg-background px-3 text-sm"
                >
                  {(context?.materialTypes ?? []).map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.name}
                    </option>
                  ))}
                </select>
              </div>
              <div className="space-y-1.5">
                <label htmlFor="intake-new-name" className="block text-sm font-medium">
                  新资料名称
                </label>
                <Input id="intake-new-name" value={attachNewName} onChange={(e) => setAttachNewName(e.target.value)} required />
              </div>
            </div>
          )}

          {attachDest === 'finance_receipt' && (
            <div className="space-y-1.5">
              <label htmlFor="intake-tx-select" className="block text-sm font-medium">
                目标账目
              </label>
              <select
                id="intake-tx-select"
                value={attachTxId}
                onChange={(e) => setAttachTxId(e.target.value)}
                required
                className="flex h-10 w-full rounded-md border border-input bg-background px-3 text-sm"
              >
                {(context?.transactions ?? []).map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.type === 'income' ? '收入' : '支出'} ¥{(t.amountCents / 100).toFixed(2)} · {t.note || '无事由'}
                  </option>
                ))}
              </select>
            </div>
          )}

          {attachDest === 'stage_deliverable' && (
            <div className="space-y-1.5">
              <label htmlFor="intake-deliv-select" className="block text-sm font-medium">
                目标舞台交付项
              </label>
              <select
                id="intake-deliv-select"
                value={attachDelivId}
                onChange={(e) => setAttachDelivId(e.target.value)}
                required
                className="flex h-10 w-full rounded-md border border-input bg-background px-3 text-sm"
              >
                {(context?.stageDeliverables ?? []).map((d) => (
                  <option key={d.id} value={d.id}>
                    [{d.itemCode}] {d.itemTitle} · {d.label}（{d.signupTitle}）
                  </option>
                ))}
              </select>
            </div>
          )}

          {/* 提交前必显预览框：目标位置 + 用途 + 文件名 + 大小 */}
          <div className="rounded-lg border bg-muted/40 p-3 text-xs space-y-1">
            <p className="font-semibold text-foreground">提交前归属预览</p>
            <p>目标位置：{attachPreviewTargetLabel}</p>
            <p>用途说明：{attachNote || '原件补交归档'}</p>
            <p>
              文件名与大小：
              {attachFile ? `${attachFile.name}（${formatFileSize(attachFile.size)}）` : '尚未选择文件'}
            </p>
          </div>

          <div className="flex flex-wrap justify-end gap-2 pt-2">
            <Button type="button" variant="outline" disabled={uploadingAttach} onClick={() => setAttachItem(null)}>
              取消
            </Button>
            <Button type="submit" disabled={uploadingAttach || !attachFile}>
              {uploadingAttach ? '上传归属中…' : '确认上传并送回原记录'}
            </Button>
          </div>
        </form>
      </FormOverlay>

      {/* 弹层 4：安全切换活动 */}
      <FormOverlay
        open={switchOpen}
        onOpenChange={setSwitchOpen}
        title="切换本批归属活动"
        description="仅在尚无任何条目确认落库时允许切换；切换瞬间将自动清空所有已选人员、旧记录关联与文件目标，杜绝跨活动串写。"
      >
        <form onSubmit={(e) => void handleSwitchProject(e)} className="space-y-4">
          <div className="space-y-1.5">
            <label htmlFor="intake-switch-project" className="block text-sm font-medium">
              目标活动
            </label>
            <select
              id="intake-switch-project"
              value={targetProjectId}
              onChange={(e) => setTargetProjectId(e.target.value)}
              required
              className="flex h-10 w-full rounded-md border border-input bg-background px-3 text-sm"
            >
              {otherProjects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </div>
          <div className="flex justify-end gap-2 pt-2">
            <Button type="button" variant="outline" disabled={switching} onClick={() => setSwitchOpen(false)}>
              取消
            </Button>
            <Button type="submit" disabled={switching || !targetProjectId}>
              {switching ? '切换中…' : '确认切换并清空原关联'}
            </Button>
          </div>
        </form>
      </FormOverlay>
    </div>
  );
}
