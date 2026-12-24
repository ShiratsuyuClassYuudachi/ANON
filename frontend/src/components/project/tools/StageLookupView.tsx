import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  ChevronDown,
  ChevronUp,
  Crosshair,
  Download,
  FileAudio2,
  Mic2,
  Pin,
  PinOff,
  Search,
  Wifi,
  WifiOff,
} from 'lucide-react';
import { toast } from 'sonner';
import { ApiError, api } from '@/api/client';
import { useAuth } from '@/auth';
import { fmtLocal } from '@/lib/datetime';
import {
  clearProjectStageCache,
  loadPinnedItemId,
  loadStageReleaseCache,
  savePinnedItemId,
  saveStageReleaseCache,
} from '@/lib/stageOfflineCache';
import type {
  StageReleaseAckSummary,
  StageReleaseSummary,
  StageReleaseSupersededData,
  StageReleaseViewItem,
  StageReleaseViewKind,
  StageReleaseViewResponse,
  StageRundown,
} from '@/types';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import ReleaseAckBanner from './ReleaseAckBanner';
import { computeSchedule, hhmm } from './rundownExport';

interface Props {
  projectId: string;
  rundownId: string;
  rundownName?: string;
  canManage: boolean;
  myPosts?: ('console' | 'stagehand')[];
  onBack: () => void;
  backLabel?: string;
}

const VIEW_LABEL: Record<StageReleaseViewKind, string> = {
  console: '控台视图',
  stagehand: '催场视图',
  public_summary: '精简总览',
};

const CHANGE_LABEL: Record<string, string> = {
  added: '新增',
  removed: '移出',
  reordered: '换序',
  media_replaced: '换文件',
  duration_changed: '改时长',
  cue_changed: '改提示',
};

function draftToPreviewView(draft: StageRundown): StageReleaseViewResponse {
  const scheduled = computeSchedule(draft.startAt, draft.items);
  return {
    release: {
      id: `draft:${draft.id}`,
      rundownId: draft.id,
      rundownName: draft.name,
      startAt: draft.startAt,
      releaseVersion: 0,
      releaseNote: '当前为草稿预览（尚未发布定稿）',
      warningAck: '',
      notifyPosts: [],
      basedOnReleaseVersion: null,
      publishedByName: '草稿预览',
      publishedAt: draft.updatedAt,
      changes: [],
      affectedFollowingCount: 0,
    },
    view: 'public_summary',
    items: scheduled.map((it, idx) => ({
      order: idx + 1,
      rundownItemId: it.id,
      signupCode: it.origin?.signupCode ?? '',
      name: it.name,
      durationMin: it.durationMin,
      changeoverMin: it.changeoverMin ?? 0,
      plannedStartAt: it.start.toISOString(),
      plannedEndAt: it.end.toISOString(),
      participantCns: it.participants.map((p) => p.cn),
      cueNote: it.cueNote ?? '',
      prevItemName: idx > 0 ? scheduled[idx - 1].name : '',
      nextItemName: idx + 1 < scheduled.length ? scheduled[idx + 1].name : '',
    })),
  };
}

