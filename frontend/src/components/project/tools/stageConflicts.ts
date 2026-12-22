import type { StageSignupItem } from '../../../types';

export interface ScheduledSignupItem {
  item: StageSignupItem;
  start: Date;
  end: Date;
}

export interface SelectionScheduleResult {
  scheduled: ScheduledSignupItem[];
  performanceMin: number;
  changeoverMin: number;
  totalOccupiedMin: number;
}

export interface SelectionConflict {
  id: string;
  kind: 'actor_changeover' | 'unavailable_slot';
  itemIds: string[];
  message: string;
}

function normActor(cn: string): string {
  return cn.trim().toLowerCase().replace(/\s+/g, '');
}

/** 按勾选顺序计算演出时长 + 预计换台间隔后的排期 */
export function computeSelectionSchedule(
  startAtIso: string,
  items: StageSignupItem[],
  defaultChangeoverMin: number,
): SelectionScheduleResult {
  const safeGap = Math.max(0, Math.min(60, Math.round(defaultChangeoverMin || 0)));
  let cursor = new Date(startAtIso).getTime();
  const scheduled: ScheduledSignupItem[] = [];
  let performanceMin = 0;

  items.forEach((item, idx) => {
    if (idx > 0 && safeGap > 0) cursor += safeGap * 60_000;
    const start = new Date(cursor);
    const end = new Date(cursor + item.durationMin * 60_000);
    cursor = end.getTime();
    performanceMin += item.durationMin;
    scheduled.push({ item, start, end });
  });

  const changeoverMin = items.length > 1 ? (items.length - 1) * safeGap : 0;
  return {
    scheduled,
    performanceMin,
    changeoverMin,
    totalOccupiedMin: performanceMin + changeoverMin,
  };
}

function parseSlotMinutes(slot: string): [number, number] | null {
  const m = /(\d{1,2}):(\d{2})\s*[-–~至到]\s*(\d{1,2}):(\d{2})/.exec(slot);
  if (!m) return null;
  const start = Number(m[1]) * 60 + Number(m[2]);
  const end = Number(m[3]) * 60 + Number(m[4]);
  if (end <= start) return null;
  return [start, end];
}

function minutesOfDay(d: Date): number {
  return d.getHours() * 60 + d.getMinutes();
}

/** 检测已选节目中的换装间隔冲突与不可上场时段冲突 */
export function detectSelectionConflicts(scheduled: ScheduledSignupItem[]): SelectionConflict[] {
  const conflicts: SelectionConflict[] = [];

  // 1. 同一演员 CN 在相邻/短间隔节目重复上场
  for (let i = 0; i < scheduled.length; i++) {
    const a = scheduled[i];
    const actorsA = new Set(a.item.participants.map((p) => normActor(p.cn)).filter(Boolean));
    if (actorsA.size === 0) continue;
    for (let j = i + 1; j < scheduled.length; j++) {
      const b = scheduled[j];
      const shared = b.item.participants
        .map((p) => p.cn.trim())
        .filter((cn) => cn && actorsA.has(normActor(cn)));
      if (shared.length === 0) continue;
      const gapMin = Math.round((b.start.getTime() - a.end.getTime()) / 60_000);
      const requiredMin = Math.max(a.item.constraints.minChangeoverMin ?? 0, b.item.constraints.minChangeoverMin ?? 0);
      if (j === i + 1 || (requiredMin > 0 && gapMin < requiredMin)) {
        const labelA = a.item.code || a.item.name;
        const labelB = b.item.code || b.item.name;
        const actor = [...new Set(shared)].join('、');
        const msg =
          j === i + 1 && requiredMin === 0
            ? `相邻节目「${labelA} / ${labelB}」同演员：${actor}`
            : `「${labelA} / ${labelB}」同演员 ${actor}，间隔 ${gapMin} 分（需 ≥ ${requiredMin} 分）`;
        conflicts.push({
          id: `actor:${a.item.id}:${b.item.id}`,
          kind: 'actor_changeover',
          itemIds: [a.item.id, b.item.id],
          message: msg,
        });
      }
    }
  }

  // 2. 落入不可上场时段
  for (const row of scheduled) {
    const sMin = minutesOfDay(row.start);
    const eMin = minutesOfDay(row.end);
    for (const slot of row.item.constraints.unavailableSlots ?? []) {
      const range = parseSlotMinutes(slot);
      if (!range) continue;
      const [uStart, uEnd] = range;
      if (sMin < uEnd && eMin > uStart) {
        conflicts.push({
          id: `slot:${row.item.id}:${slot}`,
          kind: 'unavailable_slot',
          itemIds: [row.item.id],
          message: `「${row.item.code || row.item.name}」撞不可上场时段 ${slot}`,
        });
      }
    }
  }

  return conflicts;
}
