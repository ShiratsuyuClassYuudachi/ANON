import { allocationShares, formatCents } from './financeKernel';
import type { IFinanceSnapshot, KernelSummary, SnapshotTransactionRef } from '../models/FinanceSnapshot';

export interface PersonalStatementAdvanceItem {
  txId: string;
  date: string;
  amountCents: number;
  note: string;
}

export interface PersonalStatementSplitItem {
  txId: string;
  date: string;
  mode: 'equal' | 'weighted' | 'amount';
  ownShareCents: number;
  note: string;
}

export interface PersonalStatementTransferItem {
  direction: 'receive' | 'pay';
  channel: 'member_transfer' | 'pool_payout' | 'pool_remittance' | 'unfunded_payable';
  counterpartyLabel: string;
  amountCents: number;
}

/** 严格白名单个人对账单：仅包含本人数据，绝不含他人净额、全员名单、公款池汇总或资金缺口 */
export interface PersonalStatement {
  projectName: string;
  snapshotVersion: number;
  snapshotTitle: string;
  snapshotCreatedAt: string;
  person: {
    personKey: string;
    kind: 'user' | 'external';
    id: string;
    name: string;
    status: 'bound' | 'unbound' | 'archived' | 'left';
  };
  advances: PersonalStatementAdvanceItem[];
  collections: PersonalStatementAdvanceItem[];
  specifiedSplits: PersonalStatementSplitItem[];
  breakdown: {
    advanceCents: number;
    collectedCents: number;
    specifiedSplitCents: number;
    subsidyCents: number;
    profitShareCents: number;
    normalLossCents: number;
    fallbackLossCents: number;
    netCents: number;
  };
  transfers: PersonalStatementTransferItem[];
}

export function normalizePersonKey(raw: string): string {
  const s = decodeURIComponent(String(raw ?? '')).trim();
  if (s.startsWith('user:')) return 'u:' + s.slice(5);
  if (s.startsWith('external:')) return 'e:' + s.slice(9);
  return s;
}

function isoDate(d: Date | string): string {
  const date = d instanceof Date ? d : new Date(d);
  return Number.isNaN(date.getTime()) ? String(d) : date.toISOString();
}

export function buildPersonalStatement(input: {
  projectName: string;
  snapshot: Pick<IFinanceSnapshot, 'version' | 'title' | 'createdAt' | 'transactionRefs' | 'summary'>;
  personKey: string;
}): PersonalStatement | null {
  const targetKey = normalizePersonKey(input.personKey);
  const summary = input.snapshot.summary as KernelSummary;
  const row = summary.perPerson.find((p) => p.personKey === targetKey);
  if (!row) return null;

  const advances: PersonalStatementAdvanceItem[] = [];
  const collections: PersonalStatementAdvanceItem[] = [];
  const specifiedSplits: PersonalStatementSplitItem[] = [];

  for (const tx of (input.snapshot.transactionRefs ?? []) as SnapshotTransactionRef[]) {
    if (tx.payerKey === targetKey) {
      const entry = {
        txId: tx.txId,
        date: isoDate(tx.createdAt),
        amountCents: tx.amountCents,
        note: tx.note || (tx.type === 'income' ? '代收款' : '垫付支出'),
      };
      if (tx.type === 'expense') advances.push(entry);
      else collections.push(entry);
    }
    if (tx.type === 'expense' && tx.allocation && tx.allocation.mode !== 'pool') {
      const shares = allocationShares(tx.amountCents, tx.allocation);
      let own = 0n;
      tx.allocation.entries.forEach((e, idx) => {
        if (e.key === targetKey) own += shares[idx];
      });
      if (own > 0n) {
        specifiedSplits.push({
          txId: tx.txId,
          date: isoDate(tx.createdAt),
          mode: tx.allocation.mode,
          ownShareCents: Number(own),
          note: tx.note || '指定分摊支出',
        });
      }
    }
  }

  const transfers: PersonalStatementTransferItem[] = [];
  for (const s of summary.settlement ?? []) {
    if (s.from.personKey === targetKey) {
      transfers.push({
        direction: 'pay',
        channel: 'member_transfer',
        counterpartyLabel: `向 ${s.to.name} 转账`,
        amountCents: s.amountCents,
      });
    } else if (s.to.personKey === targetKey) {
      transfers.push({
        direction: 'receive',
        channel: 'member_transfer',
        counterpartyLabel: `由 ${s.from.name} 转入`,
        amountCents: s.amountCents,
      });
    }
  }
  for (const p of summary.executablePayouts ?? []) {
    if (p.person.personKey === targetKey) {
      transfers.push({
        direction: 'receive',
        channel: 'pool_payout',
        counterpartyLabel: '由项目公款拨付',
        amountCents: p.amountCents,
      });
    }
  }
  for (const r of summary.projectRemittances ?? []) {
    if (r.person.personKey === targetKey) {
      transfers.push({
        direction: 'pay',
        channel: 'pool_remittance',
        counterpartyLabel: '缴回项目公款',
        amountCents: r.amountCents,
      });
    }
  }
  for (const u of summary.unfundedPayables ?? []) {
    if (u.person.personKey === targetKey) {
      transfers.push({
        direction: 'receive',
        channel: 'unfunded_payable',
        counterpartyLabel: '待财务统筹拨付',
        amountCents: u.amountCents,
      });
    }
  }

  return {
    projectName: input.projectName,
    snapshotVersion: input.snapshot.version,
    snapshotTitle: input.snapshot.title,
    snapshotCreatedAt: isoDate(input.snapshot.createdAt ?? new Date()),
    person: {
      personKey: row.personKey,
      kind: row.kind,
      id: row.id,
      name: row.name,
      status: row.status,
    },
    advances,
    collections,
    specifiedSplits,
    breakdown: {
      advanceCents: row.advanceCents,
      collectedCents: row.collectedCents,
      specifiedSplitCents: row.specifiedSplitCents,
      subsidyCents: row.subsidyCents,
      profitShareCents: row.profitShareCents,
      normalLossCents: row.normalLossCents,
      fallbackLossCents: row.fallbackLossCents,
      netCents: row.netCents,
    },
    transfers,
  };
}

