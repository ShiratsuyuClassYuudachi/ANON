import { useEffect, useState } from 'react';
import { History, Paperclip, PencilLine, Trash2 } from 'lucide-react';
import { api } from '@/api/client';
import { FormOverlay } from '@/components/FormOverlay';
import { Badge } from '@/components/ui/badge';
import { Skeleton } from '@/components/ui/skeleton';
import { fmtLocal } from '@/lib/datetime';
import { formatCents } from '@/lib/financeMoney';
import type { TransactionAuditItem, TransactionItem } from '@/types';

const FIELD_LABELS: Record<string, string> = {
  type: '收支类型',
  amount: '金额（元）',
  payer: '付款/收款人',
  allocation: '分摊方式',
  note: '账目事由',
  attachments: '凭证附件',
  attachmentDeferred: '凭证状态',
};

const ACTION_META: Record<TransactionAuditItem['action'], { label: string; icon: typeof PencilLine }> = {
  amend: { label: '更正账目', icon: PencilLine },
  attach: { label: '补充凭证', icon: Paperclip },
  detach: { label: '移除凭证', icon: Trash2 },
};

interface Props {
  path: string;
  tx: TransactionItem | null;
  onClose: () => void;
}

export default function FinanceAuditHistoryDrawer({ path, tx, onClose }: Props) {
  const [audits, setAudits] = useState<TransactionAuditItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState('');

  useEffect(() => {
    if (!tx) return;
    let active = true;
    setLoading(true);
    setErr('');
    api<{ audits: TransactionAuditItem[] }>(`${path}/${tx.id}/audits`)
      .then((res) => {
        if (active) setAudits(res.audits);
      })
      .catch((error: Error) => {
        if (active) setErr(error.message);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => { active = false; };
  }, [path, tx]);

  return (
    <FormOverlay
      open={!!tx}
      onOpenChange={(open) => { if (!open) onClose(); }}
      title="账目更正记录"
      description={tx ? `${tx.note || (tx.type === 'income' ? '收入' : '支出')} · 当前 ¥${formatCents(tx.amountCents)} · v${tx.version ?? 0}` : undefined}
      size="wide"
    >
      <div className="space-y-3">
        {loading && (
          <div className="space-y-2">
            <Skeleton className="h-16 w-full" />
            <Skeleton className="h-16 w-full" />
          </div>
        )}
        {err && <p role="alert" className="rounded bg-destructive-soft p-3 text-sm text-destructive-soft-foreground">{err}</p>}
        {!loading && !err && audits.length === 0 && (
          <div className="flex flex-col items-center gap-2 py-8 text-center text-sm text-muted-foreground">
            <History className="size-6 opacity-60" aria-hidden="true" />
            <p>该笔账目尚无更正或凭证补充记录。</p>
          </div>
        )}
        {!loading && !err && audits.length > 0 && (
          <ol className="space-y-3">
            {audits.map((item) => {
              const meta = ACTION_META[item.action] ?? ACTION_META.amend;
              const Icon = meta.icon;
              return (
                <li key={item.id} className="space-y-2 rounded-lg border bg-card p-3 text-sm">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Badge variant="secondary" className="gap-1">
                        <Icon className="size-3.5" aria-hidden="true" />
                        {meta.label}
                      </Badge>
                      <span className="text-xs font-medium text-muted-foreground">v{item.fromVersion} → v{item.toVersion}</span>
                      <span className="text-xs text-muted-foreground">操作人：{item.operatorName}</span>
                    </div>
                    <time className="text-xs text-muted-foreground tabular-nums">{fmtLocal(item.createdAt)}</time>
                  </div>
                  {item.changes.length > 0 && (
                    <dl className="space-y-1 rounded bg-muted/40 p-2 text-xs">
                      {item.changes.map((c, idx) => (
                        <div key={`${item.id}-${idx}`} className="flex flex-wrap gap-x-2 gap-y-0.5 wrap-anywhere">
                          <dt className="font-medium text-foreground">{FIELD_LABELS[c.field] ?? c.field}：</dt>
                          <dd className="text-muted-foreground">
                            <span>{c.before}</span>
                            <span className="mx-1.5 text-foreground" aria-hidden="true">→</span>
                            <span className="font-medium text-foreground">{c.after}</span>
                          </dd>
                        </div>
                      ))}
                    </dl>
                  )}
                  {item.reason && (
                    <p className="text-xs text-muted-foreground wrap-anywhere">
                      <span className="font-medium text-foreground">原因：</span>{item.reason}
                    </p>
                  )}
                </li>
              );
            })}
          </ol>
        )}
        <p className="text-xs text-muted-foreground">
          说明：已移除的凭证附件在更正记录中仅保留文件名用于对账追溯，无法重新下载。
        </p>
      </div>
    </FormOverlay>
  );
}
