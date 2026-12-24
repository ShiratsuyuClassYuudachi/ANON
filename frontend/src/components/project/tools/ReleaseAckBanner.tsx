import { useState, type FormEvent } from 'react';
import { CheckCircle2, ClipboardCopy, Clock, Radio, UserCheck } from 'lucide-react';
import { toast } from 'sonner';
import { ApiError, api } from '@/api/client';
import { fmtLocal } from '@/lib/datetime';
import { enqueueOfflineStageAck } from '@/lib/stageOfflineCache';
import type {
  StageReleaseAckSummary,
  StageReleasePost,
  StageReleasePostAckState,
  StageReleaseProxyChannel,
  StageReleaseSupersededData,
} from '@/types';
import { FormOverlay } from '@/components/FormOverlay';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';

const POST_LABEL: Record<StageReleasePost, string> = {
  console: '控台岗',
  stagehand: '催场岗',
};

const CHANNEL_LABEL: Record<string, string> = {
  qq: 'QQ',
  intercom: '对讲机',
  onsite: '现场口头',
};

interface Props {
  projectId: string;
  rundownId: string;
  userId: string;
  releaseVersion: number;
  ackSummary: StageReleaseAckSummary;
  offline: boolean;
  onAckUpdated: (next: StageReleaseAckSummary) => void;
  onSuperseded: (data: StageReleaseSupersededData) => void;
}

