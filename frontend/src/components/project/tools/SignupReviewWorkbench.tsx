import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  ChevronLeft,
  ChevronRight,
  Copy,
  Download,
  ExternalLink,
  KeyRound,
} from 'lucide-react';
import { toast } from 'sonner';
import { ApiError, api, downloadFile } from '../../../api/client';
import { useAuth } from '../../../auth';
import { fmtLocal } from '../../../lib/datetime';
import type { StageAuditionMedia, StageSignup, StageSignupBatchAccess, StageSignupItem } from '../../../types';
import AuthMedia from '@/components/AuthMedia';
import { FormOverlay } from '@/components/FormOverlay';
import { formatFileSize } from '@/components/stage/stageDuration';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';

interface Props {
  projectName: string;
  base: string;
  signup: StageSignup;
  access: StageSignupBatchAccess;
  initialItemId?: string | null;
  onUpdated: (signup: StageSignup) => void;
  onExit: () => void;
}

type QueueScope = 'need_my_review' | 'needs_re_review' | 'all_pending';

const BROKEN_REASONS = ['链接失效', '需提取码', '格式无法播放', '画面缺失'];

export default function SignupReviewWorkbench({
  projectName,
  base,
  signup,
  access,
  initialItemId,
  onUpdated,
  onExit,
}: Props) {
  const { user } = useAuth();
  const [queueScope, setQueueScope] = useState<QueueScope>('need_my_review');
  const [activeId, setActiveId] = useState<string | null>(initialItemId ?? null);
  const [autoAdvance, setAutoAdvance] = useState(true);

  const [auditions, setAuditions] = useState<StageAuditionMedia[]>([]);
  const [selectedVersion, setSelectedVersion] = useState<number | null>(null);
  const [loadingAuditions, setLoadingAuditions] = useState(false);

  const [decision, setDecision] = useState<'approve' | 'reject'>('approve');
  const [comment, setComment] = useState('');
  const [submitting, setSubmitting] = useState(false);

  // 标为打不开弹层与催补文案
  const [brokenOpen, setBrokenOpen] = useState(false);
  const [brokenReason, setBrokenReason] = useState(BROKEN_REASONS[0]);
  const [brokenCustom, setBrokenCustom] = useState('');
  const [markingBroken, setMarkingBroken] = useState(false);
  const [reminderBox, setReminderBox] = useState<{
    privateText: string;
    groupNotice: string;
    itemId: string;
    receiptUrl: string | null;
  } | null>(null);

  const queueItems = useMemo(() => {
    return signup.items.filter((it) => {
      if (it.withdrawnAt) return false;
      if (queueScope === 'all_pending') return it.status === 'pending' || it.needsReapproval;
      if (queueScope === 'needs_re_review') return Boolean(it.activeReviewSummary?.needsReReview || it.needsReapproval);
      const myActiveVoted = !!user && it.reviews.some((r) => !r.archived && r.userId === user.id);
      return (it.status === 'pending' && !myActiveVoted) || Boolean(it.activeReviewSummary?.needsReReview);
    });
  }, [signup.items, queueScope, user]);

  useEffect(() => {
    if (activeId && signup.items.some((x) => x.id === activeId)) return;
    setActiveId(queueItems[0]?.id ?? signup.items[0]?.id ?? null);
  }, [activeId, queueItems, signup.items]);

  const activeItem: StageSignupItem | null = useMemo(
    () => (activeId ? signup.items.find((x) => x.id === activeId) ?? null : null),
    [activeId, signup.items],
  );

  const loadAuditions = useCallback(
    async (itemId: string) => {
      setLoadingAuditions(true);
      try {
        const res = await api<{ auditions: StageAuditionMedia[] }>(`${base}/items/${itemId}/auditions`);
        setAuditions(res.auditions);
        const latest = res.auditions.find((a) => a.status !== 'superseded') ?? res.auditions[0] ?? null;
        setSelectedVersion(latest?.version ?? null);
      } catch {
        setAuditions([]);
        setSelectedVersion(null);
      } finally {
        setLoadingAuditions(false);
      }
    },
    [base],
  );

  useEffect(() => {
    if (!activeItem) return;
    void loadAuditions(activeItem.id);
    const myActiveReview = user
      ? activeItem.reviews.find((r) => !r.archived && r.userId === user.id)
      : undefined;
    setDecision(myActiveReview?.decision ?? 'approve');
    setComment(myActiveReview?.comment ?? '');
    setReminderBox(null);
  }, [activeItem?.id, loadAuditions, user]);

  const currentIdx = activeItem ? queueItems.findIndex((x) => x.id === activeItem.id) : -1;
  const moveRelative = (delta: number) => {
    if (queueItems.length === 0) return;
    const nextIdx = currentIdx < 0 ? 0 : Math.max(0, Math.min(queueItems.length - 1, currentIdx + delta));
    setActiveId(queueItems[nextIdx].id);
  };

  const currentMedia =
    auditions.find((a) => a.version === selectedVersion) ??
    auditions.find((a) => a.status !== 'superseded') ??
    auditions[0] ??
    null;
  const currentVersion = activeItem?.currentAuditionVersion ?? currentMedia?.version ?? (activeItem?.auditionUrl ? 1 : 0);
  const myActiveReview = activeItem && user
    ? activeItem.reviews.find((r) => !r.archived && r.userId === user.id) ?? null
    : null;
  const activeReviews = activeItem ? activeItem.reviews.filter((r) => !r.archived) : [];
  const archivedReviews = activeItem ? activeItem.reviews.filter((r) => r.archived) : [];

  const submitVote = async () => {
    if (!activeItem || submitting) return;
    setSubmitting(true);
    try {
      const res = await api<{ signup: StageSignup }>(`${base}/items/${activeItem.id}/review`, {
        method: 'PUT',
        body: {
          decision,
          comment: comment.trim(),
          auditionVersion: currentVersion,
        },
      });
      onUpdated(res.signup);
      toast.success(`已提交 v${currentVersion} 评审意见`);
      if (autoAdvance && currentIdx >= 0 && currentIdx + 1 < queueItems.length) {
        setActiveId(queueItems[currentIdx + 1].id);
      }
    } catch (err) {
      if (err instanceof ApiError && err.status === 409 && err.code === 'audition_version_stale') {
        toast.error(err.message);
        const latest = await api<{ signup: StageSignup }>(base);
        onUpdated(latest.signup);
        await loadAuditions(activeItem.id);
      } else {
        toast.error((err as Error).message);
      }
    } finally {
      setSubmitting(false);
    }
  };

  const withdrawVote = async () => {
    if (!activeItem || submitting) return;
    setSubmitting(true);
    try {
      const res = await api<{ signup: StageSignup }>(`${base}/items/${activeItem.id}/review`, {
        method: 'DELETE',
      });
      onUpdated(res.signup);
      setComment('');
      toast.success('已撤回当前版本投票');
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setSubmitting(false);
    }
  };

  const buildPrivateReminder = (code: string, reason: string, deadlineAt: string | null, receiptUrl: string | null) => {
    const deadlineText = deadlineAt ? fmtLocal(deadlineAt, true) : '请尽快补交';
    const parts = [
      `【${projectName} · 试演视频补交提醒】`,
      `节目编号：${code || activeItem?.name || ''}`,
      `缺项原因：${reason}`,
      `截止时间：${deadlineText}`,
      receiptUrl ? `私人回执修改链接：${receiptUrl}` : '私人回执修改链接：请使用报名时保存的回执链接补传（若遗失请联系负责人重发）',
    ];
    return parts.join('\n');
  };

  const submitBroken = async () => {
    if (!activeItem || markingBroken) return;
    const reason = (brokenCustom.trim() || brokenReason).trim();
    if (!reason) {
      toast.error('请填写原因');
      return;
    }
    const ver = currentMedia?.version ?? Math.max(1, currentVersion);
    setMarkingBroken(true);
    try {
      const res = await api<{
        signup: StageSignup;
        reminder: {
          projectName: string;
          itemCode: string;
          reason: string;
          deadlineAt: string | null;
          groupNotice: string;
        };
      }>(`${base}/items/${activeItem.id}/audition/${ver}/mark-broken`, {
        method: 'POST',
        body: { reason },
      });
      onUpdated(res.signup);
      await loadAuditions(activeItem.id);
      setBrokenOpen(false);
      setBrokenCustom('');
      setReminderBox({
        itemId: activeItem.id,
        privateText: buildPrivateReminder(res.reminder.itemCode, res.reminder.reason, res.reminder.deadlineAt, null),
        groupNotice: res.reminder.groupNotice,
        receiptUrl: null,
      });
      toast.success('已标记为打不开，并生成催补文案');
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setMarkingBroken(false);
    }
  };

  const reissueIntoReminder = async () => {
    if (!reminderBox || !activeItem) return;
    try {
      const res = await api<{ receiptToken: string }>(`${base}/items/${activeItem.id}/receipt/reissue`, {
        method: 'POST',
        body: {},
      });
      const url = `${window.location.origin}/s/receipt/${res.receiptToken}`;
      const reason = currentMedia?.brokenReason || brokenReason;
      setReminderBox({
        ...reminderBox,
        receiptUrl: url,
        privateText: buildPrivateReminder(activeItem.code, reason, signup.formConfig?.submitDeadlineAt ?? null, url),
      });
      toast.success('已签发最新回执并填入私聊模板（旧回执已作废）');
    } catch (err) {
      toast.error((err as Error).message);
    }
  };

  const copyText = async (txt: string, label: string) => {
    try {
      await navigator.clipboard.writeText(txt);
      toast.success(`已复制${label}`);
    } catch {
      toast.error('复制失败，请手动选中复制');
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b pb-3">
        <div className="flex items-center gap-2">
          <Button variant="ghost" size="sm" onClick={onExit}>
            <ArrowLeft className="size-4" /> 返回总表
          </Button>
          <h3 className="text-base font-semibold">一屏审片模式</h3>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {[
            { k: 'need_my_review' as const, label: '待我评' },
            { k: 'needs_re_review' as const, label: '待复核' },
            { k: 'all_pending' as const, label: '全部待审' },
          ].map((tab) => (
            <Button
              key={tab.k}
              size="sm"
              variant={queueScope === tab.k ? 'default' : 'outline'}
              onClick={() => setQueueScope(tab.k)}
            >
              {tab.label}
            </Button>
          ))}
        </div>
      </div>

      <div className="flex flex-col gap-4 lg:flex-row">
        {/* 左侧队列（桌面端常驻，移动端顶部紧凑切换条） */}
        <aside className="hidden w-72 shrink-0 flex-col gap-1.5 rounded-lg border bg-muted/10 p-2 lg:flex">
          <p className="px-2 py-1 text-xs font-medium text-muted-foreground">
            队列（{queueItems.length}）
          </p>
          <div className="max-h-[65vh] space-y-1 overflow-y-auto">
            {queueItems.length === 0 ? (
              <p className="px-2 py-6 text-center text-xs text-muted-foreground">当前筛选下没有待审节目</p>
            ) : (
              queueItems.map((it) => {
                const selected = it.id === activeItem?.id;
                const s = it.activeReviewSummary;
                return (
                  <button
                    key={it.id}
                    type="button"
                    onClick={() => setActiveId(it.id)}
                    className={`w-full rounded-md border px-3 py-2 text-left text-xs transition-colors ${
                      selected ? 'border-primary bg-primary/10' : 'border-transparent hover:bg-muted/60'
                    }`}
                  >
                    <div className="flex items-center gap-1.5">
                      <span className="font-mono text-muted-foreground">{it.code || '待编'}</span>
                      <span className="truncate font-medium text-foreground">{it.name}</span>
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-1">
                      <span className="tabular-nums text-muted-foreground">{it.durationMin}分</span>
                      {s?.needsReReview && (
                        <Badge variant="warning-soft" className="text-[10px]">待复核（旧 {s.archivedCount}）</Badge>
                      )}
                      {it.completeness === 'need_fix' && (
                        <Badge variant="destructive" className="text-[10px]">打不开</Badge>
                      )}
                    </div>
                  </button>
                );
              })
            )}
          </div>
        </aside>

        {/* 移动端切条 */}
        <div className="flex items-center justify-between gap-2 lg:hidden">
          <Button variant="outline" size="sm" disabled={currentIdx <= 0} onClick={() => moveRelative(-1)}>
            <ChevronLeft className="size-4" /> 上一条
          </Button>
          <span className="text-xs tabular-nums text-muted-foreground">
            {queueItems.length > 0 && currentIdx >= 0 ? `${currentIdx + 1} / ${queueItems.length}` : '浏览全部'}
          </span>
          <Button
            variant="outline"
            size="sm"
            disabled={currentIdx < 0 || currentIdx >= queueItems.length - 1}
            onClick={() => moveRelative(1)}
          >
            下一条 <ChevronRight className="size-4" />
          </Button>
        </div>

        {/* 右侧审片主体 */}
        <div className="min-w-0 flex-1 space-y-4">
          {!activeItem ? (
            <div className="rounded-lg border py-12 text-center text-sm text-muted-foreground">
              暂无可审片节目
            </div>
          ) : (
            <>
              <div className="space-y-2 rounded-lg border bg-background p-4">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-mono text-sm text-muted-foreground">{activeItem.code || '待编'}</span>
                  <h4 className="text-lg font-semibold">{activeItem.name}</h4>
                  <Badge variant="outline">{activeItem.durationMin} 分钟</Badge>
                  {activeItem.programType && <Badge variant="secondary">{activeItem.programType}</Badge>}
                  {activeItem.activeReviewSummary?.needsReReview && (
                    <Badge variant="warning-soft">
                      已换片，待复核（旧版 {activeItem.activeReviewSummary.archivedCount} 票）
                    </Badge>
                  )}
                  {activeItem.needsReapproval && (
                    <Badge variant="warning-soft">关键信息已变更，待复核</Badge>
                  )}
                  {activeItem.completeness === 'need_fix' && (
                    <Badge variant="destructive">视频打不开 / 待补改</Badge>
                  )}
                </div>
                <p className="text-xs text-muted-foreground">
                  演员：{activeItem.participants.length > 0 ? activeItem.participants.map((p) => p.cn).join('、') : '未填'}
                  {activeItem.constraints.unavailableSlots.length > 0
                    ? ` · 不可上场：${activeItem.constraints.unavailableSlots.join('、')}`
                    : ''}
                  {activeItem.constraints.minChangeoverMin !== null
                    ? ` · 最短换装：${activeItem.constraints.minChangeoverMin} 分钟`
                    : ''}
                </p>
                {(activeItem.constraints.propsNote || activeItem.constraints.venueNote || activeItem.note) && (
                  <p className="text-xs text-muted-foreground">
                    {[
                      activeItem.constraints.propsNote ? `道具：${activeItem.constraints.propsNote}` : '',
                      activeItem.constraints.venueNote ? `场地：${activeItem.constraints.venueNote}` : '',
                      activeItem.note ? `备注：${activeItem.note}` : '',
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  </p>
                )}
              </div>

              {/* 试演视频与版本切换 */}
              <div className="space-y-3 rounded-lg border bg-background p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h5 className="text-sm font-medium">试演视频（当前 v{currentVersion}）</h5>
                  <div className="flex flex-wrap gap-1">
                    {auditions.map((a) => (
                      <Button
                        key={a.id}
                        size="sm"
                        variant={selectedVersion === a.version ? 'default' : 'outline'}
                        className="h-7 px-2 text-xs"
                        onClick={() => setSelectedVersion(a.version)}
                      >
                        v{a.version}
                        {a.status === 'broken' ? '（失效）' : a.status === 'active' ? '（当前）' : '（历史）'}
                      </Button>
                    ))}
                  </div>
                </div>

                {loadingAuditions ? (
                  <p className="py-6 text-center text-xs text-muted-foreground">加载试演媒体…</p>
                ) : currentMedia?.kind === 'file' && currentMedia.fileId ? (
                  <div className="space-y-2">
                    <AuthMedia
                      kind={currentMedia.mime.startsWith('audio/') ? 'audio' : 'video'}
                      src={`/api/files/${currentMedia.fileId}?inline=1`}
                      className="max-h-72 w-full rounded-md border bg-black"
                    />
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                      <span className="truncate">
                        {currentMedia.filename}（{formatFileSize(currentMedia.size)}）
                      </span>
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => void downloadFile(currentMedia.fileId!, currentMedia.filename)}
                      >
                        <Download className="size-3.5" /> 下载原件
                      </Button>
                    </div>
                  </div>
                ) : currentMedia?.kind === 'external_link' || activeItem.auditionUrl ? (
                  <div className="space-y-2 rounded-md border border-warning/40 bg-warning/5 p-3.5 text-sm">
                    <div className="flex items-start gap-2 text-xs text-foreground">
                      <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warning" />
                      <div>
                        <p className="font-medium">外链将离开 ANON，请人工核验可播性</p>
                        {currentMedia?.externalNote && (
                          <p className="mt-0.5 text-muted-foreground">提取码/说明：{currentMedia.externalNote}</p>
                        )}
                      </div>
                    </div>
                    <Button size="sm" variant="outline" asChild>
                      <a
                        href={currentMedia?.externalUrl || activeItem.auditionUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        <ExternalLink className="size-3.5" /> 在新标签打开核验
                      </a>
                    </Button>
                  </div>
                ) : (
                  <p className="py-6 text-center text-xs text-muted-foreground">暂未提交试演视频</p>
                )}

                {currentMedia?.status === 'broken' && (
                  <p className="text-xs text-destructive">
                    已标记打不开：{currentMedia.brokenReason || '未填原因'}
                  </p>
                )}

                {(currentMedia || activeItem.auditionUrl) && (
                  <div className="flex justify-end">
                    <Button
                      size="sm"
                      variant="outline"
                      className="text-destructive"
                      onClick={() => setBrokenOpen(true)}
                    >
                      标为打不开
                    </Button>
                  </div>
                )}
              </div>

              {reminderBox && reminderBox.itemId === activeItem.id && (
                <div className="space-y-3 rounded-lg border border-warning/40 bg-warning/5 p-4 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <p className="font-medium text-foreground">精准催补模板已生成</p>
                    {access.canManageBatch && !reminderBox.receiptUrl && (
                      <Button size="sm" variant="outline" onClick={() => void reissueIntoReminder()}>
                        <KeyRound className="size-3.5" /> 签发新回执并填入
                      </Button>
                    )}
                  </div>
                  <Textarea readOnly rows={5} value={reminderBox.privateText} className="bg-background font-mono text-xs" />
                  <div className="flex flex-wrap gap-2">
                    <Button size="sm" variant="outline" onClick={() => void copyText(reminderBox.privateText, '私聊催补模板')}>
                      <Copy className="size-3.5" /> 复制私聊催补模板
                    </Button>
                    <Button size="sm" variant="outline" onClick={() => void copyText(reminderBox.groupNotice, '大群脱敏提醒')}>
                      <Copy className="size-3.5" /> 复制大群脱敏提醒
                    </Button>
                  </div>
                </div>
              )}

              {/* 投票区 */}
              <div className="space-y-3 rounded-lg border bg-background p-4 text-sm">
                <div className="flex items-center justify-between gap-2">
                  <h5 className="font-medium">我的评审意见（绑定 v{currentVersion}）</h5>
                  <label className="flex cursor-pointer items-center gap-1.5 text-xs text-muted-foreground">
                    <Checkbox checked={autoAdvance} onCheckedChange={(v) => setAutoAdvance(v === true)} />
                    <span>提交后自动下一条</span>
                  </label>
                </div>
                <fieldset className="flex flex-wrap gap-2">
                  <legend className="sr-only">评审结论</legend>
                  {[
                    { value: 'approve' as const, label: '赞成通过' },
                    { value: 'reject' as const, label: '不通过' },
                  ].map((opt) => (
                    <label
                      key={opt.value}
                      className={`flex min-h-10 cursor-pointer items-center gap-2 rounded-md border px-3 text-xs ${
                        decision === opt.value ? 'border-primary bg-primary/5 font-medium' : ''
                      }`}
                    >
                      <input
                        type="radio"
                        name="workbenchDecision"
                        value={opt.value}
                        checked={decision === opt.value}
                        onChange={() => setDecision(opt.value)}
                        className="size-4 accent-primary"
                      />
                      <span>{opt.label}</span>
                    </label>
                  ))}
                </fieldset>
                <Textarea
                  rows={2}
                  placeholder="可选，如：节奏稳定 / 画面太暗建议补拍"
                  value={comment}
                  onChange={(e) => setComment(e.target.value)}
                />
                <div className="flex flex-wrap gap-2">
                  {myActiveReview && (
                    <Button variant="outline" size="sm" disabled={submitting} onClick={() => void withdrawVote()}>
                      撤回当前版投票
                    </Button>
                  )}
                  <Button size="sm" disabled={submitting} onClick={() => void submitVote()}>
                    {submitting ? '提交中…' : myActiveReview ? '更新当前版意见' : '提交当前版意见'}
                  </Button>
                </div>

                <div className="space-y-2 border-t pt-3 text-xs">
                  <p className="font-medium text-muted-foreground">当前版本评议（{activeReviews.length}）</p>
                  {activeReviews.length === 0 ? (
                    <p className="text-muted-foreground">当前版本暂无投票</p>
                  ) : (
                    <div className="space-y-1.5">
                      {activeReviews.map((r) => (
                        <div key={`${r.userId}-${r.auditionVersion ?? 0}`} className="flex flex-wrap items-center gap-2 rounded border p-2">
                          <Badge variant={r.decision === 'approve' ? 'outline' : 'destructive'}>
                            {r.decision === 'approve' ? '赞成' : '反对'}
                          </Badge>
                          <span className="font-medium">{r.userName}</span>
                          {r.comment && <span className="text-muted-foreground">{r.comment}</span>}
                        </div>
                      ))}
                    </div>
                  )}

                  {archivedReviews.length > 0 && (
                    <details className="pt-1">
                      <summary className="cursor-pointer text-muted-foreground">
                        历史版本评议（{archivedReviews.length} 票，不计入新版）
                      </summary>
                      <div className="mt-2 space-y-1.5">
                        {archivedReviews.map((r, i) => (
                          <div key={`${r.userId}-${i}`} className="flex flex-wrap items-center gap-2 rounded border bg-muted/20 p-2">
                            <Badge variant="secondary">v{r.auditionVersion ?? 0}</Badge>
                            <Badge variant="outline">{r.decision === 'approve' ? '赞成' : '反对'}</Badge>
                            <span className="font-medium">{r.userName}</span>
                            {r.comment && <span className="text-muted-foreground">{r.comment}</span>}
                          </div>
                        ))}
                      </div>
                    </details>
                  )}
                </div>
              </div>
            </>
          )}
        </div>
      </div>

      <FormOverlay
        open={brokenOpen}
        onOpenChange={setBrokenOpen}
        title="标记试演视频打不开"
        description="标记后该节目状态将变为「待补改」，并自动生成可发给对接人的 QQ 私聊催补模板。"
      >
        <div className="space-y-4 text-sm">
          <fieldset className="space-y-2">
            <legend className="text-sm font-medium">常见原因</legend>
            <div className="grid grid-cols-2 gap-2">
              {BROKEN_REASONS.map((r) => (
                <label
                  key={r}
                  className={`flex min-h-10 cursor-pointer items-center gap-2 rounded-md border px-3 text-xs ${
                    brokenReason === r ? 'border-primary bg-primary/5 font-medium' : ''
                  }`}
                >
                  <input
                    type="radio"
                    name="brokenReason"
                    value={r}
                    checked={brokenReason === r}
                    onChange={() => setBrokenReason(r)}
                    className="size-4 accent-primary"
                  />
                  <span>{r}</span>
                </label>
              ))}
            </div>
          </fieldset>
          <div className="space-y-1.5">
            <Label htmlFor="broken-custom">补充说明（可选）</Label>
            <Input
              id="broken-custom"
              placeholder="如：百度网盘提取码错误，请重新发送"
              value={brokenCustom}
              onChange={(e) => setBrokenCustom(e.target.value)}
            />
          </div>
          <div className="flex justify-end gap-2">
            <Button type="button" variant="outline" onClick={() => setBrokenOpen(false)}>
              取消
            </Button>
            <Button type="button" disabled={markingBroken} onClick={() => void submitBroken()}>
              {markingBroken ? '提交中…' : '确认标记并生成模板'}
            </Button>
          </div>
        </div>
      </FormOverlay>
    </div>
  );
}
