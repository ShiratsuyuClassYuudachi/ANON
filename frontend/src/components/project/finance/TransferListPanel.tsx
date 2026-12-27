import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { AlertTriangle, ArrowRightLeft, CheckCircle2, Paperclip, Plus, RotateCcw } from 'lucide-react';
import { toast } from 'sonner';
import { api, downloadFile } from '@/api/client';
import { FormOverlay } from '@/components/FormOverlay';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { fmtLocal } from '@/lib/datetime';
import { formatCents } from '@/lib/financeMoney';
import type { FinanceTransferItem, TransferReconciliation, TransferReconciliationPerson } from '@/types';
import { money, signed } from './FinanceOverview';
import TransferRecordDialog, { type PartyOption } from './TransferRecordDialog';

interface StrictTransfersResp {
  strict: true;
  transfers: FinanceTransferItem[];
  reconciliation: TransferReconciliation;
}

interface MemberTransfersResp {
  strict: false;
  myPersonKey: string;
  transfers: FinanceTransferItem[];
  myReconciliation: TransferReconciliationPerson | null;
}

const STATUS_BADGE: Record<FinanceTransferItem['status'], { label: string; variant: 'secondary' | 'default' | 'destructive' | 'outline' }> = {
  paid_pending_confirm: { label: '待收讫', variant: 'secondary' },
  confirmed: { label: '已收讫', variant: 'default' },
  disputed: { label: '争议中', variant: 'destructive' },
  reversed: { label: '已冲销', variant: 'outline' },
};

interface Props {
  path: string;
  strict: boolean;
  myUserId?: string;
  refreshKey: number;
  snapshotVersion?: number | null;
}

