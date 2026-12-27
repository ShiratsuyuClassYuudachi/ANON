import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { AlertTriangle, ChevronDown, ChevronUp, Inbox, ArrowRight } from 'lucide-react';
import { api } from '@/api/client';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { fmtLocal } from '@/lib/datetime';
import type { PendingActionsResponse, PendingBucket, PendingModuleKey } from '@/types';

const BUCKET_LABELS: Record<PendingBucket, { label: string; badgeVariant: 'destructive' | 'secondary' | 'outline' }> = {
  overdue_soon: { label: '逾期与临近', badgeVariant: 'destructive' },
  confirm_me: { label: '等我确认', badgeVariant: 'secondary' },
  waiting_others: { label: '等他人回复', badgeVariant: 'outline' },
};

const MODULE_LABELS: Record<PendingModuleKey, string> = {
  todos: '待办',
  work: '现场排班',
  stage_signups: '舞台报名',
  stage_deliverables: '舞台正式件',
  stage_acks: '定稿回执',
  intake_batches: 'QQ 整理',
  materials_delivery: '物料跟货',
  finance_transfers: '财务转款',
};

export default function MePendingInbox() {
  const [data, setData] = useState<PendingActionsResponse | null>(null);
  const [open, setOpen] = useState(true);
  const [bucket, setBucket] = useState<PendingBucket | 'all'>('all');
  const [projectFilter, setProjectFilter] = useState<string>('all');
  const [moduleFilter, setModuleFilter] = useState<PendingModuleKey | 'all'>('all');

  useEffect(() => {
    let active = true;
    api<PendingActionsResponse>('/api/me/pending-actions')
      .then((res) => { if (active) setData(res); })
      .catch(() => { /* 静默降级不阻塞活动列表 */ });
    return () => { active = false; };
  }, []);

  if (!data) return null;

  const filteredGroups = data.groups
    .filter((g) => projectFilter === 'all' || g.projectId === projectFilter)
    .map((g) => ({
      ...g,
      items: g.items.filter(
        (it) =>
          (bucket === 'all' || it.bucket === bucket) &&
          (moduleFilter === 'all' || it.module === moduleFilter),
      ),
    }))
    .filter((g) => g.items.length > 0);

  return (
    <section aria-labelledby="today-inbox-heading" className="space-y-3 rounded-xl border bg-card p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <Inbox className="size-4 text-primary" aria-hidden="true" />
          <h2 id="today-inbox-heading" className="text-base font-semibold">今天待我处理</h2>
          <Badge variant={data.totals.overdue_soon > 0 ? 'destructive' : 'secondary'}>
            共 {data.totals.total} 项
          </Badge>
          {data.totals.overdue_soon > 0 && (
            <Badge variant="destructive">逾期/临近 {data.totals.overdue_soon}</Badge>
          )}
          {data.totals.confirm_me > 0 && (
            <Badge variant="secondary">等我确认 {data.totals.confirm_me}</Badge>
          )}
          {data.totals.waiting_others > 0 && (
            <Badge variant="outline">等他人回复 {data.totals.waiting_others}</Badge>
          )}
        </div>
        <Button type="button" variant="ghost" size="sm" className="h-9" onClick={() => setOpen((v) => !v)}>
          {open ? <><ChevronUp className="size-4" aria-hidden="true" /> 收起</> : <><ChevronDown className="size-4" aria-hidden="true" /> 展开</>}
        </Button>
      </div>

      {data.degradedModules.length > 0 && (
        <div role="status" className="flex items-center gap-2 rounded-md bg-warning-soft px-3 py-2 text-xs text-warning-soft-foreground">
          <AlertTriangle className="size-4 shrink-0" aria-hidden="true" />
          <span>部分模块暂不可查（{data.degradedModules.map((m) => MODULE_LABELS[m] ?? m).join('、')}），其余活动与事项正常展示。</span>
        </div>
      )}

      {open && (
        <div className="space-y-3">
          {data.totals.total > 0 && (
            <div className="flex flex-wrap items-center gap-2">
              {(['all', 'overdue_soon', 'confirm_me', 'waiting_others'] as const).map((b) => (
                <Button
                  key={b}
                  type="button"
                  size="sm"
                  variant={bucket === b ? 'secondary' : 'ghost'}
                  className="h-9 text-xs"
                  onClick={() => setBucket(b)}
                >
                  {b === 'all' ? `全部 (${data.totals.total})` : `${BUCKET_LABELS[b].label} (${data.totals[b]})`}
                </Button>
              ))}
              {data.groups.length > 1 && (
                <select
                  aria-label="按活动筛选"
                  className="h-9 rounded-md border bg-background px-2 text-xs"
                  value={projectFilter}
                  onChange={(e) => setProjectFilter(e.target.value)}
                >
                  <option value="all">全部活动</option>
                  {data.groups.map((g) => (
                    <option key={g.projectId} value={g.projectId}>{g.projectName} ({g.counts.total})</option>
                  ))}
                </select>
              )}
              <select
                aria-label="按模块筛选"
                className="h-9 rounded-md border bg-background px-2 text-xs"
                value={moduleFilter}
                onChange={(e) => setModuleFilter(e.target.value as PendingModuleKey | 'all')}
              >
                <option value="all">全部模块</option>
                {(Object.keys(MODULE_LABELS) as PendingModuleKey[]).map((m) => (
                  <option key={m} value={m}>{MODULE_LABELS[m]}</option>
                ))}
              </select>
            </div>
          )}

          {data.totals.total === 0 ? (
            <p className="py-2 text-sm text-muted-foreground">今天暂无需你立即处理的跨活动事项。</p>
          ) : filteredGroups.length === 0 ? (
            <p className="py-2 text-sm text-muted-foreground">当前筛选条件下暂无待处理项。</p>
          ) : (
            <div className="space-y-3">
              {filteredGroups.map((group) => (
                <div key={group.projectId} className="space-y-1.5 rounded-lg border bg-muted/20 p-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h3 className="text-sm font-semibold">{group.projectName}</h3>
                    <span className="text-xs text-muted-foreground">{group.items.length} 项</span>
                  </div>
                  <ul className="divide-y">
                    {group.items.map((item) => {
                      const bMeta = BUCKET_LABELS[item.bucket];
                      return (
                        <li key={item.id} className="flex flex-wrap items-center justify-between gap-2 py-2 first:pt-1 last:pb-0">
                          <div className="min-w-0 flex-1 space-y-0.5">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <Badge variant={bMeta.badgeVariant} className="text-[11px]">{bMeta.label}</Badge>
                              <Badge variant="outline" className="text-[11px]">{MODULE_LABELS[item.module]}</Badge>
                              <span className="text-sm font-medium wrap-anywhere">{item.title}</span>
                            </div>
                            <p className="text-xs text-muted-foreground">
                              {item.detail}
                              {item.dueAt && ` · ${fmtLocal(item.dueAt)}`}
                            </p>
                          </div>
                          <Link
                            to={item.href}
                            className="inline-flex h-9 shrink-0 items-center gap-1 rounded-md border bg-background px-2.5 text-xs font-medium hover:bg-muted"
                          >
                            {item.actionLabel} <ArrowRight className="size-3.5" aria-hidden="true" />
                          </Link>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
