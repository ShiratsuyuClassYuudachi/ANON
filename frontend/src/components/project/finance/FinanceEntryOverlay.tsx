import { useState, type FormEvent } from 'react';
import { toast } from 'sonner';
import { api } from '@/api/client';
import { FormOverlay } from '@/components/FormOverlay';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { MAX_ITEM_CENTS } from '@/demo/financeKernel';
import { decimalUnits, formatCents } from '@/lib/financeMoney';
import { personRef } from '@/lib/people';
import type { PersonRef, TransactionItem } from '@/types';
import ExpenseAllocationEditor, { parseAllocation, type AllocationDraft, type Candidate } from './ExpenseAllocationEditor';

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

export default function FinanceEntryOverlay({ path, tx, candidates, userId, close, onSaved }:
  { path: string; tx?: TransactionItem; candidates: Candidate[]; userId?: string; close: () => void; onSaved: () => Promise<void> }) {
  const [type, setType] = useState(tx?.type ?? 'expense');
  const [amount, setAmount] = useState(tx ? formatCents(tx.amountCents) : '');
  const [note, setNote] = useState(tx?.note ?? '');
  const [payer, setPayer] = useState(tx ? keyOf(tx.payer) : candidates.some((p) => p.personKey === 'u:' + userId) ? 'u:' + userId : '');
  const [draft, setDraft] = useState(() => originalDraft(tx));
  const [files, setFiles] = useState<FileList | null>(null);
  const [busy, setBusy] = useState(false);
  const amountCents = decimalUnits(amount, 2, MAX_ITEM_CENTS);
  const modern = type === 'expense' && (!tx || tx.type !== type || JSON.stringify(draft) !== JSON.stringify(originalDraft(tx)));
  const allocation = parseAllocation(draft, amountCents);
  const amountMismatch = type === 'expense' && draft.mode === 'amount' && !allocation;
  const originalAmounts = tx?.allocation?.mode === 'amount' && draft.mode === 'amount' &&
    tx.allocation.entries.length === draft.rows.length &&
    tx.allocation.entries.every((entry, i) => keyOf(entry.person) === draft.rows[i].personKey)
    ? tx.allocation.entries.map((entry) => entry.amountCents!) : undefined;
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy || !amountCents || !payer || (modern && !allocation) || amountMismatch) return;
    setBusy(true);
    try {
      if (tx) {
        await api(path + '/' + tx.id, { method: 'PATCH', body: {
          type, amount, note, ...(payer !== keyOf(tx.payer) ? { payer: personRef(payer) } : {}),
          ...(modern ? { allocation } : {}),
        } });
      } else {
        const form = new FormData();
        form.set('type', type);
        form.set('amount', amount);
        form.set('note', note);
        form.set('payer', JSON.stringify(personRef(payer)));
        if (modern) form.set('allocation', JSON.stringify(allocation));
        if (files) for (const file of files) form.append('files', file);
        await api(path, { formData: form });
      }
      close();
      toast.success(tx ? '账目已更新' : '已记账');
      await onSaved();
    } catch (error) {
      toast.error((error as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const payerOptions = tx && !candidates.some((candidate) => candidate.personKey === keyOf(tx.payer))
    ? [...candidates, { personKey: keyOf(tx.payer), name: tx.payer.name }] : candidates;
  const allocationOptions = [...candidates, ...draft.rows.filter((row, i) =>
    !candidates.some((candidate) => candidate.personKey === row.personKey) &&
    draft.rows.findIndex((item) => item.personKey === row.personKey) === i)];
  return <FormOverlay open onOpenChange={(open) => { if (!open && !busy) close(); }}
    title={tx ? '编辑账目' : '记一笔'} size="wide">
    <form onSubmit={submit} className="space-y-3">
      <fieldset disabled={busy} className="space-y-3">
        <div className="grid grid-cols-2 gap-2">
          <label className="space-y-1 text-sm font-medium">收支类型
            <select className={selectClass} value={type} onChange={(e) => setType(e.target.value as 'expense' | 'income')}>
              <option value="expense">支出</option><option value="income">收入</option>
            </select>
          </label>
          <label className="space-y-1 text-sm font-medium">金额（元）
            <Input className="min-h-11" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} required />
          </label>
        </div>
        <label className="block space-y-1 text-sm font-medium">{type === 'expense' ? '付款人' : '收款人'}
          <select className={selectClass} value={payer} onChange={(e) => setPayer(e.target.value)} required>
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
        {!tx && <div className="space-y-1.5">
          <Label htmlFor="entry-files">凭证附件</Label>
          <Input id="entry-files" className="min-h-11" type="file" multiple onChange={(e) => setFiles(e.target.files)} />
        </div>}
      </fieldset>
      <Button type="submit" className="min-h-11 w-full" disabled={busy || !amountCents || !payer || (modern && !allocation) || amountMismatch}>
        {busy ? '保存中…' : '保存账目'}
      </Button>
    </form>
  </FormOverlay>;
}
