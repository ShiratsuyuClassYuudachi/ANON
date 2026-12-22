import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, ArrowRight, CheckCircle2, Clock, RefreshCw } from 'lucide-react';
import { toast } from 'sonner';
import { ApiError, api } from '../../../api/client';
import { toLocalInput } from '../../../lib/datetime';
import type {
  StageRundownSummary,
  StageSyncApplyResponse,
  StageSyncFieldDiff,
  StageSyncPreviewResponse,
  SyncDiffField,
} from '../../../types';
import { FormOverlay } from '@/components/FormOverlay';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projectId: string;
  signupId: string;
  signupName: string;
  defaultStartAt?: string;
  /** 操作人是否拥有 tools:manage（true 直达三向差异预览并应用；false 提交待接收选单） */
  isStageAdmin: boolean;
  /** 预选的报名项 ID（为空则默认全选已录用项） */
  initialItemIds?: string[];
  /** 若是从流程单内点击待接收选单打开，传入对应目标流程单与 proposalId */
  initialRundownId?: string | null;
  proposalId?: string | null;
  /** 同步或提交成功后回调 */
  onSynced?: (rundownId: string | null) => void;
  onNavigateToRundown?: (rundownId: string) => void;
}

type LifecycleAction = 'detach' | 'remove' | 'skip';

