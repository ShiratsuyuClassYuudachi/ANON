import { useEffect, useMemo, useState } from 'react';
import { Download, FileSpreadsheet, Sparkles } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '../../../api/client';
import type {
  StageSignup,
  StageSignupImportApplyResponse,
  StageSignupImportColumnKey,
  StageSignupImportPreviewResponse,
  StageSignupImportRow,
} from '../../../types';
import { FormOverlay } from '@/components/FormOverlay';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  base: string;
  initialText?: string;
  onApplied: (signup: StageSignup) => void;
}

const COLUMN_OPTIONS: { value: StageSignupImportColumnKey; label: string }[] = [
  { value: 'ignore', label: '忽略此列' },
  { value: 'code', label: '编号（按编号更新）' },
  { value: 'name', label: '节目名' },
  { value: 'programType', label: '类型' },
  { value: 'durationMin', label: '时长（整分钟）' },
  { value: 'participants', label: '演员 / CN' },
  { value: 'primaryContactName', label: '主要对接人' },
  { value: 'primaryContact', label: '联系方式' },
  { value: 'auditionUrl', label: '审核视频链接' },
  { value: 'unavailableSlots', label: '不可上场时段' },
  { value: 'minChangeoverMin', label: '最短换装间隔' },
  { value: 'propsNote', label: '道具说明' },
  { value: 'venueNote', label: '场地需求' },
  { value: 'note', label: '备注' },
];

const FIELD_LABEL: Record<string, string> = Object.fromEntries(
  COLUMN_OPTIONS.map((o) => [o.value, o.label]),
);

const SYNONYMS: Array<[StageSignupImportColumnKey, RegExp]> = [
  ['code', /^(编号|序号|节目编号|code|id)$/i],
  ['name', /^(节目名|节目名称|曲目|名称|program|title|name)$/i],
  ['programType', /^(类型|节目类型|类别|type|category)$/i],
  ['durationMin', /^(时长|分钟|预计时长|duration|minutes?|min)$/i],
  ['participants', /^(演员|参与者|cn|表演者|出演|participants?)$/i],
  ['primaryContactName', /^(对接人|主要对接人|联系人|负责人|contact\s*name)$/i],
  ['primaryContact', /^(联系方式|手机|电话|qq|微信|wechat|phone|contact)$/i],
  ['auditionUrl', /^(审核视频|试演视频|视频链接|试演链接|audition|video|url|link)$/i],
  ['unavailableSlots', /^(不可上场时段|不可用时段|避开时段|unavailable)$/i],
  ['minChangeoverMin', /^(换装间隔|最短换装|换台|changeover)$/i],
  ['propsNote', /^(道具|道具说明|props)$/i],
  ['venueNote', /^(场地|场地需求|设备|麦克风|venue)$/i],
  ['note', /^(备注|说明|notes?|remark)$/i],
];

const SAMPLE_TSV = [
  '编号\t节目名\t类型\t时长\t演员\t对接人\t联系方式\t审核视频\t备注',
  '\t星尘序曲\t舞蹈\t5\t小雪、阿柠\t小雪\tQQ 7100001\thttps://example.com/v1\t需要追光',
  '\t夜莺之歌\t演唱\t4\t清月\t清月\tQQ 7100002\thttps://example.com/v2\t手持麦',
  '\t绯红回响\t乐队\t12\t红叶乐队\t阿泽\tQQ 7100003\thttps://example.com/v3\t提前试音',
  '\t雨夜独白\t朗诵\t6\t墨羽\t墨羽\tQQ 7100004\t\t待补试演视频',
  '\t云端漫步\t走秀\t10\t风组\t阿风\tQQ 7100005\thttps://example.com/v5\t道具剑',
  '\t夏末电台\t语言\t8\t广播社\t阿听\tQQ 7100006\thttps://example.com/v6\t两张凳子',
  '\t银月舞团\t舞蹈\t7\t银月\t小银\tQQ 7100007\thttps://example.com/v7\t无特殊要求',
  '\t光年之外\t演唱\t5\t星海\t星海\tQQ 7100008\thttps://example.com/v8\t自带耳返',
  'S1\t宅歌连唱\t演唱\t22\t千羽\t千羽\t\t\t按编号更新时长（空联系方式保留原值）',
  'S2\tCOS 走秀（社团专场）\t走秀\t28\t\t苏苏\t\t\t按编号更新时长',
  '\t随机宅舞\t舞蹈\t30\t新团\t小新\tQQ 7100099\thttps://example.com/v9\t同名疑似重复',
  '\t异常时长节目\t演唱\t4:30\t阿异\t阿异\tQQ 7100100\t\t测试禁止静默取整',
].join('\n');