export default function StageLookupView({
  projectId,
  rundownId,
  rundownName,
  canManage,
  myPosts = [],
  onBack,
  backLabel = '返回',
}: Props) {
  const { user } = useAuth();
  const userId = user?.id ?? '';
  const base = `/api/projects/${projectId}/stage-rundowns`;

  const allowedViews = useMemo<StageReleaseViewKind[]>(() => {
    const isConsole = canManage || myPosts.includes('console');
    const isStagehand = canManage || myPosts.includes('console') || myPosts.includes('stagehand');
    const list: StageReleaseViewKind[] = [];
    if (isConsole) list.push('console');
    if (isStagehand) list.push('stagehand');
    list.push('public_summary');
    return list;
  }, [canManage, myPosts]);

  const defaultView = useMemo<StageReleaseViewKind>(() => {
    if (myPosts.includes('stagehand') && !myPosts.includes('console') && !canManage) return 'stagehand';
    if (myPosts.includes('console') || canManage) return 'console';
    return allowedViews[0];
  }, [allowedViews, canManage, myPosts]);

  const [view, setView] = useState<StageReleaseViewKind>(defaultView);
  const [selectedVer, setSelectedVer] = useState<string>('latest');
  const [releases, setReleases] = useState<StageReleaseSummary[]>([]);
  const [data, setData] = useState<StageReleaseViewResponse | null>(null);
  const [draftMode, setDraftMode] = useState(false);
  const [unpublished, setUnpublished] = useState(false);
  const [loading, setLoading] = useState(true);
  const [errMsg, setErrMsg] = useState('');
  const [revokedErr, setRevokedErr] = useState('');

  const [isOffline, setIsOffline] = useState(!navigator.onLine);
  const [cachedSavedAt, setCachedSavedAt] = useState<string | null>(null);
  const [lastSyncedAt, setLastSyncedAt] = useState<string | null>(null);
  const [changesExpanded, setChangesExpanded] = useState(false);
  const [supersededBanner, setSupersededBanner] = useState<StageReleaseSupersededData | null>(null);

  const [query, setQuery] = useState('');
  const [pinnedItemId, setPinnedItemId] = useState<string | null>(() =>
    loadPinnedItemId(userId, projectId, rundownId),
  );
  const rowRefs = useRef<Map<string, HTMLElement>>(new Map());

  useEffect(() => {
    setPinnedItemId(loadPinnedItemId(userId, projectId, rundownId));
  }, [userId, projectId, rundownId]);

  useEffect(() => {
    const onOnline = () => setIsOffline(false);
    const onOffline = () => setIsOffline(true);
    const onSuperseded = (ev: Event) => {
      const detail = (ev as CustomEvent<StageReleaseSupersededData>).detail;
      if (detail && (!detail.rundownId || detail.rundownId === rundownId)) {
        setSupersededBanner(detail);
      }
    };
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    window.addEventListener('anon:stage-ack-superseded', onSuperseded);
    return () => {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
      window.removeEventListener('anon:stage-ack-superseded', onSuperseded);
    };
  }, [rundownId]);

  const loadReleaseList = useCallback(async () => {
    try {
      const res = await api<{ latestReleaseVersion: number; releases: StageReleaseSummary[] }>(
        `${base}/${rundownId}/releases`,
      );
      setReleases(res.releases);
    } catch {
      // 离线时不中断主视图
    }
  }, [base, rundownId]);

  const loadView = useCallback(
    async (targetVer: string, targetView: StageReleaseViewKind) => {
      setLoading(true);
      setErrMsg('');
      setRevokedErr('');
      setDraftMode(false);
      setUnpublished(false);
      try {
        const res = await api<StageReleaseViewResponse>(
          `${base}/${rundownId}/releases/${targetVer}?view=${targetView}`,
        );
        setData(res);
        setIsOffline(false);
        setCachedSavedAt(null);
        setLastSyncedAt(new Date().toISOString());
        if (targetVer === 'latest' || targetVer === String(res.ackSummary?.latestReleaseVersion ?? 0)) {
          saveStageReleaseCache(userId, projectId, rundownId, targetView, res);
        }
      } catch (e) {
        if (e instanceof ApiError) {
          if (e.status === 403) {
            clearProjectStageCache(projectId);
            setData(null);
            setRevokedErr('你的该岗位查看权限已变更或被撤销，本地离线定稿缓存已自动清除。');
            return;
          }
          if (e.status === 404 && targetVer === 'latest') {
            setData(null);
            setUnpublished(true);
            return;
          }
          setErrMsg(e.message);
          return;
        }
        // 网络错误 / 离线降级：仅读当前账号隔离缓存
        setIsOffline(true);
        const cached = loadStageReleaseCache(userId, projectId, rundownId, targetView);
        if (cached) {
          setData(cached.data);
          setCachedSavedAt(cached.savedAt);
          setLastSyncedAt(cached.savedAt);
        } else {
          setData(null);
          setErrMsg('当前处于离线状态，且本机尚未保存该视角的定稿缓存。');
        }
      } finally {
        setLoading(false);
      }
    },
    [base, projectId, rundownId, userId],
  );

  useEffect(() => {
    void loadReleaseList();
  }, [loadReleaseList]);

  useEffect(() => {
    void loadView(selectedVer, view);
  }, [loadView, selectedVer, view]);

  const loadDraftPreview = async () => {
    setLoading(true);
    setErrMsg('');
    try {
      const res = await api<{ rundown: StageRundown }>(`${base}/${rundownId}`);
      setData(draftToPreviewView(res.rundown));
      setDraftMode(true);
      setUnpublished(false);
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setLoading(false);
    }
  };

  const handleSaveOffline = () => {
    if (!data || draftMode) return;
    const saved = saveStageReleaseCache(userId, projectId, rundownId, view, data);
    if (saved) {
      setCachedSavedAt(saved.savedAt);
      toast.success(`已离线保存第 ${data.release.releaseVersion} 版（${VIEW_LABEL[view]}）`);
    } else {
      toast.error('本地存储空间不足，离线保存失败');
    }
  };

  const handleAckUpdated = (next: StageReleaseAckSummary) => {
    setData((prev) => {
      if (!prev) return prev;
      const updated = { ...prev, ackSummary: next };
      if (selectedVer === 'latest' || Number(selectedVer) === next.latestReleaseVersion) {
        saveStageReleaseCache(userId, projectId, rundownId, view, updated);
      }
      return updated;
    });
  };

  const handleJumpLatest = () => {
    setSupersededBanner(null);
    setSelectedVer('latest');
    void loadReleaseList();
    void loadView('latest', view);
  };

  const togglePin = (itemId: string) => {
    const next = pinnedItemId === itemId ? null : itemId;
    setPinnedItemId(next);
    savePinnedItemId(userId, projectId, rundownId, next);
  };

  const items = data?.items ?? [];
  const filteredItems = useMemo(() => {
    const kw = query.trim().toLowerCase();
    if (!kw) return items;
    return items.filter(
      (it) =>
        it.name.toLowerCase().includes(kw) ||
        it.signupCode.toLowerCase().includes(kw) ||
        it.participantCns.some((cn) => cn.toLowerCase().includes(kw)),
    );
  }, [items, query]);

  const pinnedIndex = useMemo(() => {
    if (!pinnedItemId) return -1;
    return items.findIndex((it) => it.rundownItemId === pinnedItemId);
  }, [items, pinnedItemId]);

  const scrollToItem = (itemId: string) => {
    const el = rowRefs.current.get(itemId);
    if (el) el.scrollIntoView({ behavior: 'smooth', block: 'center' });
  };

  const locateCurrentPlanned = () => {
    if (items.length === 0) return;
    const nowMs = Date.now();
    let hit = items.find((it) => {
      const s = new Date(it.plannedStartAt).getTime();
      const e = new Date(it.plannedEndAt).getTime();
      return s <= nowMs && nowMs <= e;
    });
    if (!hit) {
      hit = items.find((it) => new Date(it.plannedStartAt).getTime() >= nowMs) ?? items[items.length - 1];
    }
    setQuery('');
    setPinnedItemId(hit.rundownItemId);
    savePinnedItemId(userId, projectId, rundownId, hit.rundownItemId);
    toast.info(`已按计划时段定位至 #${hit.order} ${hit.name}（纯本机定位，未开启计时）`);
    requestAnimationFrame(() => scrollToItem(hit!.rundownItemId));
  };

  const shiftPin = (delta: number) => {
    if (items.length === 0) return;
    const nextIdx =
      pinnedIndex < 0 ? 0 : Math.min(items.length - 1, Math.max(0, pinnedIndex + delta));
    const target = items[nextIdx];
    setPinnedItemId(target.rundownItemId);
    savePinnedItemId(userId, projectId, rundownId, target.rundownItemId);
    requestAnimationFrame(() => scrollToItem(target.rundownItemId));
  };

  const title = data?.release.rundownName || rundownName || '舞台定稿查表';
  const relVer = data?.release.releaseVersion ?? 0;

  return (
    <div className="mx-auto max-w-3xl space-y-3 pb-10">
      {/* 顶栏 */}
      <div className="space-y-2 border-b pb-3">
        <div className="flex flex-col gap-1.5 sm:flex-row sm:items-center sm:gap-2">
          <Button variant="ghost" size="sm" className="-ml-2 h-9 w-fit px-2" onClick={onBack}>
            <ArrowLeft className="mr-1 size-4" /> {backLabel}
          </Button>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="truncate text-lg font-bold tracking-tight">{title}</h2>
              {draftMode ? (
                <Badge variant="warning-soft">草稿预览 · 尚未定稿</Badge>
              ) : relVer > 0 ? (
                <Badge variant="success">第 {relVer} 版定稿</Badge>
              ) : null}
              {isOffline ? (
                <Badge variant="warning">
                  <WifiOff className="mr-1 size-3" /> 离线模式
                </Badge>
              ) : (
                <Badge variant="outline">
                  <Wifi className="mr-1 size-3" /> 在线
                </Badge>
              )}
            </div>
            {(cachedSavedAt || lastSyncedAt) && (
              <p className="text-xs text-muted-foreground">
                最后同步 {fmtLocal(cachedSavedAt || lastSyncedAt!)} · 免计时极速查表（不写执行实际时间）
              </p>
            )}
          </div>
        </div>

        {/* 离线与版本提示条 */}
        {isOffline && data && !draftMode && (
          <div className="flex items-start gap-2 rounded-md border border-warning bg-warning/10 px-3 py-2 text-xs text-foreground">
            <WifiOff className="mt-0.5 size-4 shrink-0 text-warning" />
            <span>
              离线模式 · 最后同步第 {relVer} 版
              {cachedSavedAt ? `（${hhmm(new Date(cachedSavedAt))}）` : ''}。此刻确认回执将暂存本机，联网后先核对最新版本再提交。
            </span>
          </div>
        )}

        {/* 旧版回执被拦截提示 */}
        {supersededBanner && (
          <div className="space-y-2 rounded-md border border-destructive bg-destructive/10 p-3 text-xs">
            <div className="flex items-start gap-2">
              <AlertTriangle className="mt-0.5 size-4 shrink-0 text-destructive" />
              <div className="min-w-0 flex-1 space-y-1">
                <p className="font-semibold text-destructive">
                  离线/旧版回执已被拦截：已发布更新的第 {supersededBanner.latestReleaseVersion} 版定稿
                </p>
                <p className="text-muted-foreground">
                  {supersededBanner.message ||
                    `第 ${supersededBanner.targetVersion ?? ''} 版回执不能消除第 ${supersededBanner.latestAffectedVersion} 版的待确认提醒，请查看新差异后重新确认。`}
                </p>
                {supersededBanner.latestChanges.length > 0 && (
                  <ul className="list-inside list-disc space-y-0.5 pt-1 text-foreground">
                    {supersededBanner.latestChanges.slice(0, 5).map((c, idx) => (
                      <li key={`${c.rundownItemId}-${idx}`}>
                        [{CHANGE_LABEL[c.kind] ?? c.kind}] {c.summary}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>
            <Button type="button" size="sm" className="h-8 text-xs" onClick={handleJumpLatest}>
              立即切换至第 {supersededBanner.latestReleaseVersion || '最新'} 版核对
            </Button>
          </div>
        )}

        {/* 控件行：视角 + 版本 + 离线保存 */}
        {!revokedErr && !unpublished && (
          <div className="flex flex-wrap items-center gap-2">
            {!draftMode && allowedViews.length > 1 && (
              <div className="flex flex-wrap gap-1">
                {allowedViews.map((v) => (
                  <Button
                    key={v}
                    type="button"
                    size="sm"
                    variant={view === v ? 'default' : 'outline'}
                    className="h-9 px-3 text-xs"
                    onClick={() => setView(v)}
                  >
                    {VIEW_LABEL[v]}
                  </Button>
                ))}
              </div>
            )}
            {!draftMode && releases.length > 0 && (
              <Select value={selectedVer} onValueChange={setSelectedVer}>
                <SelectTrigger className="h-9 w-[150px] text-xs" aria-label="切换定稿版本">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="latest">最新（v{releases[0].releaseVersion}）</SelectItem>
                  {releases.map((r) => (
                    <SelectItem key={r.id} value={String(r.releaseVersion)}>
                      第 {r.releaseVersion} 版 · {r.publishedAt ? hhmm(new Date(r.publishedAt)) : '—'}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
            {!draftMode && data && (
              <Button type="button" variant="outline" size="sm" className="h-9 px-3 text-xs" onClick={handleSaveOffline}>
                <Download className="mr-1 size-3.5" /> 离线保存本岗定稿
              </Button>
            )}
          </div>
        )}
      </div>

      {/* 错误 / 撤权 / 未发布态 */}
      {revokedErr && (
        <div className="rounded-lg border border-destructive/40 bg-destructive/5 p-6 text-center text-sm text-destructive">
          {revokedErr}
        </div>
      )}

      {!revokedErr && unpublished && (
        <div className="space-y-3 rounded-lg border border-dashed p-6 text-center">
          <p className="text-base font-medium">尚未发布定稿</p>
          <p className="text-sm text-muted-foreground">
            负责人发布第 1 版定稿后，控台与催场可在此免计时极速查表并提交双岗回执。
          </p>
          {canManage && (
            <Button type="button" variant="outline" size="sm" onClick={() => void loadDraftPreview()}>
              预览草稿（仅供管理者）
            </Button>
          )}
        </div>
      )}

      {!revokedErr && !unpublished && loading && !data && (
        <div className="space-y-2">
          <Skeleton className="h-20 w-full" />
          <Skeleton className="h-24 w-full" />
          <Skeleton className="h-24 w-full" />
        </div>
      )}

      {!revokedErr && !unpublished && errMsg && !data && (
        <div className="rounded-lg border border-destructive/30 p-6 text-center text-sm text-destructive">
          {errMsg}
        </div>
      )}

      {/* 主体内容 */}
      {!revokedErr && !unpublished && data && (
        <>
          {/* 最近变更摘要条 */}
          {!draftMode && data.release.changes.length > 0 && (
            <div className="rounded-md border bg-muted/20 px-3 py-2">
              <button
                type="button"
                className="flex w-full items-center justify-between gap-2 text-left text-xs font-medium"
                onClick={() => setChangesExpanded((v) => !v)}
              >
                <span>
                  本版变更摘要（{data.release.changes.length} 项）
                  {data.release.releaseNote ? ` · ${data.release.releaseNote}` : ''}
                </span>
                {changesExpanded ? <ChevronUp className="size-4 shrink-0" /> : <ChevronDown className="size-4 shrink-0" />}
              </button>
              {changesExpanded && (
                <ul className="mt-2 space-y-1 border-t pt-2 text-xs text-muted-foreground">
                  {data.release.changes.map((c, idx) => (
                    <li key={`${c.rundownItemId}-${idx}`} className="flex flex-wrap items-center gap-1.5">
                      <Badge variant="outline" className="text-[11px]">
                        {CHANGE_LABEL[c.kind] ?? c.kind}
                      </Badge>
                      <span className="font-medium text-foreground">{c.summary}</span>
                      {c.detail && <span>· {c.detail}</span>}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}

          {/* 双岗变更回执 */}
          {!draftMode && data.ackSummary && (
            <ReleaseAckBanner
              projectId={projectId}
              rundownId={rundownId}
              userId={userId}
              releaseVersion={data.release.releaseVersion}
              ackSummary={data.ackSummary}
              offline={isOffline}
              onAckUpdated={handleAckUpdated}
              onSuperseded={setSupersededBanner}
            />
          )}

          {/* 极速搜索 & 本机定位 */}
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
            <div className="relative flex-1">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="搜编号（S1）、节目名或演员 CN"
                aria-label="搜索节目"
                className="h-10 pl-8 text-sm"
              />
            </div>
            <Button type="button" variant="outline" size="sm" className="h-10 w-full px-3 text-xs sm:w-auto" onClick={locateCurrentPlanned}>
              <Crosshair className="mr-1 size-3.5" /> 定位当前计划时段
            </Button>
          </div>

          {pinnedIndex >= 0 && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-primary/40 bg-primary/5 px-3 py-1.5 text-xs">
              <span className="min-w-0 truncate">
                已本机固定：<strong>#{items[pinnedIndex].order} {items[pinnedIndex].name}</strong>（高亮前后各 2 项，不写库）
              </span>
              <div className="flex shrink-0 items-center gap-1">
                <Button type="button" variant="ghost" size="icon" className="h-7 w-7" aria-label="上移固定行" onClick={() => shiftPin(-1)}>
                  <ArrowUp className="size-3.5" />
                </Button>
                <Button type="button" variant="ghost" size="icon" className="h-7 w-7" aria-label="下移固定行" onClick={() => shiftPin(1)}>
                  <ArrowDown className="size-3.5" />
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-7 px-2 text-xs"
                  onClick={() => togglePin(items[pinnedIndex].rundownItemId)}
                >
                  取消固定
                </Button>
              </div>
            </div>
          )}

          {/* 节目查表列表 */}
          {filteredItems.length === 0 ? (
            <div className="rounded-lg border border-dashed py-10 text-center text-sm text-muted-foreground">
              {query.trim() ? `未找到匹配「${query.trim()}」的节目` : '本版暂无节目'}
            </div>
          ) : (
            <div className="space-y-2.5">
              {filteredItems.map((it) => {
                const origIdx = items.findIndex((x) => x.rundownItemId === it.rundownItemId);
                const isPinned = pinnedItemId === it.rundownItemId;
                const isNearby =
                  pinnedIndex >= 0 && !isPinned && Math.abs(origIdx - pinnedIndex) <= 2;
                return (
                  <LookupItemCard
                    key={it.rundownItemId}
                    refEl={(el) => {
                      if (el) rowRefs.current.set(it.rundownItemId, el);
                      else rowRefs.current.delete(it.rundownItemId);
                    }}
                    item={it}
                    view={draftMode ? 'public_summary' : view}
                    isPinned={isPinned}
                    isNearby={isNearby}
                    onTogglePin={() => togglePin(it.rundownItemId)}
                  />
                );
              })}
            </div>
          )}
        </>
      )}
    </div>
  );
}

function LookupItemCard({
  item: it,
  view,
  isPinned,
  isNearby,
  onTogglePin,
  refEl,
}: {
  item: StageReleaseViewItem;
  view: StageReleaseViewKind;
  isPinned: boolean;
  isNearby: boolean;
  onTogglePin: () => void;
  refEl: (el: HTMLElement | null) => void;
}) {
  const start = new Date(it.plannedStartAt);
  const end = new Date(it.plannedEndAt);
  const spec = it.productionSpec;

  return (
    <article
      ref={refEl}
      className={`space-y-2 rounded-lg border p-3 transition-colors ${
        isPinned
          ? 'border-2 border-primary bg-primary/5'
          : isNearby
            ? 'border-primary/40 bg-muted/30'
            : 'bg-background'
      }`}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="font-mono text-sm font-bold text-primary tabular-nums">#{String(it.order).padStart(2, '0')}</span>
            <Badge variant="secondary" className="font-mono text-xs tabular-nums">
              {hhmm(start)}–{hhmm(end)}
            </Badge>
            {it.signupCode && (
              <Badge variant="outline" className="font-mono text-xs">
                {it.signupCode}
              </Badge>
            )}
            {isPinned && <Badge>当前固定</Badge>}
            {isNearby && <Badge variant="outline">邻近提示</Badge>}
          </div>
          <h3 className="wrap-anywhere text-base font-bold leading-snug">{it.name}</h3>
          <p className="text-xs text-muted-foreground tabular-nums">
            计划 {it.durationMin} 分钟
            {it.changeoverMin > 0 ? ` · 换台 ${it.changeoverMin} 分钟` : ''}
            {it.participantCns.length > 0 ? ` · 演员：${it.participantCns.join('、')}` : ''}
          </p>
        </div>
        <Button
          type="button"
          variant={isPinned ? 'default' : 'outline'}
          size="icon"
          className="h-9 w-9 shrink-0"
          aria-label={isPinned ? `取消固定 ${it.name}` : `固定为当前行 ${it.name}`}
          onClick={onTogglePin}
        >
          {isPinned ? <PinOff className="size-4" /> : <Pin className="size-4" />}
        </Button>
      </div>

      {view === 'console' && (
        <div className="space-y-1.5 rounded-md bg-muted/30 p-2.5 text-xs">
          {(it.deliverables?.length ?? 0) > 0 || (it.manualAttachments?.length ?? 0) > 0 ? (
            <div className="space-y-1">
              {(it.deliverables ?? []).map((d) => (
                <div key={d.deliverableId} className="flex flex-wrap items-center gap-1.5">
                  <FileAudio2 className="size-3.5 shrink-0 text-success" />
                  <span className="font-medium break-all">{d.packFilename}</span>
                  <Badge variant="success" className="text-[10px]">
                    v{d.version}
                  </Badge>
                </div>
              ))}
              {(it.manualAttachments ?? []).map((a) => (
                <div key={a.fileId} className="flex flex-wrap items-center gap-1.5 text-muted-foreground">
                  <span className="break-all">附件：{a.packFilename}</span>
                </div>
              ))}
            </div>
          ) : (
            <p className="text-muted-foreground">本项无锁定播放件</p>
          )}
          <div className="flex flex-wrap gap-x-3 gap-y-1 pt-0.5 text-foreground">
            {spec?.cueStart && <span>起播：{spec.cueStart}</span>}
            {spec?.fadeOut && <span>淡出：{spec.fadeOut}</span>}
            {spec?.micCount !== null && spec?.micCount !== undefined && (
              <span className="inline-flex items-center gap-0.5">
                <Mic2 className="size-3" /> {spec.micCount} 麦
              </span>
            )}
            {it.cueNote && <span className="font-medium text-primary">控台提示：{it.cueNote}</span>}
          </div>
        </div>
      )}

      {view === 'stagehand' && (
        <div className="space-y-1 rounded-md bg-muted/30 p-2.5 text-xs">
          <div className="flex flex-wrap gap-x-3 gap-y-1">
            {it.entryDirection && <span>上下场：<strong>{it.entryDirection}</strong></span>}
            {it.changeoverNote && <span>换装/换台：{it.changeoverNote}</span>}
            {(it.deliverableRequiredCount ?? 0) > 0 && (
              <span>
                正式件就绪：{it.deliverableReadyCount ?? 0}/{it.deliverableRequiredCount}
              </span>
            )}
          </div>
          {it.nextItemName && (
            <p className="text-muted-foreground">
              下一组催场提示：<strong className="text-foreground">{it.nextItemName}</strong>
            </p>
          )}
        </div>
      )}
    </article>
  );
}
