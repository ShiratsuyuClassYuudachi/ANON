export const MAX_ITEM_CENTS = 10_000_000_000;
export const MAX_WEIGHT_UNITS = 10_000_000_000;
export const WEIGHT_SCALE = 10_000;
export const MAX_TICKET_COUNT = 10_000_000;

export type AllocationMode = 'pool' | 'equal' | 'weighted' | 'amount';
export type LossMode = 'normal' | 'exempt' | 'capped';
export interface RuleSnapshot {
  participates: boolean;
  weightUnits: number;
  lossMode: LossMode;
  lossCapCents: number | null;
  subsidyCents: number;
}

export interface FinancePerson extends RuleSnapshot {
  kind: 'user' | 'external';
  id: string;
  name: string;
  personKey: string;
  status: 'bound' | 'unbound' | 'archived' | 'left';
  inactiveRuleActive: boolean;
}

export interface SplitAmounts { weightUnits?: number; amountCents?: number }
export interface LedgerAllocation {
  mode: AllocationMode;
  entries: ({ key: string } & SplitAmounts)[];
}
export interface LedgerEntry {
  type: 'income' | 'expense';
  amountCents: number;
  payerKey: string;
  allocation: LedgerAllocation | null;
}

export class FinanceOverflowError extends Error {
  constructor() {
    super('账目累计金额超出计算上限，请核对异常大额记录');
  }
}

export function safeCents(value: bigint) {
  const number = Number(value);
  if (!Number.isSafeInteger(number)) throw new FinanceOverflowError();
  return number;
}

export function formatCents(cents: number | bigint, minus = '-') {
  const value = BigInt(cents);
  const absolute = value < 0n ? -value : value;
  return (value < 0n ? minus : '') + (absolute / 100n) + '.' + String(absolute % 100n).padStart(2, '0');
}

export function boundedInteger(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;
}

export function ticketIncome(project: {
  ticketTypes?: { name: string; priceCents: number; count: number }[];
  ticketPriceCents?: number; ticketCount?: number;
}) {
  const ticketTypes = (project.ticketTypes ?? []).map(({ name, priceCents, count }) => ({ name, priceCents, count }));
  const ticketPriceCents = project.ticketPriceCents ?? 0;
  const ticketCount = project.ticketCount ?? 0;
  const total = [{ priceCents: ticketPriceCents, count: ticketCount }, ...ticketTypes].reduce((sum, t) => {
    if (!boundedInteger(t.priceCents, 0, MAX_ITEM_CENTS) || !boundedInteger(t.count, 0, MAX_TICKET_COUNT)) {
      throw new FinanceOverflowError();
    }
    return sum + BigInt(t.priceCents) * BigInt(t.count);
  }, 0n);
  return { ticketTypes, ticketCount, ticketPriceCents, ticketIncomeCents: safeCents(total) };
}

export function validMode(value: unknown): value is AllocationMode {
  return value === 'pool' || value === 'equal' || value === 'weighted' || value === 'amount';
}

export function allocationError(allocation: { mode: AllocationMode; entries: SplitAmounts[] }, amount: number) {
  const { mode, entries } = allocation;
  if (!validMode(mode) || (mode === 'pool' ? entries.length !== 0 : entries.length === 0)) return 'bad_request';
  if (mode === 'weighted' && entries.some((entry) => !boundedInteger(entry.weightUnits, 1, MAX_WEIGHT_UNITS))) return 'bad_request';
  if (mode === 'amount') {
    let sum = 0n;
    for (const entry of entries) {
      if (!boundedInteger(entry.amountCents, 1, MAX_ITEM_CENTS)) return 'bad_request';
      sum += BigInt(entry.amountCents);
    }
    if (sum !== BigInt(amount)) return 'allocation_amount_mismatch';
  }
  return null;
}

export function largestRemainder(total: bigint, weights: bigint[]) {
  if (total < 0n || weights.some((weight) => weight <= 0n)) throw new Error('分配总额或权重无效');
  const sum = weights.reduce((a, b) => a + b, 0n);
  const shares = weights.map((weight) => total * weight / sum);
  const leftover = Number(total - shares.reduce((a, b) => a + b, 0n));
  const ranks = weights.map((weight, index) => ({ index, remainder: total * weight % sum }));
  ranks.sort((a, b) => a.remainder === b.remainder ? a.index - b.index : a.remainder > b.remainder ? -1 : 1);
  for (const { index } of ranks.slice(0, leftover)) shares[index]++;
  return shares;
}

