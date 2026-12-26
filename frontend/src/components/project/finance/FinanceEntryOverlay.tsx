import { useState, type FormEvent } from 'react';
import { AlertTriangle, ExternalLink, Paperclip, X } from 'lucide-react';
import { toast } from 'sonner';
import { api, ApiError } from '@/api/client';
import { FormOverlay } from '@/components/FormOverlay';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { MAX_ITEM_CENTS } from '@/demo/financeKernel';
import { fmtLocal } from '@/lib/datetime';
import { decimalUnits, formatCents } from '@/lib/financeMoney';
import { personRef } from '@/lib/people';
import type { PersonRef, SimilarTransactionItem, TransactionItem } from '@/types';
import ExpenseAllocationEditor, { allocationLabels, parseAllocation, type AllocationDraft, type Candidate } from './ExpenseAllocationEditor';
import FinanceAmendDiffDialog, { type AmendDiffRow } from './FinanceAmendDiffDialog';

const keyOf = (p: PersonRef) => (p.kind === 'user' ? 'u:' : 'e:') + p.id;
const originalDraft = (tx?: TransactionItem): AllocationDraft => {
  if (tx?.allocation) return { mode: tx.allocation.mode, rows: tx.allocation.entries.map((entry) => ({
    personKey: keyOf(entry.person), name: entry.person.name, weight: String((entry.weightUnits ?? 10_000) / 10_000),
    amount: entry.amountCents === undefined ? '' : formatCents(entry.amountCents),
  })) };
  const rows = (tx?.splitAmong ?? []).map((p) => ({ personKey: 'u:' + p.userId, name: p.name, weight: '1', amount: '' }));
  return { mode: rows.length ? 'equal' : 'pool', rows };
};
const selectClass = 'min-h-11 w-full rounded-md border bg-background px-2 text-sm';

function formatDraftAllocation(
  type: 'income' | 'expense',
  draft: AllocationDraft,
): string {
  if (type === 'income') return '无（收入）';
  if (draft.mode === 'pool') return allocationLabels.pool;
  const parts = draft.rows.map((r) => {
    if (draft.mode === 'weighted') return `${r.name}(${r.weight || '1'})`;
    if (draft.mode === 'amount') return `${r.name}(¥${r.amount || '0'})`;
    return r.name;
  });
  return `${allocationLabels[draft.mode]}：${parts.join('、')}`;
}

function canonicalDraftKey(type: 'income' | 'expense', draft: AllocationDraft) {
  if (type === 'income') return 'income';
  return JSON.stringify({
    mode: draft.mode,
    rows: draft.rows.map((r) => ({
      k: r.personKey,
      w: draft.mode === 'weighted' ? decimalUnits(r.weight, 4, 10_000_000) : undefined,
      a: draft.mode === 'amount' ? decimalUnits(r.amount, 2, MAX_ITEM_CENTS) : undefined,
    })),
  });
}

