import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { useSearchParams } from 'react-router-dom';
import {
  ArrowLeft,
  Check,
  ChevronRight,
  ExternalLink,
  FileSpreadsheet,
  Hash,
  Import,
  MoreHorizontal,
  PanelRightOpen,
  Plus,
  KeyRound,
  Link2,
  BellRing,
  PackageCheck,
  Download,
  Play,
  Copy,
  Clapperboard,
  AlertTriangle,
  Search,
  ShieldCheck,
  Trash2,
  Vote,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import { ApiError, api, downloadFile, downloadUrl } from '../../../api/client';
import { useAuth } from '../../../auth';
import { fmtLocal, toLocalInput } from '../../../lib/datetime';
import type {
  Member,
  ProjectDetail,
  StageAuditionMedia,
  StageDecisionAction,
  StageSignup,
  StageSignupBatchAccess,
  StageSignupItem,
  StageSignupSummary,
} from '../../../types';
import AuthMedia from '@/components/AuthMedia';
import { formatFileSize } from '@/components/stage/stageDuration';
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
import { Checkbox } from '@/components/ui/checkbox';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Sheet, SheetContent, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { Skeleton } from '@/components/ui/skeleton';
import SignupBatchAccessDialog from './SignupBatchAccessDialog';
import SignupDecisionDialog from './SignupDecisionDialog';
import SignupGridView, { type GridSortDir, type GridSortKey } from './SignupGridView';
import SignupItemDialog from './SignupItemDialog';
import SignupReviewDialog from './SignupReviewDialog';
import SignupReviewWorkbench from './SignupReviewWorkbench';
import SignupTableImportDialog from './SignupTableImportDialog';
import StageFormConfigDialog from './StageFormConfigDialog';
import StageSyncPreviewDialog from './StageSyncPreviewDialog';
import DeliverablesDrawer from './DeliverablesDrawer';
import DeliverableRemindersDialog from './DeliverableRemindersDialog';
import { computeSelectionSchedule, detectSelectionConflicts } from './stageConflicts';
import { hhmm } from './rundownExport';

interface Props {
  project: ProjectDetail;
  members: Member[];
  myPermissions: string[];
  onBackToTools?: () => void;
}

type FilterKey =
  | 'all'
  | 'missing_audition'
  | 'broken_audition'
  | 'need_fix'
  | 'need_my_review'
  | 'needs_reapproval'
  | 'approved_unscheduled'
  | 'deliverable_missing'
  | 'sync_diff'
  | 'waitlist'
  | 'approved'
  | 'duplicate'
  | 'withdrawn';

const FILTER_OPTIONS: { key: FilterKey; label: string; alwaysShow?: boolean }[] = [
  { key: 'all', label: '全部', alwaysShow: true },
  { key: 'missing_audition', label: '缺试演片', alwaysShow: true },
  { key: 'broken_audition', label: '视频打不开' },
  { key: 'need_my_review', label: '待我评', alwaysShow: true },
  { key: 'needs_reapproval', label: '待复核' },
  { key: 'approved', label: '已录用', alwaysShow: true },
  { key: 'approved_unscheduled', label: '已录用未排' },
  { key: 'deliverable_missing', label: '已录用缺正式件' },
  { key: 'sync_diff', label: '同步有差异' },
  { key: 'duplicate', label: '撞名', alwaysShow: true },
  { key: 'need_fix', label: '待补改' },
  { key: 'waitlist', label: '候补' },
  { key: 'withdrawn', label: '已退演' },
];

const DECISION_ACTION_LABEL: Record<StageDecisionAction, string> = {
  approve: '录用',
  waitlist: '转候补',
  reject: '不通过',
  revoke_approve: '撤销录用',
  withdraw: '标记退演',
  reset_pending: '重置待审',
};

const COMPLETENESS_LABEL: Record<StageSignupItem['completeness'], string> = {
  complete: '已齐',
  draft_incomplete: '缺试演片',
  need_fix: '待补改',
};

const COLLATOR = new Intl.Collator('zh', { numeric: true, sensitivity: 'base' });

function endLabel(startAt: string, endAt: string): string {
  const s = new Date(startAt);
  const e = new Date(endAt);
  const sameDay =
    s.getFullYear() === e.getFullYear() && s.getMonth() === e.getMonth() && s.getDate() === e.getDate();
  return sameDay ? hhmm(e) : fmtLocal(endAt, true);
}

function parseFilter(raw: string | null): FilterKey {
  const hit = FILTER_OPTIONS.find((o) => o.key === raw);
  return hit ? hit.key : 'all';
}

function parseSort(raw: string | null): { key: GridSortKey; dir: GridSortDir } {
  const [k, d] = (raw ?? 'code:asc').split(':');
  const validKey: GridSortKey =
    k === 'code' || k === 'name' || k === 'programType' || k === 'durationMin' || k === 'status' ? k : 'code';
  const validDir: GridSortDir = d === 'desc' ? 'desc' : 'asc';
  return { key: validKey, dir: validDir };
}

function itemDecisionLabel(it: StageSignupItem) {
  if (it.withdrawnAt) return '已退演';
  if (it.status === 'approved') return '录用';
  if (it.status === 'rejected') return '不通过';
  if (it.isWaitlist) return '候补';
  return '待审';
}

function itemDecisionVariant(it: StageSignupItem): 'default' | 'secondary' | 'destructive' | 'warning-soft' {
  if (it.withdrawnAt) return 'destructive';
  if (it.status === 'approved') return 'default';
  if (it.status === 'rejected') return 'destructive';
  if (it.isWaitlist) return 'warning-soft';
  return 'secondary';
}

function matchesFilter(
  it: StageSignupItem,
  key: FilterKey,
  duplicateIds: Set<string>,
  userId: string | undefined,
): boolean {
  if (key === 'all') return true;
  if (key === 'missing_audition') return !it.auditionUrl.trim() && !it.latestAudition;
  if (key === 'broken_audition') return it.latestAudition?.status === 'broken';
  if (key === 'need_fix') return it.completeness === 'need_fix';
  if (key === 'needs_reapproval') return Boolean(it.needsReapproval || it.activeReviewSummary?.needsReReview);
  if (key === 'need_my_review') {
    if (it.withdrawnAt) return false;
    if (it.activeReviewSummary?.needsReReview) return true;
    if (it.status !== 'pending') return false;
    return !userId || !it.reviews.some((r) => !r.archived && r.userId === userId);
  }
  if (key === 'waitlist') return it.isWaitlist;
  if (key === 'approved') return it.status === 'approved' && !it.withdrawnAt;
  if (key === 'approved_unscheduled') return it.status === 'approved' && !it.withdrawnAt && (!it.syncSummary || it.syncSummary.state === 'unscheduled');
  if (key === 'deliverable_missing') {
    return (
      it.status === 'approved' &&
      !it.withdrawnAt &&
      it.deliverableSummary !== undefined &&
      it.deliverableSummary.state !== 'ready'
    );
  }
  if (key === 'sync_diff') return it.syncSummary?.state === 'diff_pending';
  if (key === 'duplicate') return duplicateIds.has(it.id);
  if (key === 'withdrawn') return !!it.withdrawnAt;
  return true;
}

/** 报名批次新建/编辑表单 */
function SignupFormDialog({
  open,
  onOpenChange,
  base,
  signup,
  onSaved,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  base: string;
  signup?: StageSignupSummary | null;
  onSaved: (id: string) => void;
}) {
  const [name, setName] = useState('');
  const [startAt, setStartAt] = useState('');
  const [endAt, setEndAt] = useState('');
  const [codePrefix, setCodePrefix] = useState('S');
  const [note, setNote] = useState('');
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!open) return;
    setName(signup?.name ?? '');
    setStartAt(signup ? toLocalInput(signup.startAt) : '');
    setEndAt(signup ? toLocalInput(signup.endAt) : '');
    setCodePrefix(signup?.codePrefix ?? 'S');
    setNote(signup?.note ?? '');
  }, [open, signup]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    setSubmitting(true);
    try {
      const body = {
        name: name.trim(),
        startAt: new Date(startAt).toISOString(),
        endAt: new Date(endAt).toISOString(),
        codePrefix: codePrefix.trim() || 'S',
        note: note.trim(),
      };
      const res = signup
        ? await api<{ signup: StageSignup }>(`${base}/${signup.id}`, { method: 'PATCH', body })
        : await api<{ signup: StageSignup }>(base, { body });
      toast.success(signup ? '批次已更新' : '报名批次已创建');
      onOpenChange(false);
      onSaved(res.signup.id);
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <FormOverlay open={open} onOpenChange={onOpenChange} title={signup ? '编辑批次信息' : '新建报名批次'}>
      <form className="space-y-4" onSubmit={submit}>
        <div className="space-y-1.5">
          <Label htmlFor="signup-name">名称</Label>
          <Input id="signup-name" required placeholder="如 Day1 舞台报名" value={name} onChange={(e) => setName(e.target.value)} />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="signup-prefix">稳定编号前缀</Label>
          <Input id="signup-prefix" maxLength={8} placeholder="如 S 或 D1-" value={codePrefix} onChange={(e) => setCodePrefix(e.target.value)} />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="signup-start">舞台可用开始</Label>
          <Input id="signup-start" type="datetime-local" required value={startAt} onChange={(e) => setStartAt(e.target.value)} />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="signup-end">舞台可用结束</Label>
          <Input id="signup-end" type="datetime-local" required value={endAt} onChange={(e) => setEndAt(e.target.value)} />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="signup-note">备注</Label>
          <Input id="signup-note" value={note} onChange={(e) => setNote(e.target.value)} />
        </div>
        <Button type="submit" className="w-full" disabled={submitting}>
          {submitting ? '提交中…' : signup ? '保存' : '创建'}
        </Button>
      </form>
    </FormOverlay>
  );
}

