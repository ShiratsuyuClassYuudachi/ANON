import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import { api } from '@/api/client';
import { FormOverlay } from '@/components/FormOverlay';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { decimalUnits, formatCents } from '@/lib/financeMoney';
import { MAX_ITEM_CENTS, MAX_WEIGHT_UNITS, type LossMode, type RuleSnapshot } from '@/demo/financeKernel';
import type { FinancePreview, FinanceRuleSetView, FinanceRuleView } from '@/types';
import FinanceSettlement, { inactiveLabel } from './FinanceSettlement';
import { money, signed } from './FinanceOverview';

type Draft = { participates: boolean; weight: string; lossMode: LossMode; cap: string; subsidy: string };
const lossLabels = { normal: '正常承担', exempt: '不承担亏损', capped: '亏损上限' };
const statusLabels = { bound: '已绑定', unbound: '未绑定', left: '已离项', archived: '已归档' };
const selectClass = 'min-h-11 min-w-0 rounded-md border bg-background px-2 text-sm';
const errorClass = 'rounded-md bg-destructive-soft p-3 text-sm text-destructive-soft-foreground';
const warning = 'rounded-md bg-warning-soft p-3 text-sm text-warning-soft-foreground';

const weightText = (value: number) => (value / 10_000).toFixed(4);
const toDraft = (rule: FinanceRuleView): Draft => ({
  participates: rule.participates, weight: weightText(rule.weightUnits), lossMode: rule.lossMode,
  cap: formatCents(rule.lossCapCents ?? 0), subsidy: formatCents(rule.subsidyCents),
});
function snapshot(draft: Draft): RuleSnapshot | null {
  const weightUnits = decimalUnits(draft.weight, 4, MAX_WEIGHT_UNITS);
  const lossCapCents = draft.lossMode === 'capped' ? decimalUnits(draft.cap, 2, MAX_ITEM_CENTS) : null;
  const subsidyCents = decimalUnits(draft.subsidy, 2, MAX_ITEM_CENTS);
  if (!weightUnits || subsidyCents === null || (draft.lossMode === 'capped' && lossCapCents === null)) return null;
  return { participates: draft.participates, weightUnits, lossMode: draft.lossMode, lossCapCents, subsidyCents };
}
function ruleText(rule: RuleSnapshot) {
  return [
    rule.participates ? `参与 · 权重 ${weightText(rule.weightUnits)} · ${lossLabels[rule.lossMode]}${rule.lossMode === 'capped' ? ' ' + money(rule.lossCapCents ?? 0) : ''}` : '不参与公款池',
    '补贴 ' + money(rule.subsidyCents),
  ].join(' · ');
}

