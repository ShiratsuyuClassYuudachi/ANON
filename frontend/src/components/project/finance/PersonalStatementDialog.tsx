import { useEffect, useState } from 'react';
import { Copy, Download, ShieldCheck } from 'lucide-react';
import { toast } from 'sonner';
import { api, authorizedFetch } from '@/api/client';
import { FormOverlay } from '@/components/FormOverlay';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { fmtLocal } from '@/lib/datetime';
import { formatCents } from '@/lib/financeMoney';
import type { PersonalStatement } from '@/types';
import { money, signed } from './FinanceOverview';

interface Props {
  path: string;
  version: number | null;
  personKey: string | null;
  onClose: () => void;
}

export default function PersonalStatementDialog({ path, version, personKey, onClose }: Props) {
  const [statement, setStatement] = useState<PersonalStatement | null>(null);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);

  const open = version !== null && !!personKey;

  useEffect(() => {
    if (!open || version === null || !personKey) return;
    let active = true;
    setLoading(true);
    setErr('');
    api<{ statement: PersonalStatement }>(`${path}/snapshots/${version}/statements/${encodeURIComponent(personKey)}`)
      .then((res) => { if (active) setStatement(res.statement); })
      .catch((error: Error) => { if (active) setErr(error.message); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [open, path, version, personKey]);

  const copyText = async () => {
    if (!version || !personKey) return;
    setBusy(true);
    try {
      const res = await authorizedFetch(`${path}/snapshots/${version}/statements/${encodeURIComponent(personKey)}?format=text`);
      if (!res.ok) throw new Error('获取纯文本对账单失败');
      const text = await res.text();
      await navigator.clipboard.writeText(text);
      toast.success('已复制脱敏个人对账单，可直接私发 QQ');
    } catch (error) {
      toast.error((error as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const downloadFormat = async (format: 'csv' | 'text') => {
    if (!version || !personKey || !statement) return;
    setBusy(true);
    try {
      const res = await authorizedFetch(`${path}/snapshots/${version}/statements/${encodeURIComponent(personKey)}?format=${format}`);
      if (!res.ok) throw new Error('下载对账单失败');
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `个人对账单-v${version}-${statement.person.name}.${format === 'csv' ? 'csv' : 'txt'}`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      toast.success(`已下载 ${format.toUpperCase()} 个人对账单`);
    } catch (error) {
      toast.error((error as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <FormOverlay
      open={open}
      onOpenChange={(next) => { if (!next) onClose(); }}
      title="个人对账单（脱敏可私发）"
      description={statement ? `${statement.projectName} · 第 ${statement.snapshotVersion} 版（${statement.snapshotTitle}）· ${statement.person.name}` : undefined}
      size="wide"
    >
      <div className="space-y-4">
        <div className="flex items-start gap-2 rounded-md border bg-muted/40 p-2.5 text-xs text-muted-foreground">
          <ShieldCheck className="mt-0.5 size-4 shrink-0 text-success" aria-hidden="true" />
          <span>严格脱敏视图：仅包含本人垫付、代收、指定分摊本人承担额与本人结清说明，不含他人净额、全员名单、项目总收支或公款池余额。</span>
        </div>

        {loading && <div className="space-y-2"><Skeleton className="h-20 w-full" /><Skeleton className="h-24 w-full" /></div>}
        {err && <p role="alert" className="rounded bg-destructive-soft p-3 text-sm text-destructive-soft-foreground">{err}</p>}

        {!loading && !err && statement && (
          <div className="space-y-4 text-sm">
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-card p-3">
              <div>
                <p className="font-medium">{statement.person.name}</p>
                <p className="text-xs text-muted-foreground">快照固化于 {fmtLocal(statement.snapshotCreatedAt)}</p>
              </div>
              <div className="text-right">
                <p className="text-xs text-muted-foreground">最终净额（{statement.breakdown.netCents > 0 ? '应收' : statement.breakdown.netCents < 0 ? '应付' : '已结平'}）</p>
                <p className={`text-xl font-semibold tabular-nums ${statement.breakdown.netCents < 0 ? 'text-destructive' : 'text-success'}`}>
                  {signed(statement.breakdown.netCents)}
                </p>
              </div>
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <section className="space-y-1.5 rounded-md border p-3">
                <h3 className="text-xs font-medium text-muted-foreground">本人垫付明细（{statement.advances.length}）</h3>
                {statement.advances.length === 0 ? <p className="text-xs text-muted-foreground">无</p> : (
                  <ul className="space-y-1 text-xs">
                    {statement.advances.map((a) => (
                      <li key={a.txId} className="flex justify-between gap-2">
                        <span className="min-w-0 truncate">{a.date.slice(0, 10)} · {a.note}</span>
                        <span className="shrink-0 tabular-nums">+¥{formatCents(a.amountCents)}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
              <section className="space-y-1.5 rounded-md border p-3">
                <h3 className="text-xs font-medium text-muted-foreground">本人代收明细（{statement.collections.length}）</h3>
                {statement.collections.length === 0 ? <p className="text-xs text-muted-foreground">无</p> : (
                  <ul className="space-y-1 text-xs">
                    {statement.collections.map((c) => (
                      <li key={c.txId} className="flex justify-between gap-2">
                        <span className="min-w-0 truncate">{c.date.slice(0, 10)} · {c.note}</span>
                        <span className="shrink-0 tabular-nums">−¥{formatCents(c.amountCents)}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            </div>

            {statement.specifiedSplits.length > 0 && (
              <section className="space-y-1.5 rounded-md border p-3">
                <h3 className="text-xs font-medium text-muted-foreground">涉及本人的指定分摊（仅列本人承担额）</h3>
                <ul className="space-y-1 text-xs">
                  {statement.specifiedSplits.map((s) => (
                    <li key={s.txId} className="flex justify-between gap-2">
                      <span className="min-w-0 truncate">{s.date.slice(0, 10)} · {s.note}</span>
                      <span className="shrink-0 tabular-nums">−¥{formatCents(s.ownShareCents)}</span>
                    </li>
                  ))}
                </ul>
              </section>
            )}

            <section className="space-y-1.5 rounded-md border p-3">
              <h3 className="text-xs font-medium text-muted-foreground">个人结算算式拆解</h3>
              <dl className="grid grid-cols-2 gap-x-4 gap-y-1 text-xs">
                {[
                  ['实际垫付', statement.breakdown.advanceCents],
                  ['实际代收', -statement.breakdown.collectedCents],
                  ['指定分摊', -statement.breakdown.specifiedSplitCents],
                  ['固定补贴', statement.breakdown.subsidyCents],
                  ['盈利分成', statement.breakdown.profitShareCents],
                  ['正常/封顶亏损', -statement.breakdown.normalLossCents],
                  ...(statement.breakdown.fallbackLossCents > 0 ? [['超限回退亏损', -statement.breakdown.fallbackLossCents]] : []),
                ].map(([label, cents]) => (
                  <div key={String(label)} className="flex justify-between gap-2">
                    <dt className="text-muted-foreground">{label}</dt>
                    <dd className="tabular-nums">{signed(Number(cents))}</dd>
                  </div>
                ))}
              </dl>
            </section>

            <section className="space-y-1.5 rounded-md border p-3">
              <h3 className="text-xs font-medium text-muted-foreground">本人结清说明</h3>
              {statement.transfers.length === 0 ? (
                <p className="text-xs text-muted-foreground">账目已平，无需转账。</p>
              ) : (
                <ul className="space-y-1.5 text-xs">
                  {statement.transfers.map((t, i) => (
                    <li key={i} className="flex flex-wrap items-center justify-between gap-2">
                      <span className="flex items-center gap-1.5">
                        <Badge variant="secondary" className="text-[11px]">{t.direction === 'receive' ? '收款' : '付款'}</Badge>
                        <span>{t.counterpartyLabel}</span>
                      </span>
                      <span className="font-medium tabular-nums">{money(t.amountCents)}</span>
                    </li>
                  ))}
                </ul>
              )}
            </section>

            <div className="flex flex-wrap justify-end gap-2">
              <Button type="button" variant="outline" className="min-h-11" disabled={busy} onClick={() => void downloadFormat('text')}>
                <Download className="size-4" aria-hidden="true" /> 下载 TXT
              </Button>
              <Button type="button" variant="outline" className="min-h-11" disabled={busy} onClick={() => void downloadFormat('csv')}>
                <Download className="size-4" aria-hidden="true" /> 下载个人 CSV
              </Button>
              <Button type="button" className="min-h-11" disabled={busy} onClick={() => void copyText()}>
                <Copy className="size-4" aria-hidden="true" /> 复制文本私发 QQ
              </Button>
            </div>
          </div>
        )}
      </div>
    </FormOverlay>
  );
}
