import { toast } from 'sonner';
import type {
  StageReleaseMediaPackResponse,
  StageReleaseViewKind,
  StageReleaseViewResponse,
  StageRundown,
  StageRundownItem,
} from '../../../types';
import { fmtLocal } from '../../../lib/datetime';

export interface ScheduledItem extends StageRundownItem {
  start: Date;
  end: Date;
}

/** 从开始时间起逐项累加时长（及前一项换台间隔 changeoverMin），推算每个节目的起止时间 */
export function computeSchedule<T extends { durationMin: number; changeoverMin?: number }>(
  startAt: string,
  items: T[],
): (T & { start: Date; end: Date })[] {
  let cursor = new Date(startAt);
  return items.map((it, idx) => {
    if (idx > 0) {
      const gap = Math.max(0, items[idx - 1].changeoverMin ?? 0);
      if (gap > 0) cursor = new Date(cursor.getTime() + gap * 60_000);
    }
    const start = cursor;
    const end = new Date(start.getTime() + it.durationMin * 60_000);
    cursor = end;
    return { ...it, start, end };
  });
}

const pad = (n: number) => String(n).padStart(2, '0');

/** 本地补零时分 "HH:mm" */
export function hhmm(d: Date): string {
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** 预计结束标签：空节目单 '—'；与开始同日只给钟点，跨天给 MM-DD HH:mm */
export function scheduleEndLabel(startAt: string, items: StageRundownItem[]): string {
  if (items.length === 0) return '—';
  const start = new Date(startAt);
  const scheduled = computeSchedule(startAt, items);
  const end = scheduled[scheduled.length - 1].end;
  const sameDay =
    start.getFullYear() === end.getFullYear() &&
    start.getMonth() === end.getMonth() &&
    start.getDate() === end.getDate();
  return sameDay ? hhmm(end) : fmtLocal(end.toISOString());
}

function safeName(name: string): string {
  return name.replace(/[\\/:*?"<>|]/g, '_');
}

function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** 生成流程单纯文本 */
export function rundownText(r: StageRundown): string {
  const scheduled = computeSchedule(r.startAt, r.items);
  const total = r.items.reduce((sum, it) => sum + it.durationMin, 0);
  const lines = [
    `舞台流程单：${r.name}`,
    `开始：${fmtLocal(r.startAt, true)} ｜ 预计结束：${scheduleEndLabel(r.startAt, r.items)} ｜ 共 ${r.items.length} 个节目（${total} 分钟）`,
    '',
  ];
  if (scheduled.length === 0) {
    lines.push('（暂无节目）');
  } else {
    for (const it of scheduled) {
      const codePrefix = it.origin?.signupCode ? `[${it.origin.signupCode}] ` : '';
      let line = `${hhmm(it.start)}-${hhmm(it.end)}  ${codePrefix}${it.name}（${it.durationMin}分钟）`;
      if ((it.changeoverMin ?? 0) > 0) line += `  换台：${it.changeoverMin}分钟`;
      if (it.participants.length) line += `  CN：${it.participants.map((p) => p.cn).join('/')}`;
      const contacts = it.participants.filter((p) => p.contact).map((p) => `${p.cn} ${p.contact}`);
      if (contacts.length) line += `  联系：${contacts.join('；')}`;
      if (it.attachments.length) line += `  素材：${it.attachments.map((a) => a.filename).join('、')}`;
      if (it.cueNote) line += `  控台：${it.cueNote}`;
      lines.push(line);
    }
  }
  return lines.join('\n');
}

export function exportRundownText(r: StageRundown) {
  downloadBlob(new Blob([rundownText(r)], { type: 'text/plain;charset=utf-8' }), `rundown-${safeName(r.name)}.txt`);
}

export async function copyRundownText(r: StageRundown) {
  await navigator.clipboard.writeText(rundownText(r));
  toast.success('已复制');
}

// ---------- 图片导出 ----------

const FONT = (weight: number | string, size: number) =>
  `${weight} ${size}px system-ui, -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif`;

export interface RundownColumn {
  key: string;
  label: string;
  /** 基准宽度（px），导出时按选中列等比缩放到表格总宽 */
  width: number;
}

/** 可导出列（勾选菜单与 PNG 表头共用此注册表） */
export const RUNDOWN_COLUMNS: RundownColumn[] = [
  { key: 'index', label: '序号', width: 56 },
  { key: 'time', label: '时间', width: 150 },
  { key: 'name', label: '节目', width: 330 },
  { key: 'duration', label: '时长', width: 100 },
  { key: 'participants', label: '参与者', width: 200 },
  { key: 'contact', label: '联系方式', width: 200 },
  { key: 'attachment', label: '素材', width: 194 },
  { key: 'note', label: '备注', width: 220 },
];

/** 单元格自动换行：逐字符贪心断行（CJK 友好），显式 \n 另起一行，不截断任何内容 */
function wrapText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string[] {
  if (!text) return [''];
  const lines: string[] = [];
  let cur = '';
  for (const ch of text) {
    if (ch === '\n') {
      lines.push(cur);
      cur = '';
      continue;
    }
    if (cur && ctx.measureText(cur + ch).width > maxWidth) {
      lines.push(cur);
      cur = ch;
    } else {
      cur += ch;
    }
  }
  lines.push(cur);
  return lines;
}

function cellText(it: ScheduledItem | null, index: number, key: string): string {
  if (!it) return key === 'name' ? '（暂无节目）' : '';
  switch (key) {
    case 'index': return String(index + 1);
    case 'time': return `${hhmm(it.start)}–${hhmm(it.end)}`;
    case 'name': return it.origin?.signupCode ? `[${it.origin.signupCode}] ${it.name}` : it.name;
    case 'duration': return (it.changeoverMin ?? 0) > 0 ? `${it.durationMin}分 (+${it.changeoverMin})` : `${it.durationMin}分钟`;
    case 'participants': return it.participants.map((p) => p.cn).join('、');
    case 'contact': return it.participants.filter((p) => p.contact).map((p) => `${p.cn} ${p.contact}`).join('；');
    case 'attachment': return it.attachments.map((a) => a.filename).join('、');
    case 'note': return [it.cueNote ? `控台：${it.cueNote}` : '', it.note].filter(Boolean).join('；');
    default: return '';
  }
}

/** 手写 canvas 表格导出 PNG（不引入 html2canvas：Tailwind v4 oklch 色值无法解析）。长文本自动换行完整显示。 */
export function exportRundownImage(r: StageRundown, columnKeys?: string[]) {
  const scheduled = computeSchedule(r.startAt, r.items);
  const total = r.items.reduce((sum, it) => sum + it.durationMin, 0);
  const cols = RUNDOWN_COLUMNS.filter((c) => !columnKeys || columnKeys.includes(c.key));
  if (cols.length === 0) return;

  const W = 1200;
  const SCALE = 2;
  const PAD = 32;
  const TITLE_H = 76;
  const HEADER_H = 40;
  const LINE_H = 17; // 13px 正文行高
  const CELL_PAD_Y = 8;
  const CELL_PAD_X = 8;
  const TABLE_W = W - PAD * 2;

  // 选中列按基准宽度等比缩放铺满表格
  const scaleW = TABLE_W / cols.reduce((s, c) => s + c.width, 0);
  const widths = cols.map((c) => Math.max(36, Math.round(c.width * scaleW)));
  widths[widths.length - 1] += TABLE_W - widths.reduce((s, w) => s + w, 0);

  // 先用量尺上下文计算各行高度
  const measureCanvas = document.createElement('canvas');
  const mctx = measureCanvas.getContext('2d');
  if (!mctx) return;
  mctx.font = FONT('normal', 13);
  const bodyItems: (ScheduledItem | null)[] = scheduled.length ? scheduled : [null];
  const rows = bodyItems.map((it, i) => {
    const cells = cols.map((c, ci) => wrapText(mctx, cellText(it, i, c.key), widths[ci] - CELL_PAD_X * 2));
    const maxLines = Math.max(...cells.map((l) => l.length));
    return { cells, height: maxLines * LINE_H + CELL_PAD_Y * 2 };
  });

  const H = PAD + TITLE_H + HEADER_H + rows.reduce((s, row) => s + row.height, 0) + PAD;
  const canvas = document.createElement('canvas');
  canvas.width = W * SCALE;
  canvas.height = H * SCALE;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.scale(SCALE, SCALE);

  // 白底
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, W, H);

  let y = PAD;
  // 标题块
  ctx.fillStyle = '#111827';
  ctx.font = FONT('bold', 26);
  ctx.textBaseline = 'alphabetic';
  ctx.fillText(`舞台流程单：${r.name}`, PAD, y + 30);
  ctx.fillStyle = '#6b7280';
  ctx.font = FONT('normal', 13);
  ctx.fillText(
    `开始：${fmtLocal(r.startAt, true)} ｜ 预计结束：${scheduleEndLabel(r.startAt, r.items)} ｜ 共 ${r.items.length} 个节目（${total} 分钟）`,
    PAD,
    y + 56,
  );
  y += TITLE_H;

  // 表头
  ctx.fillStyle = '#111827';
  ctx.fillRect(PAD, y, TABLE_W, HEADER_H);
  ctx.fillStyle = '#ffffff';
  ctx.font = FONT('normal', 14);
  ctx.textBaseline = 'middle';
  let x = PAD;
  for (let c = 0; c < cols.length; c++) {
    ctx.fillText(cols[c].label, x + CELL_PAD_X, y + HEADER_H / 2);
    x += widths[c];
  }
  y += HEADER_H;

  // 数据行（顶对齐多行文本）
  ctx.font = FONT('normal', 13);
  for (let ri = 0; ri < rows.length; ri++) {
    const row = rows[ri];
    if (ri % 2 === 1) {
      ctx.fillStyle = '#f9fafb';
      ctx.fillRect(PAD, y, TABLE_W, row.height);
    }
    ctx.fillStyle = '#111827';
    let cx = PAD;
    for (let c = 0; c < cols.length; c++) {
      const lines = row.cells[c];
      for (let li = 0; li < lines.length; li++) {
        ctx.fillText(lines[li], cx + CELL_PAD_X, y + CELL_PAD_Y + LINE_H * li + LINE_H / 2);
      }
      cx += widths[c];
    }
    ctx.strokeStyle = '#e5e7eb';
    ctx.beginPath();
    ctx.moveTo(PAD, y + row.height + 0.5);
    ctx.lineTo(W - PAD, y + row.height + 0.5);
    ctx.stroke();
    y += row.height;
  }

  canvas.toBlob((b) => {
    if (b) downloadBlob(b, `rundown-${safeName(r.name)}.png`);
  }, 'image/png');
}

export function downloadTextFile(content: string, filename: string, mime = 'text/plain;charset=utf-8') {
  downloadBlob(new Blob([content], { type: mime }), filename);
}

const RELEASE_VIEW_LABEL: Record<StageReleaseViewKind, string> = {
  console: '控台版',
  stagehand: '催场版',
  public_summary: '发群精简版',
};

function releaseRoleColumns(view: StageReleaseViewKind): RundownColumn[] {
  if (view === 'public_summary') {
    return [
      { key: 'order', label: '序', width: 52 },
      { key: 'time', label: '预计时刻', width: 148 },
      { key: 'name', label: '节目', width: 380 },
      { key: 'duration', label: '时长', width: 96 },
      { key: 'participants', label: '演员 CN', width: 260 },
    ];
  }
  if (view === 'stagehand') {
    return [
      { key: 'order', label: '序', width: 50 },
      { key: 'time', label: '预计时刻', width: 138 },
      { key: 'name', label: '节目', width: 250 },
      { key: 'participants', label: '演员 CN', width: 170 },
      { key: 'direction', label: '上下场/换台', width: 200 },
      { key: 'next', label: '下一组催场', width: 160 },
      { key: 'readiness', label: '正式件状态', width: 100 },
    ];
  }
  return [
    { key: 'order', label: '序', width: 48 },
    { key: 'time', label: '预计时刻', width: 132 },
    { key: 'name', label: '节目', width: 220 },
    { key: 'files', label: '锁定播放件', width: 250 },
    { key: 'cue', label: '起播 / 淡出 / 麦位', width: 220 },
    { key: 'cueNote', label: '控台备注', width: 190 },
  ];
}

function releaseRoleCell(data: StageReleaseViewResponse, idx: number, key: string): string {
  const it = data.items[idx];
  if (!it) return '';
  switch (key) {
    case 'order': return String(it.order);
    case 'time': return `${hhmm(new Date(it.plannedStartAt))}–${hhmm(new Date(it.plannedEndAt))}`;
    case 'name': return it.signupCode ? `[${it.signupCode}] ${it.name}` : it.name;
    case 'duration': return it.changeoverMin > 0 ? `${it.durationMin}分 (+${it.changeoverMin})` : `${it.durationMin}分钟`;
    case 'participants': return it.participantCns.join('、');
    case 'direction': return [it.entryDirection, it.changeoverNote].filter(Boolean).join('；') || '—';
    case 'next': return it.nextItemName || '（本场结束）';
    case 'readiness':
      return it.deliverableRequiredCount
        ? `${it.deliverableReadyCount ?? 0}/${it.deliverableRequiredCount}`
        : '—';
    case 'files': {
      const ds = (it.deliverables ?? []).map((d) => `${d.packFilename} (v${d.version})`);
      const as = (it.manualAttachments ?? []).map((a) => a.packFilename);
      return [...ds, ...as].join('\n') || '无';
    }
    case 'cue': {
      const sp = it.productionSpec;
      if (!sp) return '—';
      const parts: string[] = [];
      if (sp.cueStart) parts.push(`起播:${sp.cueStart}`);
      if (sp.fadeOut) parts.push(`收尾:${sp.fadeOut}`);
      if (sp.micCount !== null) parts.push(`麦:${sp.micCount}`);
      return parts.join('；') || '—';
    }
    case 'cueNote': return it.cueNote || '—';
    default: return '';
  }
}

export function exportReleaseRoleText(data: StageReleaseViewResponse) {
  const { release, view, items } = data;
  const exportedAt = fmtLocal(new Date().toISOString(), true);
  const label = RELEASE_VIEW_LABEL[view];
  const lines = [
    `${release.rundownName}｜${label}（第 ${release.releaseVersion} 版定稿 · 导出时间 ${exportedAt}）`,
    release.releaseNote ? `发布说明：${release.releaseNote}` : '',
    '',
  ].filter((x, i) => !(i === 1 && !x));

  for (const it of items) {
    const time = `${hhmm(new Date(it.plannedStartAt))}–${hhmm(new Date(it.plannedEndAt))}`;
    const code = it.signupCode ? `[${it.signupCode}] ` : '';
    if (view === 'public_summary') {
      lines.push(`#${it.order} ${time}  ${code}${it.name}（${it.durationMin}分钟）${it.participantCns.length ? `  CN：${it.participantCns.join('、')}` : ''}`);
    } else if (view === 'stagehand') {
      const ready = it.deliverableRequiredCount ? `正式件 ${it.deliverableReadyCount ?? 0}/${it.deliverableRequiredCount}` : '无必交件';
      lines.push(
        `#${it.order} ${time}  ${code}${it.name}  CN：${it.participantCns.join('、') || '—'}  上下场：${it.entryDirection || '—'}  换台：${it.changeoverNote || `${it.changeoverMin}分钟`}  下一组：${it.nextItemName || '结束'}  [${ready}]`,
      );
    } else {
      const files = [
        ...(it.deliverables ?? []).map((d) => `${d.packFilename} (v${d.version})`),
        ...(it.manualAttachments ?? []).map((a) => a.packFilename),
      ];
      const sp = it.productionSpec;
      const specParts = [
        sp?.cueStart ? `起播:${sp.cueStart}` : '',
        sp?.fadeOut ? `淡出:${sp.fadeOut}` : '',
        sp?.micCount !== null && sp?.micCount !== undefined ? `麦:${sp.micCount}` : '',
      ].filter(Boolean);
      lines.push(
        `#${it.order} ${time}  ${code}${it.name}  文件：${files.join('；') || '无'}${specParts.length ? `  ${specParts.join(' ')}` : ''}${it.cueNote ? `  控台：${it.cueNote}` : ''}`,
      );
    }
  }

  downloadTextFile(
    lines.join('\n'),
    `rundown-${safeName(release.rundownName)}-v${release.releaseVersion}-${label}.txt`,
  );
}

export function exportReleaseRoleImage(data: StageReleaseViewResponse) {
  const { release, view, items } = data;
  const cols = releaseRoleColumns(view);
  const label = RELEASE_VIEW_LABEL[view];
  const exportedAt = fmtLocal(new Date().toISOString(), true);

  const W = 1200;
  const SCALE = 2;
  const PAD = 32;
  const TITLE_H = 82;
  const HEADER_H = 40;
  const LINE_H = 17;
  const CELL_PAD_Y = 8;
  const CELL_PAD_X = 8;
  const TABLE_W = W - PAD * 2;
  const scaleW = TABLE_W / cols.reduce((s, c) => s + c.width, 0);
  const widths = cols.map((c) => Math.max(36, Math.round(c.width * scaleW)));
  widths[widths.length - 1] += TABLE_W - widths.reduce((s, w) => s + w, 0);

  const mCanvas = document.createElement('canvas');
  const mctx = mCanvas.getContext('2d');
  if (!mctx) return;
  mctx.font = FONT('normal', 12);
  const rows = items.map((_, i) => {
    const cells = cols.map((c, ci) => wrapText(mctx, releaseRoleCell(data, i, c.key), widths[ci] - CELL_PAD_X * 2));
    const maxLines = Math.max(...cells.map((l) => l.length));
    return { cells, height: maxLines * LINE_H + CELL_PAD_Y * 2 };
  });

  const H = PAD + TITLE_H + HEADER_H + rows.reduce((s, row) => s + row.height, 0) + PAD;
  const canvas = document.createElement('canvas');
  canvas.width = W * SCALE;
  canvas.height = H * SCALE;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.scale(SCALE, SCALE);
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, W, H);

  let y = PAD;
  ctx.fillStyle = '#111827';
  ctx.font = FONT('bold', 24);
  ctx.textBaseline = 'alphabetic';
  ctx.fillText(`${release.rundownName}｜${label}`, PAD, y + 28);
  ctx.fillStyle = '#4b5563';
  ctx.font = FONT('normal', 13);
  ctx.fillText(
    `第 ${release.releaseVersion} 版定稿 · 导出时间 ${exportedAt} · 共 ${items.length} 个节目`,
    PAD,
    y + 54,
  );
  y += TITLE_H;

  ctx.fillStyle = '#111827';
  ctx.fillRect(PAD, y, TABLE_W, HEADER_H);
  ctx.fillStyle = '#ffffff';
  ctx.font = FONT('normal', 13);
  ctx.textBaseline = 'middle';
  let x = PAD;
  for (let c = 0; c < cols.length; c++) {
    ctx.fillText(cols[c].label, x + CELL_PAD_X, y + HEADER_H / 2);
    x += widths[c];
  }
  y += HEADER_H;

  ctx.font = FONT('normal', 12);
  for (let ri = 0; ri < rows.length; ri++) {
    const row = rows[ri];
    if (ri % 2 === 1) {
      ctx.fillStyle = '#f9fafb';
      ctx.fillRect(PAD, y, TABLE_W, row.height);
    }
    ctx.fillStyle = '#111827';
    let cx = PAD;
    for (let c = 0; c < cols.length; c++) {
      const lines = row.cells[c];
      for (let li = 0; li < lines.length; li++) {
        ctx.fillText(lines[li], cx + CELL_PAD_X, y + CELL_PAD_Y + LINE_H * li + LINE_H / 2);
      }
      cx += widths[c];
    }
    ctx.strokeStyle = '#e5e7eb';
    ctx.beginPath();
    ctx.moveTo(PAD, y + row.height + 0.5);
    ctx.lineTo(W - PAD, y + row.height + 0.5);
    ctx.stroke();
    y += row.height;
  }

  canvas.toBlob((b) => {
    if (b) downloadBlob(b, `rundown-${safeName(release.rundownName)}-v${release.releaseVersion}-${label}.png`);
  }, 'image/png');
}

function csvCell(v: string | number | null | undefined): string {
  const s = v === null || v === undefined ? '' : String(v);
  const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  return `"${safe.replace(/"/g, '""')}"`;
}

export function exportMediaPackManifest(pack: StageReleaseMediaPackResponse, format: 'json' | 'csv' | 'txt') {
  const base = `mediapack-${safeName(pack.rundownName)}-v${pack.releaseVersion}`;
  if (format === 'json') {
    downloadTextFile(JSON.stringify(pack, null, 2), `${base}.json`, 'application/json;charset=utf-8');
    return;
  }
  if (format === 'csv') {
    const header = ['出场序', '编号', '节目名', '交付项', '文件版本', '播放包文件名', '同步动作', '原文件名', '大小(B)', 'sha256', '起播点', '淡出'];
    const rows = pack.files.map((f) => [
      f.order,
      f.signupCode,
      f.itemName,
      f.title,
      f.version !== null ? `v${f.version}` : '附件',
      f.packFilename,
      f.syncAction,
      f.previousPackFilename ?? '',
      f.size,
      f.sha256,
      f.cueStart,
      f.fadeOut,
    ]);
    const csv = '\uFEFF' + [header, ...rows].map((r) => r.map(csvCell).join(',')).join('\r\n');
    downloadTextFile(csv, `${base}.csv`, 'text/csv;charset=utf-8');
    return;
  }
  const lines = [
    `${pack.rundownName} 第 ${pack.releaseVersion} 版控台播放清单${pack.compareToVersion ? `（对比 v${pack.compareToVersion}）` : ''}`,
    `总计 ${pack.summary.totalFiles} 份｜需下载 ${pack.summary.downloadCount}｜仅重命名 ${pack.summary.renameOnlyCount}｜无变化 ${pack.summary.unchangedCount}`,
    '',
    ...pack.files.map((f) => {
      const act = f.syncAction === 'download' ? '[需下载]' : f.syncAction === 'rename_only' ? '[仅重命名]' : '[无变化]';
      return `${act} ${f.packFilename}  (${f.itemName}${f.version ? ` v${f.version}` : ''})${f.cueStart ? `  起播:${f.cueStart}` : ''}${f.fadeOut ? `  淡出:${f.fadeOut}` : ''}${f.sha256 ? `  sha256:${f.sha256.slice(0, 12)}` : ''}`;
    }),
  ];
  downloadTextFile(lines.join('\n'), `${base}.txt`);
}