export default function FinanceRulesPanel({ path, onSaved }: { path: string; onSaved: () => Promise<void> }) {
  const [view, setView] = useState<FinanceRuleSetView | null>(null);
  const [draft, setDraft] = useState<Record<string, Draft>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [previewOpen, setPreviewOpen] = useState(false);
  const [preview, setPreview] = useState<FinancePreview | null>(null);
  const [previewError, setPreviewError] = useState('');
  const [reload, setReload] = useState(0);
  useEffect(() => {
    let canceled = false;
    api<FinanceRuleSetView>(path + '/rules').then((data) => {
      if (!canceled) { setView(data); setDraft({}); setError(''); }
    }).catch((e: Error) => { if (!canceled) setError(e.message); });
    return () => { canceled = true; };
  }, [path, reload]);

  const draftRows = (view?.rules ?? []).flatMap((rule) => {
    const row = draft[rule.personKey];
    if (!row) return [];
    const parsed = snapshot(row);
    return parsed ? [{ ...parsed, person: rule.person }] : [];
  });
  const draftCount = Object.keys(draft).length;
  const valid = draftRows.length === draftCount;
  const previewBody = valid ? JSON.stringify(draftRows) : null;
  useEffect(() => {
    if ((!previewOpen && !draftCount) || previewBody === null) return;
    const controller = new AbortController();
    setPreview(null);
    setPreviewError('');
    const timer = setTimeout(() => {
      api<FinancePreview>(path + '/preview', { method: 'POST', body: { rules: JSON.parse(previewBody) } })
        .then((data) => { if (!controller.signal.aborted) setPreview(data); })
        .catch((e: Error) => { if (!controller.signal.aborted) setPreviewError(e.message); });
    }, 250);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [path, previewOpen, previewBody, draftCount]);

  if (!view) return error ? <p role="alert" className={errorClass}>{error} <Button variant="outline" onClick={() => setReload((n) => n + 1)}>重试</Button></p> :
    <Skeleton className="h-40 w-full" />;

  const update = (rule: FinanceRuleView, patch: Partial<Draft>) => setDraft((old) => {
    const original = toDraft(rule);
    const next = { ...(old[rule.personKey] ?? original), ...patch };
    const changed = { ...old, [rule.personKey]: next };
    if (JSON.stringify(original) === JSON.stringify(next)) delete changed[rule.personKey];
    return changed;
  });

  const submit = async (request: () => Promise<FinanceRuleSetView>, message: string, clearDraft: boolean) => {
    setBusy(true);
    setError('');
    try {
      setView(await request());
      if (clearDraft) setDraft({});
      toast.success(message);
      await onSaved();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const rows = view.rules.map((rule) => {
    const input = draft[rule.personKey] ?? toDraft(rule);
    return { rule, input, parsed: snapshot(input) };
  });
  const active = rows.filter((row) => row.input.participates);
  const totalWeight = active.reduce((sum, row) => sum + (row.parsed?.weightUnits ?? 0), 0);
  const totalSubsidy = rows.reduce((sum, row) => sum + BigInt(row.parsed?.subsidyCents ?? 0), 0n);
  return <section className="space-y-3" aria-label="分账规则">
    {view.conflicts.map((conflict) => {
      const account = view.rules.find((rule) => rule.kind === 'user' && rule.id === conflict.targetUserId);
      return <article key={conflict.conflictId} className={warning}>
        <h3 className="font-medium">{conflict.sourceName} · 绑定规则冲突</h3>
        {account && <p>账号（{account.name}） · {ruleText(account)}</p>}
        <p>原档案 · {ruleText(conflict.snapshot)}</p>
        <div className="mt-2 flex flex-wrap gap-2">
          {(['keep_user', 'use_external'] as const).map((resolution) => <Button key={resolution} className="min-h-11" variant="outline"
            disabled={busy || Object.keys(draft).length > 0} onClick={() => void submit(
              () => api<FinanceRuleSetView>(path + '/rules/conflicts/' + conflict.conflictId + '/resolve', {
                method: 'POST', body: { expectedRevision: view.revision, resolution },
              }), '规则冲突已确认', false)}>
            {resolution === 'keep_user' ? '保留账号规则' : '使用档案规则'}
          </Button>)}
        </div>
      </article>;
    })}
    <div className="editorial-band grid-cols-2 lg:grid-cols-4">
      {[
        ['参与公款池', `${active.length} / ${rows.length} 人`],
        ['总权重', weightText(totalWeight)],
        ['固定补贴合计', '¥' + formatCents(totalSubsidy)],
        ['亏损保障', `${active.filter((r) => r.input.lossMode === 'exempt').length} 人免亏 · ${active.filter((r) => r.input.lossMode === 'capped').length} 人封顶`],
      ].map(([label, value]) => <div key={label} className="px-3 py-3"><p className="text-xs text-muted-foreground">{label}</p><p className="mt-1 break-words font-medium tabular-nums">{value}</p></div>)}
    </div>
    {!active.length && <p className={warning}>暂无人员参与公款池，剩余盈亏将记为未分配余额。</p>}
    <div className="editorial-list">
      {rows.map(({ rule, input, parsed }) => <fieldset key={rule.personKey} disabled={busy} className="editorial-row grid gap-2 sm:grid-cols-2 xl:grid-cols-[minmax(8rem,1.2fr)_minmax(8rem,1fr)_minmax(8rem,1fr)_minmax(10rem,1.2fr)_minmax(8rem,1fr)]">
        <div>
          <p className="font-medium">{rule.name}</p>
          <p className="text-xs text-muted-foreground">{statusLabels[rule.status]}</p>
          {rule.inactiveRuleActive && <div className="mt-1 space-y-1">
            <span className="rounded bg-warning-soft px-1.5 py-0.5 text-xs text-warning-soft-foreground">{inactiveLabel(rule.status)}</span>
            <Button type="button" size="sm" variant="outline" className="min-h-11" disabled={Object.keys(draft).length > 0} onClick={() => void submit(
              () => api<FinanceRuleSetView>(path + '/rules', { method: 'PUT', body: {
                expectedRevision: view.revision, rules: [{ ...rule, participates: false, subsidyCents: 0 }],
              } }), '已停用分账规则', false)}>停用</Button>
          </div>}
        </div>
        <label className="flex min-h-11 items-center gap-2 text-sm">
          <input type="checkbox" checked={input.participates} onChange={(e) => update(rule, { participates: e.target.checked })} aria-label={rule.name + '参与公款池'} />
          参与公款池
        </label>
        {input.participates ? <>
          <label className="space-y-1 text-xs text-muted-foreground">权重 {totalWeight > 0 && parsed && `· ${(parsed.weightUnits / totalWeight * 100).toFixed(2)}%`}
            <Input className="min-h-11" inputMode="decimal" value={input.weight} aria-label={rule.name + '权重'}
              onChange={(e) => update(rule, { weight: e.target.value })} />
          </label>
          <label className="grid gap-1 text-xs text-muted-foreground">亏损承担
            <select className={selectClass} value={input.lossMode} aria-label={rule.name + '亏损承担'}
              onChange={(e) => update(rule, { lossMode: e.target.value as LossMode })}>
              {Object.entries(lossLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
            {input.lossMode === 'capped' && <Input className="min-h-11" inputMode="decimal" value={input.cap} aria-label={rule.name + '亏损上限（元）'}
              onChange={(e) => update(rule, { cap: e.target.value })} />}
          </label>
        </> : <p className="self-center text-xs text-muted-foreground xl:col-span-2">仅核算垫付、代收、单笔分摊与补贴</p>}
        <label className="space-y-1 text-xs text-muted-foreground">固定补贴（元）
          <Input className="min-h-11" inputMode="decimal" value={input.subsidy} aria-label={rule.name + '固定补贴'}
            onChange={(e) => update(rule, { subsidy: e.target.value })} />
        </label>
        {!parsed && <p className={errorClass + ' sm:col-span-2 xl:col-span-5'}>权重须大于 0 且最多四位小数，补贴与上限须为非负金额。</p>}
      </fieldset>)}
    </div>
    {error && <div role="alert" className={errorClass + ' flex flex-wrap items-center gap-2'}>{error}
      <Button variant="outline" onClick={() => setReload((n) => n + 1)} disabled={busy}>加载最新规则</Button>
    </div>}
    <div className="sticky bottom-0 z-10 flex flex-wrap items-center justify-between gap-2 border-t bg-background py-3">
      <span className="text-sm text-muted-foreground">{draftCount ? `未保存修改（${draftCount} 人）` : '规则已保存'}
        {draftCount > 0 && valid && (previewError ? ' · 试算失败' : preview
          ? ` · ${preview.diffs.length} 人净额变化 · 资金缺口 ${money(preview.preview.fundingGapCents ?? 0)}`
          : ' · 计算中…')}
      </span>
      <div className="flex flex-wrap gap-2">
        <Button variant="outline" className="min-h-11" disabled={!valid || busy} onClick={() => setPreviewOpen(true)}>试算对比</Button>
        <Button variant="ghost" className="min-h-11" disabled={!Object.keys(draft).length || busy} onClick={() => setDraft({})}>重置</Button>
        <Button className="min-h-11" disabled={!draftRows.length || !valid || busy}
          onClick={() => void submit(() => api<FinanceRuleSetView>(path + '/rules', {
            method: 'PUT', body: { expectedRevision: view.revision, rules: draftRows },
          }), '分账规则已保存', true)}>{busy ? '保存中…' : '保存规则'}</Button>
      </div>
    </div>
    <FormOverlay open={previewOpen} onOpenChange={setPreviewOpen} title="分账规则试算" size="wide">
      {previewError ? <p role="alert" className={errorClass}>{previewError}</p> : !preview ? <Skeleton className="h-24 w-full" /> : <>
        {preview.diffs.length ? <ul className="editorial-list">{preview.diffs.map((diff) => <li key={diff.personKey} className="editorial-row text-sm">
          {view.rules.find((rule) => rule.personKey === diff.personKey)?.name} · {signed(diff.currentNetCents)} → {signed(diff.previewNetCents)}
        </li>)}</ul> : <p className="text-sm text-muted-foreground">按人净额无变化。</p>}
        <FinanceSettlement summary={preview.preview} />
      </>}
    </FormOverlay>
  </section>;
}
