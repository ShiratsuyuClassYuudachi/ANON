import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { AlertTriangle, Ban, CheckCircle2, RefreshCw, Rocket } from 'lucide-react';
import { toast } from 'sonner';
import { ApiError, api } from '../../../api/client';
import type { StageReleasePost, StageReleasePreviewResponse, StageReleaseSummary } from '../../../types';
import { FormOverlay } from '@/components/FormOverlay';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import { Textarea } from '@/components/ui/textarea';

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  base: string;
  rundownId: string;
  initialBasedOnVersion?: number | null;
  onPublished: (latestReleaseVersion: number) => void;
}

const CHANGE_LABEL: Record<string, string> = {
  added: '新增',
  removed: '移除',
  reordered: '换序',
  media_replaced: '换正式件',
  duration_changed: '改时长',
  cue_changed: '改提示',
};

const CHANGE_VARIANT: Record<string, 'default' | 'secondary' | 'destructive' | 'warning-soft' | 'outline'> = {
  added: 'default',
  removed: 'destructive',
  reordered: 'warning-soft',
  media_replaced: 'warning-soft',
  duration_changed: 'secondary',
  cue_changed: 'outline',
};

function newOpId() {
  return typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? `rel-${crypto.randomUUID()}`
    : `rel-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export default function ReleasePublishDialog({
  open,
  onOpenChange,
  base,
  rundownId,
  initialBasedOnVersion = null,
  onPublished,
}: Props) {
  const [releases, setReleases] = useState<StageReleaseSummary[]>([]);
  const [basedOn, setBasedOn] = useState<string>(initialBasedOnVersion ? String(initialBasedOnVersion) : 'draft');
  const [preview, setPreview] = useState<StageReleasePreviewResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [releaseNote, setReleaseNote] = useState('');
  const [warningAck, setWarningAck] = useState('');
  const [notifyPosts, setNotifyPosts] = useState<Set<StageReleasePost>>(new Set(['console', 'stagehand']));
  const [clientOpId, setClientOpId] = useState(newOpId);
  const [publishing, setPublishing] = useState(false);

  const loadPreview = useCallback(
    async (baseVerStr: string) => {
      setLoading(true);
      try {
        const body = baseVerStr !== 'draft' ? { basedOnReleaseVersion: Number(baseVerStr) } : {};
        const pv = await api<StageReleasePreviewResponse>(`${base}/${rundownId}/releases/preview`, {
          method: 'POST',
          body,
        });
        setPreview(pv);
        setNotifyPosts(new Set(pv.suggestedNotifyPosts));
      } catch (err) {
        toast.error((err as Error).message);
      } finally {
        setLoading(false);
      }
    },
    [base, rundownId],
  );

  useEffect(() => {
    if (!open) return;
    const initBase = initialBasedOnVersion ? String(initialBasedOnVersion) : 'draft';
    setBasedOn(initBase);
    setReleaseNote(initialBasedOnVersion ? `基于第 ${initialBasedOnVersion} 版回退重新发布` : '');
    setWarningAck('');
    setClientOpId(newOpId());
    void api<{ releases: StageReleaseSummary[] }>(`${base}/${rundownId}/releases`)
      .then((r) => setReleases(r.releases))
      .catch(() => {});
    void loadPreview(initBase);
  }, [open, base, rundownId, initialBasedOnVersion, loadPreview]);

  const togglePost = (post: StageReleasePost, checked: boolean) => {
    setNotifyPosts((prev) => {
      const next = new Set(prev);
      if (checked) next.add(post);
      else next.delete(post);
      return next;
    });
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!preview || !preview.canPublish || publishing) return;
    if (preview.warnings.length > 0 && !warningAck.trim()) {
      toast.error('存在警告项，请填写确认说明后再继续发布');
      return;
    }
    setPublishing(true);
    try {
      const res = await api<{ deduplicated: boolean; latestReleaseVersion: number }>(
        `${base}/${rundownId}/releases`,
        {
          method: 'POST',
          body: {
            expectedRundownRev: preview.rundownRev,
            clientOpId,
            releaseNote: releaseNote.trim(),
            warningAck: warningAck.trim(),
            notifyPosts: [...notifyPosts],
            basedOnReleaseVersion: basedOn !== 'draft' ? Number(basedOn) : null,
          },
        },
      );
      toast.success(
        res.deduplicated
          ? `第 ${res.latestReleaseVersion} 版定稿已发布（幂等重放）`
          : `已发布第 ${res.latestReleaseVersion} 版定稿`,
      );
      onPublished(res.latestReleaseVersion);
      onOpenChange(false);
    } catch (err) {
      if (err instanceof ApiError && err.status === 409 && err.code === 'release_stale') {
        toast.warning('流程单草稿已被更新，已刷新最新预检差异');
        setClientOpId(newOpId());
        void loadPreview(basedOn);
        return;
      }
      if (err instanceof ApiError && err.status === 422) {
        toast.error(err.message);
        void loadPreview(basedOn);
        return;
      }
      toast.error((err as Error).message);
    } finally {
      setPublishing(false);
    }
  };

  return (
    <FormOverlay open={open} onOpenChange={onOpenChange} title="发布流程单定稿快照" size="wide">
      <form className="max-h-[72vh] space-y-4 overflow-y-auto pr-1" onSubmit={submit}>
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border bg-muted/30 px-3 py-2 text-xs">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-medium text-foreground">
              {preview ? `准备发布第 ${preview.nextReleaseVersion} 版定稿` : '正在预检…'}
            </span>
            {preview && preview.latestReleaseVersion > 0 && (
              <Badge variant="outline">当前已发布 v{preview.latestReleaseVersion}</Badge>
            )}
            {preview && (
              <span className="tabular-nums text-muted-foreground">
                共 {preview.itemCount} 个节目 · {preview.totalFileCount} 份锁定文件
              </span>
            )}
          </div>
          <Button type="button" variant="ghost" size="sm" className="h-7 px-2 text-xs" onClick={() => void loadPreview(basedOn)} disabled={loading}>
            <RefreshCw className={`size-3.5 ${loading ? 'animate-spin' : ''}`} /> 刷新预检
          </Button>
        </div>

        {releases.length > 0 && (
          <div className="space-y-1.5">
            <Label htmlFor="rel-base-select">发布来源（支持基于历史定稿回退发布新版）</Label>
            <Select
              value={basedOn}
              onValueChange={(v) => {
                setBasedOn(v);
                if (v !== 'draft') setReleaseNote(`基于第 ${v} 版回退重新发布`);
                void loadPreview(v);
              }}
            >
              <SelectTrigger id="rel-base-select">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="draft">基于当前流程单草稿发布</SelectItem>
                {releases.map((r) => (
                  <SelectItem key={r.id} value={String(r.releaseVersion)}>
                    回退基于第 {r.releaseVersion} 版定稿（{r.itemCount} 节目 / {r.fileCount} 文件）
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        )}

        {loading && !preview ? (
          <div className="space-y-2.5">
            <Skeleton className="h-20 w-full" />
            <Skeleton className="h-24 w-full" />
          </div>
        ) : preview ? (
          <>
            {/* 阻断项 */}
            {preview.blockers.length > 0 && (
              <div className="space-y-2 rounded-lg border border-destructive/40 bg-destructive/5 p-3.5 text-xs">
                <div className="flex items-center gap-1.5 font-medium text-destructive">
                  <Ban className="size-4" /> 发布阻断（{preview.blockers.length} 项，须全部处理后才能定稿）
                </div>
                <ul className="space-y-1.5">
                  {preview.blockers.map((b, i) => (
                    <li key={`${b.code}-${i}`} className="flex flex-wrap gap-1.5">
                      <Badge variant="destructive" className="text-[10px]">
                        {b.signupCode || b.itemName}
                      </Badge>
                      <span>{b.message}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {/* 警告项 */}
            {preview.warnings.length > 0 && (
              <div className="space-y-2.5 rounded-lg border border-warning/40 bg-warning/10 p-3.5 text-xs">
                <div className="flex items-center gap-1.5 font-medium text-foreground">
                  <AlertTriangle className="size-4 text-warning" /> 发布警告（{preview.warnings.length} 项，填写确认说明后可继续）
                </div>
                <ul className="space-y-1 text-muted-foreground">
                  {preview.warnings.map((w, i) => (
                    <li key={`${w.code}-${i}`}>
                      • {w.signupCode ? `[${w.signupCode}] ` : ''}{w.message}
                    </li>
                  ))}
                </ul>
                <div className="space-y-1">
                  <Label htmlFor="rel-warn-ack">警告确认说明 *</Label>
                  <Textarea
                    id="rel-warn-ack"
                    rows={2}
                    placeholder="如：已与主持及换装组确认压缩串场时间，仍按当前版定稿"
                    value={warningAck}
                    onChange={(e) => setWarningAck(e.target.value)}
                  />
                </div>
              </div>
            )}

            {preview.blockers.length === 0 && preview.warnings.length === 0 && (
              <div className="flex items-center gap-2 rounded-lg border border-success/40 bg-success/10 px-3 py-2.5 text-xs text-foreground">
                <CheckCircle2 className="size-4 shrink-0 text-success" />
                预检通过：所有关联节目状态正常且必交正式件均已试播采纳（或已标免交）。
              </div>
            )}

            {/* 差异卡 */}
            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-sm font-medium">
                  {preview.latestReleaseVersion > 0
                    ? `较第 ${preview.latestReleaseVersion} 版定稿的结构化差异（${preview.changes.length} 项）`
                    : `首次定稿内容概览（${preview.changes.length} 项）`}
                </p>
                {preview.affectedFollowingCount > 0 && (
                  <Badge variant="warning-soft" className="tabular-nums">
                    预计波及后续 {preview.affectedFollowingCount} 个节目
                  </Badge>
                )}
              </div>
              {preview.changes.length === 0 ? (
                <p className="rounded-md border border-dashed py-4 text-center text-xs text-muted-foreground">
                  与上一版定稿完全一致，无内容变更
                </p>
              ) : (
                <div className="max-h-52 divide-y overflow-y-auto rounded-md border text-xs">
                  {preview.changes.map((c, i) => (
                    <div key={`${c.kind}-${c.rundownItemId}-${i}`} className="flex flex-wrap items-start justify-between gap-2 px-3 py-2">
                      <div className="min-w-0 space-y-0.5">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Badge variant={CHANGE_VARIANT[c.kind] ?? 'outline'} className="text-[10px]">
                            {CHANGE_LABEL[c.kind] ?? c.kind}
                          </Badge>
                          {c.signupCode && <span className="font-mono text-muted-foreground">{c.signupCode}</span>}
                          <span className="font-medium">{c.itemName}</span>
                        </div>
                        <p className="text-muted-foreground">{c.summary}</p>
                        {c.detail && <p className="text-[11px] text-muted-foreground/80">{c.detail}</p>}
                      </div>
                      <div className="flex shrink-0 gap-1">
                        {c.affectedPosts.includes('console') && <Badge variant="outline" className="text-[10px]">控台</Badge>}
                        {c.affectedPosts.includes('stagehand') && <Badge variant="outline" className="text-[10px]">催场</Badge>}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="rel-note">发布说明（可选，将写入版本历史与通知）</Label>
              <Textarea
                id="rel-note"
                rows={2}
                placeholder="如：更换 S1 正式伴奏至 v2，其余曲目不变"
                value={releaseNote}
                onChange={(e) => setReleaseNote(e.target.value)}
              />
            </div>

            <div className="space-y-1.5">
              <p className="text-sm font-medium">通知受影响岗位</p>
              <div className="flex flex-wrap gap-4 text-sm">
                <Label className="flex cursor-pointer items-center gap-2 font-normal">
                  <Checkbox checked={notifyPosts.has('console')} onCheckedChange={(v) => togglePost('console', v === true)} />
                  控台岗位
                </Label>
                <Label className="flex cursor-pointer items-center gap-2 font-normal">
                  <Checkbox checked={notifyPosts.has('stagehand')} onCheckedChange={(v) => togglePost('stagehand', v === true)} />
                  催场岗位
                </Label>
              </div>
            </div>

            <Button
              type="submit"
              className="w-full"
              disabled={!preview.canPublish || publishing || (preview.warnings.length > 0 && !warningAck.trim())}
            >
              <Rocket className="size-4" />
              {publishing ? '正在原子发布…' : `确认发布第 ${preview.nextReleaseVersion} 版定稿`}
            </Button>
          </>
        ) : null}
      </form>
    </FormOverlay>
  );
}
