import { assignablePeople, personRef } from '../../lib/people';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { AlertTriangle, ArrowLeft, ArrowRight, Check, CheckCircle2, ChevronDown, ClipboardCheck, Download, History, Lock, Package, Pencil, Plus, Printer, RotateCcw, Search, Trash2, Truck, X } from 'lucide-react';
import { toast } from 'sonner';
import { api, downloadUrl } from '../../api/client';
import type { PersonRosterItem,
  MaterialDeliveryItem,
  MaterialDeliveryStatus,
  MaterialReceiptDefectItem,
  MaterialReceiptItem,
  Member,
  PhysicalCategoryItem,
  PhysicalItemItem,
  PhysicalItemStatus,
  PhysicalLogItem,
  PhysicalSummary,
  ProjectDetail,
} from '../../types';
import { MATERIAL_DEFECT_RESOLUTION_LABELS, MATERIAL_DELIVERY_STATUS_LABELS, PHYSICAL_STATUS_LABELS } from '../../types';
import { FormOverlay } from '@/components/FormOverlay';
import AuthImg from '../AuthImg';
import DefectResolveDialog from './DefectResolveDialog';
import { DeliveryUpgradeDialog } from './DeliveryFormDialog';
import ReceiptFormDialog from './ReceiptFormDialog';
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
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import { Textarea } from '@/components/ui/textarea';
import { cn } from '@/lib/utils';

interface Props {
  project: ProjectDetail;
  members: Member[];
  people: PersonRosterItem[];
  myPermissions: string[];
}

const STATUS_OPTIONS: PhysicalItemStatus[] = ['planned', 'in_stock', 'in_use', 'returned', 'disposed'];
const STATUS_VARIANT: Record<PhysicalItemStatus, 'default' | 'secondary' | 'outline' | 'destructive'> = {
  planned: 'outline',
  in_stock: 'secondary',
  in_use: 'default',
  returned: 'secondary',
  disposed: 'destructive',
};

const emptyForm = {
  name: '',
  spec: '',
  unit: '个',
  categoryId: '',
  plannedQty: 0,
  onHandQty: 0,
  usedQty: 0,
  lostQty: 0,
  status: 'planned' as PhysicalItemStatus,
  responsibleId: '',
  location: '',
  tags: '',
  note: '',
};

function QtyProgress({ onHand, planned }: { onHand: number; planned: number }) {
  if (planned <= 0) return null;
  const pct = Math.min(100, Math.round((onHand / planned) * 100));
  const done = onHand >= planned;
  return (
    <div className="mt-2 flex items-center gap-2">
      <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-muted">
        <div
          className={cn('h-full transition-all', done ? 'bg-success' : 'bg-primary')}
          style={{ width: `${pct}%` }}
        />
      </div>
      <span className={cn('w-10 text-right text-xs', done ? 'text-success' : 'text-muted-foreground')}>{pct}%</span>
    </div>
  );
}

