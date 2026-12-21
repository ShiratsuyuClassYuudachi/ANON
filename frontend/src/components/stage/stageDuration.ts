/** 解析用户输入的预计时长；遇到 mm:ss 或小数分钟时标记 needsConfirm，绝不静默四舍五入 */
export interface ParsedDurationResult {
  valid: boolean;
  minutes: number | null;
  needsConfirm: boolean;
  rawDisplay: string;
  error?: string;
}

export function parseStageDurationInput(raw: string): ParsedDurationResult {
  const s = raw.trim();
  if (!s) return { valid: false, minutes: null, needsConfirm: false, rawDisplay: s, error: '请填写预计时长' };

  const mmss = /^(\d{1,3}):([0-5]?\d)$/.exec(s);
  if (mmss) {
    const mins = Number(mmss[1]);
    const secs = Number(mmss[2]);
    if (mins === 0 && secs === 0) {
      return { valid: false, minutes: null, needsConfirm: false, rawDisplay: s, error: '时长须大于 0' };
    }
    const ceilMin = secs > 0 ? mins + 1 : mins;
    if (ceilMin < 1 || ceilMin > 1440) {
      return { valid: false, minutes: null, needsConfirm: false, rawDisplay: s, error: '时长须在 1–1440 分钟内' };
    }
    return {
      valid: true,
      minutes: ceilMin,
      needsConfirm: secs > 0,
      rawDisplay: s,
    };
  }

  const num = Number(s);
  if (!Number.isFinite(num) || num <= 0) {
    return {
      valid: false,
      minutes: null,
      needsConfirm: false,
      rawDisplay: s,
      error: '请输入分钟数（如 5）或分:秒格式（如 4:30）',
    };
  }
  const ceilMin = Math.ceil(num);
  if (ceilMin < 1 || ceilMin > 1440) {
    return { valid: false, minutes: null, needsConfirm: false, rawDisplay: s, error: '时长须在 1–1440 分钟内' };
  }
  return {
    valid: true,
    minutes: ceilMin,
    needsConfirm: !Number.isInteger(num),
    rawDisplay: s,
  };
}

export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}
