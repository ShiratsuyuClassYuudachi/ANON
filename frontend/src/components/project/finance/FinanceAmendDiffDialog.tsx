import { useId, useState, type FormEvent } from 'react';
import { AlertTriangle, RefreshCw } from 'lucide-react';
import { FormOverlay } from '@/components/FormOverlay';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { formatCents } from '@/lib/financeMoney';
import type { TransactionItem } from '@/types';

export interface AmendDiffRow {
  field: string;
  label: string;
  before: string;
  after: string;
}

interface Props {
  open: boolean;
  diffs: AmendDiffRow[];
  requiresReason: boolean;
  busy: boolean;
  conflictLatest: TransactionItem | null;
  onCancel: () => void;
  onConfirm: (reason: string) => Promise<void>;
  onRefreshLatest: (latest: TransactionItem) => void;
}

export default function FinanceAmendDiffDialog({
  open,
  diffs,
  requiresReason,
  busy,
  conflictLatest,
  onCancel,
  onConfirm,
  onRefreshLatest,
}: Props) {
  const [reason, setReason] = useState('');
  const captionId = useId();
  const trimmed = reason.trim();
  const canSubmit = !busy && !conflictLatest && (!requiresReason || trimmed.length > 0);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!canSubmit) return;
    await onConfirm(trimmed);
  };

  return (
    <FormOverlay
      open={open}
      onOpenChange={(next) => { if (!next && !busy) onCancel(); }}
      title="核对账目更正"
      description="修改会留存更正记录并递增账目版本号，请核对变更前后内容。"
      size="wide"
    >
      <form onSubmit={handleSubmit} className="space-y-4">
        {conflictLatest && (
          <div role="alert" className="space-y-2 rounded-lg border border-warning bg-warning-soft/50 p-3 text-sm">
            <div className="flex items-start gap-2 font-medium text-warning-soft-foreground">
              <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
              <span>该账目已被他人更新至 v{conflictLatest.version ?? 0}，本次提交未覆盖原数据</span>
            </div>
            <p className="text-xs text-muted-foreground">
              服务端最新内容：{conflictLatest.type === 'income' ? '收入' : '支出'} ¥{formatCents(conflictLatest.amountCents)} · {conflictLatest.payer.name}
              {conflictLatest.note ? ` · ${conflictLatest.note}` : ''}
            </p>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="min-h-10"
              onClick={() => onRefreshLatest(conflictLatest)}
            >
              <RefreshCw className="size-4" aria-hidden="true" /> 刷新并按最新版本重新编辑
            </Button>
          </div>
        )}

        <div
          tabIndex={0}
          role="region"
          aria-labelledby={captionId}
          className="max-h-64 overflow-auto rounded-md border [container-type:inline-size]"
        >
          <table className="w-full border-separate border-spacing-0 text-sm">
            <caption id={captionId} className="sr-only">账目变更前后对照表</caption>
            <thead className="sticky top-0 z-10 hidden bg-muted/80 backdrop-blur [@container(min-width:460px)]:table-header-group">
              <tr>
                <th scope="col" className="border-b px-3 py-2 text-left font-medium text-muted-foreground">变更项</th>
                <th scope="col" className="border-b px-3 py-2 text-left font-medium text-muted-foreground">变更前</th>
                <th scope="col" className="border-b px-3 py-2 text-left font-medium text-muted-foreground">变更后</th>
              </tr>
            </thead>
            <tbody className="divide-y">
              {diffs.map((row) => (
                <tr
                  key={row.field}
                  className="block border-b p-3 last:border-b-0 [@container(min-width:460px)]:table-row [@container(min-width:460px)]:border-b-0 [@container(min-width:460px)]:p-0"
                >
                  <th
                    scope="row"
                    className="block pb-1 text-left font-medium text-foreground [@container(min-width:460px)]:table-cell [@container(min-width:460px)]:border-b [@container(min-width:460px)]:px-3 [@container(min-width:460px)]:py-2 [@container(min-width:460px)]:align-top"
                  >
                    {row.label}
                  </th>
                  <td className="block py-0.5 text-muted-foreground wrap-anywhere [@container(min-width:460px)]:table-cell [@container(min-width:460px)]:border-b [@container(min-width:460px)]:px-3 [@container(min-width:460px)]:py-2 [@container(min-width:460px)]:align-top">
                    <span className="mr-1.5 text-xs font-medium text-muted-foreground [@container(min-width:460px)]:hidden">变更前：</span>
                    <span className="line-through decoration-muted-foreground/60">{row.before}</span>
                  </td>
                  <td className="block py-0.5 font-medium text-foreground wrap-anywhere [@container(min-width:460px)]:table-cell [@container(min-width:460px)]:border-b [@container(min-width:460px)]:px-3 [@container(min-width:460px)]:py-2 [@container(min-width:460px)]:align-top">
                    <span className="mr-1.5 text-xs font-medium text-muted-foreground [@container(min-width:460px)]:hidden">变更后：</span>
                    <span>{row.after}</span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <div className="space-y-1.5">
          <Label htmlFor="finance-amend-reason">
            更正原因{requiresReason ? <span className="ml-1 text-destructive">*</span> : <span className="ml-1 text-xs font-normal text-muted-foreground">（选填）</span>}
          </Label>
          <Textarea
            id="finance-amend-reason"
            placeholder={requiresReason ? '例如：印厂加急费 50 元一并结算 / 原填付款人有误' : '可补充修改背景（选填）'}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            maxLength={500}
            required={requiresReason}
            disabled={busy || !!conflictLatest}
          />
          {requiresReason && !trimmed && !conflictLatest && (
            <p className="text-xs text-muted-foreground">修改金额、类型、付款人或分摊时须填写更正原因。</p>
          )}
        </div>

        <div className="flex flex-wrap justify-end gap-2">
          <Button type="button" variant="outline" className="min-h-11" disabled={busy} onClick={onCancel}>
            返回修改
          </Button>
          <Button type="submit" className="min-h-11" disabled={!canSubmit}>
            {busy ? '保存中…' : '确认更正并保存'}
          </Button>
        </div>
      </form>
    </FormOverlay>
  );
}
