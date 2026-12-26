import { useEffect } from 'react';
import { History, MoreHorizontal, Paperclip, Upload, X } from 'lucide-react';
import { downloadFile } from '@/api/client';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import type { TransactionItem } from '@/types';
import { allocationLabels } from './ExpenseAllocationEditor';
import { signed } from './FinanceOverview';

function fmtDate(value: string) {
  const date = new Date(value);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export default function FinanceTransactionList({
  transactions,
  canEdit,
  highlightTxId,
  onEdit,
  onDelete,
  onAttach,
  onDetach,
  onViewAudits,
}: {
  transactions: TransactionItem[];
  canEdit: (tx: TransactionItem) => boolean;
  highlightTxId?: string | null;
  onEdit: (tx: TransactionItem) => void;
  onDelete: (id: string) => void;
  onAttach: (tx: TransactionItem) => void;
  onDetach: (tx: TransactionItem, file: { id: string; filename: string }) => void;
  onViewAudits: (tx: TransactionItem) => void;
}) {
  useEffect(() => {
    if (!highlightTxId) return;
    const el = document.getElementById(`finance-tx-${highlightTxId}`);
    if (el) el.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }, [highlightTxId]);

  return (
    <section className="space-y-2">
      <h2 className="editorial-subheading">收支明细 <span className="ml-2 text-xs font-normal text-muted-foreground">{transactions.length} 笔</span></h2>
      {transactions.length === 0 ? (
        <p className="py-4 text-sm text-muted-foreground">暂无收支记录，点击右上角「记一笔」开始记账。</p>
      ) : (
        <div className="editorial-list">
          {transactions.map((t) => {
            const income = t.type === 'income';
            const editable = canEdit(t);
            const mode = t.allocation?.mode ?? (t.splitAmong?.length ? 'equal' : 'pool');
            const names = t.allocation?.entries.map((e) => e.person.name) ?? t.splitAmong?.map((u) => u.name) ?? [];
            const split = [allocationLabels[mode], ...names].join(' · ');
            const highlighted = highlightTxId === t.id;
            const auditCount = t.auditCount ?? 0;
            return (
              <article
                id={`finance-tx-${t.id}`}
                key={t.id}
                className={`editorial-row grid grid-cols-[minmax(0,1fr)_auto] items-start gap-x-3 gap-y-1.5 transition-colors ${highlighted ? '-mx-2 rounded-lg bg-warning-soft/40 px-2.5 ring-2 ring-warning' : ''}`}
              >
                <div className="min-w-0 self-center">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <p className={`min-w-0 text-sm font-medium wrap-anywhere ${t.note ? '' : 'text-muted-foreground'}`}>
                      {t.note || `未填事由 · ${income ? '收入' : '支出'}`}
                    </p>
                    {t.attachments.length === 0 && (
                      <Badge variant="secondary" className="text-[11px] font-normal text-muted-foreground">
                        {t.attachmentDeferred ? '暂无凭证 · 待补' : '暂无凭证'}
                      </Badge>
                    )}
                  </div>
                </div>
                <div className="flex items-center justify-end gap-1">
                  <span className={`text-right text-lg font-semibold tabular-nums ${income ? 'text-success' : ''}`}>
                    {signed(income ? t.amountCents : -t.amountCents)}
                  </span>
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <Button variant="ghost" size="icon-sm" aria-label="账目操作"><MoreHorizontal aria-hidden="true" /></Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end">
                      {editable && <DropdownMenuItem onClick={() => onAttach(t)}>补传凭证</DropdownMenuItem>}
                      {editable && <DropdownMenuItem onClick={() => onEdit(t)}>编辑账目</DropdownMenuItem>}
                      <DropdownMenuItem onClick={() => onViewAudits(t)}>
                        更正记录{auditCount > 0 ? `（${auditCount}）` : ''}
                      </DropdownMenuItem>
                      {editable && <DropdownMenuItem variant="destructive" onClick={() => onDelete(t.id)}>删除</DropdownMenuItem>}
                    </DropdownMenuContent>
                  </DropdownMenu>
                </div>

                <p className="col-span-2 text-xs text-muted-foreground">
                  {income ? '收款' : '付款'}：{t.payer.name}
                  {!income && ` · 分摊：${split}`} · {fmtDate(t.createdAt)}
                  {income && t.createdBy !== t.payer.userId && ` · 录入：${t.createdByName}`}
                  {(t.version ?? 0) > 0 && ` · v${t.version}`}
                </p>

                {t.attachments.length > 0 && (
                  <div className="col-span-2 flex flex-wrap gap-1.5">
                    {t.attachments.map((a) => (
                      <div key={a.id} className="inline-flex max-w-full items-center rounded-md border bg-muted/30">
                        <Button
                          variant="ghost"
                          size="sm"
                          className="h-8 max-w-full px-2 text-xs"
                          onClick={() => downloadFile(a.id, a.filename)}
                        >
                          <Paperclip className="size-3.5 shrink-0" aria-hidden="true" />
                          <span className="min-w-0 truncate">{a.filename}</span>
                        </Button>
                        {editable && (
                          <Button
                            variant="ghost"
                            size="icon-sm"
                            className="size-8 shrink-0 text-muted-foreground hover:text-destructive"
                            aria-label={`移除凭证 ${a.filename}`}
                            onClick={() => onDetach(t, a)}
                          >
                            <X className="size-3.5" aria-hidden="true" />
                          </Button>
                        )}
                      </div>
                    ))}
                  </div>
                )}

                {(editable || auditCount > 0) && (
                  <div className="col-span-2 flex flex-wrap items-center gap-2 pt-0.5">
                    {editable && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="h-9 max-w-full text-xs"
                        onClick={() => onAttach(t)}
                      >
                        <Upload className="size-3.5" aria-hidden="true" /> 补凭证
                      </Button>
                    )}
                    {auditCount > 0 && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-9 max-w-full text-xs text-muted-foreground"
                        onClick={() => onViewAudits(t)}
                      >
                        <History className="size-3.5" aria-hidden="true" /> 更正记录 ({auditCount})
                      </Button>
                    )}
                  </div>
                )}
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}
