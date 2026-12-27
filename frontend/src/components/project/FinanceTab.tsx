import { useCallback, useEffect, useState } from 'react';
import { Download, Plus, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '@/api/client';
import { assignablePeople } from '@/lib/people';
import { decimalUnits, formatCents as yuan } from '@/lib/financeMoney';
import { useAuth } from '@/auth';
import type { FinanceRuleSetView, FinanceSnapshotDetail, FinanceSummary, Member, PersonRosterItem, ProjectDetail, TransactionItem } from '@/types';
import { FormOverlay } from '@/components/FormOverlay';
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Skeleton } from '@/components/ui/skeleton';
import { MAX_ITEM_CENTS, MAX_TICKET_COUNT } from '@/demo/financeKernel';
import FinanceAttachDialog from './finance/FinanceAttachDialog';
import FinanceAuditHistoryDrawer from './finance/FinanceAuditHistoryDrawer';
import FinanceEntryOverlay from './finance/FinanceEntryOverlay';
import FinanceExportDialog from './finance/FinanceExportDialog';
import FinanceOverview from './finance/FinanceOverview';
import FinanceRulesPanel from './finance/FinanceRulesPanel';
import FinanceSettlement from './finance/FinanceSettlement';
import FinanceTransactionList from './finance/FinanceTransactionList';
import PersonalStatementDialog from './finance/PersonalStatementDialog';
import SnapshotDiffPanel from './finance/SnapshotDiffPanel';
import TransferListPanel from './finance/TransferListPanel';

interface Props { project: ProjectDetail; members: Member[]; people: PersonRosterItem[]; myPermissions: string[] }
interface TicketRow { name: string; price: string; count: string }

