import { useEffect, useId, useMemo, useRef, useState, type DragEvent } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  File as FileIcon,
  Layers,
  RefreshCw,
  Trash2,
  Upload,
} from 'lucide-react';
import { toast } from 'sonner';
import { api, stageMaterialFile, validateMaterialFile } from '../../api/client';
import type {
  MaterialBatchCommitResponse,
  MaterialBatchCommitRowOverride,
  MaterialBatchDetail,
  MaterialBatchItem,
  ResourceItem,
  ResourceTypeItem,
} from '../../types';
import AuthImg from '../AuthImg';
import { FormOverlay } from '../FormOverlay';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projectId: string;
  categories: ResourceTypeItem[];
  resources: ResourceItem[];
  initialTypeId?: string;
  onCommitted: () => Promise<void>;
}

interface QueuedFile {
  localId: string;
  file: File;
  state: 'waiting' | 'uploading' | 'staged' | 'error';
  percent: number;
  uploadId?: string;
  error?: string;
}

interface RowDecision {
  action: 'create' | 'append_version' | 'skip' | '';
  typeId: string;
  resourceId: string;
  expectedCurrentVersion: number | null;
  name: string;
  specGroup: string;
  specTag: string;
  note: string;
}

type FilterTab = 'all' | 'create' | 'append_version' | 'skip_duplicate' | 'ambiguous' | 'attention';

const MAX_BATCH_FILES = 50;
const UPLOAD_CONCURRENCY = 3;