/** 健壮解析 TSV/CSV（支持双引号包裹、引号内换行与转义） */
function parseDelimitedText(text: string): string[][] {
  const normalized = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const firstLine = normalized.split('\n').find((l) => l.trim().length > 0) ?? '';
  const delimiter = firstLine.includes('\t') ? '\t' : ',';
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQuotes = false;
  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i];
    if (inQuotes) {
      if (ch === '"' && normalized[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cell += ch;
      }
    } else if (ch === '"' && cell.length === 0) {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(cell);
      cell = '';
    } else if (ch === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else {
      cell += ch;
    }
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows.filter((r) => r.some((c) => c.trim().length > 0));
}

function guessColumnMap(headerRow: string[]): Record<string, StageSignupImportColumnKey> {
  const map: Record<string, StageSignupImportColumnKey> = {};
  const used = new Set<string>();
  headerRow.forEach((raw, idx) => {
    const h = raw.trim();
    const matched = SYNONYMS.find(([key, re]) => re.test(h) && !used.has(key));
    if (matched) {
      map[String(idx)] = matched[0];
      used.add(matched[0]);
    } else {
      map[String(idx)] = 'ignore';
    }
  });
  return map;
}

function escapeCsvCell(v: string) {
  if (/[",\n\r]/.test(v)) return `"${v.replace(/"/g, '""')}"`;
  return v;
}

function newOpId() {
  return typeof crypto !== 'undefined' && crypto.randomUUID
    ? crypto.randomUUID()
    : `op-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

interface RowDecision {
  action: 'create' | 'update' | 'skip';
  targetItemId?: string;
  clearEmptyFields: string[];
}

export default function SignupTableImportDialog({ open, onOpenChange, base, initialText, onApplied }: Props) {
  const [rawText, setRawText] = useState('');
  const [hasHeader, setHasHeader] = useState(true);
  const [columnMap, setColumnMap] = useState<Record<string, StageSignupImportColumnKey>>({});
  const [preview, setPreview] = useState<StageSignupImportPreviewResponse | null>(null);
  const [decisions, setDecisions] = useState<Record<number, RowDecision>>({});
  const [clientOpId, setClientOpId] = useState<string>('');
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [applying, setApplying] = useState(false);

  const parsedRows = useMemo(() => parseDelimitedText(rawText), [rawText]);
  const maxCols = useMemo(() => parsedRows.reduce((m, r) => Math.max(m, r.length), 0), [parsedRows]);

  useEffect(() => {
    if (!open) return;
    if (initialText) {
      setRawText(initialText);
      setPreview(null);
    }
  }, [open, initialText]);

  useEffect(() => {
    if (parsedRows.length === 0) {
      setColumnMap({});
      return;
    }
    setColumnMap(hasHeader ? guessColumnMap(parsedRows[0]) : Object.fromEntries(Array.from({ length: maxCols }, (_, i) => [String(i), 'ignore'])));
  }, [rawText, hasHeader, maxCols]); // eslint-disable-line react-hooks/exhaustive-deps

  const resetPreview = () => {
    setPreview(null);
    setDecisions({});
    setClientOpId('');
  };

  const runPreview = async () => {
    if (parsedRows.length === 0) {
      toast.error('请先粘贴表格数据');
      return;
    }
    setLoadingPreview(true);
    try {
      const res = await api<StageSignupImportPreviewResponse>(`${base}/import-table/preview`, {
        body: { rows: parsedRows, columnMap, hasHeader },
      });
      setPreview(res);
      const nextDec: Record<number, RowDecision> = {};
      for (const r of res.rows) {
        if (r.classification === 'create') nextDec[r.rowNo] = { action: 'create', clearEmptyFields: [] };
        else if (r.classification === 'update') {
          nextDec[r.rowNo] = { action: 'update', targetItemId: r.matchedItemId ?? undefined, clearEmptyFields: [] };
        } else {
          // 疑似重复与格式错误默认跳过，由人工决定
          nextDec[r.rowNo] = { action: 'skip', clearEmptyFields: [] };
        }
      }
      setDecisions(nextDec);
      setClientOpId(newOpId());
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setLoadingPreview(false);
    }
  };

  const updateDecision = (rowNo: number, patch: Partial<RowDecision>) => {
    setDecisions((prev) => ({
      ...prev,
      [rowNo]: { ...(prev[rowNo] ?? { action: 'skip', clearEmptyFields: [] }), ...patch },
    }));
    // 决策变动时生成新幂等号；失败重试保持同一 clientOpId
    setClientOpId(newOpId());
  };

  const toggleClearField = (rowNo: number, field: string, checked: boolean) => {
    const cur = decisions[rowNo]?.clearEmptyFields ?? [];
    const next = checked ? [...new Set([...cur, field])] : cur.filter((f) => f !== field);
    updateDecision(rowNo, { clearEmptyFields: next });
  };

  const downloadErrorRows = () => {
    if (!preview) return;
    const invalidRows = preview.rows.filter((r) => r.classification === 'invalid');
    if (invalidRows.length === 0) return;
    const header = hasHeader && parsedRows[0] ? [...parsedRows[0], '错误说明'] : ['原始列', '错误说明'];
    const lines = [
      header.map(escapeCsvCell).join(','),
      ...invalidRows.map((r) => [...r.raw, r.errors.map((e) => e.message).join('；')].map(escapeCsvCell).join(',')),
    ];
    const blob = new Blob(['\uFEFF' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = '报名导入错误行.csv';
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const applyImport = async () => {
    if (!preview || applying) return;
    const selections = preview.rows.map((r) => {
      const dec = decisions[r.rowNo] ?? { action: 'skip', clearEmptyFields: [] };
      return {
        rowNo: r.rowNo,
        action: dec.action,
        targetItemId: dec.action === 'update' ? (dec.targetItemId || r.matchedItemId || undefined) : undefined,
        clearEmptyFields: dec.clearEmptyFields,
      };
    });
    const activeCount = selections.filter((s) => s.action !== 'skip').length;
    if (activeCount === 0) {
      toast.error('请至少保留一行新增或更新');
      return;
    }
    const opId = clientOpId || newOpId();
    if (!clientOpId) setClientOpId(opId);
    setApplying(true);
    try {
      const res = await api<StageSignupImportApplyResponse>(`${base}/import-table/apply`, {
        body: { previewId: preview.previewId, clientOpId: opId, selections },
      });
      toast.success(`导入完成：新增 ${res.createdCount} 条、更新 ${res.updatedCount} 条、跳过 ${res.skippedCount} 条`);
      onApplied(res.signup);
      onOpenChange(false);
      resetPreview();
      setRawText('');
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setApplying(false);
    }
  };

  const sortedPreviewRows = useMemo(() => {
    if (!preview) return [];
    const rank: Record<StageSignupImportRow['classification'], number> = {
      invalid: 0,
      duplicate_suspect: 1,
      update: 2,
      create: 3,
    };
    return [...preview.rows].sort((a, b) => rank[a.classification] - rank[b.classification] || a.rowNo - b.rowNo);
  }, [preview]);

  const selectedCounts = useMemo(() => {
    if (!preview) return { create: 0, update: 0 };
    let create = 0;
    let update = 0;
    for (const r of preview.rows) {
      const a = decisions[r.rowNo]?.action;
      if (a === 'create') create++;
      else if (a === 'update') update++;
    }
    return { create, update };
  }, [preview, decisions]);

  const renderBadge = (r: StageSignupImportRow) => {
    if (r.classification === 'create') return <Badge variant="default" className="whitespace-nowrap">新增</Badge>;
    if (r.classification === 'update') return <Badge variant="secondary" className="whitespace-nowrap">更新 {r.matchedCode}</Badge>;
    if (r.classification === 'duplicate_suspect') return <Badge variant="warning-soft" className="whitespace-nowrap">疑似重复</Badge>;
    return <Badge variant="destructive" className="whitespace-nowrap">错误</Badge>;
  };

  return (
    <FormOverlay
      open={open}
      onOpenChange={onOpenChange}
      size="wide"
      title="表格粘贴导入与列映射"
      description="从 Excel / WPS / 腾讯文档复制粘贴多行内容，预览分类后再入库。空单元格默认保留原值，且不会覆盖已有票数与录用结论。"
    >
      <div className="space-y-3">
        {!preview ? (
          <>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Label htmlFor="import-tsv" className="flex items-center gap-1.5">
                <FileSpreadsheet className="size-4" /> 粘贴表格内容（TSV 或 CSV）
              </Label>
              <div className="flex items-center gap-3">
                <Label htmlFor="import-has-header" className="flex cursor-pointer items-center gap-1.5 text-xs font-normal">
                  <Checkbox
                    id="import-has-header"
                    checked={hasHeader}
                    onCheckedChange={(v) => setHasHeader(v === true)}
                  />
                  首行是表头
                </Label>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    setRawText(SAMPLE_TSV);
                    setHasHeader(true);
                    resetPreview();
                  }}
                >
                  <Sparkles className="size-3.5" /> 填充 12 行示例样表
                </Button>
              </div>
            </div>
            <Textarea
              id="import-tsv"
              rows={5}
              placeholder="在此 Ctrl/Cmd+V 粘贴表格…"
              className="font-mono text-xs"
              value={rawText}
              onChange={(e) => {
                setRawText(e.target.value);
                resetPreview();
              }}
            />

            {maxCols > 0 && (
              <div className="space-y-1.5">
                <p className="text-xs font-medium text-muted-foreground">
                  列映射（已识别 {parsedRows.length} 行 / {maxCols} 列）
                </p>
                <div className="grid gap-1.5 sm:grid-cols-2 lg:grid-cols-3">
                  {Array.from({ length: maxCols }, (_, colIdx) => {
                    const sampleHeader = hasHeader ? (parsedRows[0]?.[colIdx] ?? `第 ${colIdx + 1} 列`) : `第 ${colIdx + 1} 列`;
                    const sampleValue = (hasHeader ? parsedRows[1]?.[colIdx] : parsedRows[0]?.[colIdx]) ?? '';
                    return (
                      <div key={colIdx} className="space-y-1 rounded-md border px-2 py-1.5">
                        <div className="flex items-center justify-between gap-2 text-xs">
                          <span className="truncate font-medium">{sampleHeader}</span>
                          <span className="truncate text-muted-foreground">{sampleValue}</span>
                        </div>
                        <Select
                          value={columnMap[String(colIdx)] ?? 'ignore'}
                          onValueChange={(v) =>
                            setColumnMap((prev) => ({ ...prev, [String(colIdx)]: v as StageSignupImportColumnKey }))
                          }
                        >
                          <SelectTrigger className="h-7 text-xs">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            {COLUMN_OPTIONS.map((opt) => (
                              <SelectItem key={opt.value} value={opt.value}>
                                {opt.label}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            <div className="sticky -bottom-6 -mx-6 flex justify-end gap-2 border-t bg-card/95 px-6 py-3 backdrop-blur-sm">
              <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
                取消
              </Button>
              <Button type="button" disabled={parsedRows.length === 0 || loadingPreview} onClick={() => void runPreview()}>
                {loadingPreview ? '分析中…' : '生成导入预览'}
              </Button>
            </div>
          </>
        ) : (
          <>
            <div className="flex flex-wrap items-center gap-2 rounded-md border bg-muted/30 px-3 py-2 text-sm">
              <span>共 {preview.summary.total} 行（问题行已置顶）：</span>
              {preview.summary.invalid > 0 && <Badge variant="destructive" className="whitespace-nowrap">错误 {preview.summary.invalid}</Badge>}
              {preview.summary.duplicateSuspect > 0 && <Badge variant="warning-soft" className="whitespace-nowrap">疑似重复 {preview.summary.duplicateSuspect}</Badge>}
              <Badge variant="secondary" className="whitespace-nowrap">更新 {preview.summary.update}</Badge>
              <Badge variant="default" className="whitespace-nowrap">新增 {preview.summary.create}</Badge>
              {preview.summary.invalid > 0 && (
                <Button type="button" variant="outline" size="sm" className="ml-auto" onClick={downloadErrorRows}>
                  <Download className="size-3.5" /> 导出错误行 CSV
                </Button>
              )}
            </div>

            <div className="max-h-[22rem] overflow-auto rounded-md border">
              <table className="w-full min-w-[680px] border-separate border-spacing-0 text-xs">
                <thead className="sticky top-0 z-10 bg-background">
                  <tr>
                    <th className="w-10 border-b px-2 py-2 text-left font-medium text-muted-foreground">行</th>
                    <th className="w-24 min-w-[88px] border-b px-2 py-2 text-left font-medium text-muted-foreground whitespace-nowrap">分类</th>
                    <th className="border-b px-2 py-2 text-left font-medium text-muted-foreground">节目、对接人与视频</th>
                    <th className="w-44 border-b px-2 py-2 text-left font-medium text-muted-foreground">处理方式</th>
                  </tr>
                </thead>
                <tbody>
                  {sortedPreviewRows.map((r) => {
                    const dec = decisions[r.rowNo] ?? { action: 'skip', clearEmptyFields: [] };
                    const contactSummary = [r.primaryContact.name, r.primaryContact.contact].filter(Boolean).join(' · ');
                    return (
                      <tr key={r.rowNo} className="align-top">
                        <td className="border-b px-2 py-2 tabular-nums text-muted-foreground">{r.rowNo}</td>
                        <td className="min-w-[88px] border-b px-2 py-2 whitespace-nowrap">{renderBadge(r)}</td>
                        <td className="border-b px-2 py-2 space-y-1">
                          <p className="font-medium">
                            {r.code ? `[${r.code}] ` : ''}
                            {r.name || '(未填节目名)'}
                            {r.durationMin !== null ? ` · ${r.durationMin} 分` : ''}
                            {r.programType ? ` · ${r.programType}` : ''}
                          </p>
                          <p className="text-muted-foreground">
                            {contactSummary || '未填对接人'}
                            {' · '}
                            {r.auditionUrl ? '已填试演链接' : '无试演链接'}
                          </p>
                          {r.errors.length > 0 && (
                            <p className="text-destructive">{r.errors.map((e) => e.message).join('；')}</p>
                          )}
                          {r.candidates.length > 0 && (
                            <p className="text-amber-700 dark:text-amber-400">
                              候选：{r.candidates.map((c) => `${c.code ? `[${c.code}] ` : ''}${c.name}（${c.reason}）`).join('；')}
                            </p>
                          )}
                          {dec.action === 'update' && r.emptyFields.length > 0 && (
                            <div className="flex flex-wrap items-center gap-2 pt-0.5 text-muted-foreground">
                              <span>空列保留原值，勾选以清空：</span>
                              {r.emptyFields.map((f) => (
                                <Label key={f} className="flex cursor-pointer items-center gap-1 font-normal">
                                  <Checkbox
                                    checked={dec.clearEmptyFields.includes(f)}
                                    onCheckedChange={(v) => toggleClearField(r.rowNo, f, v === true)}
                                  />
                                  {FIELD_LABEL[f] ?? f}
                                </Label>
                              ))}
                            </div>
                          )}
                        </td>
                        <td className="border-b px-2 py-2 whitespace-nowrap">
                          {r.classification === 'invalid' ? (
                            <span className="text-muted-foreground">已跳过</span>
                          ) : (
                            <Select
                              value={dec.action === 'update' && dec.targetItemId ? `update:${dec.targetItemId}` : dec.action}
                              onValueChange={(val) => {
                                if (val.startsWith('update:')) {
                                  updateDecision(r.rowNo, { action: 'update', targetItemId: val.slice(7) });
                                } else {
                                  updateDecision(r.rowNo, { action: val as 'create' | 'skip', targetItemId: undefined });
                                }
                              }}
                            >
                              <SelectTrigger className="h-7 w-40 text-xs">
                                <SelectValue />
                              </SelectTrigger>
                              <SelectContent>
                                {r.classification !== 'update' && (
                                  <SelectItem value="create">作为新节目导入</SelectItem>
                                )}
                                {r.matchedItemId && (
                                  <SelectItem value={`update:${r.matchedItemId}`}>更新 {r.matchedCode}</SelectItem>
                                )}
                                {r.candidates
                                  .filter((c) => c.itemId)
                                  .map((c) => (
                                    <SelectItem key={c.itemId} value={`update:${c.itemId}`}>
                                      更新 {c.code || ''} {c.name}
                                    </SelectItem>
                                  ))}
                                <SelectItem value="skip">暂不导入（跳过）</SelectItem>
                              </SelectContent>
                            </Select>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            <div className="sticky -bottom-6 -mx-6 flex flex-wrap items-center justify-between gap-2 border-t bg-card/95 px-6 py-3 backdrop-blur-sm">
              <Button type="button" variant="outline" onClick={resetPreview} disabled={applying}>
                返回修改映射
              </Button>
              <div className="flex gap-2">
                <Button type="button" variant="outline" onClick={() => onOpenChange(false)} disabled={applying}>
                  关闭
                </Button>
                <Button type="button" disabled={applying || (selectedCounts.create + selectedCounts.update === 0)} onClick={() => void applyImport()}>
                  {applying
                    ? '导入中…'
                    : `确认导入（新增 ${selectedCounts.create} · 更新 ${selectedCounts.update}）`}
                </Button>
              </div>
            </div>
          </>
        )}
      </div>
    </FormOverlay>
  );
}
