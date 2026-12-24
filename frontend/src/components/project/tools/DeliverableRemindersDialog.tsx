import { useCallback, useEffect, useState } from 'react';
import { Copy, Play } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '../../../api/client';
import { fmtLocal } from '../../../lib/datetime';
import type { StageDeliverableRemindersResponse } from '../../../types';
import { FormOverlay } from '@/components/FormOverlay';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projectId: string;
  signupId: string;
  onOpenItemDeliverables: (itemId: string, itemCode: string, itemName: string) => void;
}

export default function DeliverableRemindersDialog({
  open,
  onOpenChange,
  projectId,
  signupId,
  onOpenItemDeliverables,
}: Props) {
  const [data, setData] = useState<StageDeliverableRemindersResponse | null>(null);
  const [loading, setLoading] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api<StageDeliverableRemindersResponse>(
        `/api/projects/${projectId}/stage-signups/${signupId}/deliverables/reminders`,
      );
      setData(res);
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setLoading(false);
    }
  }, [projectId, signupId]);

  useEffect(() => {
    if (open) void load();
  }, [open, load]);

  const copy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      toast.success('催补文案已复制');
    } catch {
      toast.error('复制失败，请手动选中复制');
    }
  };

  return (
    <FormOverlay open={open} onOpenChange={onOpenChange} title="催补正式件与待试播清单" size="wide">
      <div className="max-h-[70vh] space-y-5 overflow-y-auto pr-1">
        {loading && !data ? (
          <div className="space-y-3">
            <Skeleton className="h-24 w-full" />
            <Skeleton className="h-24 w-full" />
          </div>
        ) : (
          <>
            <section className="space-y-2.5">
              <div className="flex items-center gap-2">
                <h4 className="text-sm font-medium">按对接人合并催补</h4>
                <Badge variant="warning-soft" className="tabular-nums">
                  {data?.reminders.length ?? 0} 位待催
                </Badge>
              </div>
              {!data || data.reminders.length === 0 ? (
                <p className="rounded-md border border-dashed py-5 text-center text-xs text-muted-foreground">
                  当前没有缺必交正式件或试播失败待重交的节目
                </p>
              ) : (
                <div className="space-y-3">
                  {data.reminders.map((r) => (
                    <div key={r.contactKey} className="space-y-2 rounded-lg border p-3.5 text-xs">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="min-w-0">
                          <span className="text-sm font-medium">{r.contactName}</span>
                          {r.contactValue && (
                            <span className="ml-2 font-mono text-muted-foreground">{r.contactValue}</span>
                          )}
                        </div>
                        <Button type="button" size="sm" variant="outline" className="h-7 px-2.5 text-xs" onClick={() => void copy(r.message)}>
                          <Copy className="size-3.5" /> 复制 QQ 私聊文案
                        </Button>
                      </div>
                      <ul className="space-y-1">
                        {r.entries.map((e) => (
                          <li key={`${e.deliverableId}-${e.kind}`} className="flex flex-wrap items-center justify-between gap-2 rounded bg-muted/30 px-2.5 py-1.5">
                            <span className="min-w-0">
                              <span className="font-mono text-muted-foreground">{e.itemCode ? `${e.itemCode} ` : ''}</span>
                              <span className="font-medium">{e.itemName}</span>
                              <span className="text-muted-foreground">｜{e.title}：</span>
                              <span className={e.kind === 'reupload' ? 'text-destructive' : 'text-warning'}>
                                {e.kind === 'missing' ? '缺件未提交' : `需重交（${e.reason}）`}
                              </span>
                            </span>
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              className="h-6 shrink-0 px-2 text-[11px]"
                              onClick={() => {
                                onOpenChange(false);
                                onOpenItemDeliverables(e.signupItemId, e.itemCode, e.itemName);
                              }}
                            >
                              查看正式件
                            </Button>
                          </li>
                        ))}
                      </ul>
                      <pre className="whitespace-pre-wrap rounded border bg-background p-2.5 font-sans text-[11px] leading-relaxed text-muted-foreground">
                        {r.message}
                      </pre>
                    </div>
                  ))}
                </div>
              )}
            </section>

            <section className="space-y-2.5 border-t pt-4">
              <div className="flex items-center gap-2">
                <h4 className="text-sm font-medium">待控台试播队列</h4>
                <Badge variant="secondary" className="tabular-nums">
                  {data?.pendingCheck.length ?? 0} 项
                </Badge>
              </div>
              {!data || data.pendingCheck.length === 0 ? (
                <p className="rounded-md border border-dashed py-4 text-center text-xs text-muted-foreground">
                  暂无待试播核验的候选版本
                </p>
              ) : (
                <div className="divide-y rounded-lg border">
                  {data.pendingCheck.map((p) => (
                    <div key={`${p.deliverableId}-v${p.version}`} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5 text-xs">
                      <div className="min-w-0">
                        <p className="font-medium">
                          {p.itemCode ? `${p.itemCode} ` : ''}{p.itemName}｜{p.title}
                          <Badge variant="outline" className="ml-1.5 font-mono text-[10px]">v{p.version}</Badge>
                        </p>
                        <p className="truncate text-muted-foreground">
                          {p.filename} · {fmtLocal(p.submittedAt)}
                        </p>
                      </div>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="h-7 shrink-0 px-2.5 text-xs"
                        onClick={() => {
                          onOpenChange(false);
                          onOpenItemDeliverables(p.signupItemId, p.itemCode, p.itemName);
                        }}
                      >
                        <Play className="size-3.5" /> 去试播
                      </Button>
                    </div>
                  ))}
                </div>
              )}
            </section>
          </>
        )}
      </div>
    </FormOverlay>
  );
}