interface ConflictState {
  item: StageSignupItem;
  localPatch: Record<string, unknown>;
  currentItem: StageSignupItem;
}

const DEFAULT_ACCESS: StageSignupBatchAccess = {
  isStageAdmin: false,
  canManageBatch: false,
  canReview: false,
  canDecide: false,
  canSeeContacts: false,
  canSeeReviews: false,
};

function formatConflictVal(field: string, val: unknown): string {
  if (val === undefined || val === null || val === '') return '（空）';
  if (field === 'primaryContact' && typeof val === 'object') {
    const o = val as { name?: string; contact?: string };
    return [o.name, o.contact].filter(Boolean).join(' / ') || '（空）';
  }
  if (field === 'constraints' && typeof val === 'object') {
    return JSON.stringify(val);
  }
  if (Array.isArray(val)) {
    return val.map((x) => (typeof x === 'object' && x ? (x as { cn?: string }).cn ?? '' : String(x))).filter(Boolean).join('、') || '（空）';
  }
  return String(val);
}

const CONFLICT_FIELD_LABEL: Record<string, string> = {
  name: '节目名',
  programType: '类型',
  durationMin: '时长',
  primaryContact: '主要对接人',
  auditionUrl: '审核视频',
  note: '备注',
  participants: '演员',
  constraints: '限制条件',
};

