import type { ITransaction, PersonRef } from '../models/Transaction';
import { computeFinanceSummary, ticketIncome, type FinancePerson, type LedgerEntry } from './financeKernel';
import { personKey, transactionAllocation, transactionPayer } from './personRefs';

export { formatCents, ticketIncome } from './financeKernel';

export function ledgerEntry(tx: ITransaction, resolve: (ref: PersonRef) => PersonRef): LedgerEntry {
  const allocation = transactionAllocation(tx);
  return {
    type: tx.type, amountCents: tx.amountCents, payerKey: personKey(resolve(transactionPayer(tx))),
    allocation: allocation && { mode: allocation.mode, entries: allocation.entries.map(({ person, weightUnits, amountCents }) => ({
      key: personKey(resolve(person)), weightUnits, amountCents,
    })) },
  };
}

export function buildSummary(
  project: Parameters<typeof ticketIncome>[0], transactions: ITransaction[],
  people: FinancePerson[], resolve: (ref: PersonRef) => PersonRef,
) {
  const tickets = ticketIncome(project);
  return { ...tickets, ...computeFinanceSummary(tickets.ticketIncomeCents, transactions.map((tx) => ledgerEntry(tx, resolve)), people) };
}