function makeOpId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `sync-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function fmtVal(val: string | number | string[]): string {
  if (Array.isArray(val)) return val.join('、') || '（空）';
  if (typeof val === 'number') return `${val} 分钟`;
  return val || '（空）';
}

const LIFECYCLE_LABEL: Record<string, string> = {
  source_deleted: '已从报名删除',
  withdrawn: '演员已退演',
  revoked: '已撤销录用',
};

export default function StageSyncPreviewDialog({
  open,
  onOpenChange,
  projectId,
  signupId,
  signupName,
  defaultStartAt,
  isStageAdmin,
  initialItemIds,
  initialRundownId,
  proposalId,
  onSynced,
  onNavigateToRundown,
}: Props) {
  const signupBase = `/api/projects/${projectId}/stage-signups/${signupId}`;
  const rundownBase = `/api/projects/${projectId}/stage-rundowns`;

  const [rundowns, setRundowns] = useState<StageRundownSummary[]>([]);
  const [mode, setMode] = useState<'existing' | 'new'>('existing');
  const [selectedRundownId, setSelectedRundownId] = useState<string>('');
  const [newName, setNewName] = useState('');
  const [newStartAt, setNewStartAt] = useState('');
  const [newNote, setNewNote] = useState('');
  const [proposalNote, setProposalNote] = useState('');

  const [preview, setPreview] = useState<StageSyncPreviewResponse | null>(null);
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [staleWarning, setStaleWarning] = useState<string | null>(null);

  // 用户决策 state（遇到 409 sync_stale 刷新时尽量保留）
  const [addChecked, setAddChecked] = useState<Record<string, boolean>>({});
  const [insertPos, setInsertPos] = useState<'end' | 'custom'>('end');
  const [insertIndex, setInsertIndex] = useState('0');
  const [fieldChoices, setFieldChoices] = useState<Record<string, Partial<Record<SyncDiffField, 'use_source' | 'keep_local'>>>>({});
  const [lifecycleChoices, setLifecycleChoices] = useState<Record<string, LifecycleAction>>({});

  // 本次弹窗实例复用 clientOpId 防止连点重复写入（数据变化后重置）
  const opIdRef = useRef<string>(makeOpId());

  const [resultInfo, setResultInfo] = useState<{ rundownId: string; text: string } | null>(null);

  const loadPreview = useCallback(
    async (targetMode: 'existing' | 'new', rid: string, preserveChoices: boolean) => {
      if (targetMode === 'existing' && !rid) {
        setPreview(null);
        return;
      }
      setLoadingPreview(true);
      try {
        const body: Record<string, unknown> = {};
        if (targetMode === 'existing') body.rundownId = rid;
        if (initialItemIds && initialItemIds.length > 0) body.itemIds = initialItemIds;
        const res = await api<StageSyncPreviewResponse>(`${signupBase}/sync/preview`, { body });
        setPreview(res);

        setAddChecked((prev) => {
          const next: Record<string, boolean> = {};
          for (const a of res.adds) {
            next[a.signupItemId] = preserveChoices && prev[a.signupItemId] !== undefined ? prev[a.signupItemId] : true;
          }
          return next;
        });

        setFieldChoices((prev) => {
          const next: Record<string, Partial<Record<SyncDiffField, 'use_source' | 'keep_local'>>> = {};
          for (const u of [...res.sourceChanges, ...res.conflicts]) {
            const old = preserveChoices ? prev[u.rundownItemId] ?? {} : {};
            const entry: Partial<Record<SyncDiffField, 'use_source' | 'keep_local'>> = {};
            for (const f of u.fields) {
              if (old[f.field]) {
                entry[f.field] = old[f.field];
              } else if (f.status === 'source_changed') {
                entry[f.field] = 'use_source';
              }
            }
            next[u.rundownItemId] = entry;
          }
          return next;
        });

        setLifecycleChoices((prev) => {
          const next: Record<string, LifecycleAction> = {};
          for (const l of res.lifecycleAlerts) {
            next[l.rundownItemId] = preserveChoices && prev[l.rundownItemId] ? prev[l.rundownItemId] : 'skip';
          }
          return next;
        });

        if (!preserveChoices) {
          opIdRef.current = makeOpId();
          setStaleWarning(null);
        }
      } catch (err) {
        toast.error((err as Error).message || '加载差异预览失败');
      } finally {
        setLoadingPreview(false);
      }
    },
    [signupBase, initialItemIds],
  );

  useEffect(() => {
    if (!open) return;
    setResultInfo(null);
    setStaleWarning(null);
    setProposalNote('');
    setNewName(`${signupName} · 流程单`);
    setNewStartAt(defaultStartAt ? toLocalInput(defaultStartAt) : toLocalInput(new Date(Date.now() + 86400000).toISOString()));
    setNewNote('');
    opIdRef.current = makeOpId();

    api<{ rundowns: StageRundownSummary[] }>(rundownBase)
      .then((d) => {
        setRundowns(d.rundowns);
        if (initialRundownId && d.rundowns.some((r) => r.id === initialRundownId)) {
          setMode('existing');
          setSelectedRundownId(initialRundownId);
          if (isStageAdmin) void loadPreview('existing', initialRundownId, false);
        } else if (d.rundowns.length > 0) {
          setMode('existing');
          const first = d.rundowns[0].id;
          setSelectedRundownId(first);
          if (isStageAdmin) void loadPreview('existing', first, false);
        } else {
          setMode('new');
          setSelectedRundownId('');
          if (isStageAdmin) void loadPreview('new', '', false);
        }
      })
      .catch((err) => toast.error((err as Error).message));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, projectId, signupId, initialRundownId, isStageAdmin]);

  const handleModeChange = (nextMode: 'existing' | 'new') => {
    setMode(nextMode);
    setStaleWarning(null);
    opIdRef.current = makeOpId();
    if (!isStageAdmin) return;
    if (nextMode === 'new') void loadPreview('new', '', false);
    else if (selectedRundownId) void loadPreview('existing', selectedRundownId, false);
    else setPreview(null);
  };

  const handleRundownChange = (rid: string) => {
    setSelectedRundownId(rid);
    setStaleWarning(null);
    opIdRef.current = makeOpId();
    if (isStageAdmin && rid) void loadPreview('existing', rid, false);
  };

  const unresolvedConflictsCount = useMemo(() => {
    if (!preview) return 0;
    let count = 0;
    for (const c of preview.conflicts) {
      for (const f of c.fields) {
        if (f.status === 'conflict' && !fieldChoices[c.rundownItemId]?.[f.field]) {
          count += 1;
        }
      }
    }
    return count;
  }, [preview, fieldChoices]);

  const applySync = async () => {
    if (!preview || submitting) return;
    if (mode === 'existing' && preview.rundownRunning) {
      toast.error('目标流程单执行中，请先结束或重置执行');
      return;
    }
    if (mode === 'new') {
      if (!newName.trim() || !newStartAt) {
        toast.error('请填写新流程单名称与开始时间');
        return;
      }
    }
    if (unresolvedConflictsCount > 0) {
      toast.error(`尚有 ${unresolvedConflictsCount} 个冲突字段未选择处理方式`);
      return;
    }

    const decisions: Array<Record<string, unknown>> = [];
    const customPos = insertPos === 'custom' ? Math.max(0, Number.parseInt(insertIndex, 10) || 0) : undefined;
    let addOffset = 0;
    for (const a of preview.adds) {
      if (addChecked[a.signupItemId]) {
        const entry: Record<string, unknown> = { action: 'add', signupItemId: a.signupItemId };
        if (mode === 'existing' && customPos !== undefined) {
          entry.insertAt = customPos + addOffset;
          addOffset += 1;
        }
        decisions.push(entry);
      } else {
        decisions.push({ action: 'skip', signupItemId: a.signupItemId });
      }
    }

    for (const u of [...preview.sourceChanges, ...preview.conflicts]) {
      decisions.push({
        action: 'update',
        rundownItemId: u.rundownItemId,
        fieldChoices: fieldChoices[u.rundownItemId] ?? {},
      });
    }

    for (const l of preview.lifecycleAlerts) {
      const act = lifecycleChoices[l.rundownItemId] ?? 'skip';
      decisions.push({ action: act, rundownItemId: l.rundownItemId });
    }

    for (const un of preview.unchanged) {
      if (un.autoMergeBase) {
        decisions.push({ action: 'merge_base', rundownItemId: un.rundownItemId });
      }
    }

    setSubmitting(true);
    try {
      const body: Record<string, unknown> = {
        clientOpId: opIdRef.current,
        sourceItemRevs: preview.sourceItemRevs,
        decisions,
      };
      if (proposalId) body.proposalId = proposalId;
      if (mode === 'new') {
        body.createRundown = {
          name: newName.trim(),
          startAt: new Date(newStartAt).toISOString(),
          note: newNote.trim(),
        };
      } else {
        body.rundownId = preview.rundownId;
        body.rundownRev = preview.rundownRev;
      }
      const res = await api<StageSyncApplyResponse>(`${signupBase}/sync/apply`, { body });
      const targetId = res.rundown?.id ?? preview.rundownId ?? '';
      const msg = res.deduplicated
        ? '已按幂等回执返回上次同步结果（未重复新增）'
        : `同步完成：新增 ${res.createdCount} / 更新 ${res.updatedCount} / 移除 ${res.removedCount} / 解绑 ${res.unlinkedCount}`;
      toast.success(msg);
      setResultInfo({ rundownId: targetId, text: msg });
      setStaleWarning(null);
      onSynced?.(targetId || null);
    } catch (err) {
      if (err instanceof ApiError && err.status === 409 && err.code === 'sync_stale') {
        setStaleWarning(`${err.message}。已为你保留当前选择并刷新最新差异，请核对后再次点击「应用同步」。`);
        opIdRef.current = makeOpId();
        await loadPreview(mode, selectedRundownId, true);
      } else {
        toast.error((err as Error).message || '同步失败');
      }
    } finally {
      setSubmitting(false);
    }
  };

  const submitProposal = async () => {
    if (submitting) return;
    const itemIds = initialItemIds ?? [];
    if (itemIds.length === 0) {
      toast.error('请先在总表勾选要提交的已录用节目');
      return;
    }
    setSubmitting(true);
    try {
      await api(`${signupBase}/sync/proposals`, {
        body: {
          targetRundownId: mode === 'existing' && selectedRundownId ? selectedRundownId : null,
          suggestedRundownName: mode === 'new' ? newName.trim() : '',
          itemIds,
          note: proposalNote.trim(),
        },
      });
      toast.success('已提交待编排接收的同步选单');
      onSynced?.(null);
      onOpenChange(false);
    } catch (err) {
      toast.error((err as Error).message || '提交选单失败');
    } finally {
      setSubmitting(false);
    }
  };

  const setFieldChoice = (rundownItemId: string, field: SyncDiffField, val: 'use_source' | 'keep_local') => {
    setFieldChoices((prev) => ({
      ...prev,
      [rundownItemId]: { ...(prev[rundownItemId] ?? {}), [field]: val },
    }));
  };

  const renderFieldDiffRow = (rundownItemId: string, f: StageSyncFieldDiff) => {
    const choice = fieldChoices[rundownItemId]?.[f.field];
    const isConflict = f.status === 'conflict';
    return (
      <div
        key={f.field}
        className={`rounded-md border p-2.5 text-xs ${
          isConflict ? 'border-destructive/40 bg-destructive/5' : 'border-border bg-muted/20'
        }`}
      >
        <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 font-medium">
            <span>{f.label}</span>
            <Badge variant={isConflict ? 'destructive' : 'secondary'}>
              {isConflict ? '双方冲突' : '报名已改'}
            </Badge>
          </div>
          <div className="flex items-center gap-1.5">
            <Button
              type="button"
              size="sm"
              className="h-7 px-2 text-xs"
              variant={choice === 'use_source' ? 'default' : 'outline'}
              onClick={() => setFieldChoice(rundownItemId, f.field, 'use_source')}
            >
              采用报名值
            </Button>
            <Button
              type="button"
              size="sm"
              className="h-7 px-2 text-xs"
              variant={choice === 'keep_local' ? 'default' : 'outline'}
              onClick={() => setFieldChoice(rundownItemId, f.field, 'keep_local')}
            >
              保留编排值
            </Button>
          </div>
        </div>
        <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-3">
          <div className="rounded bg-background px-2 py-1">
            <div className="text-[10px] text-muted-foreground">上次基准</div>
            <div className="break-words">{fmtVal(f.baseVal)}</div>
          </div>
          <div className="rounded bg-background px-2 py-1">
            <div className="text-[10px] text-primary">报名现值</div>
            <div className="break-words font-medium">{fmtVal(f.sourceVal)}</div>
          </div>
          <div className="rounded bg-background px-2 py-1">
            <div className="text-[10px] text-muted-foreground">编排现值</div>
            <div className="break-words font-medium">{fmtVal(f.localVal)}</div>
          </div>
        </div>
      </div>
    );
  };

  return (
    <FormOverlay
      open={open}
      onOpenChange={onOpenChange}
      title={isStageAdmin ? '同步到流程单（三向差异）' : '提交待编排接收选单'}
      description={
        isStageAdmin
          ? `仅传递节目名、时长、公开演员 CN 与稳定编号（不复制联系方式与内部备注）。`
          : '你具备本批次管理权，提交后由编排人（舞台管理权限）打开三向差异预览并应用到流程单。'
      }
      size="wide"
    >
      {resultInfo ? (
        <div className="space-y-4 py-2 text-sm">
          <div className="flex items-start gap-2.5 rounded-md border border-success/40 bg-success/10 p-3">
            <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-success" />
            <div className="space-y-1">
              <p className="font-medium">{resultInfo.text}</p>
              <p className="text-xs text-muted-foreground">串场环节、手工顺序、控台备注与附件均完整保留。</p>
            </div>
          </div>
          <div className="flex flex-wrap justify-end gap-2">
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              留在报名表
            </Button>
            {onNavigateToRundown && resultInfo.rundownId && (
              <Button
                type="button"
                onClick={() => {
                  onOpenChange(false);
                  onNavigateToRundown(resultInfo.rundownId);
                }}
              >
                前往该流程单 <ArrowRight className="size-4" />
              </Button>
            )}
          </div>
        </div>
      ) : (
        <div className="space-y-4 text-sm">
          {/* 目标选择 */}
          <div className="space-y-2.5 rounded-md border bg-muted/20 p-3">
            <div className="flex flex-wrap gap-2">
              <Button
                type="button"
                size="sm"
                variant={mode === 'existing' ? 'default' : 'outline'}
                disabled={rundowns.length === 0}
                onClick={() => handleModeChange('existing')}
              >
                同步到已有流程单
              </Button>
              <Button
                type="button"
                size="sm"
                variant={mode === 'new' ? 'default' : 'outline'}
                onClick={() => handleModeChange('new')}
              >
                新建流程单
              </Button>
            </div>

            {mode === 'existing' ? (
              <div className="space-y-1.5">
                <Label htmlFor="sync-rundown-select">目标流程单</Label>
                <select
                  id="sync-rundown-select"
                  className="h-9 w-full rounded-md border bg-background px-3 text-sm"
                  value={selectedRundownId}
                  onChange={(e) => handleRundownChange(e.target.value)}
                >
                  {rundowns.map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.name}（{r.itemCount} 项{r.executionStatus === 'running' ? ' · 执行中' : ''}）
                    </option>
                  ))}
                </select>
              </div>
            ) : (
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                <div className="space-y-1">
                  <Label htmlFor="sync-new-name">新流程单名称</Label>
                  <Input id="sync-new-name" value={newName} onChange={(e) => setNewName(e.target.value)} />
                </div>
                {isStageAdmin && (
                  <div className="space-y-1">
                    <Label htmlFor="sync-new-start">开场时间</Label>
                    <Input
                      id="sync-new-start"
                      type="datetime-local"
                      value={newStartAt}
                      onChange={(e) => setNewStartAt(e.target.value)}
                    />
                  </div>
                )}
                {isStageAdmin && (
                  <div className="space-y-1 sm:col-span-2">
                    <Label htmlFor="sync-new-note">流程单备注（选填）</Label>
                    <Input id="sync-new-note" value={newNote} onChange={(e) => setNewNote(e.target.value)} />
                  </div>
                )}
              </div>
            )}
          </div>

          {!isStageAdmin ? (
            <div className="space-y-3">
              <p className="text-xs text-muted-foreground">
                本次将提交已勾选的 <strong>{initialItemIds?.length ?? 0}</strong> 个已录用节目作为待接收选单，编排人审核差异后生效。
              </p>
              <div className="space-y-1.5">
                <Label htmlFor="proposal-note">给编排人的交接备注（选填）</Label>
                <Textarea
                  id="proposal-note"
                  rows={3}
                  placeholder="如：开场前请预留 5 分钟试音"
                  value={proposalNote}
                  onChange={(e) => setProposalNote(e.target.value)}
                />
              </div>
              <div className="flex justify-end gap-2">
                <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
                  取消
                </Button>
                <Button type="button" disabled={submitting} onClick={() => void submitProposal()}>
                  {submitting ? '提交中…' : '提交待接收选单'}
                </Button>
              </div>
            </div>
          ) : (
            <>
              {staleWarning && (
                <div className="flex items-start gap-2 rounded-md border border-warning/50 bg-warning/10 p-3 text-xs">
                  <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warning" />
                  <span>{staleWarning}</span>
                </div>
              )}

              {preview?.rundownRunning && (
                <div className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/10 p-3 text-xs text-destructive">
                  <AlertTriangle className="mt-0.5 size-4 shrink-0" />
                  <span>该流程单当前处于「执行中」，已锁定编排，无法应用同步。请先结束或重置执行。</span>
                </div>
              )}

              {loadingPreview && !preview ? (
                <div className="py-8 text-center text-xs text-muted-foreground">正在计算三向差异…</div>
              ) : preview ? (
                <div className="max-h-[52vh] space-y-4 overflow-y-auto pr-1">
                  {/* 统计概览 */}
                  <div className="flex flex-wrap items-center gap-2 text-xs">
                    <Badge variant="default">新增 {preview.summary.addCount}</Badge>
                    <Badge variant="secondary">报名变动 {preview.summary.sourceChangedCount}</Badge>
                    {preview.summary.conflictCount > 0 && (
                      <Badge variant="destructive">冲突 {preview.summary.conflictCount}</Badge>
                    )}
                    {preview.summary.lifecycleAlertCount > 0 && (
                      <Badge variant="warning-soft">状态预警 {preview.summary.lifecycleAlertCount}</Badge>
                    )}
                    <Badge variant="outline">无变化 {preview.summary.unchangedCount}</Badge>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="ml-auto h-7 px-2 text-xs"
                      onClick={() => void loadPreview(mode, selectedRundownId, true)}
                      disabled={loadingPreview}
                    >
                      <RefreshCw className={`size-3.5 ${loadingPreview ? 'animate-spin' : ''}`} /> 刷新差异
                    </Button>
                  </div>

                  {/* 生命周期预警（置顶） */}
                  {preview.lifecycleAlerts.length > 0 && (
                    <section className="space-y-2">
                      <h4 className="flex items-center gap-1.5 text-xs font-semibold text-warning">
                        <AlertTriangle className="size-3.5" /> 状态预警（需人工确认）
                      </h4>
                      {preview.lifecycleAlerts.map((l) => {
                        const act = lifecycleChoices[l.rundownItemId] ?? 'skip';
                        return (
                          <div key={l.rundownItemId} className="space-y-2 rounded-md border border-warning/40 bg-warning/5 p-2.5 text-xs">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <div className="font-medium">
                                <span className="mr-1.5 font-mono text-muted-foreground">{l.signupCode || '—'}</span>
                                {l.rundownItemName}
                                <Badge variant="warning-soft" className="ml-1.5">
                                  {LIFECYCLE_LABEL[l.kind] ?? l.kind}
                                </Badge>
                              </div>
                              <span className="text-muted-foreground">{l.reason}</span>
                            </div>
                            <div className="flex flex-wrap gap-1.5">
                              {([
                                ['skip', '暂不处理'],
                                ['detach', '保留为独立行（解绑来源）'],
                                ['remove', '从流程单草稿移除'],
                              ] as Array<[LifecycleAction, string]>).map(([k, label]) => (
                                <Button
                                  key={k}
                                  type="button"
                                  size="sm"
                                  className="h-7 px-2 text-xs"
                                  variant={act === k ? (k === 'remove' ? 'destructive' : 'default') : 'outline'}
                                  onClick={() => setLifecycleChoices((prev) => ({ ...prev, [l.rundownItemId]: k }))}
                                >
                                  {label}
                                </Button>
                              ))}
                            </div>
                          </div>
                        );
                      })}
                    </section>
                  )}

                  {/* 双方冲突 */}
                  {preview.conflicts.length > 0 && (
                    <section className="space-y-2">
                      <h4 className="text-xs font-semibold text-destructive">双方字段冲突（须逐项选择）</h4>
                      {preview.conflicts.map((u) => (
                        <div key={u.rundownItemId} className="space-y-2 rounded-md border border-destructive/30 p-2.5">
                          <div className="flex flex-wrap items-center justify-between gap-2 text-xs font-medium">
                            <span>
                              <span className="mr-1.5 font-mono text-muted-foreground">{u.signupCode || '—'}</span>
                              {u.rundownItemName}（流程第 {u.rundownIndex + 1} 项）
                            </span>
                            {u.timeImpact && (
                              <span className="inline-flex items-center gap-1 text-muted-foreground tabular-nums">
                                <Clock className="size-3" />
                                {u.timeImpact.durationDeltaMin >= 0 ? `+${u.timeImpact.durationDeltaMin}` : u.timeImpact.durationDeltaMin} 分
                                （影响后续 {u.timeImpact.affectedFollowingCount} 项）
                              </span>
                            )}
                          </div>
                          <div className="space-y-2">{u.fields.map((f) => renderFieldDiffRow(u.rundownItemId, f))}</div>
                        </div>
                      ))}
                    </section>
                  )}

                  {/* 报名侧单向变化 */}
                  {preview.sourceChanges.length > 0 && (
                    <section className="space-y-2">
                      <h4 className="text-xs font-semibold">报名侧变动</h4>
                      {preview.sourceChanges.map((u) => (
                        <div key={u.rundownItemId} className="space-y-2 rounded-md border p-2.5">
                          <div className="flex flex-wrap items-center justify-between gap-2 text-xs font-medium">
                            <span>
                              <span className="mr-1.5 font-mono text-muted-foreground">{u.signupCode || '—'}</span>
                              {u.rundownItemName}（流程第 {u.rundownIndex + 1} 项）
                            </span>
                            {u.timeImpact && (
                              <span className="inline-flex items-center gap-1 text-warning tabular-nums">
                                <Clock className="size-3" />
                                {u.timeImpact.oldStart}–{u.timeImpact.oldEnd} → {u.timeImpact.newEnd}（
                                {u.timeImpact.durationDeltaMin >= 0 ? `+${u.timeImpact.durationDeltaMin}` : u.timeImpact.durationDeltaMin} 分）
                              </span>
                            )}
                          </div>
                          {u.timeImpact && u.timeImpact.affectedSamples.length > 0 && (
                            <p className="text-[11px] text-muted-foreground tabular-nums">
                              后续顺延：
                              {u.timeImpact.affectedSamples
                                .map((s) => `${s.name} ${s.oldStart}→${s.newStart}`)
                                .join('；')}
                              {u.timeImpact.affectedFollowingCount > u.timeImpact.affectedSamples.length
                                ? ` 等共 ${u.timeImpact.affectedFollowingCount} 项`
                                : ''}
                            </p>
                          )}
                          <div className="space-y-2">{u.fields.map((f) => renderFieldDiffRow(u.rundownItemId, f))}</div>
                        </div>
                      ))}
                    </section>
                  )}

                  {/* 新增条目 */}
                  {preview.adds.length > 0 && (
                    <section className="space-y-2">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <h4 className="text-xs font-semibold">新增到流程单（{preview.adds.length}）</h4>
                        {mode === 'existing' && (
                          <div className="flex items-center gap-1.5 text-xs">
                            <span className="text-muted-foreground">插入位置：</span>
                            <Button
                              type="button"
                              size="sm"
                              className="h-6 px-2 text-xs"
                              variant={insertPos === 'end' ? 'default' : 'outline'}
                              onClick={() => setInsertPos('end')}
                            >
                              末尾
                            </Button>
                            <Button
                              type="button"
                              size="sm"
                              className="h-6 px-2 text-xs"
                              variant={insertPos === 'custom' ? 'default' : 'outline'}
                              onClick={() => setInsertPos('custom')}
                            >
                              指定序号
                            </Button>
                            {insertPos === 'custom' && (
                              <Input
                                type="number"
                                min={0}
                                aria-label="插入索引"
                                className="h-6 w-14 px-1.5 text-xs"
                                value={insertIndex}
                                onChange={(e) => setInsertIndex(e.target.value)}
                              />
                            )}
                          </div>
                        )}
                      </div>
                      <div className="divide-y rounded-md border">
                        {preview.adds.map((a) => (
                          <label key={a.signupItemId} className="flex cursor-pointer items-center gap-2.5 px-3 py-2 text-xs hover:bg-muted/30">
                            <Checkbox
                              checked={!!addChecked[a.signupItemId]}
                              onCheckedChange={(v) => setAddChecked((prev) => ({ ...prev, [a.signupItemId]: v === true }))}
                            />
                            <span className="font-mono text-muted-foreground">{a.signupCode || '—'}</span>
                            <span className="min-w-0 flex-1 truncate font-medium">{a.name}</span>
                            <span className="shrink-0 text-muted-foreground tabular-nums">{a.durationMin} 分钟</span>
                            {a.participantCns.length > 0 && (
                              <span className="hidden shrink-0 text-muted-foreground sm:inline">
                                CN：{a.participantCns.join('、')}
                              </span>
                            )}
                          </label>
                        ))}
                      </div>
                    </section>
                  )}

                  {/* 过滤掉的未录用项提示 */}
                  {preview.ineligibleItems.length > 0 && (
                    <div className="rounded-md border border-dashed px-3 py-2 text-xs text-muted-foreground">
                      已跳过 {preview.ineligibleItems.length} 项非录用/已退演节目：
                      {preview.ineligibleItems.map((i) => `${i.signupCode || i.name}（${i.reason}）`).join('、')}
                    </div>
                  )}

                  {/* 无变化折叠 */}
                  {preview.unchanged.length > 0 && (
                    <details className="rounded-md border bg-muted/10 px-3 py-2 text-xs">
                      <summary className="cursor-pointer text-muted-foreground">
                        无变化已关联节目（{preview.unchanged.length} 项
                        {preview.summary.autoMergeCount > 0 ? `，含 ${preview.summary.autoMergeCount} 项两侧改到相同值自动归并` : ''}）
                      </summary>
                      <ul className="mt-2 space-y-1 text-muted-foreground">
                        {preview.unchanged.map((u) => (
                          <li key={u.rundownItemId}>
                            <span className="mr-1.5 font-mono">{u.signupCode || '—'}</span>
                            {u.name}
                            {u.autoMergeBase && <Badge variant="outline" className="ml-1.5">自动归并基准</Badge>}
                          </li>
                        ))}
                      </ul>
                    </details>
                  )}

                  {preview.adds.length === 0 &&
                    preview.sourceChanges.length === 0 &&
                    preview.conflicts.length === 0 &&
                    preview.lifecycleAlerts.length === 0 &&
                    preview.summary.autoMergeCount === 0 && (
                      <div className="rounded-md border py-6 text-center text-xs text-muted-foreground">
                        当前报名与目标流程单完全一致，无待处理差异。
                      </div>
                    )}
                </div>
              ) : null}

              <div className="flex flex-wrap justify-end gap-2 border-t pt-3">
                <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
                  取消
                </Button>
                <Button
                  type="button"
                  disabled={submitting || loadingPreview || !preview || preview.rundownRunning || unresolvedConflictsCount > 0}
                  onClick={() => void applySync()}
                >
                  {submitting ? '同步应用中…' : '应用同步'}
                </Button>
              </div>
            </>
          )}
        </div>
      )}
    </FormOverlay>
  );
}
