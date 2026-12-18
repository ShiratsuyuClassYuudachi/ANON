import type { ITicketType } from '../models/Project';
import type { ITransaction, PersonRef } from '../models/Transaction';
import { AppError } from '../utils/errors';
import { personKey, transactionAllocation, transactionPayer } from './personRefs';

export function formatCents(cents: number) {
  const value = BigInt(cents);
  const absolute = value < 0n ? -value : value;
  return (value < 0n ? '-' : '') + (absolute / 100n) + '.' + String(absolute % 100n).padStart(2, '0');
}

function safe(value: bigint) {
  const number = Number(value);
  if (!Number.isSafeInteger(number)) throw new AppError(422, 'finance_amount_overflow', '财务金额超出可计算范围');
  return number;
}

export function ticketIncome(project: { ticketTypes?: ITicketType[]; ticketPriceCents?: number; ticketCount?: number }) {
  const ticketTypes = (project.ticketTypes ?? []).map(({ name, priceCents, count }) => ({ name, priceCents, count }));
  const ticketPriceCents = project.ticketPriceCents ?? 0;
  const ticketCount = project.ticketCount ?? 0;
  const total = ticketTypes.reduce((sum, t) => sum + BigInt(t.priceCents) * BigInt(t.count),
    BigInt(ticketPriceCents) * BigInt(ticketCount));
  return { ticketTypes, ticketCount, ticketPriceCents, ticketIncomeCents: safe(total) };
}

function splitEvenly(amount: bigint, count: number): bigint[] {
  if (!count) return [];
  const base = amount / BigInt(count);
  const rem = amount % BigInt(count);
  const extra = rem < 0n ? -1n : 1n;
  return Array.from({ length: count }, (_, i) => base +
    (BigInt(i) < rem * extra ? extra : 0n));
}

interface FinancePerson extends PersonRef<string> {
  name: string;
  status: string;
  personKey: string;
  participates: boolean;
}

export function buildSummary(
  project: Parameters<typeof ticketIncome>[0],
  transactions: ITransaction[],
  people: FinancePerson[],
  resolve: (ref: PersonRef) => PersonRef,
) {
  const net = new Map(people.map((m) => [m.personKey, 0n]));
  const add = (id: string, value: bigint) => net.set(id, (net.get(id) ?? 0n) + value);
  const tickets = ticketIncome(project);
  let income = 0n;
  let expense = 0n;
  let commonExpense = 0n;
  for (const tx of transactions) {
    const payer = personKey(resolve(transactionPayer(tx)));
    const amount = BigInt(tx.amountCents);
    const allocation = transactionAllocation(tx);
    if (tx.type === 'income') {
      income += amount;
      add(payer, -amount);
    } else {
      expense += amount;
      add(payer, amount);
      if (allocation?.mode === 'equal' && allocation.entries.length) {
        const shares = splitEvenly(amount, allocation.entries.length);
        allocation.entries.forEach(({ person }, i) => add(personKey(resolve(person)), -shares[i]));
      } else {
        commonExpense += amount;
      }
    }
  }

  const pool = BigInt(tickets.ticketIncomeCents) + income - commonExpense;
  const participants = people.filter((p) => p.participates);
  const shares = splitEvenly(pool, participants.length);
  participants.forEach((person, i) => add(person.personKey, shares[i]));
  const perPerson = people.map(({ participates, ...person }) => ({
    ...person, userId: person.kind === 'user' ? person.id : null, netCents: safe(net.get(person.personKey) ?? 0n),
  }));
  const outstanding = (sign: number) => perPerson.filter((p) => p.netCents * sign > 0)
    .sort((a, b) => sign * (b.netCents - a.netCents) || a.personKey.localeCompare(b.personKey))
    .map(({ netCents, ...person }) => ({ person, amount: BigInt(netCents) * BigInt(sign) }));
  const debtors = outstanding(-1);
  const creditors = outstanding(1);
  const settlement = [];
  let i = 0;
  let j = 0;
  while (i < debtors.length && j < creditors.length) {
    const from = debtors[i];
    const to = creditors[j];
    const amount = from.amount < to.amount ? from.amount : to.amount;
    settlement.push({ from: from.person, to: to.person, amountCents: safe(amount) });
    from.amount -= amount;
    to.amount -= amount;
    if (from.amount === 0n) i++;
    if (to.amount === 0n) j++;
  }
  return {
    ...tickets, incomeCents: safe(income), expenseCents: safe(expense),
    profitCents: safe(BigInt(tickets.ticketIncomeCents) + income - expense),
    perPerson, perUser: perPerson.filter((p) => p.kind === 'user'), settlement,
    unallocatedCents: participants.length ? 0 : safe(pool),
  };
}
