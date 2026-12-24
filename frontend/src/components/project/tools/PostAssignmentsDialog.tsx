import { useEffect, useState, type FormEvent } from 'react';
import { toast } from 'sonner';
import { api } from '../../../api/client';
import type { Member, StageRundown } from '../../../types';
import { FormOverlay } from '@/components/FormOverlay';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Label } from '@/components/ui/label';

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  base: string;
  rundown: StageRundown;
  members: Member[];
  onSaved: (next: StageRundown) => void;
}

export default function PostAssignmentsDialog({ open, onOpenChange, base, rundown, members, onSaved }: Props) {
  const [consoleIds, setConsoleIds] = useState<Set<string>>(new Set());
  const [stagehandIds, setStagehandIds] = useState<Set<string>>(new Set());
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open) return;
    setConsoleIds(new Set(rundown.postAssignments?.consoleUserIds ?? []));
    setStagehandIds(new Set(rundown.postAssignments?.stagehandUserIds ?? []));
  }, [open, rundown]);

  const toggle = (setter: (fn: (prev: Set<string>) => Set<string>) => void, uid: string, checked: boolean) => {
    setter((prev) => {
      const next = new Set(prev);
      if (checked) next.add(uid);
      else next.delete(uid);
      return next;
    });
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      const res = await api<{ rundown: StageRundown }>(`${base}/${rundown.id}/post-assignments`, {
        method: 'PATCH',
        body: {
          consoleUserIds: [...consoleIds],
          stagehandUserIds: [...stagehandIds],
        },
      });
      toast.success('流程单岗位委派已更新');
      onSaved(res.rundown);
      onOpenChange(false);
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <FormOverlay open={open} onOpenChange={onOpenChange} title="流程单岗位委派">
      <form className="space-y-4" onSubmit={submit}>
        <p className="text-xs text-muted-foreground">
          仅影响「{rundown.name}」的控台核验、增量播放包下载与催场表读取权限，不扩大其他模块权限。
        </p>

        <div className="space-y-2">
          <p className="text-sm font-medium">控台岗位（可试播正式件、下载播放包、查控台定稿）</p>
          {members.length === 0 ? (
            <p className="text-xs text-muted-foreground">暂无项目成员</p>
          ) : (
            <div className="max-h-40 space-y-1.5 overflow-y-auto rounded-md border p-2.5">
              {members.map((m) => (
                <Label key={`con-${m.userId}`} className="flex cursor-pointer items-center gap-2 font-normal text-sm">
                  <Checkbox
                    checked={consoleIds.has(m.userId)}
                    onCheckedChange={(v) => toggle(setConsoleIds, m.userId, v === true)}
                  />
                  <span>{m.name}</span>
                  <span className="ml-auto text-xs text-muted-foreground">{m.roleName}</span>
                </Label>
              ))}
            </div>
          )}
        </div>

        <div className="space-y-2">
          <p className="text-sm font-medium">催场岗位（可查脱敏催场表，无播放件直链与联系方式）</p>
          {members.length === 0 ? (
            <p className="text-xs text-muted-foreground">暂无项目成员</p>
          ) : (
            <div className="max-h-40 space-y-1.5 overflow-y-auto rounded-md border p-2.5">
              {members.map((m) => (
                <Label key={`sh-${m.userId}`} className="flex cursor-pointer items-center gap-2 font-normal text-sm">
                  <Checkbox
                    checked={stagehandIds.has(m.userId)}
                    onCheckedChange={(v) => toggle(setStagehandIds, m.userId, v === true)}
                  />
                  <span>{m.name}</span>
                  <span className="ml-auto text-xs text-muted-foreground">{m.roleName}</span>
                </Label>
              ))}
            </div>
          )}
        </div>

        <Button type="submit" className="w-full" disabled={saving}>
          {saving ? '保存中…' : '保存岗位委派'}
        </Button>
      </form>
    </FormOverlay>
  );
}