export default function FinanceEntryOverlay({ path, tx, candidates, userId, close, onSaved, onInspectSimilar, onRefreshConflict }: {
  path: string;
  tx?: TransactionItem;
  candidates: Candidate[];
  userId?: string;
  close: () => void;
  onSaved: () => Promise<void>;
  onInspectSimilar?: (txId: string) => void;
  onRefreshConflict?: (latest: TransactionItem) => void;
}) {
  const [type, setType] = useState(tx?.type ?? 'expense');
  const [amount, setAmount] = useState(tx ? formatCents(tx.amountCents) : '');
  const [note, setNote] = useState(tx?.note ?? '');
  const [payer, setPayer] = useState(tx ? keyOf(tx.payer) : candidates.some((p) => p.personKey === 'u:' + userId) ? 'u:' + userId : '');
  const [draft, setDraft] = useState(() => originalDraft(tx));
  const [files, setFiles] = useState<File[]>([]);
  const [attachmentDeferred, setAttachmentDeferred] = useState(Boolean(tx?.attachmentDeferred));
  const [busy, setBusy] = useState(false);

  // 新建相似账提醒（非阻断）
  const [similarList, setSimilarList] = useState<SimilarTransactionItem[] | null>(null);
  const [checkedKey, setCheckedKey] = useState('');

  // 编辑更正对照弹窗
  const [diffOpen, setDiffOpen] = useState(false);
  const [conflictLatest, setConflictLatest] = useState<TransactionItem | null>(null);

  const amountCents = decimalUnits(amount, 2, MAX_ITEM_CENTS);
  const baseDraft = originalDraft(tx);
  const modern = type === 'expense' && (!tx || tx.type !== type || canonicalDraftKey(type, draft) !== canonicalDraftKey(tx.type, baseDraft));
  const allocation = parseAllocation(draft, amountCents);
  const amountMismatch = type === 'expense' && draft.mode === 'amount' && !allocation;
  const originalAmounts = tx?.allocation?.mode === 'amount' && draft.mode === 'amount' &&
    tx.allocation.entries.length === draft.rows.length &&
    tx.allocation.entries.every((entry, i) => keyOf(entry.person) === draft.rows[i].personKey)
    ? tx.allocation.entries.map((entry) => entry.amountCents!) : undefined;

  const payerOptions = tx && !candidates.some((candidate) => candidate.personKey === keyOf(tx.payer))
    ? [...candidates, { personKey: keyOf(tx.payer), name: tx.payer.name }] : candidates;
  const allocationOptions = [...candidates, ...draft.rows.filter((row, i) =>
    !candidates.some((candidate) => candidate.personKey === row.personKey) &&
    draft.rows.findIndex((item) => item.personKey === row.personKey) === i)];

  const payerNameOf = (pk: string) => payerOptions.find((p) => p.personKey === pk)?.name ?? tx?.payer.name ?? pk;

  const computeEditDiffs = (): { rows: AmendDiffRow[]; requiresReason: boolean } => {
    if (!tx || !amountCents) return { rows: [], requiresReason: false };
    const rows: AmendDiffRow[] = [];
    let requiresReason = false;
    if (tx.type !== type) {
      requiresReason = true;
      rows.push({
        field: 'type',
        label: '收支类型',
        before: tx.type === 'income' ? '收入' : '支出',
        after: type === 'income' ? '收入' : '支出',
      });
    }
    if (tx.amountCents !== amountCents) {
      requiresReason = true;
      rows.push({
        field: 'amount',
        label: '金额（元）',
        before: `¥${formatCents(tx.amountCents)}`,
        after: `¥${formatCents(amountCents)}`,
      });
    }
    if (keyOf(tx.payer) !== payer) {
      requiresReason = true;
      rows.push({
        field: 'payer',
        label: type === 'income' ? '收款人' : '付款人',
        before: tx.payer.name,
        after: payerNameOf(payer),
      });
    }
    if (canonicalDraftKey(tx.type, baseDraft) !== canonicalDraftKey(type, draft)) {
      requiresReason = true;
      rows.push({
        field: 'allocation',
        label: '分摊方式',
        before: formatDraftAllocation(tx.type, baseDraft),
        after: formatDraftAllocation(type, draft),
      });
    }
    if ((tx.note ?? '') !== note) {
      rows.push({
        field: 'note',
        label: '账目事由',
        before: tx.note || '（空）',
        after: note || '（空）',
      });
    }
    const nextDeferred = tx.attachments.length === 0 && attachmentDeferred;
    if (Boolean(tx.attachmentDeferred) !== nextDeferred) {
      rows.push({
        field: 'attachmentDeferred',
        label: '凭证状态',
        before: tx.attachmentDeferred ? '稍后补凭证' : '正常',
        after: nextDeferred ? '稍后补凭证' : '正常',
      });
    }
    return { rows, requiresReason };
  };

  const createEntry = async () => {
    const form = new FormData();
    form.set('type', type);
    form.set('amount', amount);
    form.set('note', note);
    form.set('payer', JSON.stringify(personRef(payer)));
    if (modern) form.set('allocation', JSON.stringify(allocation));
    if (files.length === 0 && attachmentDeferred) form.set('attachmentDeferred', 'true');
    for (const file of files) form.append('files', file);
    await api(path, { formData: form });
    close();
    toast.success('已记账');
    await onSaved();
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy || !amountCents || !payer || (modern && !allocation) || amountMismatch) return;

    if (tx) {
      const { rows } = computeEditDiffs();
      if (!rows.length) {
        toast.info('未检测到任何字段变更');
        return;
      }
      setConflictLatest(null);
      setDiffOpen(true);
      return;
    }

    // 新建模式：先执行非阻断的近 48h 相似账检查
    const sig = `${type}|${amountCents}|${payer}`;
    if (checkedKey !== sig) {
      setBusy(true);
      try {
        const res = await api<{ similar: SimilarTransactionItem[] }>(`${path}/check-similar`, {
          method: 'POST',
          body: { type, amount, payer: personRef(payer) },
        });
        setCheckedKey(sig);
        if (res.similar.length > 0) {
          setSimilarList(res.similar);
          return;
        }
        await createEntry();
      } catch (error) {
        toast.error((error as Error).message);
      } finally {
        setBusy(false);
      }
      return;
    }

    setBusy(true);
    try {
      await createEntry();
    } catch (error) {
      toast.error((error as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const confirmAmend = async (reason: string) => {
    if (!tx || busy) return;
    setBusy(true);
    try {
      await api(`${path}/${tx.id}`, {
        method: 'PATCH',
        body: {
          type,
          amount,
          note,
          expectedVersion: tx.version ?? 0,
          reason,
          attachmentDeferred: tx.attachments.length === 0 ? attachmentDeferred : false,
          ...(payer !== keyOf(tx.payer) ? { payer: personRef(payer) } : {}),
          ...(modern ? { allocation } : {}),
        },
      });
      setDiffOpen(false);
      close();
      toast.success('账目已更正并记录留痕');
      await onSaved();
    } catch (error) {
      if (error instanceof ApiError && error.status === 409 && error.code === 'tx_version_conflict') {
        const latest = (error.data?.latestTransaction as TransactionItem | undefined) ?? null;
        if (latest) {
          setConflictLatest(latest);
          toast.error('账目已被他人修改，请核对最新版本');
          return;
        }
      }
      toast.error((error as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const editDiff = tx ? computeEditDiffs() : { rows: [], requiresReason: false };

  return (
    <>
      <FormOverlay
        open={!diffOpen}
        onOpenChange={(open) => { if (!open && !busy && !diffOpen) close(); }}
        title={tx ? `编辑账目（v${tx.version ?? 0}）` : '记一笔'}
        size="wide"
      >
        <form onSubmit={submit} className="space-y-3">
          {!tx && similarList && similarList.length > 0 && (
            <div role="status" className="space-y-2 rounded-lg border border-warning bg-warning-soft/50 p-3 text-sm">
              <div className="flex items-start gap-2 font-medium text-warning-soft-foreground">
                <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
                <span>疑似已有相同记录（近 48 小时同金额、同付款人共 {similarList.length} 笔）</span>
              </div>
              <ul className="space-y-1.5 text-xs">
                {similarList.map((item) => (
                  <li key={item.id} className="flex flex-wrap items-center justify-between gap-2 rounded bg-background/80 px-2.5 py-1.5">
                    <span className="min-w-0 wrap-anywhere">
                      {item.note || '未填事由'} · ¥{formatCents(item.amountCents)} · {item.payerName} · {fmtLocal(item.createdAt)}
                    </span>
                    {onInspectSimilar && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="h-8 text-xs"
                        onClick={() => {
                          close();
                          onInspectSimilar(item.id);
                        }}
                      >
                        <ExternalLink className="size-3.5" aria-hidden="true" /> 查看原账
                      </Button>
                    )}
                  </li>
                ))}
              </ul>
              <div className="flex flex-wrap justify-end gap-2">
                <Button type="button" variant="outline" size="sm" className="min-h-10" onClick={() => { setSimilarList(null); setCheckedKey(''); }}>
                  返回修改
                </Button>
                <Button type="submit" size="sm" className="min-h-10" disabled={busy}>
                  {busy ? '保存中…' : '确认新增（非重复）'}
                </Button>
              </div>
            </div>
          )}

          <fieldset disabled={busy} className="space-y-3">
            <div className="grid grid-cols-2 gap-2">
              <label className="space-y-1 text-sm font-medium">收支类型
                <select
                  className={selectClass}
                  value={type}
                  onChange={(e) => { setType(e.target.value as 'expense' | 'income'); setSimilarList(null); setCheckedKey(''); }}
                >
                  <option value="expense">支出</option><option value="income">收入</option>
                </select>
              </label>
              <label className="space-y-1 text-sm font-medium">金额（元）
                <Input
                  className="min-h-11"
                  inputMode="decimal"
                  value={amount}
                  onChange={(e) => { setAmount(e.target.value); setSimilarList(null); setCheckedKey(''); }}
                  required
                />
              </label>
            </div>
            <label className="block space-y-1 text-sm font-medium">{type === 'expense' ? '付款人' : '收款人'}
              <select
                className={selectClass}
                value={payer}
                onChange={(e) => { setPayer(e.target.value); setSimilarList(null); setCheckedKey(''); }}
                required
              >
                <option value="">选择人员</option>
                {payerOptions.map((p) => <option key={p.personKey} value={p.personKey}>{p.name}</option>)}
              </select>
            </label>
            {type === 'expense' && <ExpenseAllocationEditor draft={draft} onChange={setDraft} candidates={allocationOptions}
              amountCents={amountCents} originalAmounts={originalAmounts} />}
            <div className="space-y-1.5">
              <Label htmlFor="entry-note">账目事由</Label>
              <Textarea id="entry-note" value={note} onChange={(e) => setNote(e.target.value)} />
            </div>
            {!tx && (
              <div className="space-y-2">
                <Label htmlFor="entry-files">凭证附件</Label>
                <Input
                  id="entry-files"
                  className="min-h-11"
                  type="file"
                  multiple
                  onChange={(e) => {
                    const picked = e.target.files ? Array.from(e.target.files) : [];
                    setFiles(picked);
                    if (picked.length > 0) setAttachmentDeferred(false);
                  }}
                />
                {files.length > 0 && (
                  <ul className="space-y-1 rounded border bg-muted/30 p-2 text-xs">
                    {files.map((f, i) => (
                      <li key={`${f.name}-${i}`} className="flex items-center justify-between gap-2">
                        <span className="flex min-w-0 items-center gap-1.5">
                          <Paperclip className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                          <span className="truncate">{f.name}</span>
                        </span>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-sm"
                          aria-label={`移除 ${f.name}`}
                          onClick={() => setFiles((prev) => prev.filter((_, idx) => idx !== i))}
                        >
                          <X className="size-3.5" aria-hidden="true" />
                        </Button>
                      </li>
                    ))}
                  </ul>
                )}
                <label className="flex min-h-10 cursor-pointer items-center gap-2 text-sm text-muted-foreground">
                  <input
                    type="checkbox"
                    className="size-4 rounded border"
                    checked={attachmentDeferred}
                    disabled={files.length > 0}
                    onChange={(e) => setAttachmentDeferred(e.target.checked)}
                  />
                  <span>稍后补凭证（先记账，后续直接在原账目补传，不重复建账）</span>
                </label>
              </div>
            )}
            {tx && tx.attachments.length === 0 && (
              <label className="flex min-h-10 cursor-pointer items-center gap-2 text-sm text-muted-foreground">
                <input
                  type="checkbox"
                  className="size-4 rounded border"
                  checked={attachmentDeferred}
                  onChange={(e) => setAttachmentDeferred(e.target.checked)}
                />
                <span>标记为「待补凭证」（提示后续在原账目补传）</span>
              </label>
            )}
          </fieldset>

          {(!similarList || similarList.length === 0) && (
            <Button
              type="submit"
              className="min-h-11 w-full"
              disabled={busy || !amountCents || !payer || (modern && !allocation) || amountMismatch}
            >
              {busy ? '处理中…' : tx ? '下一步：核对变更' : '保存账目'}
            </Button>
          )}
        </form>
      </FormOverlay>

      {tx && diffOpen && (
        <FinanceAmendDiffDialog
          open={diffOpen}
          diffs={editDiff.rows}
          requiresReason={editDiff.requiresReason}
          busy={busy}
          conflictLatest={conflictLatest}
          onCancel={() => { setDiffOpen(false); setConflictLatest(null); }}
          onConfirm={confirmAmend}
          onRefreshLatest={(latest) => {
            setDiffOpen(false);
            setConflictLatest(null);
            if (onRefreshConflict) onRefreshConflict(latest);
            void onSaved();
          }}
        />
      )}
    </>
  );
}
