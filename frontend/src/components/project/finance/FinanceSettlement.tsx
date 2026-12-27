import { FileText } from 'lucide-react';
import type { FinanceSummary } from '@/types';
import { Button } from '@/components/ui/button';
import { money, signed } from './FinanceOverview';

export function inactiveLabel(status: string) {
  return (status === 'left' ? '已离项' : '已归档') + ' · 规则仍生效';
}

const warning = 'rounded-md bg-warning-soft p-3 text-sm text-warning-soft-foreground';

export default function FinanceSettlement({
  summary,
  snapshotVersion,
  onDisable,
  onOpenStatement,
}: {
  summary: FinanceSummary;
  snapshotVersion?: number | null;
  onDisable?: (personKey: string) => void;
  onOpenStatement?: (version: number, personKey: string) => void;
}) {
  if (!summary.perPerson) return null;
  const {
    perPerson, settlement = [], executablePayouts = [], unfundedPayables = [], projectRemittances = [],
    availablePoolCashCents = 0, totalPayableCents = 0, fundingGapCents = 0, unallocatedCents = 0,
  } = summary;
  const groups = [
    { title: '成员间转账', rows: settlement.map((s) => ({ label: s.from.name + ' → ' + s.to.name, amountCents: s.amountCents })) },
    { title: '当前可执行公款拨付', rows: executablePayouts.map((s) => ({ label: '项目公款 → ' + s.person.name, amountCents: s.amountCents })) },
    { title: '待筹资应付（资金缺口）', rows: unfundedPayables.map((s) => ({ label: s.person.name, amountCents: s.amountCents })) },
    { title: '需缴回项目公款', rows: projectRemittances.map((s) => ({ label: s.person.name + ' → 项目公款', amountCents: s.amountCents })) },
  ];
  return <section className="space-y-3">
    <p className="text-sm text-muted-foreground">
      公款池补贴前 {money(summary.poolBeforeSubsidyCents ?? 0)} · 固定补贴 {money(summary.totalSubsidyCents ?? 0)} · 可分配 {money(summary.distributableCents ?? 0)}
    </p>
    {summary.lossFallbackTriggered && <p className={warning} role="status">本次亏损已超出担亏上限，超限部分 {money(summary.lossFallbackCents ?? 0)} 已按原始权重回退分摊。</p>}
    {fundingGapCents > 0 && <p className={warning} role="status">当前公款现金（{money(availablePoolCashCents)}）不足覆盖全部应付（{money(totalPayableCents)}），资金缺口 {money(fundingGapCents)}，请先在「分账规则」确认亏损分担人。</p>}
    {unallocatedCents > 0 && <p className={warning}>公款池尚有 {money(unallocatedCents)} 未分配盈余，请前往「分账规则」配置参与人。</p>}
    {!!summary.conflictCount && <p className={warning}>有 {summary.conflictCount} 项账号绑定后的分账规则冲突，请前往「分账规则」核对。</p>}
    <div className="grid items-start gap-5 lg:grid-cols-2">
      <section className="min-w-0 space-y-2">
        <h2 className="editorial-subheading">按人净额</h2>
        <div className="editorial-list">
          {perPerson.map((p) => <details key={p.personKey} className="editorial-row text-sm">
            <summary className="min-h-11 cursor-pointer py-2">
              <span>{p.name}</span>
              {p.status !== 'bound' && !p.inactiveRuleActive &&
                <span className="ml-2 text-xs text-muted-foreground">{p.status === 'left' ? '已离项' : p.status === 'archived' ? '已归档' : '未绑定'}</span>}
              {p.inactiveRuleActive && <span className="ml-2 rounded bg-warning-soft px-1.5 py-0.5 text-xs text-warning-soft-foreground">{inactiveLabel(p.status)}</span>}
              {p.fallbackLossCents > 0 && <span className="ml-2 text-xs text-muted-foreground">含超限回退</span>}
              <span className={`float-right ml-2 font-medium tabular-nums ${p.netCents < 0 ? 'text-destructive' : ''}`}>{signed(p.netCents)}</span>
            </summary>
            <dl className="grid grid-cols-2 gap-x-4 gap-y-1 py-2 text-xs text-muted-foreground">
              {[
                ['实际垫付', p.advanceCents], ['实际代收', -p.collectedCents], ['单笔分摊', -p.specifiedSplitCents],
                ['固定补贴', p.subsidyCents], ['盈利分成', p.profitShareCents], ['正常或封顶亏损', -p.normalLossCents],
                ['超限回退', -p.fallbackLossCents],
              ].map(([label, cents]) => <div key={label} className="flex flex-wrap justify-between gap-x-2"><dt>{label}</dt><dd>{signed(Number(cents))}</dd></div>)}
            </dl>
            <div className="flex flex-wrap gap-2 pb-1">
              {snapshotVersion && onOpenStatement && (
                <Button type="button" variant="outline" size="sm" className="min-h-10" onClick={() => onOpenStatement(snapshotVersion, p.personKey)}>
                  <FileText className="size-3.5" aria-hidden="true" /> 个人对账单（第 {snapshotVersion} 版）
                </Button>
              )}
              {p.inactiveRuleActive && onDisable && <Button variant="outline" className="min-h-10" onClick={() => onDisable(p.personKey)}>停用规则</Button>}
            </div>
          </details>)}
        </div>
      </section>
      <section className="min-w-0 space-y-3 lg:border-l lg:pl-5">
        <h2 className="editorial-subheading">结算建议</h2>
        {!settlement.length && !fundingGapCents && !unallocatedCents && <p className="text-sm text-muted-foreground">
          {executablePayouts.length ? '成员间无需互相转账，请按下方「当前可执行公款拨付」结清' :
            !unfundedPayables.length && !projectRemittances.length ? '账目已平，无需转账' : '暂无成员间转账'}
        </p>}
        {groups.filter((group) => group.rows.length > 0).map((group) => <section key={group.title} className="space-y-1">
          <h3 className="text-sm font-medium">{group.title}</h3>
          <ul className="editorial-list">
            {group.rows.map((row, index) => <li key={index} className="editorial-row flex justify-between gap-3 text-sm">
              <span>{row.label}</span><span className="shrink-0 tabular-nums">{money(row.amountCents)}</span>
            </li>)}
          </ul>
        </section>)}
      </section>
    </div>
  </section>;
}