export default function PhysicalTab({ project, members, people, myPermissions }: Props) {
  const candidates = assignablePeople(people, members);
  const canManage =
    myPermissions.includes('project:manage') || myPermissions.includes('materials:manage');
  const base = `/api/projects/${project.id}/physical`;

  const [categories, setCategories] = useState<PhysicalCategoryItem[]>([]);
  const [items, setItems] = useState<PhysicalItemItem[]>([]);
  const [deliveries, setDeliveries] = useState<MaterialDeliveryItem[]>([]);
  const [deliveryFilter, setDeliveryFilter] = useState<'all' | 'attention' | 'closed'>('all');
  const [upgradeFor, setUpgradeFor] = useState<MaterialDeliveryItem | null>(null);
  const [receiptDialogOpen, setReceiptDialogOpen] = useState(false);
  const [receiptInitialDeliveryId, setReceiptInitialDeliveryId] = useState<string | null>(null);
  const [expandedDeliveryIds, setExpandedDeliveryIds] = useState<Record<string, boolean>>({});
  const [receiptsByDelivery, setReceiptsByDelivery] = useState<Record<string, MaterialReceiptItem[]>>({});
  const [resolveTarget, setResolveTarget] = useState<{ delivery: MaterialDeliveryItem; defect: MaterialReceiptDefectItem } | null>(null);
  const [reverseTarget, setReverseTarget] = useState<{ deliveryId: string; receipt: MaterialReceiptItem } | null>(null);
  const [reverseReason, setReverseReason] = useState('');
  const [reversing, setReversing] = useState(false);
  const [summary, setSummary] = useState<PhysicalSummary | null>(null);
  const [err, setErr] = useState('');
  const [loading, setLoading] = useState(true);

  const [filterCat, setFilterCat] = useState('');
  const [filterStatus, setFilterStatus] = useState('');
  const [search, setSearch] = useState('');

  const [catOpen, setCatOpen] = useState(false);
  const [newCatName, setNewCatName] = useState('');
  const [editingCat, setEditingCat] = useState<string | null>(null);
  const [catDraft, setCatDraft] = useState('');
  const [deleteCat, setDeleteCat] = useState<PhysicalCategoryItem | null>(null);
  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<PhysicalItemItem | null>(null);
  const [form, setForm] = useState(emptyForm);
  const [deleteItem, setDeleteItem] = useState<PhysicalItemItem | null>(null);

  const [logFor, setLogFor] = useState<PhysicalItemItem | null>(null);
  const [logs, setLogs] = useState<PhysicalLogItem[]>([]);
  const [adj, setAdj] = useState<{ type: string; delta: number; status: PhysicalItemStatus; note: string }>({
    type: 'adjust_on_hand', delta: 0, status: 'planned', note: '',
  });

  const load = useCallback(async () => {
    const [c, it, s, deliv] = await Promise.all([
      api<{ categories: PhysicalCategoryItem[] }>(`${base}/categories`),
      api<{ items: PhysicalItemItem[] }>(`${base}/items`),
      api<PhysicalSummary>(`${base}/summary`),
      api<{ deliveries: MaterialDeliveryItem[] }>(`${base}/deliveries`),
    ]);
    setCategories(c.categories);
    setItems(it.items);
    setSummary(s);
    setDeliveries(deliv.deliveries);
    setErr('');
  }, [base]);

  const loadReceipts = useCallback(async (deliveryId: string) => {
    try {
      const d = await api<{ receipts: MaterialReceiptItem[] }>(`${base}/deliveries/${deliveryId}/receipts`);
      setReceiptsByDelivery((prev) => ({ ...prev, [deliveryId]: d.receipts }));
    } catch (e2) {
      toast.error((e2 as Error).message);
    }
  }, [base]);

  const reloadAllAndExpanded = useCallback(async () => {
    await load();
    const openIds = Object.entries(expandedDeliveryIds).filter(([, v]) => v).map(([k]) => k);
    await Promise.all(openIds.map((id) => loadReceipts(id)));
  }, [load, expandedDeliveryIds, loadReceipts]);

  const toggleReceipts = (deliveryId: string) => {
    const next = !expandedDeliveryIds[deliveryId];
    setExpandedDeliveryIds((prev) => ({ ...prev, [deliveryId]: next }));
    if (next) void loadReceipts(deliveryId);
  };

  const submitReverse = async (e: FormEvent) => {
    e.preventDefault();
    if (!reverseTarget || reversing || !reverseReason.trim()) return;
    setReversing(true);
    try {
      await api(`${base}/deliveries/${reverseTarget.deliveryId}/receipts/${reverseTarget.receipt.id}/reverse`, {
        method: 'POST',
        body: { reason: reverseReason.trim() },
      });
      toast.success('已追加冲销记录并扣回相应在库数量');
      setReverseTarget(null);
      setReverseReason('');
      await reloadAllAndExpanded();
    } catch (e2) {
      toast.error((e2 as Error).message);
    } finally {
      setReversing(false);
    }
  };

  const updateDeliveryStatus = async (deliveryId: string, status: MaterialDeliveryStatus) => {
    try {
      await api(`${base}/deliveries/${deliveryId}`, { method: 'PATCH', body: { status } });
      await load();
    } catch (e2) {
      toast.error((e2 as Error).message);
    }
  };

  useEffect(() => {
    load()
      .catch((e) => setErr((e as Error).message))
      .finally(() => setLoading(false));
  }, [load]);

  const createCategory = async (e: FormEvent) => {
    e.preventDefault();
    if (!newCatName.trim()) return;
    try {
      await api(`${base}/categories`, { body: { name: newCatName.trim() } });
      setNewCatName('');
      await load();
    } catch (e2) {
      toast.error((e2 as Error).message);
    }
  };

  const renameCategory = async () => {
    if (!editingCat || !catDraft.trim()) return;
    try {
      await api(`${base}/categories/${editingCat}`, { method: 'PATCH', body: { name: catDraft.trim() } });
      setEditingCat(null);
      await load();
    } catch (e2) {
      toast.error((e2 as Error).message);
    }
  };

  const removeCategory = async () => {
    if (!deleteCat) return;
    try {
      await api(`${base}/categories/${deleteCat.id}`, { method: 'DELETE' });
      if (filterCat === deleteCat.id) setFilterCat('');
      setDeleteCat(null);
      await load();
    } catch (e2) {
      toast.error((e2 as Error).message);
    }
  };

  const moveCategory = async (index: number, dir: -1 | 1) => {
    const ids = categories.map((c) => c.id);
    const j = index + dir;
    if (j < 0 || j >= ids.length) return;
    [ids[index], ids[j]] = [ids[j], ids[index]];
    try {
      await api(`${base}/categories/reorder`, { method: 'PATCH', body: { order: ids } });
      await load();
    } catch (e2) {
      toast.error((e2 as Error).message);
    }
  };

  const openCreate = () => {
    setEditing(null);
    setForm({ ...emptyForm, categoryId: categories[0]?.id ?? '' });
    setFormOpen(true);
  };

  const openEdit = (it: PhysicalItemItem) => {
    setEditing(it);
    setForm({
      name: it.name,
      spec: it.spec,
      unit: it.unit,
      categoryId: it.categoryId,
      plannedQty: it.plannedQty,
      onHandQty: it.onHandQty,
      usedQty: it.usedQty,
      lostQty: it.lostQty,
      status: it.status,
      responsibleId: it.responsible ? (it.responsible.kind === 'external' ? 'e:' : 'u:') + (it.responsible.id ?? it.responsible.userId) : '',
      location: it.location,
      tags: it.tags.join(', '),
      note: it.note,
    });
    setFormOpen(true);
  };

  const submitItem = async (e: FormEvent) => {
    e.preventDefault();
    if (!form.name.trim()) {
      toast.error('请填写物资名称');
      return;
    }
    const payload = {
      name: form.name.trim(),
      spec: form.spec.trim(),
      unit: form.unit.trim() || '个',
      categoryId: form.categoryId,
      plannedQty: form.plannedQty,
      onHandQty: form.onHandQty,
      usedQty: form.usedQty,
      lostQty: form.lostQty,
      status: form.status,
      responsible: form.responsibleId ? personRef(form.responsibleId) : null,
      location: form.location.trim(),
      tags: form.tags.split(/[,，]/).map((t) => t.trim()).filter(Boolean),
      note: form.note.trim(),
    };
    try {
      if (editing) {
        await api(`${base}/items/${editing.id}`, { method: 'PATCH', body: payload });
      } else {
        await api(`${base}/items`, { body: payload });
      }
      setFormOpen(false);
      await load();
    } catch (e2) {
      toast.error((e2 as Error).message);
    }
  };

  const removeItem = async () => {
    if (!deleteItem) return;
    try {
      await api(`${base}/items/${deleteItem.id}`, { method: 'DELETE' });
      setDeleteItem(null);
      await load();
    } catch (e2) {
      toast.error((e2 as Error).message);
    }
  };

  const openLog = async (it: PhysicalItemItem) => {
    setLogFor(it);
    setAdj({ type: 'adjust_on_hand', delta: 0, status: it.status, note: '' });
    try {
      const d = await api<{ logs: PhysicalLogItem[] }>(`${base}/items/${it.id}/logs`);
      setLogs(d.logs);
    } catch {
      setLogs([]);
    }
  };

  const submitLog = async () => {
    if (!logFor) return;
    if (adj.type === 'status_change') {
      if (adj.status === logFor.status) {
        toast.error('状态未变化');
        return;
      }
    } else if (adj.delta === 0) {
      toast.error('变动量不能为 0');
      return;
    }
    const body = adj.type === 'status_change'
      ? { type: adj.type, status: adj.status, note: adj.note }
      : { type: adj.type, delta: adj.delta, note: adj.note };
    try {
      await api(`${base}/items/${logFor.id}/log`, { method: 'POST', body });
      setLogFor(null);
      await load();
    } catch (e2) {
      toast.error((e2 as Error).message);
    }
  };

  const catName = (id: string) => categories.find((c) => c.id === id)?.name ?? '';
  const q = search.trim().toLowerCase();
  const visible = items.filter(
    (it) =>
      (!filterCat || it.categoryId === filterCat) &&
      (!filterStatus || it.status === filterStatus) &&
      (!q ||
        it.name.toLowerCase().includes(q) ||
        it.spec.toLowerCase().includes(q) ||
        it.location.toLowerCase().includes(q) ||
        it.tags.some((t) => t.toLowerCase().includes(q))),
  );
  const totalPct = summary && summary.total.planned > 0
    ? Math.min(100, Math.round((summary.total.onHand / summary.total.planned) * 100))
    : 0;

  return (
    <div className="space-y-3">
      {err && <p role="alert" className="py-4 text-sm text-destructive">{err}</p>}

      {summary && (
        <section className="space-y-3">
          <div>
            <div className="editorial-band grid-cols-3 sm:grid-cols-5 [&>div]:p-2 [&>div:not(:first-child)]:border-l max-sm:[&>div:nth-child(n+4)]:border-t">
              <div><p className="text-xs text-muted-foreground">物资种类</p><p className="text-xl font-semibold">{summary.total.count}</p></div>
              <div><p className="text-xs text-muted-foreground">计划总数</p><p className="text-xl font-semibold">{summary.total.planned}</p></div>
              <div><p className="text-xs text-muted-foreground">当前在库</p><p className="text-xl font-semibold">{summary.total.onHand}</p></div>
              <div><p className="text-xs text-muted-foreground">投入使用</p><p className="text-xl font-semibold">{summary.total.used}</p></div>
              <div><p className="text-xs text-muted-foreground">损耗数量</p><p className="text-xl font-semibold text-destructive">{summary.total.lost}</p></div>
            </div>
            {summary.total.planned > 0 && (
              <div className="mt-3 flex items-center gap-2">
                <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-muted">
                  <div
                    className={cn('h-full transition-all', totalPct >= 100 ? 'bg-success' : 'bg-primary')}
                    style={{ width: `${totalPct}%` }}
                  />
                </div>
                <span className="text-xs text-muted-foreground">已备齐 {totalPct}%</span>
              </div>
            )}
          </div>
        </section>
      )}

      {canManage && (
        <section className="space-y-3">
          <header>
            <div className="flex items-center justify-between gap-2">
              <h2 className="editorial-subheading">分类管理</h2>
              <Button variant="ghost" size="sm" aria-expanded={catOpen} onClick={() => setCatOpen((o) => !o)}>
                {categories.length} 个分类
                <ChevronDown className={cn('ml-1 size-4 transition-transform', catOpen && 'rotate-180')} />
              </Button>
            </div>
          </header>
          {catOpen && (
            <div className="space-y-3">
              <form onSubmit={createCategory} className="flex gap-2">
                <Input
                  placeholder="新建分类（如 印刷品、设备）"
                  value={newCatName}
                  onChange={(e) => setNewCatName(e.target.value)}
                  className="flex-1"
                />
                <Button type="submit">新建分类</Button>
              </form>
              <div className="flex flex-wrap gap-2">
                {categories.map((c, i) =>
                  editingCat === c.id ? (
                    <div key={c.id} className="flex items-center gap-1">
                      <Input
                        value={catDraft}
                        onChange={(e) => setCatDraft(e.target.value)}
                        className="h-7 w-28 px-2 text-xs"
                        autoFocus
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') { e.preventDefault(); void renameCategory(); }
                          if (e.key === 'Escape') setEditingCat(null);
                        }}
                      />
                      <Button variant="ghost" size="icon" className="size-7" title="保存" onClick={() => void renameCategory()}>
                        <Check className="size-3.5" />
                      </Button>
                      <Button variant="ghost" size="icon" className="size-7" title="取消" onClick={() => setEditingCat(null)}>
                        <X className="size-3.5" />
                      </Button>
                    </div>
                  ) : (
                    <Badge key={c.id} variant="secondary" className="gap-0.5 pr-1">
                      {c.name}
                      <button
                        type="button" title="前移" disabled={i === 0}
                        className="ml-1 rounded p-0.5 hover:bg-background/60 disabled:opacity-30"
                        onClick={() => void moveCategory(i, -1)}
                      >
                        <ArrowLeft className="size-3" />
                      </button>
                      <button
                        type="button" title="后移" disabled={i === categories.length - 1}
                        className="rounded p-0.5 hover:bg-background/60 disabled:opacity-30"
                        onClick={() => void moveCategory(i, 1)}
                      >
                        <ArrowRight className="size-3" />
                      </button>
                      <button
                        type="button" title="重命名"
                        className="rounded p-0.5 hover:bg-background/60"
                        onClick={() => { setEditingCat(c.id); setCatDraft(c.name); }}
                      >
                        <Pencil className="size-3" />
                      </button>
                      <button
                        type="button" title="删除"
                        className="rounded p-0.5 hover:bg-background/60 hover:text-destructive"
                        onClick={() => setDeleteCat(c)}
                      >
                        <X className="size-3" />
                      </button>
                    </Badge>
                  ),
                )}
              </div>
            </div>
          )}
        </section>
      )}

      <section className="space-y-3">
        <header className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="editorial-subheading">送印 / 交付与分批验收</h2>
            <Badge variant="secondary">{deliveries.length}</Badge>
            <div className="flex items-center gap-1">
              {(
                [
                  ['all', '全部'],
                  ['attention', '有缺口 / 待处理'],
                  ['closed', '已闭环'],
                ] as const
              ).map(([key, label]) => (
                <Button
                  key={key}
                  type="button"
                  size="sm"
                  variant={deliveryFilter === key ? 'default' : 'outline'}
                  className="h-7 px-2 text-xs"
                  onClick={() => setDeliveryFilter(key)}
                >
                  {label}
                </Button>
              ))}
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {canManage && deliveries.some((d) => d.kind === 'print_production' && d.status !== 'cancelled') && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => {
                  setReceiptInitialDeliveryId(null);
                  setReceiptDialogOpen(true);
                }}
              >
                <Truck className="size-4" /> 同车多批验收
              </Button>
            )}
          </div>
        </header>
        {(() => {
          const shownDeliveries = deliveries.filter((d) => {
            if (deliveryFilter === 'all') return true;
            if (deliveryFilter === 'attention') return Boolean(d.progress?.needsAttention);
            return d.status === 'completed' || Boolean(d.progress?.readyForFinalPaymentCheck);
          });
          if (shownDeliveries.length === 0) {
            return (
              <p className="rounded-md border border-dashed py-4 text-center text-xs text-muted-foreground">
                {deliveries.length === 0
                  ? '暂无送印或线上交付批次。可在「文件资料」任意版本上点击「确认送印 / 标记交付」。'
                  : '当前筛选下没有匹配的交付批次。'}
              </p>
            );
          }
          return (
            <div className="editorial-list">
              {shownDeliveries.map((d) => {
                const prog = d.progress;
                const isExpanded = Boolean(expandedDeliveryIds[d.id]);
                const rcpts = receiptsByDelivery[d.id] ?? [];
                return (
                  <article key={d.id} className="editorial-row space-y-2.5">
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="min-w-0 space-y-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Printer className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                          <span className="font-medium">{d.resource.name}</span>
                          <Badge variant="default">锁定 v{d.lockedVersion}</Badge>
                          {d.resource.visible && d.resource.latestVersion !== null && (
                            <Badge variant="outline">最新 v{d.resource.latestVersion}</Badge>
                          )}
                          <Badge variant={d.status === 'cancelled' ? 'destructive' : 'secondary'}>
                            {MATERIAL_DELIVERY_STATUS_LABELS[d.status]}
                          </Badge>
                          {d.parentDeliveryId && <Badge variant="outline">补印 / 加印批次</Badge>}
                          {prog?.readyForFinalPaymentCheck && (
                            <Badge className="bg-emerald-600 text-white hover:bg-emerald-600">
                              <CheckCircle2 className="mr-1 size-3" /> 差异已全清 · 可核对尾款
                            </Badge>
                          )}
                        </div>
                        {d.hasNewerVersion && d.status !== 'cancelled' && (
                          <div className="flex flex-wrap items-center gap-2 text-xs text-destructive">
                            <span className="inline-flex items-center gap-1 font-medium">
                              <AlertTriangle className="size-3.5" aria-hidden="true" />
                              交付后有更新（v{d.lockedVersion} → v{d.resource.latestVersion}）
                            </span>
                            {canManage && (
                              <Button type="button" size="sm" variant="outline" className="h-7 px-2 text-xs" onClick={() => setUpgradeFor(d)}>
                                原单改版 / 另开加印
                              </Button>
                            )}
                          </div>
                        )}
                      </div>
                      <div className="flex max-w-full flex-wrap items-center gap-1.5">
                        {canManage && d.kind === 'print_production' && d.status !== 'cancelled' && (
                          <Button
                            type="button"
                            size="sm"
                            className="h-8 text-xs"
                            onClick={() => {
                              setReceiptInitialDeliveryId(d.id);
                              setReceiptDialogOpen(true);
                            }}
                          >
                            <ClipboardCheck className="size-3.5" /> 登记到货
                          </Button>
                        )}
                        {d.kind === 'print_production' && (
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            className="h-8 text-xs"
                            aria-expanded={isExpanded}
                            onClick={() => toggleReceipts(d.id)}
                          >
                            {isExpanded ? '收起验收明细' : '验收明细'}
                          </Button>
                        )}
                        {d.resource.visible && d.lockedFile && (
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            className="h-8 text-xs"
                            onClick={() =>
                              downloadUrl(
                                `/api/projects/${project.id}/materials/${d.resourceId}/versions/${d.lockedVersion}/download`,
                                d.lockedFile!.filename,
                              ).catch((e) => toast.error((e as Error).message))
                            }
                          >
                            <Download className="size-3.5" /> 追溯 v{d.lockedVersion}
                          </Button>
                        )}
                        {canManage && (
                          <Select value={d.status} onValueChange={(v) => void updateDeliveryStatus(d.id, v as MaterialDeliveryStatus)}>
                            <SelectTrigger aria-label="修改交付状态" className="h-8 w-32 text-xs"><SelectValue /></SelectTrigger>
                            <SelectContent>
                              {(['ordered', 'in_production', 'partially_received', 'completed', 'cancelled'] as MaterialDeliveryStatus[]).map((st) => (
                                <SelectItem key={st} value={st}>{MATERIAL_DELIVERY_STATUS_LABELS[st]}</SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                        )}
                      </div>
                    </div>

                    {/* M3 五口径互不混淆进度条（实物送印专属） */}
                    {d.kind === 'print_production' && prog && (
                      <div className="space-y-1.5 rounded-md border bg-muted/20 p-2.5">
                        <div className="grid grid-cols-2 gap-2 text-xs sm:grid-cols-6">
                          <div>
                            <span className="text-muted-foreground">本次订购</span>
                            <p className="font-semibold">{prog.orderedQty} {d.unit}</p>
                          </div>
                          <div>
                            <span className="text-muted-foreground">累计送到</span>
                            <p className="font-semibold">{prog.deliveredQty} {d.unit}</p>
                          </div>
                          <div>
                            <span className="text-muted-foreground">原单未到</span>
                            <p className={cn('font-semibold', prog.undeliveredQty > 0 ? 'text-amber-600 dark:text-amber-400' : '')}>
                              {prog.undeliveredQty} {d.unit}
                            </p>
                          </div>
                          <div>
                            <span className="text-muted-foreground">破损待处理</span>
                            <p className={cn('font-semibold', prog.openDefectQty > 0 ? 'text-destructive' : '')}>
                              {prog.openDefectQty} {d.unit}
                            </p>
                          </div>
                          <div>
                            <span className="text-muted-foreground">备齐合格 / 差额</span>
                            <p className="font-semibold">
                              {prog.effectiveQualifiedQty} / {prog.orderedQty}
                              <span className={cn('ml-1 text-[11px]', prog.shortageQty > 0 ? 'text-destructive' : 'text-emerald-600')}>
                                （差 {prog.shortageQty}）
                              </span>
                            </p>
                          </div>
                          <div>
                            <span className="text-muted-foreground">即时可用库存</span>
                            <p className="font-semibold">
                              {prog.currentOnHandQty !== null ? `${prog.currentOnHandQty} ${d.unit}` : '未关联实物'}
                            </p>
                          </div>
                        </div>
                        {(prog.refundClosedQty > 0 || prog.acceptedShortageQty > 0 || prog.reprintClosedQty > 0) && (
                          <p className="text-[11px] text-muted-foreground">
                            差异结案记录：
                            {prog.reprintClosedQty > 0 && ` 补印结案 ${prog.reprintClosedQty} ${d.unit}`}
                            {prog.refundClosedQty > 0 && ` 已退款结案 ${prog.refundClosedQty} ${d.unit}（不计入可用库存）`}
                            {prog.acceptedShortageQty > 0 && ` 已接受差异 ${prog.acceptedShortageQty} ${d.unit}`}
                          </p>
                        )}
                      </div>
                    )}

                    <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
                      {d.kind === 'print_production' ? (
                        <>
                          {d.vendorName && <span>供应方：{d.vendorName}</span>}
                          {d.specNote && <span>规格：{d.specNote}</span>}
                          {d.promisedAt && <span>承诺交付：{new Date(d.promisedAt).toLocaleDateString()}</span>}
                          {d.physicalItem && <span>关联实物：{d.physicalItem.name}</span>}
                        </>
                      ) : (
                        <>
                          <span>纯线上交付</span>
                          {d.channel && <span>渠道：{d.channel}</span>}
                          {d.releaseAt && <span>计划发布：{new Date(d.releaseAt).toLocaleString()}</span>}
                        </>
                      )}
                      {d.responsible && <span>负责人：{d.responsible.name}</span>}
                    </div>

                    {d.depositTransaction && (
                      <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
                        <Lock className="size-3.5 shrink-0" aria-hidden="true" />
                        {d.depositTransaction.restricted ? (
                          <span>{d.depositTransaction.summary}</span>
                        ) : (
                          <span>
                            关联定金：¥{(d.depositTransaction.amountCents / 100).toFixed(2)}（{d.depositTransaction.note || '无说明'} · 凭证请至财务模块查看）
                          </span>
                        )}
                      </div>
                    )}

                    {d.revisionHistory.length > 0 && (
                      <div className="space-y-0.5 rounded bg-muted/30 px-2.5 py-1.5 text-xs text-muted-foreground">
                        {d.revisionHistory.map((rev, idx) => (
                          <p key={idx}>
                            原单改版：v{rev.fromVersion} → v{rev.toVersion}（{rev.changedByName}{rev.reason ? ` · ${rev.reason}` : ''}）
                          </p>
                        ))}
                      </div>
                    )}

                    {d.note && <p className="text-xs text-muted-foreground">备注：{d.note}</p>}

                    {/* 展开的分批验收历史与破损结案 */}
                    {isExpanded && (
                      <div className="space-y-2 border-t pt-2.5">
                        <p className="text-xs font-medium text-muted-foreground">分批到货验收记录（{rcpts.length}）</p>
                        {rcpts.length === 0 ? (
                          <p className="text-xs text-muted-foreground">暂无到货验收记录。</p>
                        ) : (
                          <div className="space-y-2">
                            {rcpts.map((r) => (
                              <div
                                key={r.id}
                                className={cn(
                                  'space-y-1.5 rounded-md border p-2.5 text-xs',
                                  r.kind === 'reversal' ? 'border-amber-500/40 bg-amber-500/5' : 'bg-background',
                                )}
                              >
                                <div className="flex flex-wrap items-center justify-between gap-2">
                                  <div className="flex flex-wrap items-center gap-1.5">
                                    <Badge variant={r.kind === 'reversal' ? 'outline' : 'secondary'}>
                                      {r.kind === 'reversal' ? '冲销纠错' : '到货验收'}
                                    </Badge>
                                    {r.isReversed && <Badge variant="destructive">已冲销</Badge>}
                                    <span className="font-medium">
                                      送到 {r.deliveredQty} · 合格 {r.qualifiedQty}
                                      {r.damagedQty !== 0 && ` · 破损 ${r.damagedQty}`}
                                      {r.otherDefectQty !== 0 && ` · 其他不合格 ${r.otherDefectQty}`}
                                    </span>
                                  </div>
                                  <div className="flex items-center gap-2 text-muted-foreground">
                                    <span>{r.receivedByName} · {new Date(r.receivedAt).toLocaleString()}</span>
                                    {canManage && r.kind === 'receive' && !r.isReversed && (
                                      <Button
                                        type="button"
                                        variant="ghost"
                                        size="sm"
                                        className="h-6 px-2 text-[11px]"
                                        onClick={() => {
                                          setReverseTarget({ deliveryId: d.id, receipt: r });
                                          setReverseReason('');
                                        }}
                                      >
                                        <RotateCcw className="mr-1 size-3" /> 冲销纠错
                                      </Button>
                                    )}
                                  </div>
                                </div>

                                {r.note && <p className="text-muted-foreground">{r.note}</p>}

                                {r.photos.length > 0 && (
                                  <div className="flex flex-wrap gap-2 pt-1">
                                    {r.photos.map((ph) => (
                                      <div key={ph.id} className="size-12 overflow-hidden rounded border bg-muted/40">
                                        <AuthImg
                                          src={`/api/files/${ph.id}`}
                                          alt={ph.filename}
                                          style={{ width: '100%', height: '100%', objectFit: 'cover' }}
                                        />
                                      </div>
                                    ))}
                                  </div>
                                )}

                                {r.defectItems.length > 0 && (
                                  <div className="space-y-1.5 rounded bg-destructive/5 p-2">
                                    {r.defectItems.map((df) => (
                                      <div key={df.id} className="flex flex-wrap items-center justify-between gap-2">
                                        <div className="min-w-0 space-y-0.5">
                                          <p>
                                            <span className="font-medium text-destructive">
                                              {df.category === 'damaged' ? '破损' : '其他不合格'} {df.qty} {d.unit}
                                            </span>
                                            {df.returnedQty > 0 && `（已退回 ${df.returnedQty} ${d.unit}）`}
                                            {df.reason && ` · ${df.reason}`}
                                          </p>
                                          <p className="text-[11px] text-muted-foreground">
                                            结案状态：{MATERIAL_DEFECT_RESOLUTION_LABELS[df.resolution]}
                                            {df.resolutionNote && ` · ${df.resolutionNote}`}
                                            {df.resolvedByName && `（${df.resolvedByName}）`}
                                          </p>
                                        </div>
                                        {canManage && df.resolution === 'open' && !r.isReversed && (
                                          <Button
                                            type="button"
                                            size="sm"
                                            variant="outline"
                                            className="h-7 px-2 text-xs"
                                            onClick={() => setResolveTarget({ delivery: d, defect: df })}
                                          >
                                            处理破损 / 差异
                                          </Button>
                                        )}
                                      </div>
                                    ))}
                                  </div>
                                )}
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    )}
                  </article>
                );
              })}
            </div>
          );
        })()}
      </section>

      <section className="space-y-3">
        <header>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="editorial-subheading">物资清单</h2>
            {canManage && (
              <Button size="sm" onClick={openCreate}><Plus className="mr-1 size-4" />新建物资</Button>
            )}
          </div>
        </header>
        <div className="space-y-3">
          <div className="flex flex-wrap gap-2">
            <div className="relative min-w-40 flex-1 sm:max-w-64">
              <Search className="absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                aria-label="搜索物资" placeholder="搜索物资名称、规格、位置或标签"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                className="pl-8"
              />
            </div>
            <Select value={filterCat || 'all'} onValueChange={(v) => setFilterCat(v === 'all' ? '' : v)}>
              <SelectTrigger className="w-40"><SelectValue placeholder="全部分类" /></SelectTrigger>
              <SelectContent>
                <SelectItem value="all">全部分类</SelectItem>
                {categories.map((c) => <SelectItem key={c.id} value={c.id}>{c.name}</SelectItem>)}
              </SelectContent>
            </Select>
            <Select value={filterStatus || 'all'} onValueChange={(v) => setFilterStatus(v === 'all' ? '' : v)}>
              <SelectTrigger className="w-36"><SelectValue placeholder="全部状态" /></SelectTrigger>
              <SelectContent>
                <SelectItem value="all">全部状态</SelectItem>
                {STATUS_OPTIONS.map((s) => <SelectItem key={s} value={s}>{PHYSICAL_STATUS_LABELS[s]}</SelectItem>)}
              </SelectContent>
            </Select>
          </div>

          {loading ? (
            <div className="space-y-2">
              <Skeleton className="h-24 w-full" />
              <Skeleton className="h-24 w-full" />
            </div>
          ) : visible.length === 0 ? (
            items.length === 0 ? (
              <div className="flex flex-col items-center gap-2 py-10 text-muted-foreground">
                <Package className="size-8" />
                <p className="text-sm">{canManage ? '还没有登记实物物资，点击右上角「新建物资」开始建立台账。' : '暂未登记实物清单'}</p>
              </div>
            ) : (
              <p className="py-6 text-center text-sm text-muted-foreground">没有符合筛选条件的物资</p>
            )
          ) : (
            <div className="editorial-list">
              {visible.map((it) => (
                <article key={it.id} className="editorial-row">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-medium">{it.name}</span>
                        <Badge variant={STATUS_VARIANT[it.status]}>{PHYSICAL_STATUS_LABELS[it.status]}</Badge>
                        <Badge variant="outline">{catName(it.categoryId)}</Badge>
                      </div>
                      {it.spec && <p className="mt-0.5 text-xs text-muted-foreground">{it.spec}</p>}
                    </div>
                    <div className="flex shrink-0 gap-1">
                      {canManage && (
                        <>
                          <Button variant="ghost" size="icon" onClick={() => openLog(it)} aria-label="库存变动"><History className="size-4" /></Button>
                          <Button variant="ghost" size="sm" onClick={() => openEdit(it)}>编辑</Button>
                          <Button variant="ghost" size="icon" aria-label="删除物资" onClick={() => setDeleteItem(it)}><Trash2 className="size-4" /></Button>
                        </>
                      )}
                    </div>
                  </div>
                  <div className="mt-2 grid grid-cols-2 gap-x-4 gap-y-1 text-sm sm:grid-cols-4">
                    <span className="text-muted-foreground">计划 <b className="text-foreground">{it.plannedQty}</b> {it.unit}</span>
                    <span className="text-muted-foreground">在库 <b className="text-foreground">{it.onHandQty}</b></span>
                    <span className="text-muted-foreground">使用 <b className="text-foreground">{it.usedQty}</b></span>
                    <span className="text-muted-foreground">损耗 <b className={it.lostQty > 0 ? 'text-destructive' : 'text-foreground'}>{it.lostQty}</b></span>
                  </div>
                  <QtyProgress onHand={it.onHandQty} planned={it.plannedQty} />
                  <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
                    {it.responsible && <span>负责人：{it.responsible.name}</span>}
                    {it.location && <span>存放位置：{it.location}</span>}
                    {it.tags.map((t) => <Badge key={t} variant="outline" className="text-[10px]">{t}</Badge>)}
                  </div>
                  {it.note && <p className="mt-1.5 text-xs text-muted-foreground">备注：{it.note}</p>}
                </article>
              ))}
            </div>
          )}
        </div>
      </section>

      {/* 新建 / 编辑表单 */}
      <FormOverlay open={formOpen} onOpenChange={setFormOpen} title={editing ? '编辑物资' : '新建物资'}>
        <form onSubmit={submitItem} className="space-y-3">
          <div className="space-y-1">
            <Label>物资名称</Label>
            <Input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} required />
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1">
              <Label>规格型号</Label>
              <Input value={form.spec} onChange={(e) => setForm({ ...form, spec: e.target.value })} placeholder="如：A3 铜版纸、对讲机" />
            </div>
            <div className="space-y-1">
              <Label>计量单位</Label>
              <Input value={form.unit} onChange={(e) => setForm({ ...form, unit: e.target.value })} placeholder="个" />
            </div>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1">
              <Label>所属分类</Label>
              <Select value={form.categoryId} onValueChange={(v) => setForm({ ...form, categoryId: v })}>
                <SelectTrigger><SelectValue placeholder="选择分类" /></SelectTrigger>
                <SelectContent>
                  {categories.map((c) => <SelectItem key={c.id} value={c.id}>{c.name}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1">
              <Label>当前状态</Label>
              <Select value={form.status} onValueChange={(v) => setForm({ ...form, status: v as PhysicalItemStatus })}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>
                  {STATUS_OPTIONS.map((s) => <SelectItem key={s} value={s}>{PHYSICAL_STATUS_LABELS[s]}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
          </div>
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <NumField label="计划数量" value={form.plannedQty} onChange={(v) => setForm({ ...form, plannedQty: v })} />
            <NumField label="在库数量" value={form.onHandQty} onChange={(v) => setForm({ ...form, onHandQty: v })} />
            <NumField label="使用数量" value={form.usedQty} onChange={(v) => setForm({ ...form, usedQty: v })} />
            <NumField label="损耗数量" value={form.lostQty} onChange={(v) => setForm({ ...form, lostQty: v })} />
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1">
              <Label>负责人</Label>
              <Select value={form.responsibleId || 'none'} onValueChange={(v) => setForm({ ...form, responsibleId: v === 'none' ? '' : v })}>
                <SelectTrigger><SelectValue placeholder="未指定" /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="none">未指定</SelectItem>
                  {candidates.map((m) => <SelectItem key={m.personKey} value={m.personKey}>{m.name}</SelectItem>)}
                  {form.responsibleId && !candidates.some((p) => p.personKey === form.responsibleId) && <SelectItem value={form.responsibleId}>保留原负责人</SelectItem>}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1">
              <Label>存放位置</Label>
              <Input value={form.location} onChange={(e) => setForm({ ...form, location: e.target.value })} placeholder="如：仓库 A 架、主舞台侧幕" />
            </div>
          </div>
          <div className="space-y-1">
            <Label>标签（逗号分隔）</Label>
            <Input value={form.tags} onChange={(e) => setForm({ ...form, tags: e.target.value })} placeholder="如：易碎, 贵重" />
          </div>
          <div className="space-y-1">
            <Label>备注</Label>
            <Textarea value={form.note} onChange={(e) => setForm({ ...form, note: e.target.value })} />
          </div>
          <div className="flex justify-end gap-2">
            <Button type="button" variant="outline" onClick={() => setFormOpen(false)}>取消</Button>
            <Button type="submit">{editing ? '保存' : '创建'}</Button>
          </div>
        </form>
      </FormOverlay>

      {/* 数量变动 / 日志 */}
      <FormOverlay open={!!logFor} onOpenChange={(o) => { if (!o) setLogFor(null); }} title={logFor ? `库存变动 · ${logFor.name}` : ''}>
        <div className="space-y-3">
          <div className="grid grid-cols-3 gap-3">
            <NumField label="在库" value={logFor?.onHandQty ?? 0} onChange={() => {}} readOnly />
            <NumField label="使用" value={logFor?.usedQty ?? 0} onChange={() => {}} readOnly />
            <NumField label="损耗" value={logFor?.lostQty ?? 0} onChange={() => {}} readOnly />
          </div>
          <div className="space-y-1">
            <Label>变动类型</Label>
            <Select value={adj.type} onValueChange={(v) => setAdj({ ...adj, type: v })}>
              <SelectTrigger><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="adjust_on_hand">在库数量增减</SelectItem>
                <SelectItem value="adjust_used">使用数量增减</SelectItem>
                <SelectItem value="adjust_lost">损耗数量增减</SelectItem>
                <SelectItem value="status_change">状态变更</SelectItem>
              </SelectContent>
            </Select>
          </div>
          {adj.type === 'status_change' ? (
            <div className="space-y-1">
              <Label>目标状态</Label>
              <Select value={adj.status} onValueChange={(v) => setAdj({ ...adj, status: v as PhysicalItemStatus })}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>
                  {STATUS_OPTIONS.map((s) => <SelectItem key={s} value={s}>{PHYSICAL_STATUS_LABELS[s]}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
          ) : (
            <div className="space-y-1">
              <Label>变动数值（正数为增加，负数为减少）</Label>
              <Input type="number" value={adj.delta} onChange={(e) => setAdj({ ...adj, delta: Number(e.target.value) || 0 })} />
            </div>
          )}
          <div className="space-y-1">
            <Label>变动说明</Label>
            <Input value={adj.note} onChange={(e) => setAdj({ ...adj, note: e.target.value })} placeholder="如：印刷厂到货、现场领用" />
          </div>
          <div className="flex justify-end gap-2">
            <Button type="button" variant="outline" onClick={() => setLogFor(null)}>关闭</Button>
            <Button type="button" onClick={submitLog}>记录变动</Button>
          </div>
          {logs.length > 0 && (
            <div className="space-y-1 border-t pt-3">
              <p className="text-xs font-medium text-muted-foreground">变动记录</p>
              {logs.map((l) => (
                <div key={l.id} className="flex items-center justify-between text-xs">
                  <span>
                    {l.operator.name} · {logTypeLabel(l.type)}
                    {l.type === 'status_change' && l.status && ` → ${PHYSICAL_STATUS_LABELS[l.status]}`}
                    {l.qty !== 0 && ` ${l.qty > 0 ? '+' : ''}${l.qty}`}
                    {l.note && ` · ${l.note}`}
                  </span>
                  <span className="text-muted-foreground">{new Date(l.createdAt).toLocaleString()}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      </FormOverlay>

      <AlertDialog open={!!deleteCat} onOpenChange={(o) => { if (!o) setDeleteCat(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>删除分类</AlertDialogTitle>
            <AlertDialogDescription>确定删除分类「{deleteCat?.name}」？分类下仍有物资时无法删除。</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction onClick={removeCategory}>删除</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={!!deleteItem} onOpenChange={(o) => { if (!o) setDeleteItem(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>删除物资</AlertDialogTitle>
            <AlertDialogDescription>确定删除「{deleteItem?.name}」？其变动记录将一并删除，无法恢复。</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction onClick={removeItem}>删除</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {canManage && (
        <>
          <DeliveryUpgradeDialog
            open={!!upgradeFor}
            onOpenChange={(o) => { if (!o) setUpgradeFor(null); }}
            projectId={project.id}
            delivery={upgradeFor}
            targetVersion={upgradeFor?.resource.latestVersion ?? (upgradeFor?.lockedVersion ?? 1)}
            onUpgraded={reloadAllAndExpanded}
          />
          <ReceiptFormDialog
            open={receiptDialogOpen}
            onOpenChange={setReceiptDialogOpen}
            projectId={project.id}
            deliveries={deliveries}
            initialDeliveryId={receiptInitialDeliveryId}
            onRecorded={reloadAllAndExpanded}
          />
          <DefectResolveDialog
            open={!!resolveTarget}
            onOpenChange={(o) => { if (!o) setResolveTarget(null); }}
            projectId={project.id}
            delivery={resolveTarget?.delivery ?? null}
            defect={resolveTarget?.defect ?? null}
            onResolved={reloadAllAndExpanded}
          />
          <FormOverlay
            open={!!reverseTarget}
            onOpenChange={(o) => { if (!o && !reversing) setReverseTarget(null); }}
            title="验收冲销纠错"
            description="不原地删除或篡改原验收单，将追加一条反向验收记录与反向库存变动日志。"
          >
            <form className="space-y-3" onSubmit={submitReverse}>
              <fieldset disabled={reversing} className="space-y-3">
                <div className="space-y-1.5">
                  <Label htmlFor="reverse-reason">冲销原因</Label>
                  <Textarea
                    id="reverse-reason"
                    required
                    rows={2}
                    placeholder="请说明录错原因（如：误把 B 批次数量登记到了 A 批次）"
                    value={reverseReason}
                    onChange={(e) => setReverseReason(e.target.value)}
                  />
                </div>
                <div className="flex justify-end gap-2">
                  <Button type="button" variant="ghost" onClick={() => setReverseTarget(null)}>取消</Button>
                  <Button type="submit" variant="destructive">{reversing ? '提交中…' : '确认追加冲销记录'}</Button>
                </div>
              </fieldset>
            </form>
          </FormOverlay>
        </>
      )}
    </div>
  );
}

function NumField({ label, value, onChange, readOnly }: { label: string; value: number; onChange: (v: number) => void; readOnly?: boolean }) {
  return (
    <div className="space-y-1">
      <Label>{label}</Label>
      <Input
        type="number"
        min={0}
        value={value}
        readOnly={readOnly}
        onChange={(e) => onChange(Math.max(0, Math.floor(Number(e.target.value) || 0)))}
      />
    </div>
  );
}

function logTypeLabel(t: string) {
  switch (t) {
    case 'adjust_on_hand': return '在库';
    case 'adjust_used': return '使用';
    case 'adjust_lost': return '损耗';
    case 'status_change': return '状态变更';
    default: return t;
  }
}
