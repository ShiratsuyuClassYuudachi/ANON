import { useEffect, useState } from 'react';
import { Link2 } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '../../../api/client';
import type { StageClaimCandidatesResponse, StageRundown } from '../../../types';
import { FormOverlay } from '@/components/FormOverlay';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  base: string;
  rundownId: string;
  onLinked: (rundown: StageRundown) => void;
}

export default function StageClaimLinksDialog({ open, onOpenChange, base, rundownId, onLinked }: Props) {
  const [data, setData] = useState<StageClaimCandidatesResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  // rundownItemId -> `${signupId}:${signupItemId}` | ''
  const [picked, setPicked] = useState<Record<string, string>>({});

  useEffect(() => {
    if (!open) return;
    setLoading(true);
    api<StageClaimCandidatesResponse>(`${base}/${rundownId}/claim-candidates`)
      .then((res) => {
        setData(res);
        const defaults: Record<string, string> = {};
        for (const it of res.items) {
          if (it.candidates[0] && it.candidates[0].score >= 0.75) {
            defaults[it.rundownItemId] = `${it.candidates[0].signupId}:${it.candidates[0].signupItemId}`;
          } else {
            defaults[it.rundownItemId] = '';
          }
        }
        setPicked(defaults);
      })
      .catch((err) => toast.error((err as Error).message || '加载候选失败'))
      .finally(() => setLoading(false));
  }, [open, base, rundownId]);

  const submit = async () => {
    if (!data || saving) return;
    const links = Object.entries(picked)
      .filter(([, v]) => Boolean(v))
      .map(([rundownItemId, key]) => {
        const [signupId, signupItemId] = key.split(':');
        return { rundownItemId, signupId, signupItemId };
      });
    if (links.length === 0) {
      toast.error('请至少选择一条要认领关联的节目');
      return;
    }
    setSaving(true);
    try {
      const res = await api<{ linkedCount: number; rundown: StageRundown }>(`${base}/${rundownId}/claim-links`, {
        body: { links, expectedRundownRev: data.rundownRev },
      });
      toast.success(`已认领关联 ${res.linkedCount} 个节目`);
      onLinked(res.rundown);
      onOpenChange(false);
    } catch (err) {
      toast.error((err as Error).message || '认领关联失败');
    } finally {
      setSaving(false);
    }
  };

  return (
    <FormOverlay
      open={open}
      onOpenChange={onOpenChange}
      title="认领报名关联"
      description="仅面向尚未绑定来源编号的老流程单节目。确认后将补写来源锚点，此后可参与三向差异同步；开场、串场等手工环节留空即可。"
      size="wide"
    >
      {loading ? (
        <div className="py-8 text-center text-xs text-muted-foreground">正在匹配相似报名节目…</div>
      ) : !data || data.items.length === 0 ? (
        <div className="py-8 text-center text-sm text-muted-foreground">所有节目已关联报名来源。</div>
      ) : (
        <div className="space-y-4 text-sm">
          <div className="max-h-[50vh] space-y-2.5 overflow-y-auto pr-1">
            {data.items.map((it) => (
              <div key={it.rundownItemId} className="space-y-1.5 rounded-md border p-3 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-medium">{it.name}</span>
                  <Badge variant="outline" className="tabular-nums">{it.durationMin} 分钟</Badge>
                </div>
                {it.candidates.length === 0 ? (
                  <p className="text-muted-foreground">未找到相似报名条目（可视为手工环节）</p>
                ) : (
                  <select
                    aria-label={`选择 ${it.name} 对应的报名条目`}
                    className="h-8 w-full rounded-md border bg-background px-2 text-xs"
                    value={picked[it.rundownItemId] ?? ''}
                    onChange={(e) => setPicked((prev) => ({ ...prev, [it.rundownItemId]: e.target.value }))}
                  >
                    <option value="">不关联（保留为手工环节）</option>
                    {it.candidates.map((c) => (
                      <option key={`${c.signupId}:${c.signupItemId}`} value={`${c.signupId}:${c.signupItemId}`}>
                        [{c.signupCode || '待编'}] {c.name} · {c.durationMin}分 · {c.signupName}（相似度 {Math.round(c.score * 100)}%）
                      </option>
                    ))}
                  </select>
                )}
              </div>
            ))}
          </div>
          <div className="flex justify-end gap-2 border-t pt-3">
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              取消
            </Button>
            <Button type="button" disabled={saving} onClick={() => void submit()}>
              <Link2 className="size-4" /> {saving ? '绑定中…' : '确认认领'}
            </Button>
          </div>
        </div>
      )}
    </FormOverlay>
  );
}
