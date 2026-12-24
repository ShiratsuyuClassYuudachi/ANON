import { useCallback, useEffect, useMemo, useState } from 'react';
import { Check, Download, FileCode2, FileText, Image, RotateCcw } from 'lucide-react';
import { toast } from 'sonner';
import { api, downloadFile } from '../../../api/client';
import { fmtLocal } from '../../../lib/datetime';
import type {
  StageReleaseMediaPackResponse,
  StageReleaseSummary,
  StageReleaseViewKind,
  StageReleaseViewResponse,
} from '../../../types';
import { FormOverlay } from '@/components/FormOverlay';
import { formatFileSize } from '@/components/stage/stageDuration';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import {
  downloadTextFile,
  exportMediaPackManifest,
  exportReleaseRoleImage,
  exportReleaseRoleText,
  hhmm,
} from './rundownExport';

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  base: string;
  rundownId: string;
  canManage: boolean;
  isConsole: boolean;
  isStagehand: boolean;
  onRequestRollback?: (version: number) => void;
}

const SYNC_ACTION_META = {
  download: { label: '需下载', variant: 'destructive' as const },
  rename_only: { label: '仅重命名 0B', variant: 'warning-soft' as const },
  unchanged: { label: '无变化', variant: 'outline' as const },
};

const VIEW_LABEL: Record<StageReleaseViewKind, string> = {
  console: '控台版',
  stagehand: '催场版',
  public_summary: '发群精简版',
};