export function allocationShares(amount: number, allocation: LedgerAllocation) {
  if (allocationError(allocation, amount)) throw new Error('分摊配置无效');
  if (allocation.mode === 'pool') return [];
  if (allocation.mode === 'amount') return allocation.entries.map((entry) => BigInt(entry.amountCents!));
  return largestRemainder(BigInt(amount), allocation.entries.map((entry) =>
    allocation.mode === 'weighted' ? BigInt(entry.weightUnits!) : 1n));
}

interface Participant { key: string; weight: bigint; cap: bigint | null }

export function distributeLoss(loss: bigint, participants: Participant[]) {
  if (loss < 0n || new Set(participants.map((p) => p.key)).size !== participants.length ||
      participants.some((p) => p.weight <= 0n || (p.cap !== null && p.cap < 0n))) {
    throw new Error('亏损分配输入无效');
  }
  const normal = new Map<string, bigint>();
  const fallback = new Map<string, bigint>();
  let remaining = loss;
  let active = participants.filter((p) => p.cap !== 0n);
  while (remaining > 0n && active.length) {
    const totalWeight = active.reduce((sum, p) => sum + p.weight, 0n);
    const capped = active.filter((p) => p.cap !== null && remaining * p.weight >= p.cap * totalWeight);
    if (!capped.length) {
      // 未触顶者的商严格小于上限，最大余数补一分后仍不会越顶。
      const shares = largestRemainder(remaining, active.map((p) => p.weight));
      active.forEach((p, index) => normal.set(p.key, shares[index]));
      remaining = 0n;
      break;
    }
    for (const p of capped) {
      normal.set(p.key, p.cap!);
      remaining -= p.cap!;
    }
    active = active.filter((p) => !normal.has(p.key));
  }
  if (remaining && participants.length) {
    const shares = largestRemainder(remaining, participants.map((p) => p.weight));
    participants.forEach((p, index) => fallback.set(p.key, shares[index]));
    remaining = 0n;
  }
  return { normal, fallback, unallocated: -remaining };
}

export function operatingTotals(ticketCash: number, entries: Pick<LedgerEntry, 'type' | 'amountCents'>[]) {
  let income = 0n;
  let expense = 0n;
  for (const entry of entries) {
    if (!boundedInteger(entry.amountCents, 1, MAX_ITEM_CENTS)) throw new FinanceOverflowError();
    if (entry.type === 'income') income += BigInt(entry.amountCents);
    else expense += BigInt(entry.amountCents);
  }
  return { incomeCents: safeCents(income), expenseCents: safeCents(expense),
    profitCents: safeCents(BigInt(ticketCash) + income - expense) };
}

export function validRule(rule: RuleSnapshot) {
  return typeof rule.participates === 'boolean' && boundedInteger(rule.weightUnits, 1, MAX_WEIGHT_UNITS) &&
    (rule.lossMode === 'normal' || rule.lossMode === 'exempt' || rule.lossMode === 'capped') &&
    (rule.lossMode === 'capped' ? boundedInteger(rule.lossCapCents, 0, MAX_ITEM_CENTS) : rule.lossCapCents === null) &&
    boundedInteger(rule.subsidyCents, 0, MAX_ITEM_CENTS);
}

