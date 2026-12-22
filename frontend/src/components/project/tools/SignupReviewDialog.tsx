import { useEffect, useState, type FormEvent } from 'react';
import { toast } from 'sonner';
import { ApiError, api } from '../../../api/client';
import { useAuth } from '../../../auth';
import type { StageSignupItem } from '../../../types';
import { FormOverlay } from '@/components/FormOverlay';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import { Textarea } from '@/components/ui/textarea';

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** 形如 /api/projects/:pid/stage-signups/:sid */
  base: string;
  item: StageSignupItem | null;
  onSaved: () => void;
}

/** 投票表单：赞成/反对 + 文字意见；已有本人投票时预填并可撤回 */
export default function SignupReviewDialog({ open, onOpenChange, base, item, onSaved }: Props) {
  const { user } = useAuth();
  const myReview = item?.reviews.find((r) => !r.archived && r.userId === user?.id) ?? null;
  const archivedReviews = item?.reviews.filter((r) => r.archived) ?? [];
  const currentVersion = item?.currentAuditionVersion ?? (item?.auditionUrl ? 1 : 0);
  const [decision, setDecision] = useState<'approve' | 'reject'>('approve');
  const [comment, setComment] = useState('');
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!open) return;
    setDecision(myReview?.decision ?? 'approve');
    setComment(myReview?.comment ?? '');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, item?.id]);

  if (!item) return null;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    setSubmitting(true);
    try {
      await api(`${base}/items/${item.id}/review`, {
        method: 'PUT',
        body: { decision, comment: comment.trim(), auditionVersion: currentVersion },
      });
      toast.success(`投票已提交（v${currentVersion}）`);
      onOpenChange(false);
      onSaved();
    } catch (err) {
      if (err instanceof ApiError && err.status === 409 && err.code === 'audition_version_stale') {
        toast.error(err.message);
        onOpenChange(false);
        onSaved();
      } else {
        toast.error((err as Error).message);
      }
    } finally {
      setSubmitting(false);
    }
  };

  const withdraw = async () => {
    if (submitting) return;
    setSubmitting(true);
    try {
      await api(`${base}/items/${item.id}/review`, { method: 'DELETE' });
      toast.success('投票已撤回');
      onOpenChange(false);
      onSaved();
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <FormOverlay
      open={open}
      onOpenChange={onOpenChange}
      title={`投票：${item.code ? `${item.code} ` : ''}${item.name}`}
      description={`当前绑定试演版本 v${currentVersion}；换片后旧版投票将自动归档。`}
    >
      <form className="space-y-4" onSubmit={submit}>
        <RadioGroup value={decision} onValueChange={(v) => setDecision(v as 'approve' | 'reject')}>
          <div className="flex items-center gap-2">
            <RadioGroupItem id="review-approve" value="approve" />
            <Label htmlFor="review-approve">赞成通过</Label>
          </div>
          <div className="flex items-center gap-2">
            <RadioGroupItem id="review-reject" value="reject" />
            <Label htmlFor="review-reject">不通过</Label>
          </div>
        </RadioGroup>
        <div className="space-y-1.5">
          <Label htmlFor="review-comment">意见</Label>
          <Textarea
            id="review-comment"
            placeholder="可选，如：档期没问题 / 与已有节目撞名"
            value={comment}
            onChange={(e) => setComment(e.target.value)}
          />
        </div>
        <div className="flex gap-2">
          {myReview && (
            <Button type="button" variant="outline" disabled={submitting} onClick={withdraw}>
              撤回投票
            </Button>
          )}
          <Button type="submit" className="flex-1" disabled={submitting}>
            {submitting ? '提交中…' : myReview ? '更新投票' : '提交投票'}
          </Button>
        </div>
        {archivedReviews.length > 0 && (
          <details className="border-t pt-2 text-xs text-muted-foreground">
            <summary className="cursor-pointer">历史版本评议（{archivedReviews.length} 票，不计入新版）</summary>
            <div className="mt-2 space-y-1.5">
              {archivedReviews.map((r, i) => (
                <div key={`${r.userId}-${i}`} className="flex flex-wrap items-center gap-1.5 rounded border bg-muted/20 p-2">
                  <Badge variant="secondary">v{r.auditionVersion ?? 0}</Badge>
                  <Badge variant="outline">{r.decision === 'approve' ? '赞成' : '反对'}</Badge>
                  <span className="font-medium text-foreground">{r.userName}</span>
                  {r.comment && <span>{r.comment}</span>}
                </div>
              ))}
            </div>
          </details>
        )}
      </form>
    </FormOverlay>
  );
}
