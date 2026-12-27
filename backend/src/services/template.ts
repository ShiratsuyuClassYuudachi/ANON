import type { ProjectDoc } from '../models/Project';
import type { TodoDoc } from '../models/Todo';

export interface TemplateTodo {
  title: string;
  category: string;
  note: string;
  nodeOffsetMs: number | null;
  dueOffsetMs: number | null;
  remindOffsetMs: number | null;
}

export interface TodoTemplate {
  name: string;
  exportedAt: string;
  anchorField: 'start' | 'end' | 'export';
  anchorDate: string;
  todos: TemplateTodo[];
}

export interface CalendarDateParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
}

export interface CalendarDateOffset {
  anchor: 'start' | 'end';
  offsetDays: number;
  hour: number;
  minute: number;
}

function safeTimeZone(tz?: string): string {
  const candidate = (tz || 'Asia/Shanghai').trim();
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: candidate }).format(new Date());
    return candidate;
  } catch {
    return 'Asia/Shanghai';
  }
}

export function getZonedParts(date: Date, timeZone?: string): CalendarDateParts {
  const tz = safeTimeZone(timeZone);
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  const map: Record<string, number> = {};
  for (const part of fmt.formatToParts(date)) {
    if (part.type !== 'literal') map[part.type] = Number(part.value);
  }
  return {
    year: map.year,
    month: map.month,
    day: map.day,
    hour: map.hour === 24 ? 0 : map.hour,
    minute: map.minute,
  };
}

/** 计算 date 相对 anchorDate 在指定时区下的纯日历日偏移与本地时刻 */
export function computeCalendarOffset(
  date: Date,
  anchorDate: Date,
  anchor: 'start' | 'end',
  timeZone?: string,
): CalendarDateOffset {
  const dp = getZonedParts(date, timeZone);
  const ap = getZonedParts(anchorDate, timeZone);
  const dUtc = Date.UTC(dp.year, dp.month - 1, dp.day);
  const aUtc = Date.UTC(ap.year, ap.month - 1, ap.day);
  const offsetDays = Math.round((dUtc - aUtc) / 86_400_000);
  return { anchor, offsetDays, hour: dp.hour, minute: dp.minute };
}

/** 将日历日偏移与本地时刻精确还原到目标锚点日期所在时区的 UTC Date */
export function applyCalendarOffset(
  targetAnchorDate: Date,
  offset: Pick<CalendarDateOffset, 'offsetDays' | 'hour' | 'minute'>,
  timeZone?: string,
): Date {
  const tz = safeTimeZone(timeZone);
  const ap = getZonedParts(targetAnchorDate, tz);
  // 用 UTC 算新日历年-月-日（天然处理闰年、跨月与跨年）
  const shifted = new Date(Date.UTC(ap.year, ap.month - 1, ap.day + offset.offsetDays));
  const ty = shifted.getUTCFullYear();
  const tm = shifted.getUTCMonth() + 1;
  const td = shifted.getUTCDate();

  // 先取同年月日时分的 UTC 近似值，再用时区反差一次校正（精确避开夏令时飘移）
  const guessMs = Date.UTC(ty, tm - 1, td, offset.hour, offset.minute, 0, 0);
  const actual = getZonedParts(new Date(guessMs), tz);
  const actualAsUtc = Date.UTC(actual.year, actual.month - 1, actual.day, actual.hour, actual.minute, 0, 0);
  const diffMs = guessMs - actualAsUtc;
  const corrected = new Date(guessMs + diffMs);
  // 二次微调兜底夏令时跳变边界
  const check = getZonedParts(corrected, tz);
  const checkAsUtc = Date.UTC(check.year, check.month - 1, check.day, check.hour, check.minute, 0, 0);
  return new Date(corrected.getTime() + (guessMs - checkAsUtc));
}

export function buildTemplate(project: ProjectDoc, todos: TodoDoc[]): TodoTemplate {
  const anchorField = project.startDate ? 'start' : project.endDate ? 'end' : 'export';
  const anchorDate = project.startDate ?? project.endDate ?? new Date();
  const anchorMs = anchorDate.getTime();
  const offset = (d?: Date) => (d ? d.getTime() - anchorMs : null);
  return {
    name: `${project.name} 待办模板`,
    exportedAt: new Date().toISOString(),
    anchorField,
    anchorDate: anchorDate.toISOString(),
    todos: todos.map((t) => ({
      title: t.title,
      category: t.category,
      note: t.note,
      nodeOffsetMs: offset(t.nodeAt),
      dueOffsetMs: offset(t.dueAt),
      remindOffsetMs: offset(t.remindAt),
    })),
  };
}

export function applyTemplate(tpl: TodoTemplate, anchorDate: Date) {
  const base = anchorDate.getTime();
  const at = (offset: number | null) => (offset === null ? undefined : new Date(base + offset));
  return tpl.todos.map((t) => ({
    title: t.title,
    category: t.category ?? '',
    note: t.note ?? '',
    nodeAt: at(t.nodeOffsetMs),
    dueAt: at(t.dueOffsetMs),
    remindAt: at(t.remindOffsetMs),
  }));
}
