import { useEffect, useState, type FormEvent } from 'react';
import { toast } from 'sonner';
import { api } from '../../api/client';
import type { MaterialDefectResolution, MaterialDeliveryItem, MaterialReceiptDefectItem } from '../../types';
import { FormOverlay } from '../FormOverlay';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projectId: string;
  delivery: MaterialDeliveryItem | null;
  defect: MaterialReceiptDefectItem | null;
  onResolved: () => Promise<void>;
}

/** 破损 / 不合格结案弹层：补印（可选自动开补印单）/ 退款结案 / 接受差异（绝不凭空增加库存或自动记账） */
export default function DefectResolveDialog({
  open,
  onOpenChange,
  projectId,
  delivery,
  defect,
  onResolved,
}: Props) {
  const [resolution, setResolution] = useState<Exclude<MaterialDefectResolution, 'open'>>('reprint');
  const [createReprintDelivery, setCreateReprintDelivery] = useState(true);
  const [returnedQty, setReturnedQty] = useState(0);
  const [note, setNote] = useState('');
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (open && defect) {
      setResolution('reprint');
      setCreateReprintDelivery(true);
      setReturnedQty(defect.returnedQty);
      setNote('');
    }
  }, [open, defect]);

  if (!delivery || !defect) return null;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    setSubmitting(true);
    try {
      const res = await api<{ reprintDeliveryId?: string | null }>(
        `/api/projects/${projectId}/physical/deliveries/${delivery.id}/defects/${defect.id}/resolve`,
        {
          method: 'POST',
          body: {
            resolution,
            createReprintDelivery: resolution === 'reprint' ? createReprintDelivery : false,
            returnedQty,
            note: note.trim(),
          },
        },
      );
      toast.success(
        resolution === 'reprint'
          ? res.reprintDeliveryId
            ? `已标记补印结案并自动建立 ${defect.qty} ${delivery.unit}补印批次`
            : '已标记补印结案'
          : resolution === 'refund'
            ? '已标记退款结案（不增加库存，请在财务模块核对尾款/退款）'
            : '已标记接受差异结案（不增加可用库存）',
      );
      onOpenChange(false);
      await onResolved();
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <FormOverlay
      open={open}
      onOpenChange={(v) => { if (!submitting) onOpenChange(v); }}
      title={`处理不合格差异 · ${defect.qty} ${delivery.unit}`}
      description={`${delivery.resource.name}（锁定 v${delivery.lockedVersion}）· ${defect.reason || '到货不合格'}`}
    >
      <form className="space-y-3" onSubmit={submit}>
        <fieldset disabled={submitting} className="space-y-3">
          <div className="space-y-2">
            <label className={`flex cursor-pointer items-start gap-2.5 rounded-lg border p-3 ${resolution === 'reprint' ? 'border-primary bg-primary/5' : 'border-border'}`}>
              <input
                type="radio"
                name="defect-res"
                checked={resolution === 'reprint'}
                onChange={() => setResolution('reprint')}
                className="mt-1"
              />
              <div className="space-y-0.5 text-sm">
                <p className="font-medium">补印结案（reprint）</p>
                <p className="text-xs text-muted-foreground">由印厂补印 {defect.qty} {delivery.unit}，补印单合格入库后将计入原单累计有效合格数。</p>
              </div>
            </label>

            <label className={`flex cursor-pointer items-start gap-2.5 rounded-lg border p-3 ${resolution === 'refund' ? 'border-primary bg-primary/5' : 'border-border'}`}>
              <input
                type="radio"
                name="defect-res"
                checked={resolution === 'refund'}
                onChange={() => setResolution('refund')}
                className="mt-1"
              />
              <div className="space-y-0.5 text-sm">
                <p className="font-medium">退款结案（refund）</p>
                <p className="text-xs text-muted-foreground">关闭差异；绝不增加在库数量，也不自动生成财务退款或尾款账目。</p>
              </div>
            </label>

            <label className={`flex cursor-pointer items-start gap-2.5 rounded-lg border p-3 ${resolution === 'accept_shortage' ? 'border-primary bg-primary/5' : 'border-border'}`}>
              <input
                type="radio"
                name="defect-res"
                checked={resolution === 'accept_shortage'}
                onChange={() => setResolution('accept_shortage')}
                className="mt-1"
              />
              <div className="space-y-0.5 text-sm">
                <p className="font-medium">接受差异（accept_shortage）</p>
                <p className="text-xs text-muted-foreground">接受少交/残次差异不再追补；绝不增加在库数量。</p>
              </div>
            </label>
          </div>

          {resolution === 'reprint' && (
            <label className="flex cursor-pointer items-center gap-2 rounded-md border bg-muted/20 p-2.5 text-xs">
              <Checkbox
                checked={createReprintDelivery}
                onCheckedChange={(v) => setCreateReprintDelivery(Boolean(v))}
              />
              <span>自动建立一条数量为 {defect.qty} {delivery.unit}（锁定 v{delivery.lockedVersion}）的补印送印单</span>
            </label>
          )}

          <div className="space-y-1.5">
            <Label htmlFor="defect-resolve-ret">退回印厂数量（≤ {defect.qty}）</Label>
            <Input
              id="defect-resolve-ret"
              type="number"
              min={0}
              max={defect.qty}
              value={returnedQty}
              onChange={(e) => setReturnedQty(Math.min(defect.qty, Math.max(0, Math.floor(Number(e.target.value) || 0))))}
            />
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="defect-resolve-note">结案说明（可选）</Label>
            <Textarea
              id="defect-resolve-note"
              rows={2}
              placeholder="如：印厂承诺 48 小时内免费补印 / 尾款按单价扣除"
              value={note}
              onChange={(e) => setNote(e.target.value)}
            />
          </div>

          <div className="flex justify-end gap-2">
            <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>取消</Button>
            <Button type="submit">{submitting ? '保存中…' : '确认结案'}</Button>
          </div>
        </fieldset>
      </form>
    </FormOverlay>
  );
}
