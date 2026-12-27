import { useRef, useState, type FormEvent } from 'react';
import { toast } from 'sonner';
import { api } from '@/api/client';
import { FormOverlay } from '@/components/FormOverlay';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { MAX_ITEM_CENTS } from '@/demo/financeKernel';
import { decimalUnits } from '@/lib/financeMoney';

export interface PartyOption {
  value: string; // 'pool' | 'u:<id>' | 'e:<id>'
  label: string;
  party: { kind: 'pool' | 'user' | 'external'; id?: string };
}

interface Props {
  open: boolean;
  path: string;
  options: PartyOption[];
  defaultFrom?: string;
  defaultTo?: string;
  defaultAmount?: string;
  snapshotVersion?: number | null;
  onClose: () => void;
  onSaved: () => Promise<void>;
}

const selectClass = 'min-h-11 w-full rounded-md border bg-background px-2 text-sm';

export default function TransferRecordDialog({
  open,
  path,
  options,
  defaultFrom = '',
  defaultTo = '',
  defaultAmount = '',
  snapshotVersion = null,
  onClose,
  onSaved,
}: Props) {
  const [fromKey, setFromKey] = useState(defaultFrom);
  const [toKey, setToKey] = useState(defaultTo);
  const [amount, setAmount] = useState(defaultAmount);
  const [note, setNote] = useState('');
  const [files, setFiles] = useState<File[]>([]);
  const [busy, setBusy] = useState(false);
  const opIdRef = useRef(`tr-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);

  const amountCents = decimalUnits(amount, 2, MAX_ITEM_CENTS);
  const fromOpt = options.find((o) => o.value === fromKey);
  const toOpt = options.find((o) => o.value === toKey);
  const sameParty = !!fromKey && fromKey === toKey;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy || !amountCents || !fromOpt || !toOpt || sameParty) return;
    setBusy(true);
    try {
      const form = new FormData();
      form.set('clientOpId', opIdRef.current);
      form.set('fromParty', JSON.stringify(fromOpt.party));
      form.set('toParty', JSON.stringify(toOpt.party));
      form.set('amount', amount);
      form.set('transferredAt', new Date().toISOString());
      if (snapshotVersion) form.set('snapshotVersion', String(snapshotVersion));
      if (note.trim()) form.set('note', note.trim());
      for (const file of files) form.append('files', file);
      await api(`${path}/transfers`, { formData: form });
      toast.success('已登记实际转款（等待对方确认收讫）');
      await onSaved();
      onClose();
    } catch (error) {
      toast.error((error as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <FormOverlay
      open={open}
      onOpenChange={(next) => { if (!next && !busy) onClose(); }}
      title="登记展后实付转款"
      description="仅用于记录成员间或公款池结清转款，绝不重复计入活动经营收支成本。"
      size="wide"
    >
      <form onSubmit={submit} className="space-y-3">
        <div className="grid gap-2 sm:grid-cols-2">
          <label className="space-y-1 text-sm font-medium">付款方
            <select className={selectClass} value={fromKey} onChange={(e) => setFromKey(e.target.value)} required>
              <option value="">选择付款方</option>
              {options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
            </select>
          </label>
          <label className="space-y-1 text-sm font-medium">收款方
            <select className={selectClass} value={toKey} onChange={(e) => setToKey(e.target.value)} required>
              <option value="">选择收款方</option>
              {options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
            </select>
          </label>
        </div>
        {sameParty && <p className="text-xs text-destructive">付款方与收款方不能相同。</p>}

        <div className="space-y-1.5">
          <Label htmlFor="tr-amount">实际转款金额（元）</Label>
          <Input
            id="tr-amount"
            className="min-h-11"
            inputMode="decimal"
            placeholder="例如 200.00"
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
            required
          />
        </div>

        <div className="space-y-1.5">
          <Label htmlFor="tr-note">转款备注（选填）</Label>
          <Textarea id="tr-note" placeholder="如：支付宝首笔转款 / 公款账户拨付" value={note} onChange={(e) => setNote(e.target.value)} maxLength={500} />
        </div>

        <div className="space-y-1.5">
          <Label htmlFor="tr-files">转款回执凭证（可选，仅财务及双方本人可下载）</Label>
          <Input
            id="tr-files"
            type="file"
            multiple
            className="min-h-11"
            onChange={(e) => setFiles(e.target.files ? Array.from(e.target.files).slice(0, 6) : [])}
          />
        </div>

        <div className="flex flex-wrap justify-end gap-2">
          <Button type="button" variant="outline" className="min-h-11" disabled={busy} onClick={onClose}>取消</Button>
          <Button type="submit" className="min-h-11" disabled={busy || !amountCents || !fromOpt || !toOpt || sameParty}>
            {busy ? '提交中…' : '确认登记转款'}
          </Button>
        </div>
      </form>
    </FormOverlay>
  );
}
