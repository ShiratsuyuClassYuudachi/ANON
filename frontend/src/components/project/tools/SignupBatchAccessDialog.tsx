import { useEffect, useState, type FormEvent } from 'react';
import { toast } from 'sonner';
import { api } from '../../../api/client';
import type { Member, StageSignup, StageSignupAssignments } from '../../../types';
import { FormOverlay } from '@/components/FormOverlay';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Label } from '@/components/ui/label';

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  base: string;
  members: Member[];
  assignments: StageSignupAssignments;
  onSaved: (signup: StageSignup) => void;
}

type GroupKey = keyof StageSignupAssignments;

const GROUPS: { key: GroupKey; title: string; hint: string }[] = [
  {
    key: 'managerUserIds',
    title: '报名负责人',
    hint: '仅限本批次：可编辑/导入/删改条目、查看联系方式与评语、投自己一票',
  },
  {
    key: 'reviewerUserIds',
    title: '评审',
    hint: '仅限本批次：可查看节目与评语并投自己一票；不可见联系方式，不可编辑或拍板',
  },
  {
    key: 'deciderUserIds',
    title: '拍板人',
    hint: '仅限本批次：可决定录用/候补/不通过（舞台管理者默认具备拍板权）',
  },
];

/** 批次级对象委派弹层：仅舞台管理者可配置 */
export default function SignupBatchAccessDialog({
  open,
  onOpenChange,
  base,
  members,
  assignments,
  onSaved,
}: Props) {
  const [draft, setDraft] = useState<StageSignupAssignments>({
    managerUserIds: [],
    reviewerUserIds: [],
    deciderUserIds: [],
  });
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!open) return;
    setDraft({
      managerUserIds: [...assignments.managerUserIds],
      reviewerUserIds: [...assignments.reviewerUserIds],
      deciderUserIds: [...assignments.deciderUserIds],
    });
  }, [open, assignments]);

  const toggle = (group: GroupKey, userId: string, checked: boolean) => {
    setDraft((prev) => {
      const set = new Set(prev[group]);
      if (checked) set.add(userId);
      else set.delete(userId);
      return { ...prev, [group]: [...set] };
    });
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    setSubmitting(true);
    try {
      const res = await api<{ signup: StageSignup }>(`${base}/assignments`, {
        method: 'PATCH',
        body: draft,
      });
      toast.success('批次权限委派已更新');
      onOpenChange(false);
      onSaved(res.signup);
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
      title="本批次授权委派"
      description="按批次单独授权负责人、评审与拍板人，不扩大其在其他批次或项目模块的权限。"
    >
      <form className="space-y-5" onSubmit={submit}>
        {GROUPS.map((g) => (
          <div key={g.key} className="space-y-2 border-b pb-4 last:border-b-0 last:pb-0">
            <div>
              <p className="font-medium">{g.title}</p>
              <p className="text-xs text-muted-foreground">{g.hint}</p>
            </div>
            {members.length === 0 ? (
              <p className="text-sm text-muted-foreground">暂无可委派的活动成员</p>
            ) : (
              <div className="grid gap-2 sm:grid-cols-2">
                {members.map((m) => {
                  const id = `assign-${g.key}-${m.userId}`;
                  const checked = draft[g.key].includes(m.userId);
                  return (
                    <Label
                      key={id}
                      htmlFor={id}
                      className="flex cursor-pointer items-center gap-2 rounded-md border px-3 py-2 font-normal hover:bg-muted/40"
                    >
                      <Checkbox
                        id={id}
                        checked={checked}
                        onCheckedChange={(v) => toggle(g.key, m.userId, v === true)}
                      />
                      <span className="truncate">{m.name}</span>
                      <span className="ml-auto text-xs text-muted-foreground">{m.roleName}</span>
                    </Label>
                  );
                })}
              </div>
            )}
          </div>
        ))}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
            取消
          </Button>
          <Button type="submit" disabled={submitting}>
            {submitting ? '保存中…' : '保存授权'}
          </Button>
        </div>
      </form>
    </FormOverlay>
  );
}
