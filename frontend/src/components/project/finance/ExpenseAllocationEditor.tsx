import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { largestRemainder, MAX_ITEM_CENTS, MAX_WEIGHT_UNITS, type AllocationMode } from '@/demo/financeKernel';
import { decimalUnits, formatCents } from '@/lib/financeMoney';
import { personRef } from '@/lib/people';
import { money } from './FinanceOverview';

export const allocationLabels = { pool: '公款池', equal: '指定均摊', weighted: '按权重', amount: '按具体金额' };
export type Candidate = { personKey: string; name: string };
export type AllocationDraft = { mode: AllocationMode; rows: (Candidate & { weight: string; amount: string })[] };

export function parseAllocation(draft: AllocationDraft, total: number | null) {
  if (draft.mode === 'pool') return { mode: draft.mode, entries: [] };
  if (!draft.rows.length) return null;
  const values = draft.rows.map((row) => draft.mode === 'weighted' ? decimalUnits(row.weight, 4, MAX_WEIGHT_UNITS)
    : draft.mode === 'amount' ? decimalUnits(row.amount, 2, MAX_ITEM_CENTS) : 1);
  if (values.some((value) => !value)) return null;
  if (draft.mode === 'amount' && BigInt(total ?? 0) !== values.reduce<bigint>((sum, value) => sum + BigInt(value!), 0n)) return null;
  return { mode: draft.mode, entries: draft.rows.map((row, i) => ({
    person: personRef(row.personKey),
    ...(draft.mode === 'weighted' ? { weightUnits: values[i] } : {}),
    ...(draft.mode === 'amount' ? { amountCents: values[i] } : {}),
  })) };
}

function scaleAmounts(total: bigint, weights: bigint[]) {
  const scaled = weights.map(() => 1n);
  let remaining = total;
  let active = weights.map((weight, index) => ({ weight, index }));
  while (active.length) {
    const weightSum = active.reduce((sum, row) => sum + row.weight, 0n);
    const belowOne = active.filter((row) => remaining * row.weight < weightSum);
    if (!belowOne.length) {
      const shares = largestRemainder(remaining, active.map((row) => row.weight));
      active.forEach((row, index) => { scaled[row.index] = shares[index]; });
      break;
    }
    remaining -= BigInt(belowOne.length);
    const pinned = new Set(belowOne);
    active = active.filter((row) => !pinned.has(row));
  }
  return scaled;
}

export default function ExpenseAllocationEditor({ draft, onChange, candidates, amountCents, originalAmounts }:
  { draft: AllocationDraft; onChange: (value: AllocationDraft) => void; candidates: Candidate[];
    amountCents: number | null; originalAmounts?: number[] }) {
  const { mode, rows } = draft;
  const amounts = rows.map((row) => BigInt(decimalUnits(row.amount, 2, MAX_ITEM_CENTS) ?? 0));
  const assigned = amounts.reduce((a, b) => a + b, 0n);
  const total = BigInt(amountCents ?? 0);
  const remainder = total - assigned;
  const enough = rows.length > 0 && total >= BigInt(rows.length);
  const fill = (values: bigint[]) => onChange({ ...draft, rows: rows.map((row, i) => ({ ...row, amount: formatCents(values[i]) })) });
  const last = amounts.at(-1);
  const canFillTail = enough && remainder !== 0n && last !== undefined && last + remainder >= 1n &&
    amounts.slice(0, -1).every((value) => value > 0n);
  return <fieldset className="space-y-2">
    <legend className="mb-1.5 text-sm font-medium">分摊方式</legend>
    <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-4">
      {(Object.keys(allocationLabels) as AllocationMode[]).map((value) => <Button key={value} type="button"
        variant={mode === value ? 'default' : 'outline'} aria-pressed={mode === value} className="min-h-11"
        onClick={() => onChange({ mode: value, rows: value === 'pool' ? [] : rows })}>{allocationLabels[value]}</Button>)}
    </div>
    {mode !== 'pool' && <>
      <div className="flex flex-wrap gap-1.5">
        {candidates.map((candidate) => {
          const checked = rows.some((row) => row.personKey === candidate.personKey);
          return <label key={candidate.personKey} className="flex min-h-11 cursor-pointer items-center gap-2 rounded-full border px-3 text-sm">
            <Checkbox checked={checked} onCheckedChange={(value) => onChange({ ...draft,
              rows: value ? [...rows, { ...candidate, weight: '1', amount: '' }] : rows.filter((row) => row.personKey !== candidate.personKey),
            })} />{candidate.name}
          </label>;
        })}
      </div>
      {!rows.length && <p className="text-xs text-muted-foreground">请选择分摊人员。</p>}
      {rows.map((row, index) => {
        if (mode === 'equal') return null;
        const field = mode === 'weighted' ? 'weight' : 'amount';
        return <label key={row.personKey + ':' + index} className="flex min-h-11 items-center justify-between gap-2 text-sm">
          <span>{row.name}</span><Input className="min-h-11 max-w-36" inputMode="decimal" value={row[field]}
            aria-label={row.name + (mode === 'weighted' ? '分摊权重' : '分摊金额（元）')}
            onChange={(e) => onChange({ ...draft, rows: rows.map((item, i) => i === index ? { ...item, [field]: e.target.value } : item) })} />
        </label>;
      })}
    </>}
    {mode === 'amount' && <>
      <p aria-live="polite" className={`text-sm ${remainder === 0n ? 'text-muted-foreground' : 'rounded bg-destructive-soft p-2 text-destructive-soft-foreground'}`}>
        已分配 ¥{formatCents(assigned)} / {money(amountCents ?? 0)} · {remainder < 0n ? '超出' : '待分配'} ¥{formatCents(remainder < 0n ? -remainder : remainder)}
      </p>
      {rows.length > 0 && amountCents !== null && !enough && <p className="rounded bg-destructive-soft p-2 text-xs text-destructive-soft-foreground">总金额不足以每人分配 1 分，请减少分摊人数。</p>}
      <div className="flex flex-wrap gap-2">
        <Button type="button" variant="outline" className="min-h-11" disabled={!enough}
          onClick={() => fill(largestRemainder(total, rows.map(() => 1n)))}>均摊填入</Button>
        <Button type="button" variant="outline" className="min-h-11" disabled={!canFillTail}
          onClick={() => fill([...amounts.slice(0, -1), last! + remainder])}>补齐尾差</Button>
        {originalAmounts && <Button type="button" variant="outline" className="min-h-11" disabled={!enough}
          onClick={() => fill(scaleAmounts(total, originalAmounts.map(BigInt)))}>按原比例缩放</Button>}
      </div>
    </>}
  </fieldset>;
}
