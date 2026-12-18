import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { computeFinanceSummary, distributeLoss, FinanceOverflowError, formatCents, ticketIncome,
  type FinancePerson, type LedgerEntry } from '../src/services/financeKernel';
import { computeFinanceSummary as demoSummary } from '../../frontend/src/demo/financeKernel';

const vectors = JSON.parse(readFileSync(new URL('./fixtures/finance-golden.json', import.meta.url), 'utf8')) as {
  id: number; ticketCash: number; entries: LedgerEntry[]; people: FinancePerson[];
  expected: { nets: number[]; unallocated: number; payouts: number[]; unfunded: number[]; gap: number; fallback: number };
}[];

describe('纯函数财务结算（服务端与演示站）', () => {
  it.each(['financeKernel', 'financeRuleLogic', 'financeCsv'])('演示站与后端 %s 源码一致', (name) => {
    const source = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
    expect(source('../../frontend/src/demo/' + name + '.ts')).toBe(source('../src/services/' + name + '.ts'));
  });

  it.each(vectors)('黄金算例 $id 逐分一致', ({ ticketCash, entries, people, expected }) => {
    const result = computeFinanceSummary(ticketCash, entries, people);
    expect(demoSummary(ticketCash, entries, people)).toEqual(result);
    expect({
      nets: result.perPerson.map((p) => p.netCents), unallocated: result.unallocatedCents,
      payouts: result.executablePayouts.map((p) => p.amountCents), unfunded: result.unfundedPayables.map((p) => p.amountCents),
      gap: result.fundingGapCents, fallback: result.lossFallbackCents,
    }).toEqual(expected);
  });

  it('81,920 组组合同时验证净额守恒、封顶、回退条件与现金拨付', () => {
    const options = [0, 1, 2, 5].flatMap((weight) => [0, 1, 7, null].map((cap) => ({ weight, cap })));
    let checked = 0;
    for (const a of options) for (const b of options) for (const c of options) {
      const config = [a, b, c];
      for (let loss = 1; loss <= 20; loss++) {
        const ticketCash = loss % 4;
        const people = config.map(({ weight, cap }, i): FinancePerson => ({
          kind: 'user', id: String(i), name: String(i), personKey: 'u:' + i, status: 'bound',
          participates: weight > 0, weightUnits: weight || 1, lossCapCents: cap,
          lossMode: cap === null ? 'normal' : 'capped', subsidyCents: i, inactiveRuleActive: false,
        }));
        const entries: LedgerEntry[] = [{ type: 'expense', amountCents: ticketCash + loss,
          payerKey: 'u:0', allocation: { mode: 'pool', entries: [] } }];
        const result = computeFinanceSummary(ticketCash, entries, people);
        const sum = (payments: { amountCents: number }[]) => payments.reduce((total, item) => total + item.amountCents, 0);
        const paid = sum(result.executablePayouts);
        const capacity = config.reduce((total, item) => total + (item.weight ? item.cap ?? Infinity : 0), 0);
        const totalLoss = loss + 3;
        const hasParticipants = config.some((item) => item.weight > 0);
        const fail = result.perPerson.reduce((total, person) => total + person.netCents, result.unallocatedCents) !== ticketCash ||
          paid > ticketCash || paid + sum(result.unfundedPayables) !== result.totalPayableCents ||
          result.lossFallbackCents !== (hasParticipants ? Math.max(totalLoss - capacity, 0) : 0) ||
          result.perPerson.some((p, i) => p.subsidyCents < 0 || p.profitShareCents < 0 || p.normalLossCents < 0 ||
            p.fallbackLossCents < 0 || p.normalLossCents > (config[i].cap ?? Infinity) ||
            (!config[i].weight && (p.profitShareCents || p.normalLossCents || p.fallbackLossCents)));
        if (fail) throw new Error('守恒断言失败 ' + JSON.stringify({ config, loss, result }));
        checked++;
      }
    }
    expect(checked).toBe(81_920);
  }, 20_000);

  it('负数余分对称且按稳定经济键排序', () => {
    const { entries, people } = vectors[2];
    const expense = { ...entries[0], amountCents: 100 };
    const defaults = people.map((p) => ({ ...p, lossMode: 'normal' as const, weightUnits: 10_000, lossCapCents: null }));
    const result = computeFinanceSummary(0, [expense], defaults.reverse());
    expect(result.perPerson.map((p) => p.normalLossCents)).toEqual([34, 33, 33]);
  });

  it('收回成员代收的未分配公款', () => {
    const result = computeFinanceSummary(20, [{ type: 'income', amountCents: 80, payerKey: 'u:A', allocation: null }],
      [{ ...vectors[0].people[0], participates: false }]);
    expect(result.projectRemittances).toMatchObject([{ amountCents: 80 }]);
    expect(result.unallocatedCents).toBe(100);
  });

  it('拒绝重复经济键、零权重、负上限和金额溢出', () => {
    const p = vectors[0].people[0];
    expect(() => computeFinanceSummary(0, [], [p, p])).toThrow();
    expect(() => computeFinanceSummary(0, [], [{ ...p, weightUnits: 0 }])).toThrow();
    expect(() => distributeLoss(100n, [{ key: 'A', weight: 1n, cap: -1n }])).toThrow();
    expect(() => distributeLoss(100n, [{ key: 'A', weight: 0n, cap: null }])).toThrow();
    expect(() => ticketIncome({ ticketPriceCents: 10_000_000_000, ticketCount: 10_000_000 })).toThrow(FinanceOverflowError);
    expect(() => computeFinanceSummary(Number.MAX_SAFE_INTEGER, [
      { type: 'income', amountCents: 1, payerKey: 'u:A', allocation: null },
    ], [p])).toThrow(FinanceOverflowError);
    expect(formatCents(Number.MAX_SAFE_INTEGER - 1)).toBe('90071992547409.90');
    expect(formatCents(-(Number.MAX_SAFE_INTEGER - 1))).toBe('-90071992547409.90');
  });
});