export default function ConsoleMediaPackDialog({
  open,
  onOpenChange,
  base,
  rundownId,
  canManage,
  isConsole,
  isStagehand,
  onRequestRollback,
}: Props) {
  const canConsole = canManage || isConsole;
  const canStagehand = canManage || isConsole || isStagehand;

  const allowedViews = useMemo<StageReleaseViewKind[]>(() => {
    const arr: StageReleaseViewKind[] = [];
    if (canConsole) arr.push('console');
    if (canStagehand) arr.push('stagehand');
    arr.push('public_summary');
    return arr;
  }, [canConsole, canStagehand]);

  const [releases, setReleases] = useState<StageReleaseSummary[]>([]);
  const [selectedVer, setSelectedVer] = useState<string>('');
  const [compareTo, setCompareTo] = useState<string>('auto');
  const [activeTab, setActiveTab] = useState<'pack' | 'role'>(canConsole ? 'pack' : 'role');
  const [roleView, setRoleView] = useState<StageReleaseViewKind>(allowedViews[0]);

  const [pack, setPack] = useState<StageReleaseMediaPackResponse | null>(null);
  const [viewData, setViewData] = useState<StageReleaseViewResponse | null>(null);
  const [loadingPack, setLoadingPack] = useState(false);
  const [loadingView, setLoadingView] = useState(false);
  const [downloadingAll, setDownloadingAll] = useState(false);

  const syncedStorageKey = `anon-mediapack-synced:${rundownId}`;
  const [syncedHashes, setSyncedHashes] = useState<Set<string>>(() => {
    try {
      const raw = localStorage.getItem(syncedStorageKey);
      return raw ? new Set(JSON.parse(raw) as string[]) : new Set();
    } catch {
      return new Set();
    }
  });

  const markHashSynced = (sha: string) => {
    if (!sha) return;
    setSyncedHashes((prev) => {
      const next = new Set(prev);
      next.add(sha);
      try {
        localStorage.setItem(syncedStorageKey, JSON.stringify([...next]));
      } catch {
        /* 忽略存储异常 */
      }
      return next;
    });
  };

  useEffect(() => {
    if (!open) return;
    setActiveTab(canConsole ? 'pack' : 'role');
    setRoleView(allowedViews[0]);
    void api<{ latestReleaseVersion: number; releases: StageReleaseSummary[] }>(`${base}/${rundownId}/releases`)
      .then((res) => {
        setReleases(res.releases);
        if (res.releases.length > 0) {
          setSelectedVer(String(res.releases[0].releaseVersion));
          setCompareTo('auto');
        } else {
          setSelectedVer('');
        }
      })
      .catch((err) => toast.error((err as Error).message));
  }, [open, base, rundownId, canConsole, allowedViews]);

  const loadPack = useCallback(async () => {
    if (!selectedVer || !canConsole) return;
    setLoadingPack(true);
    try {
      const qs = compareTo !== 'auto' && compareTo !== 'none' ? `?compareTo=${compareTo}` : compareTo === 'none' ? '?compareTo=0' : '';
      const res = await api<StageReleaseMediaPackResponse>(`${base}/${rundownId}/releases/${selectedVer}/media-pack${qs}`);
      setPack(res);
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setLoadingPack(false);
    }
  }, [base, rundownId, selectedVer, compareTo, canConsole]);

  const loadRoleView = useCallback(async () => {
    if (!selectedVer) return;
    setLoadingView(true);
    try {
      const res = await api<StageReleaseViewResponse>(`${base}/${rundownId}/releases/${selectedVer}?view=${roleView}`);
      setViewData(res);
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setLoadingView(false);
    }
  }, [base, rundownId, selectedVer, roleView]);

  useEffect(() => {
    if (!open || !selectedVer) return;
    if (activeTab === 'pack') void loadPack();
    else void loadRoleView();
  }, [open, selectedVer, activeTab, loadPack, loadRoleView]);

  const handleDownloadOne = async (fileId: string, packFilename: string, sha256: string) => {
    try {
      await downloadFile(fileId, packFilename);
      markHashSynced(sha256);
    } catch (err) {
      toast.error((err as Error).message);
    }
  };

  const handleDownloadAllChanged = async () => {
    if (!pack) return;
    const targets = pack.files.filter((f) => f.syncAction === 'download');
    if (targets.length === 0) {
      toast.success('没有需要重新下载的变更文件');
      return;
    }
    setDownloadingAll(true);
    try {
      for (const f of targets) {
        await downloadFile(f.fileId, f.packFilename);
        markHashSynced(f.sha256);
      }
      toast.success(`已逐件发起下载 ${targets.length} 份变化文件`);
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setDownloadingAll(false);
    }
  };

  const selectedSummary = releases.find((r) => String(r.releaseVersion) === selectedVer) ?? null;

  return (
    <FormOverlay open={open} onOpenChange={onOpenChange} title="定稿播放包与分岗导出" size="wide">
      <div className="max-h-[74vh] space-y-4 overflow-y-auto pr-1">
        {releases.length === 0 ? (
          <p className="rounded-md border border-dashed py-8 text-center text-sm text-muted-foreground">
            尚未发布定稿快照，请先点击「发布定稿」锁定版本。
          </p>
        ) : (
          <>
            {/* 版本与模式切换 */}
            <div className="flex flex-wrap items-end justify-between gap-3 border-b pb-3">
              <div className="flex flex-wrap items-end gap-3">
                <div className="w-52 space-y-1">
                  <Label htmlFor="mp-ver">定稿版本</Label>
                  <Select value={selectedVer} onValueChange={setSelectedVer}>
                    <SelectTrigger id="mp-ver">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {releases.map((r, i) => (
                        <SelectItem key={r.id} value={String(r.releaseVersion)}>
                          第 {r.releaseVersion} 版{i === 0 ? '（最新）' : ''} · {r.itemCount} 节目
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>

                {activeTab === 'pack' && canConsole && releases.length > 1 && (
                  <div className="w-44 space-y-1">
                    <Label htmlFor="mp-cmp">增量对比基准</Label>
                    <Select value={compareTo} onValueChange={setCompareTo}>
                      <SelectTrigger id="mp-cmp">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="auto">默认对比上一版</SelectItem>
                        <SelectItem value="none">全量下载视图</SelectItem>
                        {releases
                          .filter((r) => String(r.releaseVersion) !== selectedVer)
                          .map((r) => (
                            <SelectItem key={`cmp-${r.id}`} value={String(r.releaseVersion)}>
                              对比第 {r.releaseVersion} 版
                            </SelectItem>
                          ))}
                      </SelectContent>
                    </Select>
                  </div>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                {canManage && selectedSummary && releases[0]?.releaseVersion !== selectedSummary.releaseVersion && onRequestRollback && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => {
                      onOpenChange(false);
                      onRequestRollback(selectedSummary.releaseVersion);
                    }}
                  >
                    <RotateCcw className="size-3.5" /> 基于 v{selectedSummary.releaseVersion} 回退发布
                  </Button>
                )}
              </div>
            </div>

            {selectedSummary && (
              <p className="text-xs text-muted-foreground">
                第 {selectedSummary.releaseVersion} 版 · 由 {selectedSummary.publishedByName} 发布于{' '}
                {selectedSummary.publishedAt ? fmtLocal(selectedSummary.publishedAt, true) : '—'}
                {selectedSummary.basedOnReleaseVersion ? `（回退基于 v${selectedSummary.basedOnReleaseVersion}）` : ''}
                {selectedSummary.releaseNote ? ` · ${selectedSummary.releaseNote}` : ''}
              </p>
            )}

            {/* 主 tab 切换 */}
            <div className="flex flex-wrap gap-1.5">
              {canConsole && (
                <Button
                  type="button"
                  size="sm"
                  variant={activeTab === 'pack' ? 'default' : 'outline'}
                  onClick={() => setActiveTab('pack')}
                >
                  按出场序增量播放包
                </Button>
              )}
              <Button
                type="button"
                size="sm"
                variant={activeTab === 'role' ? 'default' : 'outline'}
                onClick={() => setActiveTab('role')}
              >
                分岗脱敏导出
              </Button>
            </div>

            {/* 增量播放包 */}
            {activeTab === 'pack' && canConsole && (
              loadingPack && !pack ? (
                <Skeleton className="h-40 w-full" />
              ) : pack ? (
                <div className="space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border bg-muted/30 px-3 py-2.5 text-xs">
                    <div className="flex flex-wrap items-center gap-2 tabular-nums">
                      <span>共 {pack.summary.totalFiles} 份文件</span>
                      <Badge variant={pack.summary.downloadCount > 0 ? 'destructive' : 'outline'}>
                        需下载 {pack.summary.downloadCount}（{formatFileSize(pack.summary.downloadBytes)}）
                      </Badge>
                      <Badge variant={pack.summary.renameOnlyCount > 0 ? 'warning-soft' : 'outline'}>
                        仅重命名 {pack.summary.renameOnlyCount}（0B）
                      </Badge>
                      <Badge variant="outline">无变化 {pack.summary.unchangedCount}</Badge>
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      <Button
                        type="button"
                        size="sm"
                        className="h-7 px-2.5 text-xs"
                        disabled={downloadingAll || pack.summary.downloadCount === 0}
                        onClick={() => void handleDownloadAllChanged()}
                      >
                        <Download className="size-3.5" />
                        {downloadingAll ? '下载中…' : `下载变化文件 (${pack.summary.downloadCount})`}
                      </Button>
                    </div>
                  </div>

                  {/* 清单与重命名脚本导出 */}
                  <div className="flex flex-wrap gap-1.5 text-xs">
                    <Button type="button" size="sm" variant="outline" className="h-7 px-2 text-xs" onClick={() => exportMediaPackManifest(pack, 'json')}>
                      <FileCode2 className="size-3.5" /> 导出清单 JSON
                    </Button>
                    <Button type="button" size="sm" variant="outline" className="h-7 px-2 text-xs" onClick={() => exportMediaPackManifest(pack, 'csv')}>
                      <FileText className="size-3.5" /> 导出清单 CSV
                    </Button>
                    <Button type="button" size="sm" variant="outline" className="h-7 px-2 text-xs" onClick={() => exportMediaPackManifest(pack, 'txt')}>
                      <FileText className="size-3.5" /> 导出清单 TXT
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="h-7 px-2 text-xs"
                      onClick={() => downloadTextFile(pack.renameScripts.sh, `rename-v${pack.releaseVersion}.sh`)}
                    >
                      下载重命名 .sh
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="h-7 px-2 text-xs"
                      onClick={() => downloadTextFile(pack.renameScripts.bat, `rename-v${pack.releaseVersion}.bat`)}
                    >
                      下载重命名 .bat
                    </Button>
                  </div>

                  {pack.files.length === 0 ? (
                    <p className="rounded-md border border-dashed py-6 text-center text-xs text-muted-foreground">
                      本版定稿无锁定的正式件或节目附件
                    </p>
                  ) : (
                    <div className="divide-y rounded-md border text-xs">
                      {pack.files.map((f, i) => {
                        const meta = SYNC_ACTION_META[f.syncAction];
                        const isLocalSynced = Boolean(f.sha256 && syncedHashes.has(f.sha256));
                        return (
                          <div key={`${f.fileId}-${i}`} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5">
                            <div className="min-w-0 flex-1 space-y-0.5">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <Badge variant={meta.variant} className="text-[10px]">{meta.label}</Badge>
                                <span className="break-all font-mono font-medium">{f.packFilename}</span>
                                {isLocalSynced && (
                                  <Badge variant="outline" className="border-success/50 text-[10px] text-success">
                                    <Check className="mr-0.5 size-2.5" /> 本机已下
                                  </Badge>
                                )}
                              </div>
                              <p className="tabular-nums text-muted-foreground">
                                #{f.order} {f.signupCode ? `${f.signupCode} ` : ''}{f.itemName} · {f.title}
                                {f.version !== null ? ` v${f.version}` : ''} · {formatFileSize(f.size)}
                                {f.sha256 ? ` · sha256:${f.sha256.slice(0, 10)}` : ''}
                              </p>
                              {f.syncAction === 'rename_only' && f.previousPackFilename && (
                                <p className="text-[11px] text-warning">
                                  原名：{f.previousPackFilename}（仅需改名，无需重下）
                                </p>
                              )}
                              {(f.cueStart || f.fadeOut) && (
                                <p className="text-[11px] text-primary">
                                  {f.cueStart ? `起播：${f.cueStart}` : ''}
                                  {f.cueStart && f.fadeOut ? ' · ' : ''}
                                  {f.fadeOut ? `收尾：${f.fadeOut}` : ''}
                                </p>
                              )}
                            </div>
                            <Button
                              type="button"
                              size="sm"
                              variant={f.syncAction === 'download' ? 'default' : 'outline'}
                              className="h-7 shrink-0 px-2.5 text-xs"
                              onClick={() => void handleDownloadOne(f.fileId, f.packFilename, f.sha256)}
                            >
                              <Download className="size-3.5" /> 下载
                            </Button>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              ) : null
            )}

            {/* 分岗脱敏预览与导出 */}
            {activeTab === 'role' && (
              <div className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap gap-1.5">
                    {allowedViews.map((v) => (
                      <Button
                        key={v}
                        type="button"
                        size="sm"
                        variant={roleView === v ? 'secondary' : 'outline'}
                        onClick={() => setRoleView(v)}
                      >
                        {VIEW_LABEL[v]}
                      </Button>
                    ))}
                  </div>
                  {viewData && (
                    <div className="flex flex-wrap gap-1.5">
                      <Button type="button" size="sm" variant="outline" className="h-7 px-2.5 text-xs" onClick={() => exportReleaseRoleText(viewData)}>
                        <FileText className="size-3.5" /> 导出文本
                      </Button>
                      <Button type="button" size="sm" variant="outline" className="h-7 px-2.5 text-xs" onClick={() => exportReleaseRoleImage(viewData)}>
                        <Image className="size-3.5" /> 导出 PNG
                      </Button>
                    </div>
                  )}
                </div>

                {loadingView && !viewData ? (
                  <Skeleton className="h-40 w-full" />
                ) : viewData ? (
                  <div className="space-y-2">
                    <p className="text-xs text-muted-foreground">
                      以下视图已按岗位严格脱敏：不含演员联系方式、内部备注、评审意见与试演视频
                      {viewData.view === 'stagehand' ? '（且不含播放件下载直链）' : ''}。
                    </p>
                    <div className="divide-y rounded-md border text-xs">
                      {viewData.items.map((it) => (
                        <div key={it.rundownItemId} className="space-y-1 px-3 py-2.5">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-mono text-muted-foreground">#{it.order}</span>
                            <Badge variant="secondary" className="font-mono text-[10px] tabular-nums">
                              {hhmm(new Date(it.plannedStartAt))}–{hhmm(new Date(it.plannedEndAt))}
                            </Badge>
                            {it.signupCode && <Badge variant="outline" className="font-mono text-[10px]">{it.signupCode}</Badge>}
                            <span className="font-medium text-sm">{it.name}</span>
                            <span className="tabular-nums text-muted-foreground">{it.durationMin} 分</span>
                          </div>
                          {it.participantCns.length > 0 && (
                            <p className="text-muted-foreground">CN：{it.participantCns.join('、')}</p>
                          )}
                          {viewData.view === 'stagehand' && (
                            <p className="text-muted-foreground">
                              上下场：{it.entryDirection || '—'} · 换台：{it.changeoverNote || `${it.changeoverMin} 分钟`} · 下一组：{it.nextItemName || '本场结束'}
                              {it.deliverableRequiredCount ? ` · 正式件 ${it.deliverableReadyCount ?? 0}/${it.deliverableRequiredCount}` : ''}
                            </p>
                          )}
                          {viewData.view === 'console' && (
                            <div className="space-y-0.5 text-muted-foreground">
                              {(it.deliverables?.length ?? 0) > 0 && (
                                <p className="font-mono text-[11px] text-foreground">
                                  锁定文件：{it.deliverables!.map((d) => `${d.packFilename} (v${d.version})`).join('；')}
                                </p>
                              )}
                              {it.cueNote && <p className="text-primary">控台：{it.cueNote}</p>}
                              {it.productionSpec && (it.productionSpec.cueStart || it.productionSpec.fadeOut || it.productionSpec.micCount !== null) && (
                                <p>
                                  {it.productionSpec.cueStart ? `起播：${it.productionSpec.cueStart}` : ''}
                                  {it.productionSpec.fadeOut ? ` · 收尾：${it.productionSpec.fadeOut}` : ''}
                                  {it.productionSpec.micCount !== null ? ` · 麦位：${it.productionSpec.micCount}` : ''}
                                </p>
                              )}
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  </div>
                ) : null}
              </div>
            )}
          </>
        )}
      </div>
    </FormOverlay>
  );
}
