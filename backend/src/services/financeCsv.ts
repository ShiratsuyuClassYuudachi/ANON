import { allocationShares, formatCents, type computeFinanceSummary, type LedgerEntry } from './financeKernel';

export const allocationLabels = { pool: '公款池', equal: '指定均摊', weighted: '按权重', amount: '按具体金额' };
const text = (value: string) => /^[=+\-@\t\r]/.test(value) ? "'" + value : value;
const escape = (value: string) => /[",\n\r]/.test(value) ? '"' + value.replace(/"/g, '""') + '"' : value;
const csv = (header: string, rows: string[][]) => '\uFEFF' + [header, ...rows.map((row) => row.map(escape).join(','))].join('\r\n') + '\r\n';

export function transactionsCsv(rows: {
  entry: LedgerEntry; date: string; payer: string; people: string[]; note: string; creator: string;
}[], target?: { key: string; participates: boolean }) {
  return csv('日期,类型,金额(元),付款人,参与平摊,备注,添加人', rows.flatMap((row) => {
    const { entry } = row;
    const allocation = entry.allocation;
    const pool = !allocation || allocation.mode === 'pool';
    const selected = !!allocation?.entries.some((item) => item.key === target?.key);
    if (target && entry.payerKey !== target.key && !(pool && target.participates) && !selected) return [];
    let description = pool ? '公款池' : allocationLabels[allocation.mode] + '：' + row.people.join('、');
    if (target && allocation && !pool) {
      const shares = allocationShares(entry.amountCents, allocation);
      const own = allocation.entries.reduce((sum, item, index) => sum + (item.key === target.key ? shares[index] : 0n), 0n);
      description += '（本人承担 ¥' + formatCents(own) + '）';
    }
    return [[row.date.slice(0, 19).replace('T', ' '), entry.type === 'income' ? '收入' : '支出', formatCents(entry.amountCents),
      text(row.payer), text(description), text(row.note), text(row.creator)]];
  }));
}

export function settlementCsv(summary: ReturnType<typeof computeFinanceSummary>, personKey?: string) {
  const labels = { bound: '已绑定', unbound: '未绑定', archived: '已归档', left: '已离项' };
  const rows = summary.perPerson.filter((p) => !personKey || p.personKey === personKey).map((p) => [
    text(p.name), p.personKey, labels[p.status],
    ...[p.advanceCents, p.collectedCents, p.specifiedSplitCents, p.subsidyCents, p.profitShareCents,
      p.normalLossCents, p.fallbackLossCents, p.netCents].map((v) => formatCents(v)),
    p.inactiveRuleActive ? '规则仍生效' : '',
  ]);
  for (const [label, amount] of [
    ['公款池（补贴前）', summary.poolBeforeSubsidyCents], ['可用公款', summary.availablePoolCashCents],
    ['总应付', summary.totalPayableCents], ['净资金缺口', summary.fundingGapCents], ['未分配余额', summary.unallocatedCents],
  ] as const) rows.push([label, '', '', '', '', '', '', '', '', '', formatCents(amount), '']);
  return csv('姓名,人员编号,状态,垫付(元),代收(元),指定分摊(元),补贴(元),盈利分成(元),正常或封顶亏损(元),超限回退(元),净额(元),备注', rows);
}