function signedYuan(cents: number): string {
  if (cents > 0) return `+¥${formatCents(cents)}`;
  if (cents < 0) return `-¥${formatCents(-cents)}`;
  return '¥0.00';
}

export function personalStatementText(st: PersonalStatement): string {
  const lines: string[] = [
    `【个人对账单】${st.projectName} · 第 ${st.snapshotVersion} 版（${st.snapshotTitle}）`,
    `成员：${st.person.name}`,
    `生成时间：${st.snapshotCreatedAt.slice(0, 16).replace('T', ' ')}`,
    '',
    '一、本人垫付明细',
    ...(st.advances.length
      ? st.advances.map((a) => `  - ${a.date.slice(0, 10)}  ${a.note}：+¥${formatCents(a.amountCents)}`)
      : ['  （无）']),
    '',
    '二、本人代收明细',
    ...(st.collections.length
      ? st.collections.map((c) => `  - ${c.date.slice(0, 10)}  ${c.note}：-¥${formatCents(c.amountCents)}`)
      : ['  （无）']),
    '',
    '三、涉及本人的指定分摊',
    ...(st.specifiedSplits.length
      ? st.specifiedSplits.map((s) => `  - ${s.date.slice(0, 10)}  ${s.note}：本人承担 -¥${formatCents(s.ownShareCents)}`)
      : ['  （无）']),
    '',
    '四、个人结算拆解',
    `  实际垫付：${signedYuan(st.breakdown.advanceCents)}`,
    `  实际代收：${signedYuan(-st.breakdown.collectedCents)}`,
    `  指定分摊：${signedYuan(-st.breakdown.specifiedSplitCents)}`,
    `  固定补贴：${signedYuan(st.breakdown.subsidyCents)}`,
    `  盈利分成：${signedYuan(st.breakdown.profitShareCents)}`,
    `  正常/封顶亏损：${signedYuan(-st.breakdown.normalLossCents)}`,
    ...(st.breakdown.fallbackLossCents > 0 ? [`  超限回退亏损：${signedYuan(-st.breakdown.fallbackLossCents)}`] : []),
    `  ————————————`,
    `  最终净额：${signedYuan(st.breakdown.netCents)}（${st.breakdown.netCents > 0 ? '应收' : st.breakdown.netCents < 0 ? '应付' : '已结平'}）`,
    '',
    '五、本人结清说明',
    ...(st.transfers.length
      ? st.transfers.map((t) => `  - ${t.counterpartyLabel}：¥${formatCents(t.amountCents)}`)
      : ['  无需转账，已结平']),
  ];
  return lines.join('\n');
}

const safeCsvCell = (value: string) => {
  const neutralized = /^[=+\-@\t\r]/.test(value) ? "'" + value : value;
  return /[",\n\r]/.test(neutralized) ? `"${neutralized.replace(/"/g, '""')}"` : neutralized;
};

export function personalStatementCsv(st: PersonalStatement): string {
  const rows: string[][] = [
    ['区块', '日期', '说明', '金额(元)'],
    ['基本信息', st.snapshotCreatedAt.slice(0, 16).replace('T', ' '), `${st.projectName} · 第${st.snapshotVersion}版（${st.snapshotTitle}）· ${st.person.name}`, ''],
    ...st.advances.map((a) => ['本人垫付', a.date.slice(0, 10), a.note, formatCents(a.amountCents)]),
    ...st.collections.map((c) => ['本人代收', c.date.slice(0, 10), c.note, '-' + formatCents(c.amountCents)]),
    ...st.specifiedSplits.map((s) => ['指定分摊(本人承担)', s.date.slice(0, 10), s.note, '-' + formatCents(s.ownShareCents)]),
    ['结算拆解', '', '实际垫付合计', formatCents(st.breakdown.advanceCents)],
    ['结算拆解', '', '实际代收合计', '-' + formatCents(st.breakdown.collectedCents)],
    ['结算拆解', '', '指定分摊合计', '-' + formatCents(st.breakdown.specifiedSplitCents)],
    ['结算拆解', '', '固定补贴', formatCents(st.breakdown.subsidyCents)],
    ['结算拆解', '', '盈利分成', formatCents(st.breakdown.profitShareCents)],
    ['结算拆解', '', '正常或封顶亏损', '-' + formatCents(st.breakdown.normalLossCents)],
    ['结算拆解', '', '超限回退亏损', '-' + formatCents(st.breakdown.fallbackLossCents)],
    ['结算拆解', '', '最终净额(正应收/负应付)', formatCents(st.breakdown.netCents)],
    ...st.transfers.map((t) => [
      '本人结清说明',
      '',
      t.counterpartyLabel,
      (t.direction === 'receive' ? '' : '-') + formatCents(t.amountCents),
    ]),
  ];
  return '\uFEFF' + rows.map((r) => r.map(safeCsvCell).join(',')).join('\r\n') + '\r\n';
}