export function computeFinanceSummary(ticketCash: number, entries: LedgerEntry[], people: FinancePerson[]) {
  if (!boundedInteger(ticketCash, 0, Number.MAX_SAFE_INTEGER)) throw new FinanceOverflowError();
  if (new Set(people.map((p) => p.personKey)).size !== people.length || people.some((p) => !validRule(p))) {
    throw new Error('结算人员或分账规则无效');
  }
  const base = operatingTotals(ticketCash, entries);
  const cash = BigInt(ticketCash);
  const sorted = [...people].sort((a, b) => a.kind === b.kind ? a.id.localeCompare(b.id) : a.kind === 'user' ? -1 : 1);
  const details = new Map(sorted.map((p) => [p.personKey, { advance: 0n, collected: 0n, split: 0n }]));
  const detailFor = (key: string) => {
    const detail = details.get(key);
    if (!detail) throw new Error('账目关联人员缺失');
    return detail;
  };
  let commonExpense = 0n;
  for (const entry of entries) {
    const detail = detailFor(entry.payerKey);
    const amount = BigInt(entry.amountCents);
    if (entry.type === 'income') {
      detail.collected += amount;
      continue;
    }
    detail.advance += amount;
    const allocation = entry.allocation;
    if (!allocation || allocation.mode === 'pool') {
      commonExpense += amount;
    } else {
      const shares = allocationShares(entry.amountCents, allocation);
      // 先按原始明细舍入，再累加归并后的经济身份。
      allocation.entries.forEach(({ key }, index) => { detailFor(key).split += shares[index]; });
    }
  }

  const pool = cash + BigInt(base.incomeCents) - commonExpense;
  const subsidy = sorted.reduce((sum, p) => sum + BigInt(p.subsidyCents), 0n);
  const remainder = pool - subsidy;
  const participants = sorted.filter((p) => p.participates && p.weightUnits > 0).map((p) => ({
    key: p.personKey, weight: BigInt(p.weightUnits),
    cap: p.lossMode === 'normal' ? null : BigInt(p.lossMode === 'exempt' ? 0 : p.lossCapCents!),
  }));
  const loss = distributeLoss(remainder < 0n ? -remainder : 0n, participants);
  const gains = remainder > 0n ? largestRemainder(remainder, participants.map((p) => p.weight)) : [];
  const gainByKey = new Map(participants.map((p, i) => [p.key, gains[i] ?? 0n]));
  const unallocated = participants.length ? 0n : remainder;
  const fallback = [...loss.fallback.values()].reduce((sum, value) => sum + value, 0n);

  let netTotal = 0n;
  const perPerson = sorted.map(({ participates, weightUnits, lossMode, lossCapCents, ...p }) => {
    const { advance, collected, split } = detailFor(p.personKey);
    const gain = gainByKey.get(p.personKey) ?? 0n;
    const normalLoss = loss.normal.get(p.personKey) ?? 0n;
    const fallbackLoss = loss.fallback.get(p.personKey) ?? 0n;
    const net = advance - collected - split + BigInt(p.subsidyCents) + gain - normalLoss - fallbackLoss;
    netTotal += net;
    return { ...p, userId: p.kind === 'user' ? p.id : null, netCents: safeCents(net), advanceCents: safeCents(advance),
      collectedCents: safeCents(collected), specifiedSplitCents: safeCents(split), profitShareCents: safeCents(gain),
      normalLossCents: safeCents(normalLoss), fallbackLossCents: safeCents(fallbackLoss) };
  });
  if (netTotal + unallocated !== cash) throw new Error('结算金额不守恒');

  const outstanding = (sign: number) => perPerson
    .filter((p) => p.netCents * sign > 0)
    .sort((a, b) => sign * (b.netCents - a.netCents) || a.personKey.localeCompare(b.personKey))
    .map(({ kind, id, name, userId, netCents, status, personKey }) => ({
      person: { kind, id, name, userId, status, personKey }, amount: BigInt(netCents) * BigInt(sign),
    }));
  const debtors = outstanding(-1);
  const creditors = outstanding(1);
  const settlement = [];
  let debtor = 0;
  let creditor = 0;
  while (debtor < debtors.length && creditor < creditors.length) {
    const from = debtors[debtor];
    const to = creditors[creditor];
    const amount = from.amount < to.amount ? from.amount : to.amount;
    settlement.push({ from: from.person, to: to.person, amountCents: safeCents(amount) });
    from.amount -= amount;
    to.amount -= amount;
    if (!from.amount) debtor++;
    if (!to.amount) creditor++;
  }

  const payables = creditors.slice(creditor);
  const totalPayable = payables.reduce((sum, p) => sum + p.amount, 0n);
  const fundingGap = totalPayable > cash ? totalPayable - cash : 0n;
  const asPayment = ({ person, amount }: (typeof payables)[number]) => ({ person, amountCents: safeCents(amount) });
  const executablePayouts = fundingGap === 0n ? payables.map(asPayment) :
    payables.length === 1 && cash > 0n ? [asPayment({ ...payables[0], amount: cash })] : [];
  const unfundedPayables = fundingGap === 0n ? [] : payables.length === 1
    ? [asPayment({ ...payables[0], amount: fundingGap })] : payables.map(asPayment);
  const projectRemittances = debtors.slice(debtor).map(asPayment);
  return {
    ...base, perPerson, perUser: perPerson.filter((p) => p.kind === 'user'), settlement,
    poolBeforeSubsidyCents: safeCents(pool), totalSubsidyCents: safeCents(subsidy), distributableCents: safeCents(remainder),
    unallocatedCents: safeCents(unallocated), lossFallbackCents: safeCents(fallback), lossFallbackTriggered: fallback > 0n,
    availablePoolCashCents: ticketCash, totalPayableCents: safeCents(totalPayable), fundingGapCents: safeCents(fundingGap),
    executablePayouts, unfundedPayables, projectRemittances, poolCollections: projectRemittances,
  };
}