function formatBytes(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  if (size < 1024 * 1024 * 1024) return `${(size / 1024 / 1024).toFixed(1)} MB`;
  return `${(size / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

function categoryLabel(typeId: string, categories: ResourceTypeItem[]): string {
  const type = categories.find((item) => item.id === typeId);
  if (!type) return '未指定分类';
  if (!type.parentId) return type.name;
  const parent = categories.find((item) => item.id === type.parentId);
  return `${parent?.name ?? '受限分类'} / ${type.name}`;
}

function defaultDecisionOf(item: MaterialBatchItem, fallbackTypeId: string): RowDecision {
  const action: RowDecision['action'] =
    item.classification === 'create'
      ? 'create'
      : item.classification === 'append_version'
        ? 'append_version'
        : item.classification === 'skip_duplicate'
          ? 'skip'
          : '';
  return {
    action,
    typeId: item.suggestedTypeId || fallbackTypeId,
    resourceId: item.matchedResourceId || '',
    expectedCurrentVersion: item.expectedCurrentVersion,
    name: item.suggestedName,
    specGroup: item.specGroup,
    specTag: item.specTag,
    note: '',
  };
}

function makeClientOpId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `mb-${crypto.randomUUID()}`;
  }
  return `mb-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export default function MaterialBatchUploadDialog({
  open,
  onOpenChange,
  projectId,
  categories,
  resources,
  initialTypeId,
  onCommitted,
}: Props) {
  const captionId = useId();
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [defaultTypeId, setDefaultTypeId] = useState(initialTypeId || categories[0]?.id || '');
  const [defaultNote, setDefaultNote] = useState('');
  const [defaultSpecGroup, setDefaultSpecGroup] = useState('');
  const [dragActive, setDragActive] = useState(false);
  const [queue, setQueue] = useState<QueuedFile[]>([]);
  const [staging, setStaging] = useState(false);

  const [batch, setBatch] = useState<MaterialBatchDetail | null>(null);
  const [decisions, setDecisions] = useState<Record<string, RowDecision>>({});
  const [filterTab, setFilterTab] = useState<FilterTab>('all');
  const [onlyUnambiguous, setOnlyUnambiguous] = useState(true);
  const [committing, setCommitting] = useState(false);
  const [cancelling, setCancelling] = useState(false);

  useEffect(() => {
    if (open && !batch) {
      setDefaultTypeId((prev) =>
        prev && categories.some((c) => c.id === prev)
          ? prev
          : initialTypeId && categories.some((c) => c.id === initialTypeId)
            ? initialTypeId
            : (categories[0]?.id ?? ''),
      );
    }
  }, [open, batch, categories, initialTypeId]);

  const resetAll = () => {
    setQueue([]);
    setStaging(false);
    setBatch(null);
    setDecisions({});
    setFilterTab('all');
    setDefaultNote('');
    setDefaultSpecGroup('');
    setOnlyUnambiguous(true);
    setCommitting(false);
    setCancelling(false);
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  const handleOpenChange = (next: boolean) => {
    if (staging || committing || cancelling) return;
    if (!next) {
      if (batch && (batch.status === 'previewing' || batch.status === 'partial')) {
        // 未完成批次提示仍在服务端暂存 24h，关闭即取消未落库暂存释放配额
        void api(`/api/projects/${projectId}/materials/batches/${batch.id}`, { method: 'DELETE' }).catch(() => {});
      }
      resetAll();
    }
    onOpenChange(next);
  };

  const addFiles = (incoming: FileList | File[]) => {
    const list = Array.from(incoming);
    if (!list.length) return;
    setQueue((prev) => {
      const next = [...prev];
      let rejected = 0;
      for (const file of list) {
        if (next.length >= MAX_BATCH_FILES) {
          rejected += 1;
          continue;
        }
        try {
          validateMaterialFile(file);
          if (file.size <= 0) {
            toast.error(`已忽略空文件「${file.name}」`);
            continue;
          }
          next.push({
            localId: `${file.name}-${file.size}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            file,
            state: 'waiting',
            percent: 0,
          });
        } catch (e) {
          toast.error((e as Error).message);
        }
      }
      if (rejected > 0) toast.warning(`单批最多支持 ${MAX_BATCH_FILES} 个文件，已忽略超出部分`);
      return next;
    });
  };

  const onDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDragActive(false);
    if (staging || batch) return;
    addFiles(e.dataTransfer.files);
  };

  const removeQueuedFile = (localId: string) => {
    setQueue((prev) => prev.filter((item) => item.localId !== localId));
  };

  const startStageAndPreview = async () => {
    if (staging || queue.length === 0) return;
    if (!defaultTypeId) {
      toast.error('请先选择默认所属分类');
      return;
    }
    setStaging(true);

    // 3 并发队列暂存上传
    const working = queue.map((q) => ({ ...q }));
    const results: Array<{ uploadId: string; specGroup?: string }> = new Array(working.length);
    let cursor = 0;
    let errorCount = 0;

    const worker = async () => {
      while (cursor < working.length) {
        const idx = cursor++;
        const entry = working[idx];
        if (entry.state === 'staged' && entry.uploadId) {
          results[idx] = { uploadId: entry.uploadId, specGroup: defaultSpecGroup.trim() || undefined };
          continue;
        }
        setQueue((prev) =>
          prev.map((q) => (q.localId === entry.localId ? { ...q, state: 'uploading', percent: 0, error: undefined } : q)),
        );
        try {
          const uploadId = await stageMaterialFile(projectId, entry.file, (p) => {
            setQueue((prev) =>
              prev.map((q) => (q.localId === entry.localId ? { ...q, percent: p ?? 50 } : q)),
            );
          });
          results[idx] = { uploadId, specGroup: defaultSpecGroup.trim() || undefined };
          setQueue((prev) =>
            prev.map((q) => (q.localId === entry.localId ? { ...q, state: 'staged', percent: 100, uploadId } : q)),
          );
        } catch (err) {
          errorCount += 1;
          const msg = (err as Error).message || '上传失败';
          setQueue((prev) =>
            prev.map((q) => (q.localId === entry.localId ? { ...q, state: 'error', error: msg } : q)),
          );
        }
      }
    };

    await Promise.all(Array.from({ length: Math.min(UPLOAD_CONCURRENCY, working.length) }, () => worker()));

    const stagedFiles = results.filter(Boolean);
    if (stagedFiles.length === 0) {
      setStaging(false);
      toast.error('全部文件暂存失败，请检查网络或文件后重试');
      return;
    }
    if (errorCount > 0) {
      toast.warning(`${errorCount} 个文件上传失败，已对成功暂存的 ${stagedFiles.length} 个文件生成预览`);
    }

    try {
      const res = await api<{ batch: MaterialBatchDetail }>(`/api/projects/${projectId}/materials/batches/preview`, {
        method: 'POST',
        body: {
          defaultTypeId,
          defaultNote: defaultNote.trim(),
          files: stagedFiles,
        },
      });
      setBatch(res.batch);
      const nextDecisions: Record<string, RowDecision> = {};
      for (const item of res.batch.items) {
        nextDecisions[item.rowId] = defaultDecisionOf(item, defaultTypeId);
      }
      setDecisions(nextDecisions);
      setFilterTab('all');
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setStaging(false);
    }
  };

  const updateDecision = (rowId: string, patch: Partial<RowDecision>) => {
    setDecisions((prev) => {
      const cur = prev[rowId];
      if (!cur) return prev;
      return { ...prev, [rowId]: { ...cur, ...patch } };
    });
  };

  const syncDecisionsFromBatch = (nextBatch: MaterialBatchDetail) => {
    setDecisions((prev) => {
      const merged: Record<string, RowDecision> = { ...prev };
      for (const item of nextBatch.items) {
        const cur = merged[item.rowId] ?? defaultDecisionOf(item, defaultTypeId);
        // 冲突行自动把预期版本更新为服务端返回的 latestVersion，便于用户核对后直接点重试
        if (item.status === 'version_conflict' && typeof item.result?.latestVersion === 'number') {
          merged[item.rowId] = {
            ...cur,
            expectedCurrentVersion: item.result.latestVersion,
          };
        } else {
          merged[item.rowId] = cur;
        }
      }
      return merged;
    });
  };

  const buildOverrides = (targetItems: MaterialBatchItem[]): MaterialBatchCommitRowOverride[] => {
    const rows: MaterialBatchCommitRowOverride[] = [];
    for (const item of targetItems) {
      if (item.status === 'committed') continue;
      const dec = decisions[item.rowId];
      if (!dec) continue;
      if (!dec.action) {
        if (onlyUnambiguous) continue;
        continue;
      }
      rows.push({
        rowId: item.rowId,
        action: dec.action,
        typeId: dec.action === 'create' ? dec.typeId : undefined,
        resourceId: dec.action === 'append_version' ? dec.resourceId : undefined,
        expectedCurrentVersion:
          dec.action === 'append_version' && dec.expectedCurrentVersion !== null
            ? dec.expectedCurrentVersion
            : undefined,
        name: dec.action === 'create' ? dec.name : undefined,
        specGroup: dec.specGroup,
        specTag: dec.specTag,
        note: dec.note.trim() ? dec.note.trim() : undefined,
      });
    }
    return rows;
  };

  const submitCommit = async (retryOnly: boolean, singleRowId?: string) => {
    if (!batch || committing) return;
    const targetItems = singleRowId
      ? batch.items.filter((it) => it.rowId === singleRowId)
      : batch.items;
    const rows = buildOverrides(targetItems);
    if (singleRowId && rows.length === 0) {
      toast.error('请先为该行选择操作（新建 / 追加版本 / 跳过）');
      return;
    }

    setCommitting(true);
    try {
      const endpoint = retryOnly
        ? `/api/projects/${projectId}/materials/batches/${batch.id}/retry`
        : `/api/projects/${projectId}/materials/batches/${batch.id}/commit`;
      const res = await api<MaterialBatchCommitResponse>(endpoint, {
        method: 'POST',
        body: {
          clientOpId: makeClientOpId(),
          defaultNote: defaultNote.trim(),
          onlyUnambiguous,
          rows,
        },
      });
      setBatch(res.batch);
      syncDecisionsFromBatch(res.batch);
      await onCommitted().catch(() => {});

      const { committed, version_conflict, failed } = res.batch.summary;
      const remainingPending = res.batch.items.filter((it) => it.status === 'pending').length;
      if (version_conflict > 0 || failed > 0) {
        toast.warning(`已入库 ${committed} 项；另有 ${version_conflict} 项版本冲突、${failed} 项失败待处理`);
        setFilterTab('attention');
      } else if (remainingPending > 0) {
        toast.success(`已入库 ${committed} 项；剩余 ${remainingPending} 项重名待定可继续选定目标`);
        setFilterTab('ambiguous');
      } else {
        toast.success(`本批已全部处理完成（共入库 ${committed} 项）`);
      }
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setCommitting(false);
    }
  };

  const cancelBatch = async () => {
    if (!batch || cancelling) return;
    setCancelling(true);
    try {
      await api(`/api/projects/${projectId}/materials/batches/${batch.id}`, { method: 'DELETE' });
      toast.info('已取消本批剩余暂存文件');
      resetAll();
      onOpenChange(false);
    } catch (err) {
      toast.error((err as Error).message);
      setCancelling(false);
    }
  };

  const overallUploadPercent = useMemo(() => {
    if (!queue.length) return 0;
    const sum = queue.reduce((acc, q) => acc + (q.state === 'staged' ? 100 : q.percent), 0);
    return Math.round(sum / queue.length);
  }, [queue]);

  const resourceMap = useMemo(() => new Map(resources.map((r) => [r.id, r])), [resources]);

  const specGroupSummary = useMemo(() => {
    if (!batch) return [];
    const map = new Map<string, { group: string; count: number; tags: Set<string> }>();
    for (const item of batch.items) {
      const dec = decisions[item.rowId];
      const grp = (dec?.specGroup ?? item.specGroup).trim();
      const tag = (dec?.specTag ?? item.specTag).trim();
      if (!grp) continue;
      let entry = map.get(grp);
      if (!entry) {
        entry = { group: grp, count: 0, tags: new Set() };
        map.set(grp, entry);
      }
      entry.count += 1;
      if (tag) entry.tags.add(tag);
    }
    return [...map.values()];
  }, [batch, decisions]);

  const filteredItems = useMemo(() => {
    if (!batch) return [];
    return batch.items.filter((it) => {
      if (filterTab === 'all') return true;
      if (filterTab === 'attention') {
        return it.status === 'version_conflict' || it.status === 'failed' || (it.classification === 'ambiguous' && it.status === 'pending');
      }
      return it.classification === filterTab;
    });
  }, [batch, filterTab]);

  const unresolvedCount = useMemo(() => {
    if (!batch) return 0;
    return batch.items.filter((it) => it.status === 'pending' || it.status === 'version_conflict' || it.status === 'failed').length;
  }, [batch]);

  const attentionCount = useMemo(() => {
    if (!batch) return 0;
    return batch.items.filter(
      (it) => it.status === 'version_conflict' || it.status === 'failed' || (it.classification === 'ambiguous' && it.status === 'pending'),
    ).length;
  }, [batch]);

  return (
    <FormOverlay
      open={open}
      onOpenChange={handleOpenChange}
      size="wide"
      title={batch ? '批量入库预览与确认' : '批量上传 / 换稿'}
      description={
        batch
          ? '先核对自动匹配与新旧缩略图对照，确认后再正式入库；重名稿件绝不自动覆盖。'
          : '支持一次拖入最多 50 个稿件（3 并发分片暂存，单文件最大 1 GB），自动识别新建、改名换版、内容重复与重名待定。'
      }
    >
      {!batch ? (
        <div className="space-y-4">
          <div className="grid gap-3 sm:grid-cols-3">
            <div className="space-y-1.5">
              <Label>默认所属分类</Label>
              <Select value={defaultTypeId} disabled={staging} onValueChange={setDefaultTypeId}>
                <SelectTrigger><SelectValue placeholder="请选择默认分类" /></SelectTrigger>
                <SelectContent>
                  {categories.map((c) => (
                    <SelectItem key={c.id} value={c.id}>{categoryLabel(c.id, categories)}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="batch-default-spec-group">默认规格组（可选）</Label>
              <Input
                id="batch-default-spec-group"
                disabled={staging}
                placeholder="如：主视觉宣传图"
                value={defaultSpecGroup}
                onChange={(e) => setDefaultSpecGroup(e.target.value)}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="batch-default-note">整批版本说明（可选）</Label>
              <Input
                id="batch-default-note"
                disabled={staging}
                placeholder="如：二轮视觉定稿"
                value={defaultNote}
                onChange={(e) => setDefaultNote(e.target.value)}
              />
            </div>
          </div>

          <div
            onDragOver={(e) => { e.preventDefault(); if (!staging) setDragActive(true); }}
            onDragLeave={() => setDragActive(false)}
            onDrop={onDrop}
            className={`flex flex-col items-center justify-center gap-2 rounded-lg border-2 border-dashed p-6 text-center transition-colors ${
              dragActive ? 'border-primary bg-primary/5' : 'border-border bg-muted/20'
            }`}
          >
            <Upload className="size-7 text-muted-foreground" aria-hidden="true" />
            <p className="text-sm font-medium">将多个设计稿/文件拖到此处，或点击下方选择文件</p>
            <p className="text-xs text-muted-foreground">单批最多 {MAX_BATCH_FILES} 个文件 · 3 并发分片暂存 · 上传完成不会立即改写资料库</p>
            <input
              ref={fileInputRef}
              type="file"
              multiple
              disabled={staging}
              aria-label="选择多个批量上传文件"
              className="sr-only"
              onChange={(e) => {
                if (e.target.files) addFiles(e.target.files);
                e.target.value = '';
              }}
            />
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={staging || queue.length >= MAX_BATCH_FILES}
              onClick={() => fileInputRef.current?.click()}
            >
              选择多个文件
            </Button>
          </div>

          {queue.length > 0 && (
            <div className="space-y-2">
              <div className="flex items-center justify-between text-xs text-muted-foreground">
                <span>已选 {queue.length} 个文件（上限 {MAX_BATCH_FILES}）</span>
                {!staging && (
                  <Button type="button" variant="ghost" size="sm" onClick={() => setQueue([])}>清空列表</Button>
                )}
              </div>

              {staging && (
                <div className="space-y-1.5" role="status" aria-live="polite">
                  <div className="flex justify-between text-xs text-muted-foreground">
                    <span>正在分片暂存（3 并发）并生成智能匹配预览…</span>
                    <span>{overallUploadPercent}%</span>
                  </div>
                  <progress
                    className="stage-upload-progress h-2 w-full"
                    aria-label="批量文件暂存总进度"
                    max={100}
                    value={overallUploadPercent}
                  />
                </div>
              )}

              <ul className="max-h-56 divide-y overflow-y-auto rounded-md border">
                {queue.map((item) => (
                  <li key={item.localId} className="flex items-center gap-2 px-3 py-2 text-sm">
                    <FileIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                    <div className="min-w-0 flex-1">
                      <p className="truncate font-medium" title={item.file.name}>{item.file.name}</p>
                      <p className="text-xs text-muted-foreground">
                        {formatBytes(item.file.size)}
                        {item.state === 'uploading' && ` · 暂存中 ${item.percent}%`}
                        {item.state === 'staged' && ' · 已暂存'}
                        {item.state === 'error' && <span className="text-destructive"> · {item.error}</span>}
                      </p>
                    </div>
                    {!staging && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        aria-label={`移除 ${item.file.name}`}
                        onClick={() => removeQueuedFile(item.localId)}
                      >
                        <Trash2 className="size-4" />
                      </Button>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          )}

          <div className="flex flex-wrap justify-end gap-2">
            <Button type="button" variant="ghost" disabled={staging} onClick={() => handleOpenChange(false)}>取消</Button>
            <Button type="button" disabled={staging || queue.length === 0 || !defaultTypeId} onClick={() => void startStageAndPreview()}>
              {staging ? '正在暂存并匹配…' : `开始暂存并预览（${queue.length}）`}
            </Button>
          </div>
        </div>
      ) : (
        <div className="space-y-4">
          {/* 顶部四态统计筛选 */}
          <div className="flex flex-wrap items-center gap-1.5">
            {(
              [
                ['all', `全部 (${batch.items.length})`],
                ['create', `新建 (${batch.summary.create})`],
                ['append_version', `追加版本 (${batch.summary.append_version})`],
                ['skip_duplicate', `内容重复 (${batch.summary.skip_duplicate})`],
                ['ambiguous', `重名待定 (${batch.summary.ambiguous})`],
                ...(attentionCount > 0 ? [['attention', `待处理/冲突 (${attentionCount})`] as const] : []),
              ] as Array<[FilterTab, string]>
            ).map(([key, label]) => (
              <Button
                key={key}
                type="button"
                size="sm"
                variant={filterTab === key ? 'default' : 'outline'}
                onClick={() => setFilterTab(key)}
              >
                {label}
              </Button>
            ))}
          </div>

          {/* 规格组归集摘要 */}
          {specGroupSummary.length > 0 && (
            <div className="flex flex-wrap items-center gap-2 rounded-md border bg-muted/30 px-3 py-2 text-xs">
              <span className="inline-flex items-center gap-1 font-medium">
                <Layers className="size-3.5" aria-hidden="true" /> 规格组归集：
              </span>
              {specGroupSummary.map((g) => (
                <Badge key={g.group} variant="secondary">
                  {g.group}（{g.count} 稿{g.tags.size > 0 ? `：${[...g.tags].join(' / ')}` : ''}）
                </Badge>
              ))}
            </div>
          )}

          {/* 整批变更说明与仅提交无争议项 */}
          <div className="grid gap-3 rounded-md border bg-muted/20 p-3 sm:grid-cols-2 sm:items-center">
            <div className="space-y-1">
              <Label htmlFor="batch-commit-note" className="text-xs">整批统一变更说明（单行未填写时沿用）</Label>
              <Input
                id="batch-commit-note"
                value={defaultNote}
                disabled={committing}
                placeholder="如：二轮视觉定稿"
                onChange={(e) => setDefaultNote(e.target.value)}
              />
            </div>
            <label className="flex cursor-pointer items-center gap-2 text-sm">
              <Checkbox
                checked={onlyUnambiguous}
                disabled={committing}
                onCheckedChange={(v) => setOnlyUnambiguous(Boolean(v))}
              />
              <span>仅提交无争议项（未选定目标的重名行暂留待选）</span>
            </label>
          </div>

          {/* 语义响应式预览表 */}
          <div
            tabIndex={0}
            role="region"
            aria-labelledby={captionId}
            className="material-batch-table-wrap"
          >
            <table>
              <caption id={captionId} className="sr-only">
                批量上传稿件智能匹配预览与新旧缩略图对照表
              </caption>
              <thead>
                <tr>
                  <th scope="col">稿件与缩略图对照</th>
                  <th scope="col">匹配结论与操作</th>
                  <th scope="col">目标设置与规格</th>
                </tr>
              </thead>
              <tbody>
                {filteredItems.map((item) => {
                  const dec = decisions[item.rowId] ?? defaultDecisionOf(item, defaultTypeId);
                  const isLocked = item.status === 'committed';
                  const targetResourceId = dec.action === 'append_version' ? dec.resourceId : item.duplicateOfResourceId || '';
                  const matchedCand = item.candidates.find((c) => c.resourceId === targetResourceId);
                  const matchedRes = targetResourceId ? resourceMap.get(targetResourceId) : undefined;
                  const oldHasPreview = Boolean(matchedCand?.hasPreview || matchedRes?.hasPreview);
                  const oldVer = dec.expectedCurrentVersion ?? matchedCand?.latestVersion ?? matchedRes?.latestVersion ?? null;

                  return (
                    <tr
                      key={item.rowId}
                      className={
                        item.status === 'version_conflict' || item.status === 'failed'
                          ? 'bg-destructive/5'
                          : item.status === 'committed'
                            ? 'bg-emerald-500/5'
                            : undefined
                      }
                    >
                      <th scope="row" className="min-w-0 font-normal">
                        <div className="space-y-2">
                          {/* 新旧缩略图并排对照 */}
                          <div className="flex items-center gap-2">
                            {oldHasPreview && targetResourceId && (
                              <>
                                <div className="flex flex-col items-center gap-0.5">
                                  <div className="flex size-14 shrink-0 items-center justify-center overflow-hidden rounded border bg-muted/40">
                                    <AuthImg
                                      src={`/api/projects/${projectId}/materials/${targetResourceId}/preview`}
                                      alt={`旧版 ${matchedCand?.name || matchedRes?.name || ''}`}
                                      style={{ width: '100%', height: '100%', objectFit: 'contain' }}
                                    />
                                  </div>
                                  <span className="text-[11px] text-muted-foreground">旧 v{oldVer ?? '—'}</span>
                                </div>
                                <ArrowRight className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                              </>
                            )}
                            <div className="flex flex-col items-center gap-0.5">
                              <div className="flex size-14 shrink-0 items-center justify-center overflow-hidden rounded border bg-muted/40">
                                {item.hasTempPreview ? (
                                  <AuthImg
                                    src={`/api/projects/${projectId}/materials/batches/${batch.id}/rows/${item.rowId}/preview`}
                                    alt={`新稿 ${item.filename}`}
                                    style={{ width: '100%', height: '100%', objectFit: 'contain' }}
                                  />
                                ) : (
                                  <FileIcon className="size-6 text-muted-foreground" aria-hidden="true" />
                                )}
                              </div>
                              <span className="text-[11px] text-muted-foreground">新稿</span>
                            </div>
                          </div>

                          <div className="min-w-0 space-y-0.5">
                            <p className="break-all text-xs font-medium leading-4" title={item.filename}>{item.filename}</p>
                            <p className="text-[11px] text-muted-foreground">
                              {formatBytes(item.size)}
                              {item.width && item.height ? ` · ${item.width}×${item.height}` : ''}
                            </p>
                          </div>
                        </div>
                      </th>

                      <td data-label="匹配结论与操作" className="min-w-[170px] space-y-2">
                        <div className="flex flex-wrap gap-1">
                          {item.classification === 'create' && <Badge variant="secondary">自动：新建</Badge>}
                          {item.classification === 'append_version' && <Badge>自动：追加版本</Badge>}
                          {item.classification === 'skip_duplicate' && <Badge variant="outline">内容重复 · 默认跳过</Badge>}
                          {item.classification === 'ambiguous' && (
                            <Badge variant="destructive">重名待定（{item.candidates.length} 候选）</Badge>
                          )}

                          {item.status === 'committed' && (
                            <Badge className="bg-emerald-600 text-white hover:bg-emerald-600">
                              <CheckCircle2 className="mr-1 size-3" /> 已入库 v{item.result?.version ?? 1}
                            </Badge>
                          )}
                          {item.status === 'skipped' && <Badge variant="outline">已跳过</Badge>}
                          {item.status === 'version_conflict' && (
                            <Badge variant="destructive">
                              <AlertTriangle className="mr-1 size-3" /> 版本冲突（最新 v{item.result?.latestVersion}）
                            </Badge>
                          )}
                          {item.status === 'failed' && <Badge variant="destructive">落库失败</Badge>}
                        </div>

                        {!isLocked && (
                          <Select
                            value={dec.action || 'unset'}
                            disabled={committing}
                            onValueChange={(v) => {
                              const nextAction = v === 'unset' ? '' : (v as RowDecision['action']);
                              const fallbackCand = item.candidates[0];
                              updateDecision(item.rowId, {
                                action: nextAction,
                                resourceId:
                                  nextAction === 'append_version'
                                    ? dec.resourceId || fallbackCand?.resourceId || resources[0]?.id || ''
                                    : dec.resourceId,
                                expectedCurrentVersion:
                                  nextAction === 'append_version'
                                    ? (dec.expectedCurrentVersion ?? fallbackCand?.latestVersion ?? null)
                                    : dec.expectedCurrentVersion,
                              });
                            }}
                          >
                            <SelectTrigger aria-label={`${item.filename} 处理动作`} className="h-9 text-xs">
                              <SelectValue placeholder="请选择处理动作" />
                            </SelectTrigger>
                            <SelectContent>
                              {item.classification === 'ambiguous' && <SelectItem value="unset">待人工选定</SelectItem>}
                              <SelectItem value="create">新建资料</SelectItem>
                              <SelectItem value="append_version">追加新版本</SelectItem>
                              <SelectItem value="skip">跳过</SelectItem>
                            </SelectContent>
                          </Select>
                        )}

                        {item.result?.error && item.status !== 'committed' && (
                          <div className="space-y-1.5 rounded border border-destructive/40 bg-destructive/5 p-2 text-xs text-destructive">
                            <p className="break-words">{item.result.error}</p>
                            {(item.status === 'version_conflict' || item.status === 'failed') && (
                              <Button
                                type="button"
                                size="sm"
                                variant="outline"
                                disabled={committing}
                                onClick={() => void submitCommit(true, item.rowId)}
                              >
                                <RefreshCw className="size-3.5" />
                                {item.status === 'version_conflict'
                                  ? `确认按最新 v${item.result.latestVersion} 重试`
                                  : '单行重试'}
                              </Button>
                            )}
                          </div>
                        )}
                      </td>

                      <td data-label="目标设置与规格" className="min-w-[210px] space-y-2">
                        {dec.action === 'create' && (
                          <div className="space-y-1.5">
                            <Input
                              aria-label={`${item.filename} 资料名称`}
                              disabled={isLocked || committing}
                              value={dec.name}
                              placeholder="资料名称"
                              className="h-9 text-xs"
                              onChange={(e) => updateDecision(item.rowId, { name: e.target.value })}
                            />
                            <Select
                              value={dec.typeId}
                              disabled={isLocked || committing}
                              onValueChange={(typeId) => updateDecision(item.rowId, { typeId })}
                            >
                              <SelectTrigger aria-label={`${item.filename} 目标分类`} className="h-9 text-xs">
                                <SelectValue placeholder="选择分类" />
                              </SelectTrigger>
                              <SelectContent>
                                {categories.map((c) => (
                                  <SelectItem key={c.id} value={c.id}>{categoryLabel(c.id, categories)}</SelectItem>
                                ))}
                              </SelectContent>
                            </Select>
                          </div>
                        )}

                        {dec.action === 'append_version' && (
                          <div className="space-y-1.5">
                            <Select
                              value={dec.resourceId || 'none'}
                              disabled={isLocked || committing}
                              onValueChange={(rid) => {
                                if (rid === 'none') return;
                                const cand = item.candidates.find((c) => c.resourceId === rid);
                                const resItem = resourceMap.get(rid);
                                updateDecision(item.rowId, {
                                  resourceId: rid,
                                  expectedCurrentVersion: cand?.latestVersion ?? resItem?.latestVersion ?? null,
                                });
                              }}
                            >
                              <SelectTrigger aria-label={`${item.filename} 目标资料`} className="h-9 text-xs">
                                <SelectValue placeholder="请选择目标资料" />
                              </SelectTrigger>
                              <SelectContent>
                                {item.candidates.map((c) => (
                                  <SelectItem key={c.resourceId} value={c.resourceId}>
                                    [候选] {c.name}（{categoryLabel(c.typeId, categories)} · v{c.latestVersion}）
                                  </SelectItem>
                                ))}
                                {resources
                                  .filter((r) => !item.candidates.some((c) => c.resourceId === r.id))
                                  .map((r) => (
                                    <SelectItem key={r.id} value={r.id}>
                                      {r.name}（{categoryLabel(r.typeId, categories)} · v{r.latestVersion}）
                                    </SelectItem>
                                  ))}
                              </SelectContent>
                            </Select>
                            {oldVer !== null && (
                              <p className="text-[11px] text-muted-foreground">
                                预计追加：v{oldVer} → v{oldVer + 1}
                              </p>
                            )}
                          </div>
                        )}

                        {dec.action === 'skip' && (
                          <p className="text-xs text-muted-foreground">
                            {item.classification === 'skip_duplicate'
                              ? `与现有资料 v${item.duplicateOfVersion ?? '—'} 内容完全一致，默认跳过不增版；如需另存可切换为「新建资料」。`
                              : '已选择跳过该文件。'}
                          </p>
                        )}

                        {dec.action === '' && (
                          <p className="text-xs text-amber-700 dark:text-amber-400">
                            跨分类重名或多候选，请先在左侧选择目标动作，再指定归属资料或改为新建。
                          </p>
                        )}

                        {(dec.action === 'create' || dec.action === 'append_version') && (
                          <div className="grid grid-cols-2 gap-1.5">
                            <Input
                              aria-label={`${item.filename} 规格组`}
                              disabled={isLocked || committing}
                              value={dec.specGroup}
                              placeholder="规格组（可选）"
                              className="h-8 text-xs"
                              onChange={(e) => updateDecision(item.rowId, { specGroup: e.target.value })}
                            />
                            <Input
                              aria-label={`${item.filename} 规格标签`}
                              disabled={isLocked || committing}
                              value={dec.specTag}
                              placeholder="规格标签（如 3:4）"
                              className="h-8 text-xs"
                              onChange={(e) => updateDecision(item.rowId, { specTag: e.target.value })}
                            />
                          </div>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-3">
            <div className="text-xs text-muted-foreground" role="status" aria-live="polite">
              已入库 {batch.summary.committed} · 已跳过 {batch.summary.skipped} · 待处理 {unresolvedCount}
            </div>
            <div className="flex flex-wrap gap-2">
              {unresolvedCount > 0 && (
                <Button type="button" variant="ghost" disabled={committing || cancelling} onClick={() => void cancelBatch()}>
                  取消剩余并关闭
                </Button>
              )}
              {unresolvedCount === 0 ? (
                <Button type="button" onClick={() => { resetAll(); onOpenChange(false); }}>
                  完成并关闭
                </Button>
              ) : (
                <>
                  {(batch.summary.version_conflict > 0 || batch.summary.failed > 0) && (
                    <Button
                      type="button"
                      variant="outline"
                      disabled={committing}
                      onClick={() => void submitCommit(true)}
                    >
                      <RefreshCw className="size-4" />
                      {committing ? '重试中…' : '重试冲突/失败项'}
                    </Button>
                  )}
                  <Button
                    type="button"
                    disabled={committing}
                    onClick={() => void submitCommit(false)}
                  >
                    {committing ? '正在入库…' : '确认入库'}
                  </Button>
                </>
              )}
            </div>
          </div>
        </div>
      )}
    </FormOverlay>
  );
}
