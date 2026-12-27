import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { AlertTriangle, BookmarkCheck, FileText, GitCompare, Save } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '@/api/client';
import { FormOverlay } from '@/components/FormOverlay';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { fmtLocal } from '@/lib/datetime';
import type {
  FinanceSnapshotDetail,
  FinanceSnapshotMeta,
  SnapshotDiff,
  SnapshotDirtyState,
  SnapshotPrecheck,
} from '@/types';
import { money, signed } from './FinanceOverview';

interface StrictSnapshotsResponse {
  strict: true;
  snapshots: FinanceSnapshotMeta[];
  latestSnapshot: FinanceSnapshotDetail | null;
  dirtyState: SnapshotDirtyState;
  precheck: SnapshotPrecheck;
}

interface MemberSnapshotsResponse {
  strict: false;
  myPersonKey: string;
  snapshots: { version: number; title: string; createdAt: string; myNetCents: number }[];
}

interface Props {
  path: string;
  strict: boolean;
  refreshKey: number;
  onOpenStatement: (version: number, personKey: string) => void;
  onSelectSnapshot?: (detail: FinanceSnapshotDetail | null) => void;
}

export default function SnapshotDiffPanel({ path, strict, refreshKey, onOpenStatement, onSelectSnapshot }: Props) {
  const [strictData, setStrictData] = useState<StrictSnapshotsResponse | null>(null);
  const [memberData, setMemberData] = useState<MemberSnapshotsResponse | null>(null);
  const [selectedVer, setSelectedVer] = useState<number | 'live'>('live');
  const [selectedDetail, setSelectedDetail] = useState<FinanceSnapshotDetail | null>(null);
  const [diffFromPrev, setDiffFromPrev] = useState<SnapshotDiff | null>(null);
  const [saveOpen, setSaveOpen] = useState(false);
  const [title, setTitle] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);

  const loadList = useCallback(async () => {
    try {
      const data = await api<StrictSnapshotsResponse | MemberSnapshotsResponse>(`${path}/snapshots`);
      if (data.strict) {
        setStrictData(data);
        setMemberData(null);
      } else {
        setMemberData(data);
        setStrictData(null);
      }
    } catch {
      // 静默忽略
    }
  }, [path]);

  useEffect(() => {
    void loadList();
  }, [loadList, refreshKey]);

  const selectVersion = async (value: string) => {
    if (value === 'live') {
      setSelectedVer('live');
      setSelectedDetail(null);
      setDiffFromPrev(null);
      onSelectSnapshot?.(null);
      return;
    }
    const ver = Number(value);
    setSelectedVer(ver);
    try {
      const res = await api<{ snapshot: FinanceSnapshotDetail; diffFromPrevious: SnapshotDiff | null }>(
        `${path}/snapshots/${ver}`,
      );
      setSelectedDetail(res.snapshot);
      setDiffFromPrev(res.diffFromPrevious);
      onSelectSnapshot?.(res.snapshot);
    } catch (error) {
      toast.error((error as Error).message);
    }
  };

  const openSaveDialog = () => {
    const nextVer = (strictData?.snapshots[0]?.version ?? 0) + 1;
    const today = new Date();
    const mm = String(today.getMonth() + 1).padStart(2, '0');
    const dd = String(today.getDate()).padStart(2, '0');
    setTitle(`${mm}-${dd} 第 ${nextVer} 版对账`);
    setNote('');
    setSaveOpen(true);
  };

  const handleSave = async (e: FormEvent) => {
    e.preventDefault();
    if (!strictData || busy || !strictData.precheck.canSave) return;
    setBusy(true);
    try {
      const res = await api<{ snapshot: FinanceSnapshotDetail }>(`${path}/snapshots`, {
        method: 'POST',
        body: {
          title: title.trim() || undefined,
          note: note.trim() || undefined,
          expectedRuleRevision: strictData.precheck.ruleRevision,
        },
      });
      setSaveOpen(false);
      toast.success(`已固化保存第 ${res.snapshot.version} 版结算快照`);
      await loadList();
      await selectVersion(String(res.snapshot.version));
    } catch (error) {
      toast.error((error as Error).message);
    } finally {
      setBusy(false);
    }
  };

  // 普通成员视图：只看本人历版脱敏对账单
  if (!strict) {
    if (!memberData || memberData.snapshots.length === 0) return null;
    return (
      <section className="space-y-2 rounded-lg border bg-card p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-medium">我的个人对账单</h2>
          <span className="text-xs text-muted-foreground">仅显示与本人相关的已发布结算版本</span>
        </div>
        <div className="space-y-1.5">
          {memberData.snapshots.map((s) => (
            <div key={s.version} className="flex flex-wrap items-center justify-between gap-2 rounded-md border bg-muted/20 px-3 py-2 text-sm">
              <div className="min-w-0">
                <span className="font-medium">第 {s.version} 版 · {s.title}</span>
                <span className="ml-2 text-xs text-muted-foreground">{fmtLocal(s.createdAt)}</span>
              </div>
              <div className="flex items-center gap-2">
                <span className={`font-medium tabular-nums ${s.myNetCents < 0 ? 'text-destructive' : 'text-success'}`}>
                  {signed(s.myNetCents)}
                </span>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-9"
                  onClick={() => onOpenStatement(s.version, memberData.myPersonKey)}
                >
                  <FileText className="size-3.5" aria-hidden="true" /> 查看对账单
                </Button>
              </div>
            </div>
          ))}
        </div>
      </section>
    );
  }

  if (!strictData) return null;
  const { snapshots, dirtyState, precheck } = strictData;

  return (
    <section className="space-y-3 rounded-lg border bg-card p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <BookmarkCheck className="size-4 text-primary" aria-hidden="true" />
          <h2 className="text-sm font-semibold">结算版本快照与个人对账单</h2>
          {snapshots.length > 0 && (
            <Badge variant="secondary">已保存 {snapshots.length} 版</Badge>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {snapshots.length > 0 && (
            <select
              aria-label="切换查看实时试算或历史结算版本"
              className="min-h-10 rounded-md border bg-background px-2.5 text-sm"
              value={String(selectedVer)}
              onChange={(e) => void selectVersion(e.target.value)}
            >
              <option value="live">实时试算（最新账目）</option>
              {snapshots.map((s) => (
                <option key={s.version} value={String(s.version)}>
                  第 {s.version} 版 · {s.title}（只读）
                </option>
              ))}
            </select>
          )}
          <Button type="button" size="sm" className="min-h-10" onClick={openSaveDialog}>
            <Save className="size-4" aria-hidden="true" /> 保存第 {(snapshots[0]?.version ?? 0) + 1} 版结算
          </Button>
        </div>
      </div>

      {dirtyState.isDirty && dirtyState.latestVersion && (
        <div role="status" className="flex flex-wrap items-center justify-between gap-2 rounded-md bg-warning-soft px-3 py-2 text-xs text-warning-soft-foreground">
          <span className="flex items-center gap-1.5">
            <AlertTriangle className="size-4 shrink-0" aria-hidden="true" />
            <span>
              第 {dirtyState.latestVersion} 版后有变更（{dirtyState.reasons.join('、')}），请核对实时试算并保存第 {dirtyState.latestVersion + 1} 版。旧版快照保持只读不变。
            </span>
          </span>
        </div>
      )}

      {selectedDetail && (
        <div className="space-y-2 rounded-md border bg-muted/30 p-3 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <Badge variant="outline" className="mr-2">第 {selectedDetail.version} 版只读快照</Badge>
              <span className="font-medium text-foreground">{selectedDetail.title}</span>
              <span className="ml-2 text-muted-foreground">保存于 {fmtLocal(selectedDetail.createdAt)} · 共 {selectedDetail.transactionCount} 笔账目</span>
            </div>
            <Button type="button" size="sm" variant="ghost" className="h-8 text-xs" onClick={() => void selectVersion('live')}>
              返回实时试算
            </Button>
          </div>
          {selectedDetail.note && <p className="text-muted-foreground">说明：{selectedDetail.note}</p>}
          {diffFromPrev && (
            <details className="rounded border bg-background p-2">
              <summary className="flex cursor-pointer items-center gap-1.5 font-medium text-foreground">
                <GitCompare className="size-3.5" aria-hidden="true" />
                与第 {diffFromPrev.fromVersion} 版差额对比（{diffFromPrev.personDiffs.length} 人净额变化，支出 {signed(diffFromPrev.expenseDeltaCents)}）
              </summary>
              {diffFromPrev.personDiffs.length === 0 ? (
                <p className="mt-2 text-muted-foreground">各成员净额与上一版一致。</p>
              ) : (
                <ul className="mt-2 space-y-1">
                  {diffFromPrev.personDiffs.map((d) => (
                    <li key={d.personKey} className="flex flex-wrap items-center justify-between gap-2 border-t pt-1 first:border-t-0 first:pt-0">
                      <span className="min-w-0">
                        <span className="font-medium text-foreground">{d.name}</span>
                        {d.changes.length > 0 && <span className="ml-1.5 text-muted-foreground">（{d.changes.join('，')}）</span>}
                      </span>
                      <span className="shrink-0 tabular-nums">
                        {signed(d.beforeNetCents)} → <strong className="text-foreground">{signed(d.afterNetCents)}</strong>（{signed(d.deltaCents)}）
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </details>
          )}
        </div>
      )}

      <FormOverlay
        open={saveOpen}
        onOpenChange={(open) => { if (!open && !busy) setSaveOpen(false); }}
        title={`保存第 ${(snapshots[0]?.version ?? 0) + 1} 版结算快照`}
        description="保存后该版本数值永久只读，可为每位成员生成脱敏个人对账单私发。"
      >
        <form onSubmit={handleSave} className="space-y-3">
          <div className="space-y-1.5 rounded-md border bg-muted/30 p-3 text-xs">
            <p className="font-medium text-foreground">保存前检查清单</p>
            <ul className="space-y-1">
              <li className={precheck.conflictCount > 0 ? 'font-medium text-destructive' : 'text-muted-foreground'}>
                • 人员绑定规则冲突：{precheck.conflictCount} 项{precheck.conflictCount > 0 ? '（阻断：请先在分账规则裁决）' : '（通过）'}
              </li>
              <li className={precheck.fundingGapCents > 0 ? 'text-warning-soft-foreground' : 'text-muted-foreground'}>
                • 净资金缺口：{money(precheck.fundingGapCents)}{precheck.fundingGapCents > 0 ? '（警示：允许注明后保存）' : '（无）'}
              </li>
              <li className={precheck.unallocatedCents !== 0 ? 'text-warning-soft-foreground' : 'text-muted-foreground'}>
                • 未分配余额：{money(precheck.unallocatedCents)}
              </li>
              <li className={precheck.inactiveActiveCount > 0 ? 'text-warning-soft-foreground' : 'text-muted-foreground'}>
                • 离项/归档人员仍生效规则：{precheck.inactiveActiveCount} 项
              </li>
              <li className="text-muted-foreground">
                • 纳入账目数：{precheck.transactionCount} 笔 · 规则版本 r{precheck.ruleRevision}
              </li>
            </ul>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="snap-title">版本名称</Label>
            <Input id="snap-title" value={title} onChange={(e) => setTitle(e.target.value)} maxLength={80} required />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="snap-note">版本说明（选填，有资金缺口建议注明）</Label>
            <Textarea id="snap-note" value={note} onChange={(e) => setNote(e.target.value)} maxLength={500} />
          </div>
          <div className="flex flex-wrap justify-end gap-2">
            <Button type="button" variant="outline" className="min-h-11" disabled={busy} onClick={() => setSaveOpen(false)}>取消</Button>
            <Button type="submit" className="min-h-11" disabled={busy || !precheck.canSave}>
              {busy ? '保存中…' : '确认固化保存'}
            </Button>
          </div>
        </form>
      </FormOverlay>
    </section>
  );
}