export default function FinanceTab({ project, members, people, myPermissions }: Props) {
  const path = `/api/projects/${project.id}/finance`;
  const candidates = assignablePeople(people, members);
  const strict = myPermissions.includes('finance:manage');
  const canManage = strict || myPermissions.includes('project:manage');
  const canAdd = canManage || myPermissions.includes('finance:add');
  const { user } = useAuth();
  const [transactions, setTransactions] = useState<TransactionItem[]>([]);
  const [summary, setSummary] = useState<FinanceSummary | null>(null);
  const [err, setErr] = useState('');
  const [ticketRows, setTicketRows] = useState<TicketRow[]>([]);
  const [ticketOpen, setTicketOpen] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const [entry, setEntry] = useState<TransactionItem | 'new' | null>(null);
  const [attachingTx, setAttachingTx] = useState<TransactionItem | null>(null);
  const [auditTx, setAuditTx] = useState<TransactionItem | null>(null);
  const [detaching, setDetaching] = useState<{ tx: TransactionItem; file: { id: string; filename: string } } | null>(null);
  const [highlightTxId, setHighlightTxId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [view, setView] = useState<'ledger' | 'rules'>('ledger');
  const [rulesMounted, setRulesMounted] = useState(false);
  const [rulesVersion, setRulesVersion] = useState(0);
  const [snapshotRefresh, setSnapshotRefresh] = useState(0);
  const [activeSnapshot, setActiveSnapshot] = useState<FinanceSnapshotDetail | null>(null);
  const [statementTarget, setStatementTarget] = useState<{ version: number; personKey: string } | null>(null);

  const load = useCallback(async () => {
    const data = await api<{ transactions: TransactionItem[]; summary: FinanceSummary | null }>(path);
    setTransactions(data.transactions);
    setSummary(data.summary);
    setSnapshotRefresh((n) => n + 1);
    setErr('');
  }, [path]);

  useEffect(() => {
    load().catch((e: Error) => setErr(e.message)).finally(() => setLoading(false));
  }, [load]);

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
    (sum, r) => {
      const price = decimalUnits(r.price || '0', 2, MAX_ITEM_CENTS);
      const count = decimalUnits(r.count || '0', 1, MAX_TICKET_COUNT * 10);
      return price !== null && count !== null && count % 10 === 0 ? sum + BigInt(price) * BigInt(count / 10) : sum;
    }, 0n,
  );

  const saveTicket = async () => {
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
            price: r.price || "0",
            count: r.count || "0",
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


  const remove = async (txId: string) => {
    try {
      await api(path + '/' + txId, { method: 'DELETE' });
      toast.success('已删除');
      await load();
    } catch (error) {
      toast.error((error as Error).message);
    }
  };

  const detachAttachment = async (txId: string, fileId: string) => {
    try {
      await api(`${path}/${txId}/attachments/${fileId}`, { method: 'DELETE', body: { reason: '移除凭证' } });
      toast.success('凭证已移除');
      await load();
    } catch (error) {
      toast.error((error as Error).message);
    }
  };

  const inspectSimilar = (txId: string) => {
    setHighlightTxId(txId);
    window.setTimeout(() => {
      setHighlightTxId((cur) => (cur === txId ? null : cur));
    }, 4000);
  };

  const stopInactiveRule = async (personKey: string) => {
    try {
      const data = await api<FinanceRuleSetView>(path + '/rules');
      const row = data.rules.find((item) => item.personKey === personKey && item.inactiveRuleActive);
      if (!row) { await load(); return; }
      await api(path + '/rules', { method: 'PUT', body: {
        expectedRevision: data.revision, rules: [{ ...row, participates: false, subsidyCents: 0 }],
      } });
      setRulesVersion((version) => version + 1);
      toast.success('已停用分账规则');
      await load();
    } catch (error) {
      toast.error((error as Error).message);
    }
  };

  return <div className="space-y-3">
    <div data-tour="tab-finance" className="flex flex-wrap items-center justify-between gap-2">
      <h1 className="editorial-heading">财务</h1>
      <div className="flex w-full flex-wrap justify-end gap-2 sm:w-auto">
        {canManage && <Button variant="outline" className="min-h-11" onClick={openTicket}>门票设置</Button>}
        {canManage && <Button variant="outline" className="min-h-11" onClick={() => setExportOpen(true)}><Download className="size-4" />导出 CSV</Button>}
        {canAdd && <Button className="min-h-11" onClick={() => setEntry('new')}><Plus className="size-4" />记一笔</Button>}
      </div>
    </div>
    {strict && <div className="flex flex-wrap gap-2 border-b pb-2" aria-label="财务视图">
      <Button variant={view === 'ledger' ? 'secondary' : 'ghost'} className="min-h-11" aria-pressed={view === 'ledger'} onClick={() => setView('ledger')}>账目与结算</Button>
      <Button variant={view === 'rules' ? 'secondary' : 'ghost'} className="min-h-11" aria-pressed={view === 'rules'} onClick={() => {
        setRulesMounted(true); setView('rules');
      }}>分账规则{(summary?.conflictCount || summary?.inactiveActiveCount) ? <span role="img" aria-label="有待核对规则" className="size-2 rounded-full bg-warning-soft-foreground" /> : null}</Button>
    </div>}
    {err && <p role="alert" className="rounded bg-destructive-soft p-3 text-sm text-destructive-soft-foreground">{err}</p>}
    {(!strict || view === 'ledger') && <>
      {summary && <FinanceOverview summary={activeSnapshot ? activeSnapshot.summary : summary} />}
      <SnapshotDiffPanel
        path={path}
        strict={strict}
        refreshKey={snapshotRefresh}
        onSelectSnapshot={setActiveSnapshot}
        onOpenStatement={(version, personKey) => setStatementTarget({ version, personKey })}
      />
      {strict && (activeSnapshot ? activeSnapshot.summary : summary) && (
        <FinanceSettlement
          summary={activeSnapshot ? activeSnapshot.summary : summary!}
          snapshotVersion={activeSnapshot?.version ?? null}
          onDisable={activeSnapshot ? undefined : (key) => void stopInactiveRule(key)}
          onOpenStatement={(version, personKey) => setStatementTarget({ version, personKey })}
        />
      )}
      <TransferListPanel
        path={path}
        strict={strict}
        myUserId={user?.id}
        refreshKey={snapshotRefresh}
        snapshotVersion={activeSnapshot?.version ?? null}
      />
      {loading && <Skeleton className="h-28 w-full" />}
      {!loading && !err && <FinanceTransactionList
        transactions={transactions}
        canEdit={(tx) => canManage || (canAdd && tx.createdBy === user?.id)}
        highlightTxId={highlightTxId}
        onEdit={setEntry}
        onDelete={setDeletingId}
        onAttach={setAttachingTx}
        onDetach={(tx, file) => setDetaching({ tx, file })}
        onViewAudits={setAuditTx}
      />}
    </>}
    {strict && rulesMounted && <div hidden={view !== 'rules'}>
      <FinanceRulesPanel key={rulesVersion} path={path} onSaved={load} />
    </div>}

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
                  size="icon" className="size-11"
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


    {exportOpen && <FinanceExportDialog path={path} strict={strict} people={summary?.perPerson ?? []} close={() => setExportOpen(false)} />}
    {entry && <FinanceEntryOverlay
      key={entry === 'new' ? entry : `${entry.id}-${entry.version ?? 0}`}
      path={path}
      candidates={candidates}
      userId={user?.id}
      tx={entry === 'new' ? undefined : entry}
      close={() => setEntry(null)}
      onSaved={load}
      onInspectSimilar={inspectSimilar}
      onRefreshConflict={(latest) => setEntry(latest)}
    />}
    <FinanceAttachDialog
      path={path}
      tx={attachingTx}
      onClose={() => setAttachingTx(null)}
      onAttached={load}
    />
    <FinanceAuditHistoryDrawer
      path={path}
      tx={auditTx}
      onClose={() => setAuditTx(null)}
    />
    <PersonalStatementDialog
      path={path}
      version={statementTarget?.version ?? null}
      personKey={statementTarget?.personKey ?? null}
      onClose={() => setStatementTarget(null)}
    />
    <AlertDialog open={!!detaching} onOpenChange={(o) => !o && setDetaching(null)}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>移除这份凭证附件？</AlertDialogTitle>
          <AlertDialogDescription>
            将从账目中移除「{detaching?.file.filename}」并清理原文件。移除后无法重新下载，更正记录仅保留文件名元数据。
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>取消</AlertDialogCancel>
          <AlertDialogAction
            onClick={() => {
              if (detaching) void detachAttachment(detaching.tx.id, detaching.file.id);
              setDetaching(null);
            }}
          >
            确认移除
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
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
  </div>;
}