export default function TransferListPanel({ path, strict, myUserId, refreshKey, snapshotVersion }: Props) {
  const [strictData, setStrictData] = useState<StrictTransfersResp | null>(null);
  const [memberData, setMemberData] = useState<MemberTransfersResp | null>(null);
  const [recordOpen, setRecordOpen] = useState<{ from?: string; to?: string; amount?: string } | null>(null);
  const [actionDialog, setActionDialog] = useState<{ kind: 'proxy_confirm' | 'dispute' | 'reverse'; transfer: FinanceTransferItem } | null>(null);
  const [actionText, setActionText] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const data = await api<StrictTransfersResp | MemberTransfersResp>(`${path}/transfers`);
      if (data.strict) {
        setStrictData(data);
        setMemberData(null);
      } else {
        setMemberData(data);
        setStrictData(null);
      }
    } catch {
      // 忽略加载失败
    }
  }, [path]);

  useEffect(() => {
    void load();
  }, [load, refreshKey]);

  const selfConfirm = async (tr: FinanceTransferItem) => {
    setBusy(true);
    try {
      await api(`${path}/transfers/${tr.id}/confirm`, { method: 'POST', body: { mode: 'self' } });
      toast.success('已确认收讫');
      await load();
    } catch (error) {
      toast.error((error as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const submitAction = async (e: FormEvent) => {
    e.preventDefault();
    if (!actionDialog || !actionText.trim() || busy) return;
    setBusy(true);
    try {
      const { kind, transfer } = actionDialog;
      if (kind === 'proxy_confirm') {
        await api(`${path}/transfers/${transfer.id}/confirm`, {
          method: 'POST',
          body: { mode: 'proxy', sourceNote: actionText.trim() },
        });
        toast.success('已代记收讫');
      } else if (kind === 'dispute') {
        await api(`${path}/transfers/${transfer.id}/dispute`, {
          method: 'POST',
          body: { reason: actionText.trim() },
        });
        toast.success('已标记为争议，暂不抵扣剩余余额');
      } else {
        await api(`${path}/transfers/${transfer.id}/reverse`, {
          method: 'POST',
          body: { reason: actionText.trim() },
        });
        toast.success('已冲销该笔转款并恢复余额');
      }
      setActionDialog(null);
      setActionText('');
      await load();
    } catch (error) {
      toast.error((error as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const myKey = myUserId ? 'u:' + myUserId : '';
  const transfers = strictData?.transfers ?? memberData?.transfers ?? [];
  const partyOptions: PartyOption[] = strictData
    ? [
        { value: 'pool', label: '项目公款池', party: { kind: 'pool' } },
        ...strictData.reconciliation.perPerson.map((p) => ({
          value: p.personKey,
          label: p.name,
          party: { kind: p.kind, id: p.id },
        })),
      ]
    : [];

  if (!strict && (!memberData || (memberData.transfers.length === 0 && !memberData.myReconciliation))) {
    return null;
  }

  return (
    <section className="space-y-3 rounded-lg border bg-card p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <ArrowRightLeft className="size-4 text-primary" aria-hidden="true" />
          <h2 className="text-sm font-semibold">
            {strict ? '实付结清与剩余差额追踪' : '与我相关的结算转款'}
          </h2>
          {strictData && strictData.reconciliation.needsReviewCount > 0 && (
            <Badge variant="destructive">需财务核对 {strictData.reconciliation.needsReviewCount} 人</Badge>
          )}
        </div>
        {strict && (
          <Button type="button" size="sm" className="min-h-10" onClick={() => setRecordOpen({})}>
            <Plus className="size-4" aria-hidden="true" /> 登记实际转款
          </Button>
        )}
      </div>

      {strictData && (
        <div className="space-y-3">
          <p className="text-xs text-muted-foreground">
            当前公款池实时剩余可用现金：<strong className="text-foreground tabular-nums">{money(strictData.reconciliation.remainingPoolCashCents)}</strong>
            （原可用 {money(strictData.reconciliation.availablePoolCashCents)} + 汇回 {money(strictData.reconciliation.poolRemittedInCents)} − 已拨付 {money(strictData.reconciliation.poolPaidOutCents)}）
          </p>

          <div className="overflow-x-auto rounded-md border">
            <table className="w-full text-left text-xs">
              <thead className="bg-muted/50 text-muted-foreground">
                <tr>
                  <th className="px-2.5 py-2 font-medium">成员</th>
                  <th className="px-2.5 py-2 text-right font-medium">本版净额</th>
                  <th className="px-2.5 py-2 text-right font-medium">累计已转</th>
                  <th className="px-2.5 py-2 text-right font-medium">待确认收讫</th>
                  <th className="px-2.5 py-2 text-right font-medium">剩余应收/应付</th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {strictData.reconciliation.perPerson.map((p) => {
                  const settledDisplay = p.paidOutCents > 0 || p.receivedCents > 0
                    ? [
                        p.paidOutCents > 0 ? `付 ${money(p.paidOutCents)}` : '',
                        p.receivedCents > 0 ? `收 ${money(p.receivedCents)}` : '',
                      ].filter(Boolean).join(' / ')
                    : '—';
                  const pend = p.pendingConfirmInCents + p.pendingConfirmOutCents;
                  return (
                    <tr key={p.personKey}>
                      <td className="px-2.5 py-2">
                        <span className="font-medium text-foreground">{p.name}</span>
                        {p.needsReview && (
                          <span className="ml-1.5 inline-flex items-center gap-0.5 rounded bg-destructive-soft px-1.5 py-0.5 text-[11px] text-destructive-soft-foreground">
                            <AlertTriangle className="size-3" aria-hidden="true" /> 需财务核对
                          </span>
                        )}
                        {p.reviewReason && <p className="mt-0.5 text-[11px] text-muted-foreground">{p.reviewReason}</p>}
                      </td>
                      <td className="px-2.5 py-2 text-right tabular-nums">{signed(p.netCents)}</td>
                      <td className="px-2.5 py-2 text-right tabular-nums text-muted-foreground">{settledDisplay}</td>
                      <td className="px-2.5 py-2 text-right tabular-nums text-muted-foreground">{pend > 0 ? money(pend) : '—'}</td>
                      <td className={`px-2.5 py-2 text-right font-semibold tabular-nums ${p.remainingNetCents < 0 ? 'text-destructive' : p.remainingNetCents > 0 ? 'text-success' : 'text-muted-foreground'}`}>
                        {p.remainingNetCents === 0 ? '已结清' : signed(p.remainingNetCents)}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          {(strictData.reconciliation.remainingSettlement.length > 0 ||
            strictData.reconciliation.remainingExecutablePayouts.length > 0 ||
            strictData.reconciliation.remainingProjectRemittances.length > 0) && (
            <div className="space-y-1.5 rounded-md border bg-muted/20 p-2.5 text-xs">
              <p className="font-medium text-foreground">仅追剩余差额建议（已扣除有效转款，不重复催款）</p>
              <ul className="space-y-1">
                {strictData.reconciliation.remainingSettlement.map((s, i) => (
                  <li key={`rs-${i}`} className="flex flex-wrap items-center justify-between gap-2">
                    <span>{s.from.name} → {s.to.name}</span>
                    <div className="flex items-center gap-2">
                      <span className="font-medium tabular-nums">{money(s.amountCents)}</span>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="h-7 text-[11px]"
                        onClick={() => setRecordOpen({ from: s.from.personKey, to: s.to.personKey, amount: formatCents(s.amountCents) })}
                      >
                        登记已付
                      </Button>
                    </div>
                  </li>
                ))}
                {strictData.reconciliation.remainingExecutablePayouts.map((p, i) => (
                  <li key={`rp-${i}`} className="flex flex-wrap items-center justify-between gap-2">
                    <span>项目公款池 → {p.person.name}</span>
                    <div className="flex items-center gap-2">
                      <span className="font-medium tabular-nums">{money(p.amountCents)}</span>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="h-7 text-[11px]"
                        onClick={() => setRecordOpen({ from: 'pool', to: p.person.personKey, amount: formatCents(p.amountCents) })}
                      >
                        登记已拨付
                      </Button>
                    </div>
                  </li>
                ))}
                {strictData.reconciliation.remainingProjectRemittances.map((r, i) => (
                  <li key={`rr-${i}`} className="flex flex-wrap items-center justify-between gap-2">
                    <span>{r.person.name} → 项目公款池</span>
                    <div className="flex items-center gap-2">
                      <span className="font-medium tabular-nums">{money(r.amountCents)}</span>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="h-7 text-[11px]"
                        onClick={() => setRecordOpen({ from: r.person.personKey, to: 'pool', amount: formatCents(r.amountCents) })}
                      >
                        登记已汇回
                      </Button>
                    </div>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}

      {!strict && memberData?.myReconciliation && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border bg-muted/20 px-3 py-2 text-xs">
          <span>
            本人本版净额 {signed(memberData.myReconciliation.netCents)} · 已转出 {money(memberData.myReconciliation.paidOutCents)} · 已收到 {money(memberData.myReconciliation.receivedCents)}
          </span>
          <strong className="tabular-nums">
            剩余：{memberData.myReconciliation.remainingNetCents === 0 ? '已结清' : signed(memberData.myReconciliation.remainingNetCents)}
          </strong>
        </div>
      )}

      {transfers.length === 0 ? (
        <p className="text-xs text-muted-foreground">尚无实付转款记录。</p>
      ) : (
        <ul className="space-y-2">
          {transfers.map((tr) => {
            const st = STATUS_BADGE[tr.status];
            const isRecipientSelf = tr.toParty.personKey === myKey;
            const isParticipant = tr.fromParty.personKey === myKey || isRecipientSelf;
            const canConfirmSelf = (isRecipientSelf || (strict && tr.toParty.kind === 'pool')) && tr.status !== 'confirmed' && tr.status !== 'reversed';
            const canProxyConfirm = strict && !isRecipientSelf && tr.toParty.kind !== 'pool' && tr.status !== 'confirmed' && tr.status !== 'reversed';
            const canDispute = (strict || isParticipant) && tr.status !== 'reversed' && tr.status !== 'disputed';
            const canReverse = strict && tr.status !== 'reversed';

            return (
              <li key={tr.id} className="space-y-1.5 rounded-md border p-2.5 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Badge variant={st.variant}>{st.label}</Badge>
                    <span className="font-medium text-foreground">{tr.fromParty.name} → {tr.toParty.name}</span>
                    {tr.snapshotVersion && <span className="text-muted-foreground">参照 v{tr.snapshotVersion}</span>}
                  </div>
                  <span className="text-sm font-semibold tabular-nums">{money(tr.amountCents)}</span>
                </div>
                <p className="text-muted-foreground">
                  {fmtLocal(tr.transferredAt)} · 登记人：{tr.createdByName}
                  {tr.note && ` · ${tr.note}`}
                </p>
                {tr.status === 'confirmed' && (
                  <p className="text-success">
                    已收讫（{tr.confirmMode === 'proxy' ? `由 ${tr.confirmedByName} 代记：${tr.confirmSourceNote}` : `${tr.confirmedByName} 确认`} · {tr.confirmedAt ? fmtLocal(tr.confirmedAt) : ''}）
                  </p>
                )}
                {tr.status === 'disputed' && (
                  <p className="text-destructive">争议说明：{tr.disputeReason}（{tr.disputedByName}）</p>
                )}
                {tr.status === 'reversed' && (
                  <p className="text-muted-foreground">冲销原因：{tr.reversalReason}（{tr.reversedByName}）</p>
                )}
                {tr.attachments.length > 0 && (
                  <div className="flex flex-wrap gap-1.5">
                    {tr.attachments.map((a) => (
                      <Button key={a.id} type="button" variant="ghost" size="sm" className="h-7 px-2 text-xs" onClick={() => downloadFile(a.id, a.filename)}>
                        <Paperclip className="size-3" aria-hidden="true" /> {a.filename}
                      </Button>
                    ))}
                  </div>
                )}
                {(canConfirmSelf || canProxyConfirm || canDispute || canReverse) && (
                  <div className="flex flex-wrap gap-1.5 pt-0.5">
                    {canConfirmSelf && (
                      <Button type="button" size="sm" className="h-8 text-xs" disabled={busy} onClick={() => void selfConfirm(tr)}>
                        <CheckCircle2 className="size-3.5" aria-hidden="true" /> 确认收讫
                      </Button>
                    )}
                    {canProxyConfirm && (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="h-8 text-xs"
                        disabled={busy}
                        onClick={() => { setActionText(''); setActionDialog({ kind: 'proxy_confirm', transfer: tr }); }}
                      >
                        代记收讫
                      </Button>
                    )}
                    {canDispute && (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="h-8 text-xs"
                        disabled={busy}
                        onClick={() => { setActionText(''); setActionDialog({ kind: 'dispute', transfer: tr }); }}
                      >
                        提出异议
                      </Button>
                    )}
                    {canReverse && (
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        className="h-8 text-xs text-destructive"
                        disabled={busy}
                        onClick={() => { setActionText(''); setActionDialog({ kind: 'reverse', transfer: tr }); }}
                      >
                        <RotateCcw className="size-3.5" aria-hidden="true" /> 冲销
                      </Button>
                    )}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {recordOpen && (
        <TransferRecordDialog
          open
          path={path}
          options={partyOptions}
          defaultFrom={recordOpen.from}
          defaultTo={recordOpen.to}
          defaultAmount={recordOpen.amount}
          snapshotVersion={snapshotVersion}
          onClose={() => setRecordOpen(null)}
          onSaved={load}
        />
      )}

      {actionDialog && (
        <FormOverlay
          open
          onOpenChange={(open) => { if (!open && !busy) setActionDialog(null); }}
          title={
            actionDialog.kind === 'proxy_confirm'
              ? '财务代记收讫'
              : actionDialog.kind === 'dispute'
                ? '提出转款异议'
                : '冲销转款记录'
          }
        >
          <form onSubmit={submitAction} className="space-y-3">
            <div className="space-y-1.5">
              <Label htmlFor="tr-action-input">
                {actionDialog.kind === 'proxy_confirm'
                  ? '确认来源与时间（必填，如 QQ 私聊确认已收）'
                  : actionDialog.kind === 'dispute'
                    ? '异议原因（必填）'
                    : '冲销原因（必填，冲销后将恢复原余额）'}
              </Label>
              <Input
                id="tr-action-input"
                className="min-h-11"
                value={actionText}
                onChange={(e) => setActionText(e.target.value)}
                maxLength={500}
                required
              />
            </div>
            <div className="flex flex-wrap justify-end gap-2">
              <Button type="button" variant="outline" className="min-h-11" disabled={busy} onClick={() => setActionDialog(null)}>取消</Button>
              <Button type="submit" className="min-h-11" disabled={busy || !actionText.trim()}>
                {busy ? '提交中…' : '确认提交'}
              </Button>
            </div>
          </form>
        </FormOverlay>
      )}
    </section>
  );
}
