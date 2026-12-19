import { useState } from 'react';
import { toast } from 'sonner';
import { authorizedFetch } from '@/api/client';
import { FormOverlay } from '@/components/FormOverlay';
import { Button } from '@/components/ui/button';
import type { PersonRefView } from '@/types';

export default function FinanceExportDialog({ path, strict, people, close }:
  { path: string; strict: boolean; people: (PersonRefView & { personKey: string })[]; close: () => void }) {
  const [scope, setScope] = useState('transactions');
  const [personKey, setPersonKey] = useState('');
  const [busy, setBusy] = useState(false);
  const download = async () => {
    setBusy(true);
    try {
      const query = new URLSearchParams({ scope });
      const person = people.find((p) => p.personKey === personKey);
      if (person) {
        query.set('personKind', person.kind);
        query.set('personId', person.id);
      }
      const response = await authorizedFetch(path + '/export?' + query);
      if (!response.ok) {
        const body = await response.json().catch(() => null);
        throw new Error(body?.error?.message ?? '导出失败');
      }
      const url = URL.createObjectURL(await response.blob());
      const link = document.createElement('a');
      link.href = url;
      link.download = (scope === 'settlement' ? '结算明细' : '收支明细') + (person ? '-' + person.name : '') + '.csv';
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      toast.success('CSV 文件已导出');
      close();
    } catch (error) {
      toast.error((error as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return <FormOverlay open onOpenChange={(open) => { if (!open && !busy) close(); }} title="导出 CSV">
    {strict && <div className="grid gap-3">
      <label className="grid gap-1 text-sm font-medium">导出内容
        <select className="min-h-11 rounded-md border bg-background px-2" value={scope} onChange={(e) => setScope(e.target.value)}>
          <option value="transactions">收支明细</option><option value="settlement">按人结算明细</option>
        </select>
      </label>
      <label className="grid gap-1 text-sm font-medium">相关人员
        <select className="min-h-11 rounded-md border bg-background px-2" value={personKey} onChange={(e) => setPersonKey(e.target.value)}>
          <option value="">全部人员</option>
          {people.map((p) => <option key={p.personKey} value={p.personKey}>{p.name}</option>)}
        </select>
      </label>
    </div>}
    <Button className="min-h-11 w-full" disabled={busy} onClick={() => void download()}>{busy ? '导出中…' : '下载 CSV'}</Button>
  </FormOverlay>;
}
