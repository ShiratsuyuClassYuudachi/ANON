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
  return <FormOverlay open onOpenChange={(open) => { if (!open && !busy) close(); }} title="导出财务内部 CSV">
    <div className="space-y-3">
      <p className="rounded-md bg-warning-soft/60 p-2.5 text-xs text-warning-soft-foreground">
        <strong>财务内部总表</strong>：按人结算表末尾仍含项目公款池与资金缺口汇总，仅供财务核对，请勿直接转发给个人。如需给成员私发，请在「结算版本快照」打开该成员的<strong>脱敏个人对账单</strong>。
      </p>
      {strict && <div className="grid gap-3">
        <label className="grid gap-1 text-sm font-medium">导出内容
          <select className="min-h-11 rounded-md border bg-background px-2" value={scope} onChange={(e) => setScope(e.target.value)}>
            <option value="transactions">收支明细（内部）</option><option value="settlement">按人结算明细（含公款汇总）</option>
          </select>
        </label>
        <label className="grid gap-1 text-sm font-medium">相关人员
          <select className="min-h-11 rounded-md border bg-background px-2" value={personKey} onChange={(e) => setPersonKey(e.target.value)}>
            <option value="">全部人员</option>
            {people.map((p) => <option key={p.personKey} value={p.personKey}>{p.name}</option>)}
          </select>
        </label>
      </div>}
      <Button className="min-h-11 w-full" disabled={busy} onClick={() => void download()}>{busy ? '导出中…' : '下载内部 CSV'}</Button>
    </div>
  </FormOverlay>;
}
