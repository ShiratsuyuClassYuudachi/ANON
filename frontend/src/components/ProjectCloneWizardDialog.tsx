import { useRef, useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import { AlertTriangle, Check, Copy, Loader2, ShieldAlert } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '@/api/client';
import { FormOverlay } from '@/components/FormOverlay';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { fmtLocal } from '@/lib/datetime';
import type { CloneModuleKey, ClonePreviewResult, ProjectSummary } from '@/types';

const MODULE_OPTIONS: { key: CloneModuleKey; label: string; desc: string }[] = [
  { key: 'stages', label: '筹备阶段列表', desc: '复制阶段名称与顺序，完成状态归零' },
  { key: 'todos', label: '待办排期结构', desc: '按开展/结束日历偏移换算新日期，清空负责人与进度' },
  { key: 'work', label: '现场岗位结构', desc: '复制岗位名称/地点/所需人数，不复制排班人员' },
  { key: 'stage_signups', label: '舞台报名结构', desc: '复制批次配置与字段，强制关闭对外报名且清空旧报名行' },
  { key: 'materials', label: '物料分类树', desc: '复制两级分类目录，不复制具体文件与历史版本' },
  { key: 'physical', label: '实物分类与计划清单', desc: '保留计划数量，在库/使用/损耗全归 0、状态置计划中' },
];

interface Props {
  open: boolean;
  projects: ProjectSummary[];
  onClose: () => void;
  onCreated: () => Promise<void>;
}

export default function ProjectCloneWizardDialog({ open, projects, onClose, onCreated }: Props) {
  const nav = useNavigate();
  const [sourceId, setSourceId] = useState(projects[0]?.id ?? '');
  const [name, setName] = useState('');
  const [startDate, setStartDate] = useState('');
  const [endDate, setEndDate] = useState('');
  const [timezone, setTimezone] = useState('Asia/Shanghai');
  const [modules, setModules] = useState<CloneModuleKey[]>(['stages', 'todos', 'work', 'stage_signups', 'materials', 'physical']);
  const [preview, setPreview] = useState<ClonePreviewResult | null>(null);
  const [busy, setBusy] = useState(false);
  const opIdRef = useRef(`clone-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);

  const toggleMod = (key: CloneModuleKey) => {
    setModules((prev) => (prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key]));
  };

  const resetAndClose = () => {
    setPreview(null);
    opIdRef.current = `clone-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    onClose();
  };

  const handlePreview = async (e: FormEvent) => {
    e.preventDefault();
    if (!sourceId || !name.trim() || busy) return;
    setBusy(true);
    try {
      const res = await api<{ preview: ClonePreviewResult }>(`/api/projects/${sourceId}/clone/preview`, {
        method: 'POST',
        body: {
          name: name.trim(),
          targetStartDate: startDate ? new Date(`${startDate}T00:00:00`).toISOString() : null,
          targetEndDate: endDate ? new Date(`${endDate}T00:00:00`).toISOString() : null,
          timezone,
          modules,
        },
      });
      setPreview(res.preview);
    } catch (error) {
      toast.error((error as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const handleApply = async () => {
    if (!sourceId || !name.trim() || busy) return;
    setBusy(true);
    try {
      const res = await api<{ deduplicated: boolean; project: { id: string; name: string } }>(
        `/api/projects/${sourceId}/clone/apply`,
        {
          method: 'POST',
          body: {
            clientOpId: opIdRef.current,
            name: name.trim(),
            targetStartDate: startDate ? new Date(`${startDate}T00:00:00`).toISOString() : null,
            targetEndDate: endDate ? new Date(`${endDate}T00:00:00`).toISOString() : null,
            timezone,
            modules,
          },
        },
      );
      toast.success(`已创建新活动「${res.project.name}」`);
      await onCreated();
      resetAndClose();
      nav(`/p/${res.project.id}`);
    } catch (error) {
      toast.error((error as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <FormOverlay
      open={open}
      onOpenChange={(next) => { if (!next && !busy) resetAndClose(); }}
      title={preview ? '复制结构预览确认（只读）' : '从往届活动复制结构'}
      description={preview ? '以下内容尚未写入数据库，确认无误后再创建新活动。' : '仅复制选中的筹备结构与相对排期，绝不带入旧成员、财务、文件、群绑定或私密记录。'}
      size="wide"
    >
      {!preview ? (
        <form onSubmit={handlePreview} className="space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor="clone-source">选择来源活动</Label>
            <select
              id="clone-source"
              className="min-h-11 w-full rounded-md border bg-background px-2.5 text-sm"
              value={sourceId}
              onChange={(e) => {
                setSourceId(e.target.value);
                const src = projects.find((p) => p.id === e.target.value);
                if (src && !name) setName(`${src.name}（下一届）`);
              }}
              required
            >
              <option value="">请选择往届活动</option>
              {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="clone-name">新活动名称</Label>
            <Input
              id="clone-name"
              className="min-h-11"
              placeholder="例如：2027 春季同人展"
              value={name}
              onChange={(e) => setName(e.target.value)}
              required
            />
          </div>

          <div className="grid gap-3 sm:grid-cols-3">
            <div className="space-y-1.5">
              <Label htmlFor="clone-start">新开展日期</Label>
              <Input id="clone-start" type="date" className="min-h-11" value={startDate} onChange={(e) => setStartDate(e.target.value)} />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="clone-end">新结束日期</Label>
              <Input id="clone-end" type="date" className="min-h-11" min={startDate || undefined} value={endDate} onChange={(e) => setEndDate(e.target.value)} />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="clone-tz">活动时区</Label>
              <Input id="clone-tz" className="min-h-11" value={timezone} onChange={(e) => setTimezone(e.target.value)} />
            </div>
          </div>

          <div className="space-y-2">
            <Label>选择要复制的结构模块</Label>
            <div className="grid gap-2 sm:grid-cols-2">
              {MODULE_OPTIONS.map((opt) => {
                const checked = modules.includes(opt.key);
                return (
                  <label
                    key={opt.key}
                    className={`flex cursor-pointer items-start gap-2 rounded-lg border p-2.5 text-sm ${checked ? 'border-primary bg-primary/5' : 'bg-card'}`}
                  >
                    <input
                      type="checkbox"
                      className="mt-1 size-4"
                      checked={checked}
                      onChange={() => toggleMod(opt.key)}
                    />
                    <span className="min-w-0">
                      <span className="block font-medium">{opt.label}</span>
                      <span className="block text-xs text-muted-foreground">{opt.desc}</span>
                    </span>
                  </label>
                );
              })}
            </div>
          </div>

          <div className="flex flex-wrap justify-end gap-2">
            <Button type="button" variant="outline" className="min-h-11" disabled={busy} onClick={resetAndClose}>取消</Button>
            <Button type="submit" className="min-h-11" disabled={busy || !sourceId || !name.trim()}>
              {busy ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : <Copy className="size-4" aria-hidden="true" />}
              {busy ? '生成预览中…' : '下一步：只读预览'}
            </Button>
          </div>
        </form>
      ) : (
        <div className="space-y-4 text-sm">
          <div className="rounded-lg border bg-muted/30 p-3">
            <p className="font-medium">{preview.sourceProjectName} → {preview.targetName}</p>
            <p className="mt-1 text-xs text-muted-foreground">
              时区：{preview.timezone}
              {preview.targetStartDate && ` · 新开展日：${preview.targetStartDate.slice(0, 10)}`}
            </p>
            <div className="mt-2 flex flex-wrap gap-1.5">
              {MODULE_OPTIONS.filter((m) => preview.selectedModules.includes(m.key)).map((m) => (
                <Badge key={m.key} variant="secondary">{m.label}：{preview.counts[m.key]} 项</Badge>
              ))}
            </div>
          </div>

          {preview.pastDateWarningCount > 0 && (
            <div role="status" className="flex items-start gap-2 rounded-md bg-warning-soft p-2.5 text-xs text-warning-soft-foreground">
              <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
              <span>有 {preview.pastDateWarningCount} 条待办换算后的新日期早于今天（已标橙），创建后请核对调整。</span>
            </div>
          )}

          {preview.todoDatePreviews.length > 0 && (
            <div className="max-h-48 space-y-1 overflow-auto rounded-md border p-2.5 text-xs">
              <p className="font-medium text-foreground">待办新日期换算预览（共 {preview.todoDatePreviews.length} 条，负责人均留空待分派）</p>
              <ul className="divide-y">
                {preview.todoDatePreviews.map((t, idx) => (
                  <li key={idx} className="flex flex-wrap items-center justify-between gap-2 py-1.5">
                    <span className="min-w-0 font-medium">{t.title}</span>
                    <span className={t.isPastWarning ? 'font-medium text-warning-soft-foreground' : 'text-muted-foreground'}>
                      {t.targetDueAt ? fmtLocal(t.targetDueAt) : '无日期（留空）'}
                      {t.offsetDays !== null && `（偏移 ${t.offsetDays >= 0 ? '+' : ''}${t.offsetDays} 天）`}
                      {t.isPastWarning && ' · 已过期'}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}

          <div className="space-y-1.5 rounded-md border border-dashed p-3 text-xs">
            <p className="flex items-center gap-1.5 font-medium text-foreground">
              <ShieldAlert className="size-4 text-primary" aria-hidden="true" /> 以下私密与历史业务数据绝不会被复制：
            </p>
            <ul className="list-disc space-y-0.5 pl-4 text-muted-foreground">
              {preview.excludedItems.map((item, i) => <li key={i}>{item}</li>)}
            </ul>
          </div>

          <div className="flex flex-wrap justify-end gap-2">
            <Button type="button" variant="outline" className="min-h-11" disabled={busy} onClick={() => setPreview(null)}>返回调整</Button>
            <Button type="button" className="min-h-11" disabled={busy} onClick={() => void handleApply()}>
              {busy ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : <Check className="size-4" aria-hidden="true" />}
              {busy ? '创建中…' : '确认创建新活动'}
            </Button>
          </div>
        </div>
      )}
    </FormOverlay>
  );
}
