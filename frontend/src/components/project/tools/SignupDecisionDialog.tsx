import { useEffect, useState, type FormEvent } from 'react';
import { toast } from 'sonner';
import { ApiError, api } from '../../../api/client';
import type { StageDecisionAction, StageSignup, StageSignupItem } from '../../../types';
import { FormOverlay } from '@/components/FormOverlay';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  base: string;
  item: StageSignupItem | null;
  initialAction?: StageDecisionAction;
  onSaved: (signup: StageSignup) => void;
}

const ACTION_OPTIONS: Array<{ value: StageDecisionAction; label: string; desc: string }> = [
  { value: 'approve', label: '录用', desc: '正式通过审核，可同步至节目单' },
  { value: 'waitlist', label: '转候补', desc: '保留待审池并分配候补顺位' },
  { value: 'reject', label: '不通过', desc: '拒绝该节目报名' },
  { value: 'revoke_approve', label: '撤销录用', desc: '退回待审并吊销关联正式上传链接' },
  { value: 'withdraw', label: '标记退演', desc: '立即作废该节目私人回执与上传链接' },
  { value: 'reset_pending', label: '重置待审', desc: '恢复为普通待审状态' },
];

export default function SignupDecisionDialog({ open, onOpenChange, base, item, initialAction = 'approve', onSaved }: Props) {
  const [action, setAction] = useState<StageDecisionAction>(initialAction);
  const [reason, setReason] = useState('');
  const [waitlistOrder, setWaitlistOrder] = useState('');
  const [needForceConfirm, setNeedForceConfirm] = useState(false);
  const [forceWithoutAudition, setForceWithoutAudition] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!open) return;
    setAction(initialAction);
    setReason('');
    setWaitlistOrder(item?.waitlistOrder ? String(item.waitlistOrder) : '');
    setNeedForceConfirm(false);
    setForceWithoutAudition(false);
  }, [open, initialAction, item?.id, item?.waitlistOrder]);

  if (!item) return null;

  const options = ACTION_OPTIONS.filter((o) => {
    if (o.value === 'revoke_approve') return item.status === 'approved';
    return true;
  });

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    if (action === 'approve' && needForceConfirm && !forceWithoutAudition) {
      toast.error('请勾选确认无试演视频强制录用，或先补充试演视频');
      return;
    }
    setSubmitting(true);
    try {
      const body: Record<string, unknown> = {
        action,
        reason: reason.trim(),
      };
      if (action === 'waitlist' && waitlistOrder.trim()) {
        body.waitlistOrder = Number(waitlistOrder);
      }
      if (action === 'approve' && forceWithoutAudition) {
        body.forceWithoutAudition = true;
      }
      const res = await api<{ signup: StageSignup }>(`${base}/items/${item.id}/decision`, {
        method: 'POST',
        body,
      });
      toast.success('拍板结果已保存');
      onSaved(res.signup);
      onOpenChange(false);
    } catch (err) {
      if (err instanceof ApiError && err.status === 422 && err.code === 'audition_required') {
        setNeedForceConfirm(true);
        toast.error(err.message);
      } else {
        toast.error((err as Error).message);
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <FormOverlay
      open={open}
      onOpenChange={onOpenChange}
      title={`拍板：${item.code ? `${item.code} ` : ''}${item.name}`}
      description="所有拍板操作均写入变更日志，可供负责人追溯。"
    >
      <form onSubmit={submit} className="space-y-4 text-sm">
        <fieldset className="space-y-2">
          <legend className="text-sm font-medium">选择拍板动作</legend>
          <div className="grid gap-2 sm:grid-cols-2">
            {options.map((opt) => (
              <label
                key={opt.value}
                className={`flex cursor-pointer items-start gap-2 rounded-md border p-2.5 text-xs hover:bg-muted/40 ${
                  action === opt.value ? 'border-primary bg-primary/5' : ''
                }`}
              >
                <input
                  type="radio"
                  name="decisionAction"
                  value={opt.value}
                  checked={action === opt.value}
                  onChange={() => {
                    setAction(opt.value);
                    setNeedForceConfirm(false);
                    setForceWithoutAudition(false);
                  }}
                  className="mt-0.5 size-4 accent-primary"
                />
                <div className="space-y-0.5">
                  <p className="font-medium text-foreground">{opt.label}</p>
                  <p className="text-muted-foreground">{opt.desc}</p>
                </div>
              </label>
            ))}
          </div>
        </fieldset>

        {action === 'waitlist' && (
          <div className="space-y-1.5">
            <Label htmlFor="dec-waitlist-order">候补顺位（留空自动排在末尾）</Label>
            <Input
              id="dec-waitlist-order"
              type="number"
              min={1}
              max={9999}
              placeholder="如 1"
              value={waitlistOrder}
              onChange={(e) => setWaitlistOrder(e.target.value)}
            />
          </div>
        )}

        <div className="space-y-1.5">
          <Label htmlFor="dec-reason">操作说明 / 原因（可选）</Label>
          <Textarea
            id="dec-reason"
            rows={2}
            placeholder="如：唱功扎实且时长契合 / 演员临时有课退演"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
          />
        </div>

        {action === 'approve' && needForceConfirm && (
          <label
            htmlFor="dec-force"
            className="flex cursor-pointer items-start gap-2 rounded-md border border-warning/40 bg-warning/10 p-3 text-xs"
          >
            <Checkbox
              id="dec-force"
              checked={forceWithoutAudition}
              onCheckedChange={(v) => setForceWithoutAudition(v === true)}
              className="mt-0.5"
            />
            <span>该节目尚无可用试演视频，我已知晓并确认无片强制录用</span>
          </label>
        )}

        <div className="flex justify-end gap-2 pt-1">
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
            取消
          </Button>
          <Button type="submit" disabled={submitting}>
            {submitting ? '提交中…' : '确认保存'}
          </Button>
        </div>
      </form>
    </FormOverlay>
  );
}
