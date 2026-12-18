import type { FinanceSummary } from '@/types';
import { formatCents } from '@/lib/financeMoney';

export const money = (cents: number) => (cents < 0 ? '−' : '') + '¥' + formatCents(Math.abs(cents));
export const signed = (cents: number) => (cents > 0 ? '+' : '') + money(cents);

export default function FinanceOverview({ summary }: { summary: FinanceSummary }) {
  const { ticketIncomeCents, incomeCents, expenseCents, profitCents, ticketCount, ticketTypes } = summary;
  const tickets = [...ticketTypes.map((t) => `${t.name}×${t.count}`), ...(ticketCount ? [`门票×${ticketCount}`] : [])].join(' · ');
  return <div className="editorial-band grid-cols-2 lg:grid-cols-4">
    {[['门票收入', ticketIncomeCents], ['其他收入', incomeCents], ['总支出', expenseCents], ['经营结余', profitCents]].map(([label, value]) =>
      <div key={label} className="min-w-0 px-3 py-4 odd:pl-0 even:border-l max-lg:nth-[n+3]:border-t lg:not-first:border-l lg:not-first:pl-3">
        <p className="text-xs text-muted-foreground">{label}</p>
        <p className={`mt-1 break-words text-lg font-semibold tabular-nums ${Number(value) < 0 ? 'text-destructive' : ''}`}>{money(Number(value))}</p>
        {label === '门票收入' && tickets && <p className="mt-0.5 text-xs text-muted-foreground">{tickets}</p>}
      </div>)}
  </div>;
}
