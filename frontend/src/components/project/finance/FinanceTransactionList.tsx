import { MoreHorizontal, Paperclip } from 'lucide-react';
import { downloadFile } from '@/api/client';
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

export default function FinanceTransactionList({ transactions, canEdit, onEdit, onDelete }:
  { transactions: TransactionItem[]; canEdit: (tx: TransactionItem) => boolean;
    onEdit: (tx: TransactionItem) => void; onDelete: (id: string) => void }) {
  return (
    <section className="space-y-2">
      <h2 className="editorial-subheading">收支明细 <span className="ml-2 text-xs font-normal text-muted-foreground">{transactions.length} 笔</span></h2>
      {transactions.length === 0 ? (
        <p className="py-4 text-sm text-muted-foreground">暂无收支记录，点击右上角「记一笔」开始记账。</p>
      ) : (
        <div className="editorial-list">
          {transactions.map((t) => {
            const income = t.type === 'income';
            const mode = t.allocation?.mode ?? (t.splitAmong?.length ? 'equal' : 'pool');
            const names = t.allocation?.entries.map((e) => e.person.name) ?? t.splitAmong?.map((u) => u.name) ?? [];
            const split = [allocationLabels[mode], ...names].join(' · ');
            return (
              <article key={t.id} className="editorial-row grid grid-cols-[minmax(0,1fr)_auto] items-start gap-x-3 gap-y-1">
                <p className={`min-w-0 self-center text-sm font-medium ${t.note ? '' : 'text-muted-foreground'}`}>{t.note || `未填事由 · ${income ? '收入' : '支出'}`}</p>
                <div className="flex items-center justify-end gap-1">
                  <span className={`text-right text-lg font-semibold ${income ? 'text-success' : ''}`}>{signed(income ? t.amountCents : -t.amountCents)}</span>
                  {canEdit(t) && (
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <Button variant="ghost" size="icon-sm" aria-label="账目操作"><MoreHorizontal aria-hidden="true" /></Button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end">
                        <DropdownMenuItem onClick={() => onEdit(t)}>编辑账目</DropdownMenuItem>
                        <DropdownMenuItem variant="destructive" onClick={() => onDelete(t.id)}>删除</DropdownMenuItem>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  )}
                </div>
                <p className="col-span-2 text-xs text-muted-foreground sm:col-span-1">
                  {income ? '收款' : '付款'}：{t.payer.name}
                  {!income && ` · 分摊：${split}`} · {fmtDate(t.createdAt)}
                  {income && t.createdBy !== t.payer.userId && ` · 录入：${t.createdByName}`}
                </p>
                {t.attachments.length > 0 && (
                  <div className="col-span-2 flex flex-wrap gap-1.5">
                    {t.attachments.map((a) => (
                      <Button key={a.id} variant="ghost" size="sm" className="max-w-full" onClick={() => downloadFile(a.id, a.filename)}>
                        <Paperclip aria-hidden="true" /><span className="min-w-0 wrap-anywhere">{a.filename}</span>
                      </Button>
                    ))}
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