export default function StageSignupTool({ project, members, myPermissions, onBackToTools }: Props) {
  const isStageAdmin = myPermissions.includes('project:manage') || myPermissions.includes('tools:manage');
  const { user } = useAuth();
  const [searchParams, setSearchParams] = useSearchParams();
  const base = `/api/projects/${project.id}/stage-signups`;

  const selected = searchParams.get('sid');
  const filter = parseFilter(searchParams.get('filter'));
  const queryText = searchParams.get('q') ?? '';
  const { key: sortKey, dir: sortDir } = parseSort(searchParams.get('sort'));

  const updateQuery = useCallback(
    (patch: Record<string, string | null>) => {
      setSearchParams(
        (prev) => {
          const sp = new URLSearchParams(prev);
          sp.set('tool', 'stage-signup');
          for (const [k, v] of Object.entries(patch)) {
            if (v === null || v === '') sp.delete(k);
            else sp.set(k, v);
          }
          return sp;
        },
        { replace: true },
      );
    },
    [setSearchParams],
  );

  const [signups, setSignups] = useState<StageSignupSummary[] | null>(null);
  const [detail, setDetail] = useState<StageSignup | null>(null);

  const [formOpen, setFormOpen] = useState(false);
  const [editingSignup, setEditingSignup] = useState<StageSignupSummary | null>(null);
  const [deleteSignup, setDeleteSignup] = useState<StageSignupSummary | null>(null);

  const [itemFormOpen, setItemFormOpen] = useState(false);
  const [editingItem, setEditingItem] = useState<StageSignupItem | null>(null);
  const [deleteItem, setDeleteItem] = useState<StageSignupItem | null>(null);
  const [reviewItem, setReviewItem] = useState<StageSignupItem | null>(null);
  const [reviewOpen, setReviewOpen] = useState(false);
  const [reviewMode, setReviewMode] = useState(false);
  const [decisionOpen, setDecisionOpen] = useState(false);
  const [decisionInitialAction, setDecisionInitialAction] = useState<StageDecisionAction>('approve');
  const [defaultChangeoverMin, setDefaultChangeoverMin] = useState(2);
  const [highlightedIds, setHighlightedIds] = useState<Set<string>>(new Set());

  const [drawerItemId, setDrawerItemId] = useState<string | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  const [importInitialText, setImportInitialText] = useState('');
  const [accessOpen, setAccessOpen] = useState(false);
  const [formConfigOpen, setFormConfigOpen] = useState(false);
  const [reissueOpen, setReissueOpen] = useState(false);
  const [reopenUntilInput, setReopenUntilInput] = useState('');
  const [reissuing, setReissuing] = useState(false);
  const [reissuedUrl, setReissuedUrl] = useState<string | null>(null);
  const [previewAuditionId, setPreviewAuditionId] = useState<string | null>(null);
  const [auditionHistory, setAuditionHistory] = useState<StageAuditionMedia[] | null>(null);
  const [loadingHistory, setLoadingHistory] = useState(false);
  const [conflict, setConflict] = useState<ConflictState | null>(null);
  const [resolvingConflict, setResolvingConflict] = useState(false);

  const [checked, setChecked] = useState<Set<string>>(new Set());
  const scrollRestoredRef = useRef<string | null>(null);

  const [syncOpen, setSyncOpen] = useState(false);
  const [remindersOpen, setRemindersOpen] = useState(false);
  const [deliverablesTarget, setDeliverablesTarget] = useState<{ itemId: string; itemCode: string; itemName: string } | null>(null);

  const checkedStorageKey = selected ? `anon-signup-checked:${project.id}:${selected}` : null;
  const scrollStorageKey = selected ? `anon-signup-scroll:${project.id}:${selected}` : null;

  const loadList = useCallback(async () => {
    const d = await api<{ signups: StageSignupSummary[] }>(base);
    setSignups(d.signups);
  }, [base]);

  const loadDetail = useCallback(
    async (sid: string) => {
      const d = await api<{ signup: StageSignup }>(`${base}/${sid}`);
      setDetail(d.signup);
    },
    [base],
  );

  useEffect(() => {
    loadList().catch((e) => toast.error(e.message));
  }, [loadList]);

  useEffect(() => {
    if (selected) {
      loadDetail(selected).catch((e) => toast.error(e.message));
    } else {
      setDetail(null);
      setDrawerItemId(null);
    }
  }, [selected, loadDetail]);

  useEffect(() => {
    if (!checkedStorageKey) {
      setChecked(new Set());
      return;
    }
    try {
      const saved = sessionStorage.getItem(checkedStorageKey);
      if (saved) setChecked(new Set(JSON.parse(saved) as string[]));
      else setChecked(new Set());
    } catch {
      setChecked(new Set());
    }
  }, [checkedStorageKey]);

  useEffect(() => {
    if (!checkedStorageKey) return;
    try {
      sessionStorage.setItem(checkedStorageKey, JSON.stringify([...checked]));
    } catch {
      // 忽略存储配额错误
    }
  }, [checkedStorageKey, checked]);

  useEffect(() => {
    if (!scrollStorageKey || !detail || scrollRestoredRef.current === scrollStorageKey) return;
    scrollRestoredRef.current = scrollStorageKey;
    try {
      const y = Number(sessionStorage.getItem(scrollStorageKey) ?? 0);
      if (y > 0) requestAnimationFrame(() => window.scrollTo(0, y));
    } catch {
      // ignore
    }
  }, [scrollStorageKey, detail]);

  useEffect(() => {
    if (!scrollStorageKey) return;
    const onScroll = () => {
      try {
        sessionStorage.setItem(scrollStorageKey, String(window.scrollY));
      } catch {
        // ignore
      }
    };
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => window.removeEventListener('scroll', onScroll);
  }, [scrollStorageKey]);

  const access = detail?.myBatchAccess ?? {
    ...DEFAULT_ACCESS,
    isStageAdmin,
    canManageBatch: isStageAdmin,
    canDecide: isStageAdmin,
    canReview: isStageAdmin,
    canSeeContacts: isStageAdmin,
    canSeeReviews: isStageAdmin,
  };

  useEffect(() => {
    if (!detail || !access.canManageBatch) return;
    const onPaste = (e: ClipboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return;
      const text = e.clipboardData?.getData('text/plain') ?? '';
      if (text.includes('\t') || text.split(/\r?\n/).length >= 2) {
        e.preventDefault();
        setImportInitialText(text);
        setImportOpen(true);
      }
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, [detail, access.canManageBatch]);

  const toggleChecked = (id: string, v: boolean) => {
    setChecked((prev) => {
      const next = new Set(prev);
      if (v) next.add(id);
      else next.delete(id);
      return next;
    });
  };

  const handleSortChange = (nextKey: GridSortKey) => {
    const nextDir: GridSortDir = sortKey === nextKey && sortDir === 'asc' ? 'desc' : 'asc';
    updateQuery({ sort: `${nextKey}:${nextDir}` });
  };

  const removeSignup = async () => {
    if (!deleteSignup) return;
    try {
      await api(`${base}/${deleteSignup.id}`, { method: 'DELETE' });
      toast.success('报名批次已删除');
      setDeleteSignup(null);
      if (selected === deleteSignup.id) updateQuery({ sid: null, filter: null, q: null });
      await loadList();
    } catch (e) {
      toast.error((e as Error).message);
    }
  };

  const removeItem = async () => {
    if (!deleteItem || !detail) return;
    try {
      const res = await api<{ signup: StageSignup }>(`${base}/${detail.id}/items/${deleteItem.id}`, { method: 'DELETE' });
      toast.success('节目已删除');
      setDeleteItem(null);
      if (drawerItemId === deleteItem.id) setDrawerItemId(null);
      setDetail(res.signup);
    } catch (e) {
      toast.error((e as Error).message);
    }
  };

  const assignMissingCodes = async () => {
    if (!detail) return;
    try {
      const res = await api<{ assignedCount: number; signup: StageSignup }>(`${base}/${detail.id}/assign-codes`, {
        method: 'POST',
      });
      toast.success(res.assignedCount > 0 ? `已为 ${res.assignedCount} 条老节目分配稳定编号` : '所有节目已有编号');
      setDetail(res.signup);
    } catch (e) {
      toast.error((e as Error).message);
    }
  };

  const handleInlineSave = async (item: StageSignupItem, patch: Record<string, unknown>): Promise<boolean> => {
    if (!detail) return false;
    try {
      const res = await api<{ signup: StageSignup }>(`${base}/${detail.id}/items/${item.id}`, {
        method: 'PATCH',
        body: { ...patch, expectedItemRev: item.rev ?? 1 },
      });
      toast.success(`已更新 ${item.code || item.name}`);
      setDetail(res.signup);
      return true;
    } catch (err) {
      if (err instanceof ApiError && err.status === 409 && err.code === 'item_revision_conflict') {
        const latest = err.data?.currentItem as StageSignupItem | undefined;
        if (latest) {
          setConflict({ item, localPatch: patch, currentItem: latest });
          return false;
        }
      }
      toast.error((err as Error).message);
      return false;
    }
  };

  const forceOverwriteConflict = async () => {
    if (!conflict || !detail || resolvingConflict) return;
    setResolvingConflict(true);
    try {
      const res = await api<{ signup: StageSignup }>(`${base}/${detail.id}/items/${conflict.item.id}`, {
        method: 'PATCH',
        body: { ...conflict.localPatch, expectedItemRev: conflict.currentItem.rev },
      });
      toast.success('已按最新修订号覆盖保存');
      setDetail(res.signup);
      setConflict(null);
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setResolvingConflict(false);
    }
  };

  const navigateToRundown = (rundownId: string) => {
    setSearchParams((prev) => {
      const sp = new URLSearchParams(prev);
      sp.set('tool', 'stage-rundown');
      sp.set('rid', rundownId);
      sp.delete('sid');
      sp.delete('filter');
      sp.delete('q');
      sp.delete('sort');
      return sp;
    });
  };

  const duplicateIds = useMemo(() => {
    const counts = new Map<string, string[]>();
    for (const it of detail?.items ?? []) {
      const k = it.name.trim().toLowerCase();
      if (!k) continue;
      counts.set(k, [...(counts.get(k) ?? []), it.id]);
    }
    const ids = new Set<string>();
    for (const list of counts.values()) {
      if (list.length > 1) list.forEach((id) => ids.add(id));
    }
    return ids;
  }, [detail]);

  const filterCounts = useMemo(() => {
    const map: Record<FilterKey, number> = {
      all: 0,
      missing_audition: 0,
      broken_audition: 0,
      need_fix: 0,
      need_my_review: 0,
      needs_reapproval: 0,
      approved_unscheduled: 0,
      deliverable_missing: 0,
      sync_diff: 0,
      waitlist: 0,
      approved: 0,
      duplicate: 0,
      withdrawn: 0,
    };
    for (const it of detail?.items ?? []) {
      for (const opt of FILTER_OPTIONS) {
        if (matchesFilter(it, opt.key, duplicateIds, user?.id)) map[opt.key]++;
      }
    }
    return map;
  }, [detail, duplicateIds, user?.id]);

  const visibleFilterOptions = useMemo(
    () => FILTER_OPTIONS.filter((opt) => opt.alwaysShow || filterCounts[opt.key] > 0 || filter === opt.key),
    [filterCounts, filter],
  );

  const filteredSortedItems = useMemo(() => {
    if (!detail) return [];
    const q = queryText.trim().toLowerCase();
    const list = detail.items.filter((it) => {
      if (!matchesFilter(it, filter, duplicateIds, user?.id)) return false;
      if (q) {
        const haystack = [
          it.code,
          it.name,
          it.programType,
          it.primaryContact.name,
          it.note,
          ...it.participants.map((p) => p.cn),
        ]
          .join(' ')
          .toLowerCase();
        if (!haystack.includes(q)) return false;
      }
      return true;
    });

    const factor = sortDir === 'asc' ? 1 : -1;
    return [...list].sort((a, b) => {
      if (sortKey === 'durationMin') return factor * (a.durationMin - b.durationMin);
      if (sortKey === 'code') return factor * COLLATOR.compare(a.code || 'ZZZ999', b.code || 'ZZZ999');
      if (sortKey === 'programType') return factor * COLLATOR.compare(a.programType, b.programType);
      if (sortKey === 'status') return factor * COLLATOR.compare(itemDecisionLabel(a), itemDecisionLabel(b));
      return factor * COLLATOR.compare(a.name, b.name);
    });
  }, [detail, filter, queryText, sortKey, sortDir, duplicateIds, user?.id]);

  const drawerItem = useMemo(
    () => (drawerItemId && detail ? detail.items.find((x) => x.id === drawerItemId) ?? null : null),
    [drawerItemId, detail],
  );

  // ---------- 详情视图 ----------
  if (selected && detail) {
    if (reviewMode) {
      return (
        <SignupReviewWorkbench
          projectName={project.name}
          base={`${base}/${detail.id}`}
          signup={detail}
          access={access}
          initialItemId={drawerItemId}
          onUpdated={(next) => setDetail(next)}
          onExit={() => setReviewMode(false)}
        />
      );
    }

    const availableMin = Math.round((new Date(detail.endAt).getTime() - new Date(detail.startAt).getTime()) / 60000);
    const approvedCount = detail.items.filter((it) => it.status === 'approved' && !it.withdrawnAt).length;
    const missingCodeCount = detail.items.filter((it) => !it.code).length;
    const total = detail.items.reduce((sum, it) => sum + it.durationMin, 0);
    const checkedItems = detail.items.filter((it) => checked.has(it.id));
    const selSchedule = computeSelectionSchedule(detail.startAt, checkedItems, defaultChangeoverMin);
    const selConflicts = detectSelectionConflicts(selSchedule.scheduled);
    const remaining = availableMin - selSchedule.totalOccupiedMin;
    const allFilteredChecked =
      filteredSortedItems.length > 0 && filteredSortedItems.every((it) => checked.has(it.id));

    const locateConflict = (itemIds: string[]) => {
      setHighlightedIds(new Set(itemIds));
      const el = document.querySelector(`[data-signup-row="${itemIds[0]}"]`);
      if (el) el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    };

    const doExport = async (scope: 'onsite' | 'internal') => {
      try {
        const suffix = scope === 'internal' ? '内部联络表' : '现场审核表';
        await downloadUrl(`${base}/${detail.id}/export?scope=${scope}`, `${detail.name}-${suffix}.csv`);
        toast.success(`已导出${suffix}`);
      } catch (err) {
        toast.error((err as Error).message || '导出失败');
      }
    };

    return (
      <div className="space-y-4">
        {/* 单行面包屑导航，消除双层返回 */}
        <nav aria-label="返回导航" className="flex flex-wrap items-center gap-1 text-sm text-muted-foreground">
          {onBackToTools && (
            <>
              <button
                type="button"
                onClick={onBackToTools}
                className="rounded px-1 py-0.5 hover:bg-muted hover:text-foreground"
              >
                全部工具
              </button>
              <ChevronRight className="size-3.5 shrink-0 opacity-60" aria-hidden="true" />
            </>
          )}
          <button
            type="button"
            onClick={() => updateQuery({ sid: null, filter: null, q: null, sort: null })}
            className="rounded px-1 py-0.5 hover:bg-muted hover:text-foreground"
          >
            舞台报名审核
          </button>
          <ChevronRight className="size-3.5 shrink-0 opacity-60" aria-hidden="true" />
          <span className="truncate font-medium text-foreground">{detail.name}</span>
        </nav>

        {/* 批次头部 */}
        <div className="space-y-3 border-b pb-4">
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0 space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="text-balance text-xl font-semibold tracking-tight">{detail.name}</h3>
                {access.canManageBatch && !access.isStageAdmin && (
                  <Badge variant="secondary" className="whitespace-nowrap">本批次负责人</Badge>
                )}
                {access.canReview && !access.canManageBatch && (
                  <Badge variant="secondary" className="whitespace-nowrap">本批次评审</Badge>
                )}
              </div>
              <p className="text-sm text-muted-foreground tabular-nums">
                {fmtLocal(detail.startAt, true)} – {endLabel(detail.startAt, detail.endAt)} · 可用 {availableMin} 分钟 · {detail.items.length} 个节目 · 录用 {approvedCount} 个 · 合计 {total} 分钟
              </p>
              {detail.note && <p className="text-pretty text-sm text-muted-foreground">{detail.note}</p>}
            </div>
            {access.isStageAdmin && (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button variant="ghost" size="icon" aria-label="批次操作">
                    <MoreHorizontal className="size-4" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuItem
                    onClick={() => {
                      setEditingSignup({
                        id: detail.id,
                        name: detail.name,
                        startAt: detail.startAt,
                        endAt: detail.endAt,
                        note: detail.note,
                        rev: detail.rev,
                        codePrefix: detail.codePrefix,
                        itemCount: detail.items.length,
                        approvedCount,
                        missingAuditionCount: detail.items.filter((i) => !i.auditionUrl.trim()).length,
                        totalDurationMin: total,
                        availableMin,
                        myBatchAccess: access,
                        createdAt: detail.createdAt,
                        updatedAt: detail.updatedAt,
                      });
                      setFormOpen(true);
                    }}
                  >
                    编辑信息
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    className="text-destructive"
                    onClick={() =>
                      setDeleteSignup({
                        id: detail.id,
                        name: detail.name,
                        startAt: detail.startAt,
                        endAt: detail.endAt,
                        note: detail.note,
                        rev: detail.rev,
                        codePrefix: detail.codePrefix,
                        itemCount: detail.items.length,
                        approvedCount,
                        missingAuditionCount: detail.items.filter((i) => !i.auditionUrl.trim()).length,
                        totalDurationMin: total,
                        availableMin,
                        myBatchAccess: access,
                        createdAt: detail.createdAt,
                        updatedAt: detail.updatedAt,
                      })
                    }
                  >
                    删除
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            )}
          </div>

          <div className="flex flex-wrap gap-2">
            {access.canManageBatch && (
              <>
                <Button
                  size="sm"
                  onClick={() => {
                    setEditingItem(null);
                    setItemFormOpen(true);
                  }}
                >
                  <Plus className="size-4" /> 添加节目
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => setFormConfigOpen(true)}
                >
                  <Link2 className="size-4" />
                  <span>自助报名设置</span>
                  {detail.formConfig?.enabled && (
                    <span className="size-2 rounded-full bg-success" aria-label="已开启" />
                  )}
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    setImportInitialText('');
                    setImportOpen(true);
                  }}
                >
                  <FileSpreadsheet className="size-4" /> 表格导入
                </Button>
                {missingCodeCount > 0 && (
                  <Button variant="outline" size="sm" onClick={() => void assignMissingCodes()}>
                    <Hash className="size-4" /> 补齐编号（{missingCodeCount}）
                  </Button>
                )}
              </>
            )}
            {(access.canReview || access.canManageBatch) && (
              <Button variant="outline" size="sm" onClick={() => setReviewMode(true)}>
                <Clapperboard className="size-4" /> 进入审片模式
              </Button>
            )}
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="outline" size="sm">
                  <Download className="size-4" /> 导出
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem onClick={() => void doExport('onsite')}>
                  导出公开 / 现场审核表 CSV（脱敏）
                </DropdownMenuItem>
                {access.canManageBatch && (
                  <DropdownMenuItem onClick={() => void doExport('internal')}>
                    导出内部联络表 CSV（含联系方式）
                  </DropdownMenuItem>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
            {(access.canManageBatch || access.isStageAdmin) && (
              <>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => setRemindersOpen(true)}
                >
                  <BellRing className="size-4" /> 催补正式件
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => setSyncOpen(true)}
                >
                  <Import className="size-4" /> 同步到流程单
                </Button>
              </>
            )}
            {access.isStageAdmin && (
              <Button variant="outline" size="sm" onClick={() => setAccessOpen(true)}>
                <ShieldCheck className="size-4" /> 批次授权
              </Button>
            )}
          </div>
        </div>

        {/* 搜索 + 单行可滚动筛选栏 */}
        <div className="space-y-2.5">
          <div className="relative w-full md:max-w-sm">
            <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              aria-label="搜索报名节目"
              placeholder="搜索编号、节目名、类型、演员或对接人…"
              className="pl-8"
              value={queryText}
              onChange={(e) => updateQuery({ q: e.target.value })}
            />
          </div>
          <div className="flex flex-nowrap items-center gap-1.5 overflow-x-auto pb-1 md:flex-wrap md:overflow-visible md:pb-0">
            {visibleFilterOptions.map((opt) => (
              <Button
                key={opt.key}
                type="button"
                size="sm"
                className="shrink-0 whitespace-nowrap"
                variant={filter === opt.key ? 'default' : 'outline'}
                onClick={() => updateQuery({ filter: opt.key === 'all' ? null : opt.key })}
              >
                {opt.label}
                <span className={`ml-1 tabular-nums text-xs ${filter === opt.key ? 'opacity-90' : 'text-muted-foreground'}`}>
                  {filterCounts[opt.key]}
                </span>
              </Button>
            ))}
          </div>
        </div>

        {/* 勾选试算条（含换台分钟与冲突预警） */}
        {checkedItems.length > 0 && (
          <div className="space-y-2.5 border-y bg-muted/40 px-4 py-3">
            <div className="flex flex-wrap items-center justify-between gap-2 text-sm tabular-nums">
              <div className="flex flex-wrap items-center gap-3">
                <p>
                  选中 {checkedItems.length} 个 · 演出 {selSchedule.performanceMin} 分 + 换台 {selSchedule.changeoverMin} 分 ={' '}
                  <strong>{selSchedule.totalOccupiedMin}</strong> / 可用 {availableMin} 分
                  {remaining >= 0 ? (
                    <span className="ml-2 text-success">剩余 {remaining} 分钟</span>
                  ) : (
                    <span className="ml-2 text-destructive">超支 {-remaining} 分钟</span>
                  )}
                </p>
                <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
                  <span>每节目换台</span>
                  <Input
                    type="number"
                    min={0}
                    max={60}
                    aria-label="每节目预计换台分钟"
                    className="h-7 w-14 px-2 text-xs tabular-nums"
                    value={defaultChangeoverMin}
                    onChange={(e) => setDefaultChangeoverMin(Math.max(0, Math.min(60, Number(e.target.value) || 0)))}
                  />
                  <span>分</span>
                </label>
              </div>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  setChecked(new Set());
                  setHighlightedIds(new Set());
                }}
              >
                清空勾选
              </Button>
            </div>
            {selConflicts.length > 0 && (
              <div className="flex flex-wrap gap-1.5">
                {selConflicts.map((c) => (
                  <button
                    key={c.id}
                    type="button"
                    onClick={() => locateConflict(c.itemIds)}
                    className="inline-flex items-center gap-1 rounded-md border border-warning/40 bg-warning/10 px-2 py-1 text-xs text-foreground hover:bg-warning/20"
                  >
                    <AlertTriangle className="size-3.5 shrink-0 text-warning" />
                    <span>{c.message}</span>
                  </button>
                ))}
              </div>
            )}
            <div className="flex flex-wrap gap-2">
              {selSchedule.scheduled.map((row) => (
                <Badge key={row.item.id} variant="secondary" className="whitespace-nowrap font-mono tabular-nums">
                  {hhmm(row.start)}–{hhmm(row.end)} {row.item.code ? `${row.item.code} ` : ''}{row.item.name}
                </Badge>
              ))}
            </div>
          </div>
        )}

        {/* 数据展示：桌面总表 + 移动细线卡片 */}
        {filteredSortedItems.length === 0 ? (
          <div className="border-y py-10 text-center text-sm text-muted-foreground">
            {detail.items.length === 0
              ? `暂无报名节目${access.canManageBatch ? '，可点击「添加节目」或「表格导入」' : ''}`
              : '没有符合当前筛选条件的节目'}
          </div>
        ) : (
          <>
            <div className="hidden md:block">
              <SignupGridView
                items={filteredSortedItems}
                duplicateIds={duplicateIds}
                checked={checked}
                onToggleChecked={toggleChecked}
                onToggleAllChecked={(v) => {
                  setChecked((prev) => {
                    const next = new Set(prev);
                    if (v) filteredSortedItems.forEach((it) => next.add(it.id));
                    else filteredSortedItems.forEach((it) => next.delete(it.id));
                    return next;
                  });
                }}
                canManageBatch={access.canManageBatch}
                canReview={access.canReview || access.canManageBatch}
                canSeeContacts={access.canSeeContacts}
                canSeeReviews={access.canSeeReviews}
                currentUserId={user?.id ?? null}
                sortKey={sortKey}
                sortDir={sortDir}
                onSortChange={handleSortChange}
                onInlineSave={handleInlineSave}
                onOpenDetail={(it) => setDrawerItemId(it.id)}
                onOpenReview={(it) => {
                  setReviewItem(it);
                  setReviewOpen(true);
                }}
                highlightedIds={highlightedIds}
              />
            </div>

            <div className="divide-y border-y md:hidden">
              <div className="flex items-center justify-between py-2 text-xs text-muted-foreground">
                <Label className="flex items-center gap-2 font-normal">
                  <Checkbox
                    checked={allFilteredChecked}
                    onCheckedChange={(v) => {
                      setChecked((prev) => {
                        const next = new Set(prev);
                        if (v === true) filteredSortedItems.forEach((it) => next.add(it.id));
                        else filteredSortedItems.forEach((it) => next.delete(it.id));
                        return next;
                      });
                    }}
                  />
                  全选当前 {filteredSortedItems.length} 条
                </Label>
              </div>
              {filteredSortedItems.map((it) => {
                const isDup = duplicateIds.has(it.id);
                const myVoted = !!user && it.reviews.some((r) => r.userId === user.id);
                return (
                  <div key={it.id} className="flex items-start gap-2.5 py-3">
                    <Checkbox
                      className="mt-1 shrink-0"
                      checked={checked.has(it.id)}
                      onCheckedChange={(v) => toggleChecked(it.id, v === true)}
                      aria-label={`选择 ${it.code || ''} ${it.name}`}
                    />
                    <button
                      type="button"
                      className="min-w-0 flex-1 space-y-1 text-left"
                      onClick={() => setDrawerItemId(it.id)}
                    >
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="shrink-0 font-mono text-xs text-muted-foreground">{it.code || '待编'}</span>
                        <span className="truncate font-medium">{it.name}</span>
                        {isDup && <Badge variant="warning-soft" className="shrink-0 whitespace-nowrap">撞名</Badge>}
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5 text-xs">
                        <Badge variant={itemDecisionVariant(it)} className="shrink-0 whitespace-nowrap">
                          {itemDecisionLabel(it)}
                        </Badge>
                        <Badge
                          variant={it.completeness === 'complete' ? 'outline' : it.completeness === 'need_fix' ? 'destructive' : 'warning-soft'}
                          className="shrink-0 whitespace-nowrap"
                        >
                          {COMPLETENESS_LABEL[it.completeness]}
                        </Badge>
                        {it.syncSummary?.state === 'diff_pending' && (
                          <Badge variant="warning-soft" className="shrink-0 whitespace-nowrap">同步有差异</Badge>
                        )}
                        {it.syncSummary?.state === 'synced' && (
                          <Badge variant="outline" className="shrink-0 whitespace-nowrap">已排</Badge>
                        )}
                        {it.status === 'approved' && !it.withdrawnAt && it.deliverableSummary && (
                          it.deliverableSummary.failedCount > 0 ? (
                            <Badge variant="destructive" className="shrink-0 whitespace-nowrap">
                              正式件失败 {it.deliverableSummary.failedCount}
                            </Badge>
                          ) : it.deliverableSummary.state === 'ready' ? (
                            <Badge variant="success" className="shrink-0 whitespace-nowrap">
                              正式件齐
                            </Badge>
                          ) : it.deliverableSummary.missingCount > 0 ? (
                            <Badge variant="warning-soft" className="shrink-0 whitespace-nowrap">
                              缺正式件 {it.deliverableSummary.missingCount}
                            </Badge>
                          ) : it.deliverableSummary.pendingCheckCount > 0 ? (
                            <Badge variant="secondary" className="shrink-0 whitespace-nowrap">
                              待试播 {it.deliverableSummary.pendingCheckCount}
                            </Badge>
                          ) : null
                        )}
                        <span className="whitespace-nowrap tabular-nums text-muted-foreground">{it.durationMin} 分钟</span>
                        {it.programType && <span className="whitespace-nowrap text-muted-foreground">· {it.programType}</span>}
                      </div>
                      <p className="truncate text-xs text-muted-foreground">
                        {it.primaryContact.name ? `对接：${it.primaryContact.name}` : '未填对接人'}
                        {access.canSeeContacts && it.primaryContact.contact ? `（${it.primaryContact.contact}）` : ''}
                      </p>
                    </button>
                    <div className="flex shrink-0 flex-col items-end gap-1">
                      {(access.canReview || access.canManageBatch) && (
                        <Button
                          variant="outline"
                          size="icon"
                          aria-label={`${myVoted ? '改投' : '投票'} ${it.name}`}
                          onClick={() => {
                            setReviewItem(it);
                            setReviewOpen(true);
                          }}
                        >
                          <Vote className="size-4" />
                        </Button>
                      )}
                      <Button
                        variant="ghost"
                        size="icon"
                        aria-label={`查看详情 ${it.name}`}
                        onClick={() => setDrawerItemId(it.id)}
                      >
                        <PanelRightOpen className="size-4" />
                      </Button>
                    </div>
                  </div>
                );
              })}
            </div>
          </>
        )}

        {/* 右侧纯只读详情抽屉：显式分区与充足内边距（无输入框，编辑统一走 FormOverlay） */}
        <Sheet
          open={!!drawerItem}
          onOpenChange={(o) => {
            if (!o) {
              setDrawerItemId(null);
              setPreviewAuditionId(null);
              setAuditionHistory(null);
            }
          }}
        >
          <SheetContent side="right" className="flex w-full flex-col gap-0 p-0 sm:max-w-md">
            {drawerItem && (
              <>
                <SheetHeader className="shrink-0 border-b px-5 py-4 pr-12 text-left">
                  <SheetTitle className="flex flex-wrap items-center gap-2">
                    <span className="font-mono text-sm font-normal text-muted-foreground">{drawerItem.code || '待编'}</span>
                    <span>{drawerItem.name}</span>
                  </SheetTitle>
                </SheetHeader>

                <div className="flex-1 space-y-5 overflow-y-auto px-5 py-4">
                  <div className="flex flex-wrap gap-1.5">
                    <Badge variant={itemDecisionVariant(drawerItem)} className="whitespace-nowrap">
                      {itemDecisionLabel(drawerItem)}
                    </Badge>
                    <Badge
                      variant={drawerItem.completeness === 'complete' ? 'outline' : drawerItem.completeness === 'need_fix' ? 'destructive' : 'warning-soft'}
                      className="whitespace-nowrap"
                    >
                      {COMPLETENESS_LABEL[drawerItem.completeness]}
                    </Badge>
                    <Badge variant="outline" className="whitespace-nowrap">{drawerItem.durationMin} 分钟</Badge>
                    {drawerItem.programType && <Badge variant="secondary" className="whitespace-nowrap">{drawerItem.programType}</Badge>}
                    {duplicateIds.has(drawerItem.id) && <Badge variant="warning-soft" className="whitespace-nowrap">撞名</Badge>}
                  </div>

                  <dl className="space-y-3 text-sm">
                    <div>
                      <dt className="text-xs text-muted-foreground">正式交付件</dt>
                      <dd className="mt-1 flex flex-wrap items-center gap-2">
                        {drawerItem.status === 'approved' && !drawerItem.withdrawnAt ? (
                          <>
                            {drawerItem.deliverableSummary?.failedCount ? (
                              <Badge variant="destructive">试播失败 {drawerItem.deliverableSummary.failedCount}</Badge>
                            ) : drawerItem.deliverableSummary?.state === 'ready' ? (
                              <Badge variant="success">正式件已齐</Badge>
                            ) : drawerItem.deliverableSummary?.missingCount ? (
                              <Badge variant="warning-soft">缺必交件 {drawerItem.deliverableSummary.missingCount}</Badge>
                            ) : drawerItem.deliverableSummary?.pendingCheckCount ? (
                              <Badge variant="secondary">待试播 {drawerItem.deliverableSummary.pendingCheckCount}</Badge>
                            ) : (
                              <Badge variant="outline">待收件</Badge>
                            )}
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              className="h-7 px-2.5 text-xs"
                              onClick={() =>
                                setDeliverablesTarget({
                                  itemId: drawerItem.id,
                                  itemCode: drawerItem.code,
                                  itemName: drawerItem.name,
                                })
                              }
                            >
                              <PackageCheck className="size-3.5" /> 正式件管理
                            </Button>
                          </>
                        ) : (
                          <span className="text-muted-foreground">
                            {drawerItem.withdrawnAt ? '已退演（不再接收正式件）' : '录用后自动开放'}
                          </span>
                        )}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-xs text-muted-foreground">主要对接人</dt>
                      <dd className="mt-0.5">
                        {drawerItem.primaryContact.name || '未填'}
                        {access.canSeeContacts && drawerItem.primaryContact.contact ? ` · ${drawerItem.primaryContact.contact}` : ''}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-xs text-muted-foreground">演员 / 参与者</dt>
                      <dd className="mt-0.5">
                        {drawerItem.participants.length > 0
                          ? drawerItem.participants
                              .map((p) => (access.canSeeContacts && p.contact ? `${p.cn}（${p.contact}）` : p.cn))
                              .join('、')
                          : '未填'}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-xs text-muted-foreground">试演视频</dt>
                      <dd className="mt-1 space-y-2">
                        {drawerItem.latestAudition?.kind === 'file' && drawerItem.latestAudition.fileId ? (
                          <div className="space-y-2 rounded-md border bg-muted/20 p-3">
                            <div className="flex items-start justify-between gap-2 text-xs">
                              <div className="min-w-0">
                                <p className="truncate font-medium">
                                  v{drawerItem.latestAudition.version} · {drawerItem.latestAudition.filename}
                                </p>
                                <p className="tabular-nums text-muted-foreground">
                                  {formatFileSize(drawerItem.latestAudition.size)} · {drawerItem.latestAudition.mime}
                                </p>
                              </div>
                            </div>
                            <div className="flex flex-wrap gap-2">
                              <Button
                                type="button"
                                size="sm"
                                variant="outline"
                                onClick={() =>
                                  setPreviewAuditionId((prev) =>
                                    prev === drawerItem.latestAudition!.fileId ? null : drawerItem.latestAudition!.fileId,
                                  )
                                }
                              >
                                <Play className="size-3.5" />
                                {previewAuditionId === drawerItem.latestAudition.fileId ? '收起预览' : '加载预览'}
                              </Button>
                              <Button
                                type="button"
                                size="sm"
                                variant="outline"
                                onClick={() =>
                                  void downloadFile(drawerItem.latestAudition!.fileId!, drawerItem.latestAudition!.filename)
                                }
                              >
                                <Download className="size-3.5" /> 下载原件
                              </Button>
                            </div>
                            {previewAuditionId === drawerItem.latestAudition.fileId && (
                              <div className="pt-1">
                                <AuthMedia
                                  kind={drawerItem.latestAudition.mime.startsWith('audio/') ? 'audio' : 'video'}
                                  src={`/api/files/${drawerItem.latestAudition.fileId}?inline=1`}
                                  className="max-h-60 w-full rounded border bg-black"
                                />
                              </div>
                            )}
                          </div>
                        ) : drawerItem.auditionUrl || drawerItem.latestAudition?.externalUrl ? (
                          <div className="space-y-1">
                            <a
                              href={drawerItem.latestAudition?.externalUrl || drawerItem.auditionUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="inline-flex items-center gap-1 break-all text-primary hover:underline"
                            >
                              <ExternalLink className="size-3.5 shrink-0" />{' '}
                              {drawerItem.latestAudition?.externalUrl || drawerItem.auditionUrl}
                            </a>
                            {drawerItem.latestAudition?.externalNote && (
                              <p className="text-xs text-muted-foreground">{drawerItem.latestAudition.externalNote}</p>
                            )}
                          </div>
                        ) : (
                          <span className="text-muted-foreground">暂未提交试演视频</span>
                        )}

                        {(drawerItem.auditionMediaCount ?? 0) > 1 && (
                          <div className="pt-1">
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              className="h-7 px-2 text-xs text-muted-foreground"
                              disabled={loadingHistory}
                              onClick={async () => {
                                if (auditionHistory) {
                                  setAuditionHistory(null);
                                  return;
                                }
                                setLoadingHistory(true);
                                try {
                                  const res = await api<{ auditions: StageAuditionMedia[] }>(
                                    `${base}/${detail.id}/items/${drawerItem.id}/auditions`,
                                  );
                                  setAuditionHistory(res.auditions);
                                } catch (err) {
                                  toast.error((err as Error).message);
                                } finally {
                                  setLoadingHistory(false);
                                }
                              }}
                            >
                              {auditionHistory
                                ? '收起历史版本'
                                : loadingHistory
                                  ? '加载中…'
                                  : `查看历史版本（${drawerItem.auditionMediaCount}）`}
                            </Button>
                            {auditionHistory && (
                              <ul className="mt-1 space-y-1 rounded-md border bg-muted/10 p-2 text-xs">
                                {auditionHistory.map((a) => (
                                  <li key={a.id} className="flex items-center justify-between gap-2">
                                    <span className="truncate">
                                      v{a.version} · {a.kind === 'file' ? a.filename : a.externalUrl}
                                      {a.status === 'active' ? '（当前）' : '（历史）'}
                                    </span>
                                    <span className="shrink-0 tabular-nums text-muted-foreground">{fmtLocal(a.createdAt)}</span>
                                  </li>
                                ))}
                              </ul>
                            )}
                          </div>
                        )}
                      </dd>
                    </div>
                    {(drawerItem.constraints.unavailableSlots.length > 0 ||
                      drawerItem.constraints.minChangeoverMin !== null ||
                      drawerItem.constraints.propsNote ||
                      drawerItem.constraints.venueNote) && (
                      <div className="space-y-1.5 rounded-md border bg-muted/20 p-3">
                        <p className="text-xs font-medium text-muted-foreground">限制与场地条件</p>
                        {drawerItem.constraints.unavailableSlots.length > 0 && (
                          <p>不可上场：{drawerItem.constraints.unavailableSlots.join('、')}</p>
                        )}
                        {drawerItem.constraints.minChangeoverMin !== null && (
                          <p>最短换装：{drawerItem.constraints.minChangeoverMin} 分钟</p>
                        )}
                        {drawerItem.constraints.propsNote && <p>道具：{drawerItem.constraints.propsNote}</p>}
                        {drawerItem.constraints.venueNote && <p>场地：{drawerItem.constraints.venueNote}</p>}
                      </div>
                    )}
                    <div>
                      <dt className="text-xs text-muted-foreground">排期同步</dt>
                      <dd className="mt-0.5 flex flex-wrap items-center gap-1.5">
                        {drawerItem.syncSummary?.state === 'synced' ? (
                          <>
                            <Badge variant="outline">已排期</Badge>
                            {drawerItem.syncSummary.linkedRundowns.map((lr) => (
                              <button
                                key={`${lr.rundownId}-${lr.rundownItemId}`}
                                type="button"
                                className="text-xs text-primary hover:underline"
                                onClick={() => navigateToRundown(lr.rundownId)}
                              >
                                {lr.rundownName}
                              </button>
                            ))}
                          </>
                        ) : drawerItem.syncSummary?.state === 'diff_pending' ? (
                          <>
                            <Badge variant="warning-soft">同步有差异</Badge>
                            {drawerItem.syncSummary.linkedRundowns.map((lr) => (
                              <button
                                key={`${lr.rundownId}-${lr.rundownItemId}`}
                                type="button"
                                className="text-xs text-primary hover:underline"
                                onClick={() => navigateToRundown(lr.rundownId)}
                              >
                                {lr.rundownName}
                              </button>
                            ))}
                          </>
                        ) : (
                          <span className="text-muted-foreground">未排进流程单</span>
                        )}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-xs text-muted-foreground">备注</dt>
                      <dd className="mt-0.5 text-pretty">{drawerItem.note || '无'}</dd>
                    </div>
                  </dl>

                  {drawerItem.needsReapproval && (
                    <div className="flex items-start gap-2 rounded-md border border-warning/40 bg-warning/10 p-3 text-xs">
                      <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warning" />
                      <span>该已录用节目的关键信息或试演片已变更，请重新复核确认（不会自动改动已发布节目单）。</span>
                    </div>
                  )}

                  {access.canSeeReviews && (
                    <div className="space-y-2.5 border-t pt-4">
                      {(() => {
                        const activeReviews = drawerItem.reviews.filter((r) => !r.archived);
                        const archivedReviews = drawerItem.reviews.filter((r) => r.archived);
                        return (
                          <>
                            <p className="text-sm font-medium">
                              当前版本评议（{activeReviews.length}）
                              {drawerItem.activeReviewSummary?.needsReReview && (
                                <span className="ml-2 text-xs text-warning">
                                  待复核（旧版 {archivedReviews.length} 票）
                                </span>
                              )}
                            </p>
                            {activeReviews.length === 0 ? (
                              <p className="text-xs text-muted-foreground">当前版本暂无投票意见</p>
                            ) : (
                              <div className="space-y-2">
                                {activeReviews.map((r) => (
                                  <div key={`${r.userId}-${r.auditionVersion ?? 0}`} className="space-y-1 rounded-md border p-3 text-xs">
                                    <div className="flex items-center gap-2">
                                      <Badge
                                        variant="outline"
                                        className={
                                          r.decision === 'approve'
                                            ? 'whitespace-nowrap border-success/40 text-success'
                                            : 'whitespace-nowrap border-destructive/40 text-destructive'
                                        }
                                      >
                                        {r.decision === 'approve' ? '赞成' : '反对'}
                                      </Badge>
                                      <span className="font-medium">{r.userName}</span>
                                      <span className="ml-auto tabular-nums text-muted-foreground">{fmtLocal(r.updatedAt)}</span>
                                    </div>
                                    {r.comment && <p className="text-pretty text-muted-foreground">{r.comment}</p>}
                                  </div>
                                ))}
                              </div>
                            )}
                            {archivedReviews.length > 0 && (
                              <details className="pt-1 text-xs text-muted-foreground">
                                <summary className="cursor-pointer">历史版本评议（{archivedReviews.length} 票）</summary>
                                <div className="mt-2 space-y-1.5">
                                  {archivedReviews.map((r, i) => (
                                    <div key={`${r.userId}-${i}`} className="space-y-1 rounded-md border bg-muted/20 p-2">
                                      <div className="flex items-center gap-1.5">
                                        <Badge variant="secondary">v{r.auditionVersion ?? 0}</Badge>
                                        <Badge variant="outline">{r.decision === 'approve' ? '赞成' : '反对'}</Badge>
                                        <span className="font-medium text-foreground">{r.userName}</span>
                                      </div>
                                      {r.comment && <p>{r.comment}</p>}
                                    </div>
                                  ))}
                                </div>
                              </details>
                            )}
                          </>
                        );
                      })()}
                    </div>
                  )}

                  {access.canSeeReviews && (drawerItem.decisionLogs?.length ?? 0) > 0 && (
                    <div className="space-y-2 border-t pt-4">
                      <p className="text-sm font-medium">拍板与状态变更日志</p>
                      <div className="space-y-1.5 text-xs">
                        {drawerItem.decisionLogs!.map((log, i) => (
                          <div key={`${log.at}-${i}`} className="rounded-md border bg-muted/10 p-2.5">
                            <div className="flex items-center gap-2">
                              <Badge variant="outline">{DECISION_ACTION_LABEL[log.action] ?? log.action}</Badge>
                              <span className="font-medium">{log.operatorName}</span>
                              <span className="ml-auto tabular-nums text-muted-foreground">{fmtLocal(log.at)}</span>
                            </div>
                            {log.reason && <p className="mt-1 text-muted-foreground">{log.reason}</p>}
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>

                <div className="flex shrink-0 flex-wrap gap-2 border-t bg-background px-5 py-3 pb-[calc(0.75rem+env(safe-area-inset-bottom))]">
                  {(access.canReview || access.canManageBatch) && (
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => {
                        setReviewItem(drawerItem);
                        setReviewOpen(true);
                      }}
                    >
                      <Vote className="size-4" /> 投票
                    </Button>
                  )}
                  {access.canDecide && (
                    <>
                      <Button
                        size="sm"
                        onClick={() => {
                          setDecisionInitialAction('approve');
                          setDecisionOpen(true);
                        }}
                      >
                        <Check className="size-4" /> 录用 / 拍板
                      </Button>
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => {
                          setDecisionInitialAction('waitlist');
                          setDecisionOpen(true);
                        }}
                      >
                        候补
                      </Button>
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => {
                          setDecisionInitialAction('reject');
                          setDecisionOpen(true);
                        }}
                      >
                        <X className="size-4" /> 不通过
                      </Button>
                    </>
                  )}
                  {drawerItem.status === 'approved' && !drawerItem.withdrawnAt && (
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() =>
                        setDeliverablesTarget({
                          itemId: drawerItem.id,
                          itemCode: drawerItem.code,
                          itemName: drawerItem.name,
                        })
                      }
                    >
                      <PackageCheck className="size-4" /> 正式件管理
                    </Button>
                  )}
                  {access.canManageBatch && (
                    <>
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => {
                          setReopenUntilInput(drawerItem.reopenUntil ? toLocalInput(drawerItem.reopenUntil) : '');
                          setReissuedUrl(null);
                          setReissueOpen(true);
                        }}
                      >
                        <KeyRound className="size-4" /> 重发回执
                      </Button>
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => {
                          setEditingItem(drawerItem);
                          setItemFormOpen(true);
                        }}
                      >
                        编辑
                      </Button>
                      <Button size="sm" variant="ghost" className="text-destructive" onClick={() => setDeleteItem(drawerItem)}>
                        <Trash2 className="size-4" /> 删除
                      </Button>
                    </>
                  )}
                </div>
              </>
            )}
          </SheetContent>
        </Sheet>

        {/* 表单弹层全部走 FormOverlay */}
        <SignupItemDialog
          open={itemFormOpen}
          onOpenChange={setItemFormOpen}
          base={`${base}/${detail.id}`}
          item={editingItem}
          canSeeContacts={access.canSeeContacts}
          onSaved={(signup) => {
            if (signup) setDetail(signup);
            else void loadDetail(detail.id);
          }}
          onConflict={(item, localPatch, currentItem) => setConflict({ item, localPatch, currentItem })}
        />

        <SignupReviewDialog
          open={reviewOpen}
          onOpenChange={setReviewOpen}
          base={`${base}/${detail.id}`}
          item={reviewItem}
          onSaved={() => void loadDetail(detail.id)}
        />

        <SignupDecisionDialog
          open={decisionOpen}
          onOpenChange={setDecisionOpen}
          base={`${base}/${detail.id}`}
          item={drawerItem}
          initialAction={decisionInitialAction}
          onSaved={(signup) => setDetail(signup)}
        />

        <SignupTableImportDialog
          open={importOpen}
          onOpenChange={setImportOpen}
          base={`${base}/${detail.id}`}
          initialText={importInitialText}
          onApplied={(signup) => setDetail(signup)}
        />

        <SignupBatchAccessDialog
          open={accessOpen}
          onOpenChange={setAccessOpen}
          base={`${base}/${detail.id}`}
          members={members}
          assignments={detail.assignments}
          onSaved={(signup) => setDetail(signup)}
        />

        <StageFormConfigDialog
          open={formConfigOpen}
          onOpenChange={setFormConfigOpen}
          base={`${base}/${detail.id}`}
          signup={detail}
          onUpdated={(signup) => setDetail(signup)}
        />

        <FormOverlay
          open={reissueOpen}
          onOpenChange={setReissueOpen}
          title="重发私人回执链接"
          description="签发新的私人回执链接后，旧回执链接及旧上传会话会立即作废。可同时设置限时重开修改。"
        >
          {drawerItem && (
            <div className="space-y-4 text-sm">
              <div className="space-y-1.5">
                <Label htmlFor="reissue-reopen">限时重开修改至（可选）</Label>
                <Input
                  id="reissue-reopen"
                  type="datetime-local"
                  value={reopenUntilInput}
                  onChange={(e) => setReopenUntilInput(e.target.value)}
                />
                <p className="text-xs text-muted-foreground">
                  留空则沿用批次截止时间；填写未来时间后，仅「{drawerItem.code || drawerItem.name}」可在该时间前补交修改。
                </p>
              </div>
              {reissuedUrl && (
                <div className="space-y-2 rounded-md border bg-muted/20 p-3">
                  <p className="text-xs font-medium">新私人回执链接（仅展示一次，请发送给选手本人）</p>
                  <Input readOnly value={reissuedUrl} aria-label="新私人回执链接" className="font-mono text-xs" />
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={async () => {
                      try {
                        await navigator.clipboard.writeText(reissuedUrl);
                        toast.success('已复制新回执链接');
                      } catch {
                        toast.error('复制失败，请手动选中复制');
                      }
                    }}
                  >
                    <Copy className="size-3.5" /> 复制链接
                  </Button>
                </div>
              )}
              <div className="flex justify-end gap-2">
                <Button type="button" variant="outline" onClick={() => setReissueOpen(false)}>
                  关闭
                </Button>
                <Button
                  type="button"
                  disabled={reissuing}
                  onClick={async () => {
                    setReissuing(true);
                    try {
                      const res = await api<{ receiptToken: string; signup: StageSignup }>(
                        `${base}/${detail.id}/items/${drawerItem.id}/receipt/reissue`,
                        {
                          method: 'POST',
                          body: {
                            reopenUntil: reopenUntilInput ? new Date(reopenUntilInput).toISOString() : null,
                          },
                        },
                      );
                      setDetail(res.signup);
                      setReissuedUrl(`${window.location.origin}/s/receipt/${res.receiptToken}`);
                      toast.success('已签发新回执链接，旧链接已作废');
                    } catch (err) {
                      toast.error((err as Error).message);
                    } finally {
                      setReissuing(false);
                    }
                  }}
                >
                  {reissuing ? '签发中…' : '签发新回执'}
                </Button>
              </div>
            </div>
          )}
        </FormOverlay>

        <SignupFormDialog
          open={formOpen}
          onOpenChange={setFormOpen}
          base={base}
          signup={editingSignup}
          onSaved={(sid) => {
            setEditingSignup(null);
            void loadDetail(sid);
            void loadList();
          }}
        />

        {/* 409 并发编辑冲突并列对比弹窗（仅此处保留修订号对照） */}
        <FormOverlay
          open={!!conflict}
          onOpenChange={(o) => { if (!o) setConflict(null); }}
          title="检测到并发修改冲突"
          description="另一位负责人先一步保存了此节目，以下为「你的未提交修改」与「最新值」对照，不会静默覆盖。"
        >
          {conflict && (
            <div className="space-y-4 text-sm">
              <div className="overflow-auto rounded-md border">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="bg-muted/40">
                      <th className="border-b px-3 py-2 text-left font-medium">字段</th>
                      <th className="border-b px-3 py-2 text-left font-medium">你的未提交修改</th>
                      <th className="border-b px-3 py-2 text-left font-medium">服务端最新（rev {conflict.currentItem.rev}）</th>
                    </tr>
                  </thead>
                  <tbody>
                    {Object.entries(conflict.localPatch)
                      .filter(([k]) => k !== 'expectedItemRev')
                      .map(([k, v]) => (
                        <tr key={k}>
                          <td className="border-b px-3 py-2 font-medium">{CONFLICT_FIELD_LABEL[k] ?? k}</td>
                          <td className="border-b px-3 py-2 text-primary">{formatConflictVal(k, v)}</td>
                          <td className="border-b px-3 py-2">
                            {formatConflictVal(k, (conflict.currentItem as unknown as Record<string, unknown>)[k])}
                          </td>
                        </tr>
                      ))}
                  </tbody>
                </table>
              </div>
              <div className="flex flex-wrap justify-end gap-2">
                <Button
                  variant="outline"
                  onClick={() => {
                    setConflict(null);
                    void loadDetail(detail.id);
                  }}
                >
                  放弃并刷新最新
                </Button>
                <Button disabled={resolvingConflict} onClick={() => void forceOverwriteConflict()}>
                  {resolvingConflict ? '提交中…' : '基于最新修订号覆盖保存'}
                </Button>
              </div>
            </div>
          )}
        </FormOverlay>

        <AlertDialog open={!!deleteSignup} onOpenChange={(o) => { if (!o) setDeleteSignup(null); }}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>删除报名批次</AlertDialogTitle>
              <AlertDialogDescription>
                确定删除「{deleteSignup?.name}」？全部报名节目与投票将一并删除，无法恢复。
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>取消</AlertDialogCancel>
              <AlertDialogAction onClick={() => void removeSignup()}>删除</AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>

        <AlertDialog open={!!deleteItem} onOpenChange={(o) => { if (!o) setDeleteItem(null); }}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>删除节目</AlertDialogTitle>
              <AlertDialogDescription>
                确定删除「{deleteItem?.code ? `${deleteItem.code} ` : ''}{deleteItem?.name}」？编号不会回收，投票记录将一并删除。
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>取消</AlertDialogCancel>
              <AlertDialogAction onClick={() => void removeItem()}>删除</AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>

        <StageSyncPreviewDialog
          open={syncOpen}
          onOpenChange={setSyncOpen}
          projectId={project.id}
          signupId={detail.id}
          signupName={detail.name}
          defaultStartAt={detail.startAt}
          isStageAdmin={access.isStageAdmin}
          initialItemIds={
            checkedItems.length > 0
              ? checkedItems.map((it) => it.id)
              : undefined
          }
          onSynced={() => void loadDetail(detail.id)}
          onNavigateToRundown={navigateToRundown}
        />

        <DeliverableRemindersDialog
          open={remindersOpen}
          onOpenChange={setRemindersOpen}
          projectId={project.id}
          signupId={detail.id}
          onOpenItemDeliverables={(itemId, itemCode, itemName) =>
            setDeliverablesTarget({ itemId, itemCode, itemName })
          }
        />

        {deliverablesTarget && (
          <DeliverablesDrawer
            open={!!deliverablesTarget}
            onOpenChange={(o) => { if (!o) setDeliverablesTarget(null); }}
            projectId={project.id}
            signupId={detail.id}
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

  // ---------- 加载中 ----------
  if (selected) {
    return (
      <div className="space-y-3">
        <Button variant="ghost" size="sm" className="-ml-2" onClick={() => updateQuery({ sid: null })}>
          <ArrowLeft className="size-4" /> 返回批次列表
        </Button>
        <Skeleton className="h-24 w-full" />
        <Skeleton className="h-16 w-full" />
      </div>
    );
  }

  // ---------- 列表视图 ----------
  return (
    <div className="space-y-4">
      {onBackToTools && (
        <Button variant="ghost" size="sm" className="-ml-2" onClick={onBackToTools}>
          <ArrowLeft className="size-4" /> 返回全部工具
        </Button>
      )}
      <div className="flex items-center justify-between">
        <h3 className="text-balance text-xl font-semibold tracking-tight">舞台报名审核</h3>
        {isStageAdmin && (
          <Button
            size="sm"
            onClick={() => {
              setEditingSignup(null);
              setFormOpen(true);
            }}
          >
            <Plus className="size-4" /> 新建批次
          </Button>
        )}
      </div>

      {signups === null ? (
        <div className="space-y-2">
          <Skeleton className="h-20 w-full" />
          <Skeleton className="h-20 w-full" />
        </div>
      ) : signups.length === 0 ? (
        <div className="border-y py-10 text-center text-sm text-muted-foreground">
          暂无报名批次{isStageAdmin ? '，点击「新建批次」开始收集报名' : ''}
        </div>
      ) : (
        <div className="divide-y border-y">
          {signups.map((s) => (
            <div
              key={s.id}
              role="button"
              tabIndex={0}
              className="flex cursor-pointer items-center justify-between gap-3 py-3.5 transition-colors hover:bg-muted/40"
              onClick={() => updateQuery({ sid: s.id })}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  updateQuery({ sid: s.id });
                }
              }}
            >
              <div className="min-w-0 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <p className="text-balance font-medium">{s.name}</p>
                  {s.missingAuditionCount > 0 && (
                    <Badge variant="warning-soft" className="whitespace-nowrap">缺试演片 {s.missingAuditionCount}</Badge>
                  )}
                </div>
                <p className="text-sm text-muted-foreground tabular-nums">
                  {fmtLocal(s.startAt, true)} – {endLabel(s.startAt, s.endAt)} · 可用 {s.availableMin} 分钟 · {s.itemCount} 个节目 · 录用 {s.approvedCount} 个
                </p>
              </div>
              {s.myBatchAccess?.isStageAdmin && (
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label={`批次操作 ${s.name}`}
                      onClick={(e) => e.stopPropagation()}
                    >
                      <MoreHorizontal className="size-4" />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    <DropdownMenuItem
                      onClick={(e) => {
                        e.stopPropagation();
                        setEditingSignup(s);
                        setFormOpen(true);
                      }}
                    >
                      编辑信息
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      className="text-destructive"
                      onClick={(e) => {
                        e.stopPropagation();
                        setDeleteSignup(s);
                      }}
                    >
                      删除
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              )}
            </div>
          ))}
        </div>
      )}

      <SignupFormDialog
        open={formOpen}
        onOpenChange={setFormOpen}
        base={base}
        signup={editingSignup}
        onSaved={(sid) => {
          setEditingSignup(null);
          void loadList();
          if (!signups?.some((s) => s.id === sid)) updateQuery({ sid });
        }}
      />

      <AlertDialog open={!!deleteSignup} onOpenChange={(o) => { if (!o) setDeleteSignup(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>删除报名批次</AlertDialogTitle>
            <AlertDialogDescription>
              确定删除「{deleteSignup?.name}」？全部报名节目与投票将一并删除，无法恢复。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction onClick={() => void removeSignup()}>删除</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
