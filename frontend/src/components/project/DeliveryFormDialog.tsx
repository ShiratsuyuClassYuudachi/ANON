import { useEffect, useState, type FormEvent } from 'react';
import { toast } from 'sonner';
import { api } from '../../api/client';
import { assignablePeople, personRef } from '../../lib/people';
import type {
  MaterialDeliveryItem,
  MaterialDeliveryKind,
  Member,
  PersonRosterItem,
  PhysicalCategoryItem,
  PhysicalItemItem,
  TransactionItem,
} from '../../types';
import { FormOverlay } from '../FormOverlay';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Textarea } from '@/components/ui/textarea';

interface CreateProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projectId: string;
  resourceId: string;
  resourceName: string;
  lockedVersion: number;
  members: Member[];
  people: PersonRosterItem[];
  canViewFinance: boolean;
  onCreated: () => Promise<void>;
}

/** 确认送印 / 标记线上交付弹层（M2） */
export function DeliveryFormDialog({
  open,
  onOpenChange,
  projectId,
  resourceId,
  resourceName,
  lockedVersion,
  members,
  people,
  canViewFinance,
  onCreated,
}: CreateProps) {
  const candidates = assignablePeople(people, members);
  const [kind, setKind] = useState<MaterialDeliveryKind>('print_production');
  const [vendorName, setVendorName] = useState('');
  const [channel, setChannel] = useState('');
  const [releaseAt, setReleaseAt] = useState('');
  const [specNote, setSpecNote] = useState('');
  const [orderedQty, setOrderedQty] = useState(100);
  const [unit, setUnit] = useState('份');
  const [promisedAt, setPromisedAt] = useState('');
  const [responsibleKey, setResponsibleKey] = useState('');
  const [physicalMode, setPhysicalMode] = useState<'none' | 'existing' | 'create'>('create');
  const [physicalItemId, setPhysicalItemId] = useState('');
  const [newPhyCatId, setNewPhyCatId] = useState('');
  const [newPhyName, setNewPhyName] = useState('');
  const [depositTransactionId, setDepositTransactionId] = useState('');
  const [note, setNote] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const [physicalCategories, setPhysicalCategories] = useState<PhysicalCategoryItem[]>([]);
  const [physicalItems, setPhysicalItems] = useState<PhysicalItemItem[]>([]);
  const [transactions, setTransactions] = useState<TransactionItem[]>([]);

  useEffect(() => {
    if (!open) return;
    setKind('print_production');
    setVendorName('');
    setChannel('');
    setReleaseAt('');
    setSpecNote('');
    setOrderedQty(100);
    setUnit('份');
    setPromisedAt('');
    setResponsibleKey('');
    setPhysicalMode('create');
    setPhysicalItemId('');
    setNewPhyName(resourceName);
    setDepositTransactionId('');
    setNote('');

    const reqs: Promise<unknown>[] = [
      api<{ categories: PhysicalCategoryItem[] }>(`/api/projects/${projectId}/physical/categories`)
        .then((d) => {
          setPhysicalCategories(d.categories);
          setNewPhyCatId((prev) => prev || d.categories[0]?.id || '');
        })
        .catch(() => {}),
      api<{ items: PhysicalItemItem[] }>(`/api/projects/${projectId}/physical/items`)
        .then((d) => setPhysicalItems(d.items))
        .catch(() => {}),
    ];
    if (canViewFinance) {
      reqs.push(
        api<{ transactions: TransactionItem[] }>(`/api/projects/${projectId}/finance`)
          .then((d) => setTransactions((d.transactions ?? []).filter((t) => t.type === 'expense')))
          .catch(() => {}),
      );
    }
    void Promise.all(reqs);
  }, [open, projectId, resourceName, canViewFinance]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    setSubmitting(true);
    try {
      const body: Record<string, unknown> = {
        kind,
        resourceId,
        version: lockedVersion,
        vendorName: vendorName.trim(),
        channel: channel.trim(),
        releaseAt: releaseAt ? new Date(releaseAt).toISOString() : null,
        specNote: specNote.trim(),
        orderedQty: kind === 'print_production' ? orderedQty : 0,
        unit: unit.trim() || '份',
        promisedAt: promisedAt ? new Date(promisedAt).toISOString() : null,
        responsible: responsibleKey ? personRef(responsibleKey) : null,
        note: note.trim(),
      };
      if (kind === 'print_production') {
        if (physicalMode === 'existing' && physicalItemId) {
          body.physicalItemId = physicalItemId;
        } else if (physicalMode === 'create' && newPhyCatId) {
          body.createPhysicalItem = {
            categoryId: newPhyCatId,
            name: newPhyName.trim() || resourceName,
            unit: unit.trim() || '份',
            plannedQty: orderedQty,
            spec: specNote.trim(),
          };
        }
      }
      if (canViewFinance && depositTransactionId) {
        body.depositTransactionId = depositTransactionId;
      }

      await api(`/api/projects/${projectId}/physical/deliveries`, { method: 'POST', body });
      toast.success(`已锁定「${resourceName}」v${lockedVersion} 为交付版本`);
      onOpenChange(false);
      await onCreated();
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
      title={`确认送印 / 标记交付 · ${resourceName} v${lockedVersion}`}
      description={`将永久锁定 v${lockedVersion} 作为实际交付基准，后续上传新稿不会悄然覆盖本单追溯文件。`}
    >
      <form className="space-y-3" onSubmit={submit}>
        <fieldset disabled={submitting} className="space-y-3">
          <Tabs value={kind} onValueChange={(v) => setKind(v as MaterialDeliveryKind)}>
            <TabsList className="grid w-full grid-cols-2">
              <TabsTrigger value="print_production">实物送印</TabsTrigger>
              <TabsTrigger value="digital_release">纯线上交付</TabsTrigger>
            </TabsList>
          </Tabs>

          {kind === 'print_production' ? (
            <>
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <Label htmlFor="deliv-vendor">供应方 / 印厂</Label>
                  <Input
                    id="deliv-vendor"
                    placeholder="如：兴旺印刷厂"
                    value={vendorName}
                    onChange={(e) => setVendorName(e.target.value)}
                  />
                </div>
                <div className="grid grid-cols-3 gap-2">
                  <div className="col-span-2 space-y-1.5">
                    <Label htmlFor="deliv-qty">送印数量</Label>
                    <Input
                      id="deliv-qty"
                      type="number"
                      min={0}
                      value={orderedQty}
                      onChange={(e) => setOrderedQty(Math.max(0, Math.floor(Number(e.target.value) || 0)))}
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="deliv-unit">单位</Label>
                    <Input id="deliv-unit" value={unit} onChange={(e) => setUnit(e.target.value)} />
                  </div>
                </div>
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="deliv-spec">材质 / 装订工艺规格</Label>
                <Input
                  id="deliv-spec"
                  placeholder="如：A5 骑马钉 32P 200g 铜版纸覆哑膜"
                  value={specNote}
                  onChange={(e) => setSpecNote(e.target.value)}
                />
              </div>

              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <Label htmlFor="deliv-promised">承诺交付日（仅跟进提醒，不自动记尾款）</Label>
                  <Input
                    id="deliv-promised"
                    type="date"
                    value={promisedAt}
                    onChange={(e) => setPromisedAt(e.target.value)}
                  />
                </div>
                <div className="space-y-1.5">
                  <Label>负责人（支持未绑定档案）</Label>
                  <Select value={responsibleKey || 'none'} onValueChange={(v) => setResponsibleKey(v === 'none' ? '' : v)}>
                    <SelectTrigger><SelectValue placeholder="未指定" /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="none">未指定</SelectItem>
                      {candidates.map((m) => (
                        <SelectItem key={m.personKey} value={m.personKey}>{m.name}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              </div>

              <div className="space-y-2 rounded-md border bg-muted/20 p-3">
                <Label className="text-xs">关联实物清单条目</Label>
                <Select value={physicalMode} onValueChange={(v) => setPhysicalMode(v as 'none' | 'existing' | 'create')}>
                  <SelectTrigger><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="create">同步新建一条实物清单计划</SelectItem>
                    <SelectItem value="existing">关联已有实物条目</SelectItem>
                    <SelectItem value="none">暂不关联实物条目</SelectItem>
                  </SelectContent>
                </Select>

                {physicalMode === 'create' && (
                  <div className="grid gap-2 sm:grid-cols-2">
                    <Input
                      aria-label="新建实物名称"
                      placeholder="实物名称"
                      value={newPhyName}
                      onChange={(e) => setNewPhyName(e.target.value)}
                    />
                    <Select value={newPhyCatId} onValueChange={setNewPhyCatId}>
                      <SelectTrigger aria-label="实物分类"><SelectValue placeholder="选择实物分类" /></SelectTrigger>
                      <SelectContent>
                        {physicalCategories.map((c) => (
                          <SelectItem key={c.id} value={c.id}>{c.name}</SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                )}

                {physicalMode === 'existing' && (
                  <Select value={physicalItemId || 'none'} onValueChange={(v) => setPhysicalItemId(v === 'none' ? '' : v)}>
                    <SelectTrigger aria-label="选择已有实物"><SelectValue placeholder="选择已有实物条目" /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="none">未选择</SelectItem>
                      {physicalItems.map((it) => (
                        <SelectItem key={it.id} value={it.id}>{it.name}（计划 {it.plannedQty} {it.unit}）</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                )}
              </div>

              {canViewFinance && (
                <div className="space-y-1.5">
                  <Label>关联定金账目（可选，仅存引用摘要，不扩大账目凭证访问权）</Label>
                  <Select value={depositTransactionId || 'none'} onValueChange={(v) => setDepositTransactionId(v === 'none' ? '' : v)}>
                    <SelectTrigger><SelectValue placeholder="不关联" /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="none">不关联</SelectItem>
                      {transactions.map((t) => (
                        <SelectItem key={t.id} value={t.id}>
                          ¥{(t.amountCents / 100).toFixed(2)} · {t.note || '未填写说明'}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              )}
            </>
          ) : (
            <>
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <Label htmlFor="deliv-channel">投放 / 发布渠道</Label>
                  <Input
                    id="deliv-channel"
                    placeholder="如：小红书 / B站 / 微博官号"
                    value={channel}
                    onChange={(e) => setChannel(e.target.value)}
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="deliv-release-at">计划发布时间</Label>
                  <Input
                    id="deliv-release-at"
                    type="datetime-local"
                    value={releaseAt}
                    onChange={(e) => setReleaseAt(e.target.value)}
                  />
                </div>
              </div>
              <div className="space-y-1.5">
                <Label>负责人（支持未绑定档案）</Label>
                <Select value={responsibleKey || 'none'} onValueChange={(v) => setResponsibleKey(v === 'none' ? '' : v)}>
                  <SelectTrigger><SelectValue placeholder="未指定" /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="none">未指定</SelectItem>
                    {candidates.map((m) => (
                      <SelectItem key={m.personKey} value={m.personKey}>{m.name}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </>
          )}

          <div className="space-y-1.5">
            <Label htmlFor="deliv-note">备注（可选）</Label>
            <Textarea
              id="deliv-note"
              rows={2}
              placeholder="补充印刷要求、包装或对接说明"
              value={note}
              onChange={(e) => setNote(e.target.value)}
            />
          </div>

          <div className="flex justify-end gap-2">
            <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>取消</Button>
            <Button type="submit">{submitting ? '保存中…' : '确认锁定版本'}</Button>
          </div>
        </fieldset>
      </form>
    </FormOverlay>
  );
}

interface UpgradeProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projectId: string;
  delivery: MaterialDeliveryItem | null;
  targetVersion: number;
  onUpgraded: () => Promise<void>;
}

/** 交付后有更新（v3 → v4）明确决策弹层：① 原单改版；② 保留原单另开加印批次 */
export function DeliveryUpgradeDialog({
  open,
  onOpenChange,
  projectId,
  delivery,
  targetVersion,
  onUpgraded,
}: UpgradeProps) {
  const [mode, setMode] = useState<'revise_in_place' | 'reprint_batch'>('revise_in_place');
  const [orderedQty, setOrderedQty] = useState(100);
  const [reason, setReason] = useState('');
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (open && delivery) {
      setMode(delivery.status === 'completed' ? 'reprint_batch' : 'revise_in_place');
      setOrderedQty(delivery.orderedQty > 0 ? Math.min(delivery.orderedQty, 100) : 100);
      setReason('');
    }
  }, [open, delivery]);

  if (!delivery) return null;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    setSubmitting(true);
    try {
      await api(`/api/projects/${projectId}/physical/deliveries/${delivery.id}/upgrade`, {
        method: 'POST',
        body: {
          mode,
          targetVersion,
          orderedQty: mode === 'reprint_batch' ? orderedQty : undefined,
          reason: reason.trim(),
        },
      });
      toast.success(
        mode === 'revise_in_place'
          ? `已原单改版至 v${targetVersion}（原 v${delivery.lockedVersion} 已记入修订记录）`
          : `已保留原单 v${delivery.lockedVersion}，另开 v${targetVersion} 加印/补印批次`,
      );
      onOpenChange(false);
      await onUpgraded();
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
      title={`处理交付后新稿（v${delivery.lockedVersion} → v${targetVersion}）`}
      description={`「${delivery.resource.name}」在确认交付后上传了新版 v${targetVersion}，请按实际印厂进度明确选择处理方式。`}
    >
      <form className="space-y-3" onSubmit={submit}>
        <fieldset disabled={submitting} className="space-y-3">
          <div className="space-y-2">
            <label
              className={`flex cursor-pointer items-start gap-2.5 rounded-lg border p-3 transition-colors ${
                mode === 'revise_in_place' ? 'border-primary bg-primary/5' : 'border-border'
              } ${delivery.status === 'completed' ? 'opacity-50' : ''}`}
            >
              <input
                type="radio"
                name="upgrade-mode"
                value="revise_in_place"
                disabled={delivery.status === 'completed'}
                checked={mode === 'revise_in_place'}
                onChange={() => setMode('revise_in_place')}
                className="mt-1"
              />
              <div className="space-y-0.5 text-sm">
                <p className="font-medium">① 印厂尚未开机：原单改版（v{delivery.lockedVersion} → v{targetVersion}）</p>
                <p className="text-xs text-muted-foreground">
                  原地将本单锁定版本改为 v{targetVersion}，原 v{delivery.lockedVersion} 留存在修订历史中便于追查。
                </p>
              </div>
            </label>

            <label
              className={`flex cursor-pointer items-start gap-2.5 rounded-lg border p-3 transition-colors ${
                mode === 'reprint_batch' ? 'border-primary bg-primary/5' : 'border-border'
              }`}
            >
              <input
                type="radio"
                name="upgrade-mode"
                value="reprint_batch"
                checked={mode === 'reprint_batch'}
                onChange={() => setMode('reprint_batch')}
                className="mt-1"
              />
              <div className="space-y-0.5 text-sm">
                <p className="font-medium">② 印厂已开机：保留原单，另开加印 / 补印批次用 v{targetVersion}</p>
                <p className="text-xs text-muted-foreground">
                  原单（v{delivery.lockedVersion} · {delivery.orderedQty} {delivery.unit}）数量与定金关联完全不变，独立建新批次锁定 v{targetVersion}。
                </p>
              </div>
            </label>
          </div>

          {mode === 'reprint_batch' && delivery.kind === 'print_production' && (
            <div className="space-y-1.5">
              <Label htmlFor="reprint-qty">加印 / 补印数量（{delivery.unit}）</Label>
              <Input
                id="reprint-qty"
                type="number"
                min={1}
                value={orderedQty}
                onChange={(e) => setOrderedQty(Math.max(1, Math.floor(Number(e.target.value) || 1)))}
              />
            </div>
          )}

          <div className="space-y-1.5">
            <Label htmlFor="upgrade-reason">改版 / 加印原因（可选）</Label>
            <Input
              id="upgrade-reason"
              placeholder="如：勘误页码，一印已开机另补印 100 本"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
            />
          </div>

          <div className="flex justify-end gap-2">
            <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>取消</Button>
            <Button type="submit">{submitting ? '提交中…' : mode === 'revise_in_place' ? '确认原单改版' : '确认另开加印批次'}</Button>
          </div>
        </fieldset>
      </form>
    </FormOverlay>
  );
}
