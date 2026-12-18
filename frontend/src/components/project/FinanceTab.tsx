import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Download, MoreHorizontal, Paperclip, Plus, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { api, authorizedFetch, downloadFile } from '../../api/client';
import { assignablePeople, personRef } from '../../lib/people';
import { formatCents as yuan } from '../../lib/financeMoney';
import { useAuth } from '../../auth';
import type { FinanceSummary, Member, PersonRosterItem, ProjectDetail, TransactionItem } from '../../types';
import { FormOverlay } from '@/components/FormOverlay';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import { Textarea } from '@/components/ui/textarea';

interface Props {
  project: ProjectDetail;
  members: Member[];
  people: PersonRosterItem[];
  myPermissions: string[];
}

function signed(cents: number): string {
  return `${cents === 0 ? '' : cents > 0 ? '+' : '−'}¥${yuan(Math.abs(cents))}`;
}
function fmtDate(v: string): string {
  const d = new Date(v);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

interface TicketRow {
  name: string;
  price: string;
  count: string;
}

export default function FinanceTab({ project, members, people, myPermissions }: Props) {
  const candidates = assignablePeople(people, members);
  const canSeeSettlement = myPermissions.includes('finance:manage');
  const canManage = myPermissions.includes('project:manage') || myPermissions.includes('finance:manage');
  const canAdd = canManage || myPermissions.includes('finance:add');
  const { user } = useAuth();
  const [transactions, setTransactions] = useState<TransactionItem[]>([]);
  const [summary, setSummary] = useState<FinanceSummary | null>(null);
  const [err, setErr] = useState('');
  const [form, setForm] = useState({ type: 'expense' as 'income' | 'expense', amount: '', note: '', payerUserId: '' });
  const [splitAmong, setSplitAmong] = useState<string[]>([]);
  const [files, setFiles] = useState<FileList | null>(null);
  const [ticketRows, setTicketRows] = useState<TicketRow[]>([]);
  const [exportUserId, setExportUserId] = useState('');
  const [ticketOpen, setTicketOpen] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const [entryOpen, setEntryOpen] = useState(false);
  const [editingTx, setEditingTx] = useState<TransactionItem | null>(null);
  const [editAmount, setEditAmount] = useState('');
  const [savingAmount, setSavingAmount] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    const d = await api<{ transactions: TransactionItem[]; summary: FinanceSummary | null }>(
      `/api/projects/${project.id}/finance`,
    );
    setTransactions(d.transactions);
    setSummary(d.summary);
    setErr('');
  }, [project.id]);

  useEffect(() => {
    load()
      .catch((e) => setErr(e.message))
      .finally(() => setLoading(false));
  }, [load]);

  const create = async (e: FormEvent) => {
    e.preventDefault();
    setErr('');
    if (!form.payerUserId) {
      toast.error('请选择付款人');
      return;
    }
    try {
      const fd = new FormData();
      fd.set('type', form.type);
      fd.set('amount', form.amount);
      fd.set('note', form.note);
      fd.set('payer', JSON.stringify(personRef(form.payerUserId)));
      if (form.type === 'expense') fd.set('allocation', JSON.stringify({
        mode: splitAmong.length ? 'equal' : 'pool', entries: splitAmong.map((key) => ({ person: personRef(key) })),
      }));
      if (files) for (const f of Array.from(files)) fd.append('files', f);
      await api(`/api/projects/${project.id}/finance`, { formData: fd });
      setForm({ type: 'expense', amount: '', note: '', payerUserId: '' });
      setSplitAmong([]);
      setFiles(null);
      setEntryOpen(false);
      toast.success('已记账');
      await load();
    } catch (e2) {
      toast.error((e2 as Error).message);
    }
  };

  const saveAmount = async (e: FormEvent) => {
    e.preventDefault();
    if (!editingTx || savingAmount) return;
    setSavingAmount(true);
    try {
      await api(`/api/projects/${project.id}/finance/${editingTx.id}`, {
        method: 'PATCH',
        body: { amount: editAmount },
      });
      setEditingTx(null);
      toast.success('金额已修改');
      await load();
    } catch (e2) {
      toast.error((e2 as Error).message);
    } finally {
      setSavingAmount(false);
    }
  };

  const openTicket = () => {
    if (summary) {
      const rows: TicketRow[] = (summary.ticketTypes ?? []).map((t) => ({
        name: t.name,
        price: yuan(t.priceCents),
        count: String(t.count),
      }));
      // 兼容旧单票种数据：未迁移过时预填一行，保存后即并入多票种
      if (summary.ticketPriceCents > 0 || summary.ticketCount > 0) {
        rows.push({ name: rows.length ? '其他门票' : '门票', price: yuan(summary.ticketPriceCents), count: String(summary.ticketCount) });
      }
      setTicketRows(rows.length ? rows : [{ name: '', price: '', count: '' }]);
    }
    setTicketOpen(true);
  };

  const setTicketRow = (i: number, patch: Partial<TicketRow>) =>
    setTicketRows((rows) => rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));

  const ticketTotalCents = ticketRows.reduce(
    (sum, r) => sum + Math.round((Number(r.price) || 0) * 100) * (Number(r.count) || 0),
    0,
  );

  const saveTicket = async () => {
    setErr('');
    const rows = ticketRows.filter((r) => r.name.trim() || r.price || r.count);
    if (rows.some((r) => !r.name.trim())) {
      toast.error('请填写票种名称');
      return;
    }
    try {
      await api(`/api/projects/${project.id}/finance/ticket`, {
        method: 'PATCH',
        body: {
          ticketTypes: rows.map((r) => ({
            name: r.name.trim(),
            price: Number(r.price) || 0,
            count: Number(r.count) || 0,
          })),
        },
      });
      setTicketOpen(false);
      toast.success('门票设置已保存');
      await load();
    } catch (e2) {
      toast.error((e2 as Error).message);
    }
  };

  const exportCsv = async () => {
    setErr('');
    try {
      const ref = exportUserId ? personRef(exportUserId) : null;
      const q = ref ? '?' + new URLSearchParams({ personKind: ref.kind, personId: ref.id }) : '';
      const res = await authorizedFetch(`/api/projects/${project.id}/finance/export${q}`);
      if (!res.ok) throw new Error('导出失败');
      const url = URL.createObjectURL(await res.blob());
      const a = document.createElement('a');
      const name = exportUserId
        ? (people.find((m) => m.personKey === exportUserId)?.name ?? '账目')
        : (user?.name ?? 'me');
      a.href = url;
      a.download = `finance-${name}.csv`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      setExportOpen(false);
    } catch (e2) {
      toast.error((e2 as Error).message);
    }
  };

  const remove = async (txId: string) => {
    try {
      await api(`/api/projects/${project.id}/finance/${txId}`, { method: 'DELETE' });
      toast.success('已删除');
      await load();
    } catch (e2) {
      toast.error((e2 as Error).message);
    }
  };

  return (
    <div className="space-y-3">
      <div data-tour="tab-finance" className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="editorial-heading">财务</h1>
        <div className="flex w-full flex-wrap justify-end gap-2 sm:w-auto">
          {canManage && (
            <Button variant="outline" size="sm" onClick={openTicket}>
              门票设置
            </Button>
          )}
          {canManage && (
            <Button variant="outline" size="sm" onClick={() => setExportOpen(true)}><Download className="size-4" /> 导出 CSV</Button>
          )}
          {canAdd && (
            <Button
              size="sm"
              onClick={() => {
                if (!form.payerUserId && user?.id) setForm({ ...form, payerUserId: 'u:' + user.id });
                setEntryOpen(true);
              }}
            >
              <Plus className="size-4" /> 记一笔
            </Button>
          )}
        </div>
      </div>

      {err && <p role="alert" className="py-4 text-sm text-destructive">{err}</p>}

      {summary && (
        <>
          <div className="editorial-band grid-cols-2 lg:grid-cols-4">
            {(() => {
              const legacyCount = summary.ticketPriceCents > 0 || summary.ticketCount > 0 ? summary.ticketCount : 0;
              const breakdown = [
                ...(summary.ticketTypes ?? []).map((t) => `${t.name}×${t.count}`),
                ...(legacyCount > 0 ? [`门票×${legacyCount}`] : []),
              ].join(' · ');
              return [
                { label: '门票收入', value: `¥${yuan(summary.ticketIncomeCents)}`, cls: '', sub: breakdown },
                { label: '其他收入', value: `¥${yuan(summary.incomeCents)}`, cls: '', sub: '' },
                { label: '总支出', value: `¥${yuan(summary.expenseCents)}`, cls: '', sub: '' },
                { label: '当前结余', value: summary.profitCents < 0 ? signed(summary.profitCents) : `¥${yuan(summary.profitCents)}`, cls: summary.profitCents < 0 ? 'text-destructive' : summary.profitCents > 0 ? 'text-success' : '', sub: '' },
              ].map((s) => (
                <div key={s.label} className="min-w-0 px-3 py-4 odd:pl-0 even:border-l max-lg:nth-[n+3]:border-t lg:not-first:border-l lg:not-first:pl-3">
                    <p className="text-xs text-muted-foreground">{s.label}</p>
                    <p className={`mt-1 break-words text-lg font-semibold tabular-nums ${s.cls}`}>{s.value}</p>
                    {s.sub && <p className="mt-0.5 text-xs text-muted-foreground" title={s.sub}>{s.sub}</p>}
                </div>
              ));
            })()}
          </div>

          {canSeeSettlement && <div className="grid items-start gap-5 lg:grid-cols-2">
            <section className="min-w-0 space-y-2">
              <h2 className="editorial-subheading">按人净额</h2>
              <div className="editorial-list">
                {(summary.perPerson ?? summary.perUser ?? []).map((u) => (
                  <div key={'personKey' in u ? u.personKey : u.userId} className="editorial-row flex justify-between gap-3 text-sm">
                    <span className="min-w-0">{u.name}{'status' in u && u.status === 'left' ? ' · 已离项' : 'status' in u && u.status === 'archived' ? ' · 已归档' : ''}</span>
                    <span className={`shrink-0 text-right ${u.netCents < 0 ? 'text-destructive' : ''}`}>{signed(u.netCents)}</span>
                  </div>
                ))}
              </div>
            </section>
            <section className="min-w-0 space-y-2 lg:border-l lg:pl-5">
              <h2 className="editorial-subheading">结算转账建议</h2>
              <div className="editorial-list">
                {!summary.settlement?.length ? (
                  <p className="editorial-row text-sm text-muted-foreground">{summary.unallocatedCents ? `未分配公款池余额 ${signed(summary.unallocatedCents)}` : summary.ticketIncomeCents ? '暂无成员间转账建议' : '账目已平，无需转账'}</p>
                ) : (
                  summary.settlement?.map((s, i) => (
                    <div key={i} className="editorial-row flex justify-between gap-3 text-sm">
                      <span className="min-w-0">{s.from.name} → {s.to.name}</span>
                      <span className="shrink-0 font-medium">¥{yuan(s.amountCents)}</span>
                    </div>
                  ))
                )}
              </div>
            </section>
          </div>}
          </>
        )}

      {loading && (
        <>
          <Skeleton className="h-28 w-full" />
          <Skeleton className="h-28 w-full" />
        </>
      )}
      {!loading && !err && (
        <section className="space-y-2">
          <h2 className="editorial-subheading">收支明细 <span className="ml-2 text-xs font-normal text-muted-foreground">{transactions.length} 笔</span></h2>
          {transactions.length === 0 ? (
            <p className="py-4 text-sm text-muted-foreground">暂无收支记录，点击右上角「记一笔」开始记账。</p>
          ) : (
            <div className="editorial-list">
              {transactions.map((t) => {
                const income = t.type === 'income';
                const split = t.allocation?.mode === 'equal' ? t.allocation.entries.map((e) => e.person.name).join('、') : t.splitAmong?.length ? t.splitAmong.map((u) => u.name).join('、') : '公款池';
                const canEdit = canManage || (canAdd && t.createdBy === user?.id);
                return (
                  <article key={t.id} className="editorial-row grid grid-cols-[minmax(0,1fr)_auto] items-start gap-x-3 gap-y-1">
                    <p className={`min-w-0 self-center text-sm font-medium ${t.note ? '' : 'text-muted-foreground'}`}>{t.note || `未填事由 · ${income ? '收入' : '支出'}`}</p>
                    <div className="flex items-center justify-end gap-1">
                      <span className={`text-right text-lg font-semibold ${income ? 'text-success' : ''}`}>{signed(income ? t.amountCents : -t.amountCents)}</span>
                      {canEdit && (
                        <DropdownMenu>
                          <DropdownMenuTrigger asChild>
                            <Button variant="ghost" size="icon-sm" aria-label="账目操作"><MoreHorizontal aria-hidden="true" /></Button>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align="end">
                            <DropdownMenuItem onClick={() => { setEditAmount(yuan(t.amountCents)); setEditingTx(t); }}>修改金额</DropdownMenuItem>
                            <DropdownMenuItem variant="destructive" onClick={() => setDeletingId(t.id)}>删除</DropdownMenuItem>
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
      )}

      <FormOverlay open={!!editingTx} onOpenChange={(open) => { if (!open && !savingAmount) setEditingTx(null); }} title="修改金额">
        <form onSubmit={saveAmount} className="space-y-3">
          <p className="break-words text-sm text-muted-foreground">
            {editingTx?.type === 'income' ? '收入' : '支出'} · {editingTx?.payer.name}
            {editingTx?.note && ` · ${editingTx.note}`}
          </p>
          <div className="space-y-1.5">
            <Label htmlFor="edit-entry-amount">金额（元）</Label>
            <Input
              id="edit-entry-amount"
              type="number"
              inputMode="decimal"
              step="0.01"
              min="0.01"
              value={editAmount}
              onChange={(e) => setEditAmount(e.target.value)}
              disabled={savingAmount}
              required
            />
          </div>
          <Button type="submit" className="w-full" disabled={savingAmount}>{savingAmount ? '保存中…' : '保存金额'}</Button>
        </form>
      </FormOverlay>

      <FormOverlay open={ticketOpen} onOpenChange={setTicketOpen} title="门票收入设置">
        <div className="space-y-3">
          <div className="space-y-2">
            {ticketRows.map((r, i) => (
              <div key={i} className="flex items-end gap-2">
                <div className="min-w-0 flex-1 space-y-1.5">
                  {i === 0 && <Label>票种名称</Label>}
                  <Input
                    placeholder="如：早鸟预售票"
                    value={r.name}
                    onChange={(e) => setTicketRow(i, { name: e.target.value })}
                  />
                </div>
                <div className="w-24 space-y-1.5">
                  {i === 0 && <Label>单价（元）</Label>}
                  <Input
                    type="number"
                    step="0.01"
                    min="0"
                    placeholder="0.00"
                    value={r.price}
                    onChange={(e) => setTicketRow(i, { price: e.target.value })}
                  />
                </div>
                <div className="w-20 space-y-1.5">
                  {i === 0 && <Label>售出数量</Label>}
                  <Input
                    type="number"
                    min="0"
                    placeholder="0"
                    value={r.count}
                    onChange={(e) => setTicketRow(i, { count: e.target.value })}
                  />
                </div>
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label="删除票种"
                  disabled={ticketRows.length <= 1}
                  onClick={() => setTicketRows((rows) => rows.filter((_, j) => j !== i))}
                >
                  <Trash2 className="size-4" />
                </Button>
              </div>
            ))}
          </div>
          <Button
            variant="outline"
            size="sm"
            className="w-full"
            disabled={ticketRows.length >= 20}
            onClick={() => setTicketRows((rows) => [...rows, { name: '', price: '', count: '' }])}
          >
            <Plus className="size-4" /> 添加票种
          </Button>
          <p className="text-sm text-muted-foreground">
            门票合计收入：<span className="font-medium text-foreground tabular-nums">¥{yuan(ticketTotalCents)}</span>（自动计入活动总收入与结余）
          </p>
          <Button className="w-full" onClick={saveTicket}>保存设置</Button>
        </div>
      </FormOverlay>

      <FormOverlay open={exportOpen} onOpenChange={setExportOpen} title="导出账目明细（CSV）">
        <div className="space-y-3">
          {canSeeSettlement && <div className="space-y-1.5">
            <Label>相关人员</Label>
            <Select value={exportUserId || 'me'} onValueChange={(v) => setExportUserId(v === 'me' ? '' : v)}>
              <SelectTrigger><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="me">我自己</SelectItem>
                {people.map((m) => <SelectItem key={m.personKey} value={m.personKey}>{m.name}</SelectItem>)}
              </SelectContent>
            </Select>
          </div>}
          <Button className="w-full" onClick={exportCsv}>导出 CSV 文件</Button>
        </div>
      </FormOverlay>

      <FormOverlay open={entryOpen} onOpenChange={setEntryOpen} title="记一笔">
        <form onSubmit={create} className="space-y-3">
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <Label>收支类型</Label>
              <Select value={form.type} onValueChange={(v) => setForm({ ...form, type: v as 'income' | 'expense' })}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="expense">支出</SelectItem>
                  <SelectItem value="income">收入</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="entry-amount">金额（元）</Label>
              <Input
                id="entry-amount"
                type="number"
                step="0.01"
                min="0.01"
                placeholder="0.00"
                value={form.amount}
                onChange={(e) => setForm({ ...form, amount: e.target.value })}
                required
              />
            </div>
          </div>
          <div className="space-y-1.5">
            <Label>{form.type === 'expense' ? '付款人' : '收款人'}</Label>
            <Select value={form.payerUserId} onValueChange={(v) => setForm({ ...form, payerUserId: v })}>
              <SelectTrigger><SelectValue placeholder={form.type === 'expense' ? '付款人' : '收款人'} /></SelectTrigger>
              <SelectContent>
                {candidates.map((m) => <SelectItem key={m.personKey} value={m.personKey}>{m.name}</SelectItem>)}
              </SelectContent>
            </Select>
          </div>
          {form.type === 'expense' && (
            <div className="space-y-1.5">
              <Label>分摊范围（未选人员时计入公款池）</Label>
              <div className="flex flex-wrap gap-1.5">
                {candidates.map((m) => (
                  <label
                    key={m.personKey}
                    className={`flex cursor-pointer min-h-11 items-center gap-1.5 rounded-full border px-3 py-1 text-sm ${
                      splitAmong.includes(m.personKey)
                        ? 'border-primary bg-accent text-accent-foreground'
                        : 'border-border text-muted-foreground'
                    }`}
                  >
                    <Checkbox
                      checked={splitAmong.includes(m.personKey)}
                      onCheckedChange={(c) =>
                        setSplitAmong(c ? [...splitAmong, m.personKey] : splitAmong.filter((x) => x !== m.personKey))
                      }
                    />
                    {m.name}
                  </label>
                ))}
              </div>
            </div>
          )}
          <div className="space-y-1.5">
            <Label htmlFor="entry-note">账目事由</Label>
            <Textarea
              id="entry-note"
              placeholder="如：舞台桁架定金、场刊印刷尾款"
              value={form.note}
              onChange={(e) => setForm({ ...form, note: e.target.value })}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="entry-files">凭证附件</Label>
            <Input
              id="entry-files"
              type="file"
              multiple
              onChange={(e) => setFiles(e.target.files)}
            />
          </div>
          <Button type="submit" className="w-full">保存账目</Button>
        </form>
      </FormOverlay>

      <AlertDialog open={!!deletingId} onOpenChange={(o) => !o && setDeletingId(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>删除这笔账目？</AlertDialogTitle>
            <AlertDialogDescription>删除后将重新计算净额与结算建议，且不可恢复。</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                if (deletingId) void remove(deletingId);
                setDeletingId(null);
              }}
            >
              删除
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
