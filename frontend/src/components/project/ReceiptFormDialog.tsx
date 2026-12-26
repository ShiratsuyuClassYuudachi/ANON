import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { Upload } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '../../api/client';
import type { MaterialDeliveryItem } from '../../types';
import { FormOverlay } from '../FormOverlay';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projectId: string;
  /** 全部可收货的交付批次（支持单批或同车多批勾选） */
  deliveries: MaterialDeliveryItem[];
  /** 若从某张交付卡打开，则默认选中该批次 */
  initialDeliveryId?: string | null;
  onRecorded: () => Promise<void>;
}

interface EntryDraft {
  deliveryId: string;
  checked: boolean;
  deliveredQty: number;
  qualifiedQty: number;
  damagedQty: number;
  otherDefectQty: number;
  returnedQty: number;
  defectReason: string;
  note: string;
  photoFileIds: string[];
  photoNames: string[];
}

function makeOpId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `rcpt-${crypto.randomUUID()}`;
  }
  return `rcpt-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export default function ReceiptFormDialog({
  open,
  onOpenChange,
  projectId,
  deliveries,
  initialDeliveryId,
  onRecorded,
}: Props) {
  const receivable = useMemo(
    () => deliveries.filter((d) => d.status !== 'cancelled' && d.kind === 'print_production'),
    [deliveries],
  );
  const [entries, setEntries] = useState<EntryDraft[]>([]);
  const [opId, setOpId] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [uploadingFor, setUploadingFor] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setOpId(makeOpId());
    setEntries(
      receivable.map((d) => {
        const undeliv = d.progress?.undeliveredQty ?? Math.max(0, d.orderedQty - d.receivedQty);
        const defQty = undeliv > 0 ? undeliv : Math.max(1, d.orderedQty);
        const checked = initialDeliveryId ? d.id === initialDeliveryId : undeliv > 0;
        return {
          deliveryId: d.id,
          checked,
          deliveredQty: defQty,
          qualifiedQty: defQty,
          damagedQty: 0,
          otherDefectQty: 0,
          returnedQty: 0,
          defectReason: '',
          note: '',
          photoFileIds: [],
          photoNames: [],
        };
      }),
    );
  }, [open, receivable, initialDeliveryId]);

  const updateEntry = (deliveryId: string, patch: Partial<EntryDraft>) => {
    setEntries((prev) => prev.map((e) => (e.deliveryId === deliveryId ? { ...e, ...patch } : e)));
  };

  const uploadPhoto = async (deliveryId: string, files: FileList | null) => {
    if (!files || files.length === 0) return;
    setUploadingFor(deliveryId);
    try {
      const addedIds: string[] = [];
      const addedNames: string[] = [];
      for (const file of Array.from(files)) {
        const fd = new FormData();
        fd.set('file', file);
        const res = await api<{ file: { id: string; filename: string } }>(`/api/projects/${projectId}/files`, {
          method: 'POST',
          formData: fd,
        });
        addedIds.push(res.file.id);
        addedNames.push(res.file.filename);
      }
      setEntries((prev) =>
        prev.map((e) =>
          e.deliveryId === deliveryId
            ? {
                ...e,
                photoFileIds: [...e.photoFileIds, ...addedIds],
                photoNames: [...e.photoNames, ...addedNames],
              }
            : e,
        ),
      );
      toast.success(`已上传 ${addedIds.length} 张现场照片`);
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setUploadingFor(null);
    }
  };

  const selectedEntries = entries.filter((e) => e.checked);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (submitting || selectedEntries.length === 0) return;

    for (const row of selectedEntries) {
      const sum = row.qualifiedQty + row.damagedQty + row.otherDefectQty;
      if (row.deliveredQty <= 0) {
        toast.error('本次送到数量必须大于 0');
        return;
      }
      if (row.deliveredQty !== sum) {
        toast.error(`数量不守恒：本次送到 (${row.deliveredQty}) ≠ 合格 (${row.qualifiedQty}) + 破损 (${row.damagedQty}) + 其他不合格 (${row.otherDefectQty})`);
        return;
      }
      if (row.returnedQty > row.damagedQty + row.otherDefectQty) {
        toast.error('退回数量不能大于本次不合格总数（破损 + 其他不合格）');
        return;
      }
    }

    setSubmitting(true);
    try {
      if (selectedEntries.length === 1) {
        const row = selectedEntries[0];
        await api(`/api/projects/${projectId}/physical/deliveries/${row.deliveryId}/receipts`, {
          method: 'POST',
          body: {
            clientOpId: opId,
            deliveredQty: row.deliveredQty,
            qualifiedQty: row.qualifiedQty,
            damagedQty: row.damagedQty,
            otherDefectQty: row.otherDefectQty,
            returnedQty: row.returnedQty,
            defectReason: row.defectReason.trim() || undefined,
            photoFileIds: row.photoFileIds,
            note: row.note.trim(),
          },
        });
      } else {
        await api(`/api/projects/${projectId}/physical/receipts/batch`, {
          method: 'POST',
          body: {
            clientOpId: opId,
            entries: selectedEntries.map((row) => ({
              deliveryId: row.deliveryId,
              deliveredQty: row.deliveredQty,
              qualifiedQty: row.qualifiedQty,
              damagedQty: row.damagedQty,
              otherDefectQty: row.otherDefectQty,
              returnedQty: row.returnedQty,
              defectReason: row.defectReason.trim() || undefined,
              photoFileIds: row.photoFileIds,
              note: row.note.trim(),
            })),
          },
        });
      }
      toast.success(selectedEntries.length > 1 ? `已完成同车 ${selectedEntries.length} 个批次的分拆验收` : '到货验收已登记并同步库存');
      onOpenChange(false);
      await onRecorded();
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
      size="wide"
      title={initialDeliveryId ? '登记分批到货验收' : '同车多批到货验收'}
      description="强校验「本次送到 = 本次合格 + 破损 + 其他不合格」，幂等入库防重复点击加库存；可同时勾选多张同车到达的批次拆分落库。"
    >
      <form className="space-y-4" onSubmit={submit}>
        <fieldset disabled={submitting} className="space-y-3">
          {receivable.length === 0 ? (
            <p className="py-4 text-center text-sm text-muted-foreground">当前没有待收货的实物送印批次。</p>
          ) : (
            entries.map((row) => {
              const deliv = receivable.find((d) => d.id === row.deliveryId);
              if (!deliv) return null;
              const defectTotal = row.damagedQty + row.otherDefectQty;
              const balanced = row.deliveredQty === row.qualifiedQty + defectTotal && row.deliveredQty > 0;
              return (
                <div
                  key={row.deliveryId}
                  className={`space-y-3 rounded-lg border p-3 ${row.checked ? 'border-primary/60 bg-card' : 'bg-muted/20 opacity-75'}`}
                >
                  <label className="flex cursor-pointer flex-wrap items-center justify-between gap-2">
                    <span className="flex items-center gap-2 text-sm font-medium">
                      <Checkbox
                        checked={row.checked}
                        onCheckedChange={(v) => updateEntry(row.deliveryId, { checked: Boolean(v) })}
                      />
                      <span>{deliv.resource.name}（锁定 v{deliv.lockedVersion}）</span>
                      {deliv.parentDeliveryId && <Badge variant="outline">补印/加印单</Badge>}
                    </span>
                    <span className="text-xs text-muted-foreground">
                      订购 {deliv.orderedQty} {deliv.unit} · 未到 {deliv.progress?.undeliveredQty ?? Math.max(0, deliv.orderedQty - deliv.receivedQty)} {deliv.unit}
                    </span>
                  </label>

                  {row.checked && (
                    <div className="space-y-3 border-t pt-3">
                      <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
                        <div className="space-y-1">
                          <Label htmlFor={`rcpt-deliv-${row.deliveryId}`} className="text-xs">本次送到</Label>
                          <Input
                            id={`rcpt-deliv-${row.deliveryId}`}
                            type="number"
                            min={1}
                            value={row.deliveredQty}
                            onChange={(e) => {
                              const nextDeliv = Math.max(0, Math.floor(Number(e.target.value) || 0));
                              const nextQual = Math.max(0, nextDeliv - row.damagedQty - row.otherDefectQty);
                              updateEntry(row.deliveryId, { deliveredQty: nextDeliv, qualifiedQty: nextQual });
                            }}
                          />
                        </div>
                        <div className="space-y-1">
                          <Label htmlFor={`rcpt-qual-${row.deliveryId}`} className="text-xs">本次合格</Label>
                          <Input
                            id={`rcpt-qual-${row.deliveryId}`}
                            type="number"
                            min={0}
                            value={row.qualifiedQty}
                            onChange={(e) => updateEntry(row.deliveryId, { qualifiedQty: Math.max(0, Math.floor(Number(e.target.value) || 0)) })}
                          />
                        </div>
                        <div className="space-y-1">
                          <Label htmlFor={`rcpt-dmg-${row.deliveryId}`} className="text-xs">破损数</Label>
                          <Input
                            id={`rcpt-dmg-${row.deliveryId}`}
                            type="number"
                            min={0}
                            value={row.damagedQty}
                            onChange={(e) => {
                              const dmg = Math.max(0, Math.floor(Number(e.target.value) || 0));
                              const qual = Math.max(0, row.deliveredQty - dmg - row.otherDefectQty);
                              updateEntry(row.deliveryId, {
                                damagedQty: dmg,
                                qualifiedQty: qual,
                                returnedQty: Math.min(row.returnedQty, dmg + row.otherDefectQty),
                              });
                            }}
                          />
                        </div>
                        <div className="space-y-1">
                          <Label htmlFor={`rcpt-oth-${row.deliveryId}`} className="text-xs">其他不合格</Label>
                          <Input
                            id={`rcpt-oth-${row.deliveryId}`}
                            type="number"
                            min={0}
                            value={row.otherDefectQty}
                            onChange={(e) => {
                              const oth = Math.max(0, Math.floor(Number(e.target.value) || 0));
                              const qual = Math.max(0, row.deliveredQty - row.damagedQty - oth);
                              updateEntry(row.deliveryId, {
                                otherDefectQty: oth,
                                qualifiedQty: qual,
                                returnedQty: Math.min(row.returnedQty, row.damagedQty + oth),
                              });
                            }}
                          />
                        </div>
                      </div>

                      <p className={`text-xs ${balanced ? 'text-muted-foreground' : 'font-medium text-destructive'}`}>
                        守恒核验：本次送到 {row.deliveredQty} {balanced ? '=' : '≠'} 合格 {row.qualifiedQty} + 破损 {row.damagedQty} + 其他不合格 {row.otherDefectQty}
                      </p>

                      {defectTotal > 0 && (
                        <div className="grid gap-2.5 rounded-md border border-destructive/30 bg-destructive/5 p-2.5 sm:grid-cols-2">
                          <div className="space-y-1">
                            <Label htmlFor={`rcpt-ret-${row.deliveryId}`} className="text-xs">
                              当场退回印厂数量（≤ {defectTotal}）
                            </Label>
                            <Input
                              id={`rcpt-ret-${row.deliveryId}`}
                              type="number"
                              min={0}
                              max={defectTotal}
                              value={row.returnedQty}
                              onChange={(e) =>
                                updateEntry(row.deliveryId, {
                                  returnedQty: Math.min(defectTotal, Math.max(0, Math.floor(Number(e.target.value) || 0))),
                                })
                              }
                            />
                          </div>
                          <div className="space-y-1">
                            <Label htmlFor={`rcpt-reason-${row.deliveryId}`} className="text-xs">破损 / 不合格原因</Label>
                            <Input
                              id={`rcpt-reason-${row.deliveryId}`}
                              placeholder="如：边角压皱、偏色"
                              value={row.defectReason}
                              onChange={(e) => updateEntry(row.deliveryId, { defectReason: e.target.value })}
                            />
                          </div>
                          <div className="sm:col-span-2 flex flex-wrap items-center gap-2">
                            <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border bg-background px-2.5 py-1.5 text-xs hover:bg-muted">
                              <Upload className="size-3.5" />
                              {uploadingFor === row.deliveryId ? '上传中…' : '上传现场破损照片'}
                              <input
                                type="file"
                                accept="image/*"
                                multiple
                                className="sr-only"
                                disabled={uploadingFor !== null}
                                onChange={(e) => {
                                  void uploadPhoto(row.deliveryId, e.target.files);
                                  e.target.value = '';
                                }}
                              />
                            </label>
                            {row.photoNames.map((n, idx) => (
                              <Badge key={idx} variant="secondary" className="text-[11px]">{n}</Badge>
                            ))}
                          </div>
                        </div>
                      )}

                      <div className="space-y-1">
                        <Label htmlFor={`rcpt-note-${row.deliveryId}`} className="text-xs">验收备注（可选）</Label>
                        <Textarea
                          id={`rcpt-note-${row.deliveryId}`}
                          rows={2}
                          placeholder="如：快递单号、存放库位或现场清点说明"
                          value={row.note}
                          onChange={(e) => updateEntry(row.deliveryId, { note: e.target.value })}
                        />
                      </div>
                    </div>
                  )}
                </div>
              );
            })
          )}

          <div className="flex justify-end gap-2">
            <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>取消</Button>
            <Button type="submit" disabled={submitting || selectedEntries.length === 0}>
              {submitting ? '提交中…' : `确认登记验收（${selectedEntries.length} 批）`}
            </Button>
          </div>
        </fieldset>
      </form>
    </FormOverlay>
  );
}