function makeOpId() {
  return typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `ack-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function postBadge(state: StageReleasePostAckState) {
  switch (state.status) {
    case 'confirmed':
      return <Badge variant="success">已确认 v{state.effectiveVersion}</Badge>;
    case 'pending':
      return <Badge variant="destructive">待确认 v{state.pendingVersion}</Badge>;
    case 'carried_over':
      return <Badge variant="success-soft">本版无影响（沿用 v{state.effectiveVersion}）</Badge>;
    case 'pending_previous':
      return <Badge variant="warning-soft">沿用待确认 v{state.pendingVersion}</Badge>;
    default:
      return <Badge variant="outline">暂无需确认</Badge>;
  }
}

export default function ReleaseAckBanner({
  projectId,
  rundownId,
  userId,
  releaseVersion,
  ackSummary,
  offline,
  onAckUpdated,
  onSuperseded,
}: Props) {
  const [submittingPost, setSubmittingPost] = useState<StageReleasePost | null>(null);
  const [proxyOpen, setProxyOpen] = useState(false);
  const [proxyPost, setProxyPost] = useState<StageReleasePost>('stagehand');
  const [proxyChannel, setProxyChannel] = useState<StageReleaseProxyChannel>('intercom');
  const [responderLabel, setResponderLabel] = useState('');
  const [proxyNote, setProxyNote] = useState('');
  const [proxySubmitting, setProxySubmitting] = useState(false);

  const isLatest = releaseVersion === ackSummary.latestReleaseVersion;

  const submitAck = async (
    post: StageReleasePost,
    mode: 'self' | 'proxy',
    extra?: { proxyChannel?: StageReleaseProxyChannel; actualResponderLabel?: string; note?: string },
  ) => {
    const clientOpId = makeOpId();
    if (offline || !navigator.onLine) {
      enqueueOfflineStageAck({
        ownerUserId: userId,
        projectId,
        rundownId,
        releaseVersion,
        post,
        clientOpId,
        mode,
        proxyChannel: extra?.proxyChannel,
        actualResponderLabel: extra?.actualResponderLabel,
        note: extra?.note,
      });
      toast.info(`已离线暂存「${POST_LABEL[post]}」第 ${releaseVersion} 版回执，联网后将核对最新版本再自动提交`);
      return true;
    }

    try {
      const res = await api<{ deduplicated: boolean; ackSummary: StageReleaseAckSummary }>(
        `/api/projects/${projectId}/stage-rundowns/${rundownId}/releases/${releaseVersion}/acks`,
        {
          method: 'POST',
          body: {
            post,
            clientOpId,
            mode,
            proxyChannel: extra?.proxyChannel,
            actualResponderLabel: extra?.actualResponderLabel,
            note: extra?.note,
          },
        },
      );
      onAckUpdated(res.ackSummary);
      toast.success(
        res.deduplicated
          ? `${POST_LABEL[post]}此前已确认第 ${releaseVersion} 版`
          : mode === 'proxy'
            ? `已代记${POST_LABEL[post]}第 ${releaseVersion} 版回执`
            : `已确认已核对第 ${releaseVersion} 版变化（${POST_LABEL[post]}）`,
      );
      return true;
    } catch (e) {
      if (e instanceof ApiError && e.status === 409 && e.code === 'release_superseded') {
        const d = (e.data ?? {}) as Partial<StageReleaseSupersededData>;
        onSuperseded({
          rundownId,
          post,
          targetVersion: releaseVersion,
          latestReleaseVersion: d.latestReleaseVersion ?? 0,
          latestAffectedVersion: d.latestAffectedVersion ?? d.latestReleaseVersion ?? 0,
          latestReleaseNote: d.latestReleaseNote ?? '',
          latestChanges: d.latestChanges ?? [],
          latestAffectedChanges: d.latestAffectedChanges ?? d.latestChanges ?? [],
          message: e.message,
        });
        toast.warning(`第 ${releaseVersion} 版回执已过期，请核对最新定稿差异`);
        return false;
      }
      if (!navigator.onLine || e instanceof TypeError) {
        enqueueOfflineStageAck({
          ownerUserId: userId,
          projectId,
          rundownId,
          releaseVersion,
          post,
          clientOpId,
          mode,
          proxyChannel: extra?.proxyChannel,
          actualResponderLabel: extra?.actualResponderLabel,
          note: extra?.note,
        });
        toast.info(`网络中断，已离线暂存「${POST_LABEL[post]}」第 ${releaseVersion} 版回执`);
        return true;
      }
      toast.error((e as Error).message);
      return false;
    }
  };

  const handleSelfAck = async (post: StageReleasePost) => {
    setSubmittingPost(post);
    try {
      await submitAck(post, 'self');
    } finally {
      setSubmittingPost(null);
    }
  };

  const handleProxySubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!responderLabel.trim()) {
      toast.error('请填写实际回复人姓名');
      return;
    }
    setProxySubmitting(true);
    try {
      const ok = await submitAck(proxyPost, 'proxy', {
        proxyChannel,
        actualResponderLabel: responderLabel.trim(),
        note: proxyNote.trim(),
      });
      if (ok) {
        setProxyOpen(false);
        setResponderLabel('');
        setProxyNote('');
      }
    } finally {
      setProxySubmitting(false);
    }
  };

  const copyReminder = async () => {
    if (!ackSummary.reminderText) return;
    try {
      await navigator.clipboard.writeText(ackSummary.reminderText);
      toast.success('已复制脱敏催确认提醒');
    } catch {
      toast.error('复制失败，请手动复制');
    }
  };

  const openProxyFor = (defaultPost: StageReleasePost) => {
    setProxyPost(defaultPost);
    setProxyOpen(true);
  };

  return (
    <section className="space-y-3 rounded-lg border bg-muted/20 p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <UserCheck className="size-4 text-primary" />
          <span className="text-sm font-semibold">双岗变更回执（第 {releaseVersion} 版）</span>
          {!isLatest && <Badge variant="outline">历史版本</Badge>}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {ackSummary.canProxyAck && isLatest && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-8 px-2.5 text-xs"
              onClick={() => openProxyFor(ackSummary.pendingPosts[0] ?? 'stagehand')}
            >
              <Radio className="mr-1 size-3.5" /> 代记回执
            </Button>
          )}
          {ackSummary.reminderText && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-8 px-2.5 text-xs"
              onClick={() => void copyReminder()}
            >
              <ClipboardCopy className="mr-1 size-3.5" /> 复制催确认
            </Button>
          )}
        </div>
      </div>

      <div className="grid gap-2 sm:grid-cols-2">
        {(['console', 'stagehand'] as StageReleasePost[]).map((post) => {
          const st = ackSummary.posts[post];
          const canSelfAck =
            st.affectedInRelease &&
            st.status === 'pending' &&
            (ackSummary.myPosts.includes(post) || ackSummary.canProxyAck);
          const ack = st.ack;
          return (
            <div key={post} className="space-y-2 rounded-md border bg-background p-2.5">
              <div className="flex flex-wrap items-center justify-between gap-1.5">
                <span className="text-sm font-medium">{POST_LABEL[post]}</span>
                {postBadge(st)}
              </div>

              {ack ? (
                <p className="text-xs text-muted-foreground">
                  {ack.mode === 'proxy' ? (
                    <>
                      由 {ack.confirmedByName} 代记（{CHANNEL_LABEL[ack.proxyChannel] ?? ack.proxyChannel}） · 回复人：
                      {ack.actualResponderLabel}
                    </>
                  ) : (
                    <>{ack.confirmedByName} 本人确认</>
                  )}
                  {' · '}
                  {fmtLocal(ack.confirmedAt)}
                  {ack.note ? ` · ${ack.note}` : ''}
                </p>
              ) : st.status === 'pending' ? (
                <p className="flex items-center gap-1 text-xs text-muted-foreground">
                  <Clock className="size-3.5 shrink-0" /> 通知送达不等于确认，核对本版变更后请点确认
                </p>
              ) : st.status === 'pending_previous' ? (
                <p className="text-xs text-warning">
                  本版未涉及{POST_LABEL[post]}变更，但此前第 {st.pendingVersion} 版尚未确认
                </p>
              ) : (
                <p className="text-xs text-muted-foreground">本版未涉及该岗位变更</p>
              )}

              {canSelfAck && (
                <Button
                  type="button"
                  size="sm"
                  className="h-9 w-full text-xs font-medium"
                  disabled={submittingPost === post}
                  onClick={() => void handleSelfAck(post)}
                >
                  <CheckCircle2 className="mr-1 size-3.5" />
                  {offline ? `离线暂存已核对第 ${releaseVersion} 版` : `已核对第 ${releaseVersion} 版变化`}
                </Button>
              )}
            </div>
          );
        })}
      </div>

      <FormOverlay open={proxyOpen} onOpenChange={setProxyOpen} title="代记岗位变更回执">
        <form className="space-y-4" onSubmit={(e) => void handleProxySubmit(e)}>
          <div className="space-y-1.5">
            <Label htmlFor="ack-proxy-post">确认岗位</Label>
            <Select value={proxyPost} onValueChange={(v) => setProxyPost(v as StageReleasePost)}>
              <SelectTrigger id="ack-proxy-post">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="console">控台岗</SelectItem>
                <SelectItem value="stagehand">催场岗</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="ack-proxy-channel">回复渠道（必填）</Label>
            <Select value={proxyChannel} onValueChange={(v) => setProxyChannel(v as StageReleaseProxyChannel)}>
              <SelectTrigger id="ack-proxy-channel">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="intercom">对讲机</SelectItem>
                <SelectItem value="qq">QQ</SelectItem>
                <SelectItem value="onsite">现场口头</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="ack-proxy-responder">实际回复人姓名（必填）</Label>
            <Input
              id="ack-proxy-responder"
              required
              maxLength={80}
              placeholder="如：苏晴 / 老白（催场）"
              value={responderLabel}
              onChange={(e) => setResponderLabel(e.target.value)}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="ack-proxy-note">备注（选填）</Label>
            <Textarea
              id="ack-proxy-note"
              maxLength={300}
              placeholder="如：已对讲机核对 S1 伴奏换为 v2"
              value={proxyNote}
              onChange={(e) => setProxyNote(e.target.value)}
              className="min-h-20"
            />
          </div>
          <p className="text-xs text-muted-foreground">
            系统将显式记录「由你代记（渠道）」与实际回复人，以便现场回溯审计。
          </p>
          <Button type="submit" className="w-full" disabled={proxySubmitting}>
            {proxySubmitting ? '提交中…' : `确认代记第 ${releaseVersion} 版回执`}
          </Button>
        </form>
      </FormOverlay>
    </section>
  );
}
