import { useEffect, useState, type FormEvent } from 'react';
import { Plus, X } from 'lucide-react';
import { toast } from 'sonner';
import { ApiError, api } from '../../../api/client';
import type { StageSignup, StageSignupItem } from '../../../types';
import { FormOverlay } from '@/components/FormOverlay';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** 形如 /api/projects/:pid/stage-signups/:sid */
  base: string;
  /** 传入则为编辑，否则为新建 */
  item?: StageSignupItem | null;
  canSeeContacts?: boolean;
  onSaved: (signup?: StageSignup) => void;
  onConflict?: (item: StageSignupItem, localPatch: Record<string, unknown>, currentItem: StageSignupItem) => void;
}

interface ParticipantRow {
  cn: string;
  contact: string;
}

/** 报名节目新建/编辑表单（支持 A1 扩展字段与并发修订号校验） */
export default function SignupItemDialog({
  open,
  onOpenChange,
  base,
  item,
  canSeeContacts = true,
  onSaved,
  onConflict,
}: Props) {
  const [name, setName] = useState('');
  const [programType, setProgramType] = useState('');
  const [durationMin, setDurationMin] = useState('');
  const [primaryContactName, setPrimaryContactName] = useState('');
  const [primaryContact, setPrimaryContact] = useState('');
  const [auditionUrl, setAuditionUrl] = useState('');
  const [unavailableSlots, setUnavailableSlots] = useState('');
  const [minChangeoverMin, setMinChangeoverMin] = useState('');
  const [propsNote, setPropsNote] = useState('');
  const [venueNote, setVenueNote] = useState('');
  const [note, setNote] = useState('');
  const [participants, setParticipants] = useState<ParticipantRow[]>([]);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!open) return;
    setName(item?.name ?? '');
    setProgramType(item?.programType ?? '');
    setDurationMin(item ? String(item.durationMin) : '');
    setPrimaryContactName(item?.primaryContact?.name ?? '');
    setPrimaryContact(item?.primaryContact?.contact ?? '');
    setAuditionUrl(item?.auditionUrl ?? '');
    setUnavailableSlots(item?.constraints?.unavailableSlots?.join('、') ?? '');
    setMinChangeoverMin(item?.constraints?.minChangeoverMin !== null && item?.constraints?.minChangeoverMin !== undefined ? String(item.constraints.minChangeoverMin) : '');
    setPropsNote(item?.constraints?.propsNote ?? '');
    setVenueNote(item?.constraints?.venueNote ?? '');
    setNote(item?.note ?? '');
    setParticipants(item?.participants.map((p) => ({ cn: p.cn, contact: p.contact })) ?? []);
  }, [open, item]);

  const setParticipant = (i: number, patch: Partial<ParticipantRow>) =>
    setParticipants((prev) => prev.map((p, j) => (j === i ? { ...p, ...patch } : p)));

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    const body: Record<string, unknown> = {
      name: name.trim(),
      programType: programType.trim(),
      durationMin: Number(durationMin),
      participants: participants.map((p) => ({ cn: p.cn.trim(), contact: p.contact.trim() })).filter((p) => p.cn),
      primaryContact: {
        name: primaryContactName.trim(),
        contact: canSeeContacts ? primaryContact.trim() : (item?.primaryContact?.contact ?? ''),
      },
      auditionUrl: auditionUrl.trim(),
      constraints: {
        unavailableSlots: unavailableSlots.split(/[;,；，、\n]+/).map((s) => s.trim()).filter(Boolean),
        minChangeoverMin: minChangeoverMin.trim() === '' ? null : Number(minChangeoverMin),
        propsNote: propsNote.trim(),
        venueNote: venueNote.trim(),
      },
      note: note.trim(),
    };
    if (item) body.expectedItemRev = item.rev ?? 1;

    setSubmitting(true);
    try {
      const res = await api<{ signup: StageSignup }>(item ? `${base}/items/${item.id}` : `${base}/items`, {
        method: item ? 'PATCH' : 'POST',
        body,
      });
      toast.success(item ? '节目已更新' : '节目已添加');
      onOpenChange(false);
      onSaved(res.signup);
    } catch (err) {
      if (err instanceof ApiError && err.status === 409 && err.code === 'item_revision_conflict' && item && onConflict) {
        const latest = err.data?.currentItem as StageSignupItem | undefined;
        if (latest) {
          onOpenChange(false);
          onConflict(item, body, latest);
          return;
        }
      }
      toast.error((err as Error).message);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <FormOverlay open={open} onOpenChange={onOpenChange} title={item ? `编辑节目${item.code ? `（${item.code}）` : ''}` : '添加节目'}>
      <form className="space-y-4" onSubmit={submit}>
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1.5 sm:col-span-2">
            <Label htmlFor="signup-item-name">节目名称</Label>
            <Input id="signup-item-name" required value={name} onChange={(e) => setName(e.target.value)} />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="signup-item-type">节目类型</Label>
            <Input id="signup-item-type" placeholder="如 演唱 / 舞蹈 / 乐队" value={programType} onChange={(e) => setProgramType(e.target.value)} />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="signup-item-duration">时长（分钟）</Label>
            <Input
              id="signup-item-duration"
              type="number"
              min={1}
              max={1440}
              required
              value={durationMin}
              onChange={(e) => setDurationMin(e.target.value)}
            />
          </div>
        </div>

        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1.5">
            <Label htmlFor="signup-item-pc-name">主要对接人</Label>
            <Input id="signup-item-pc-name" placeholder="姓名或 CN" value={primaryContactName} onChange={(e) => setPrimaryContactName(e.target.value)} />
          </div>
          {canSeeContacts && (
            <div className="space-y-1.5">
              <Label htmlFor="signup-item-pc-contact">对接人联系方式</Label>
              <Input id="signup-item-pc-contact" placeholder="QQ / 微信 / 电话" value={primaryContact} onChange={(e) => setPrimaryContact(e.target.value)} />
            </div>
          )}
        </div>

        <div className="space-y-1.5">
          <Label htmlFor="signup-item-audition">审核视频链接</Label>
          <Input id="signup-item-audition" placeholder="https://..." value={auditionUrl} onChange={(e) => setAuditionUrl(e.target.value)} />
        </div>

        <div className="space-y-1.5">
          <Label>演员 / 参与者</Label>
          {participants.map((p, i) => (
            <div key={i} className="flex items-center gap-2">
              <Input
                placeholder="CN"
                value={p.cn}
                onChange={(e) => setParticipant(i, { cn: e.target.value })}
              />
              {canSeeContacts && (
                <Input
                  placeholder="联系方式（可选）"
                  value={p.contact}
                  onChange={(e) => setParticipant(i, { contact: e.target.value })}
                />
              )}
              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label="移除报名人"
                onClick={() => setParticipants((prev) => prev.filter((_, j) => j !== i))}
              >
                <X className="size-4" />
              </Button>
            </div>
          ))}
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => setParticipants((prev) => [...prev, { cn: '', contact: '' }])}
          >
            <Plus className="size-4" /> 添加演员
          </Button>
        </div>

        <details
          key={`${item?.id ?? 'new'}-${open}`}
          open={Boolean(
            item &&
              (item.constraints.unavailableSlots.length > 0 ||
                item.constraints.minChangeoverMin !== null ||
                item.constraints.propsNote ||
                item.constraints.venueNote),
          )}
          className="rounded-md border px-3 py-2"
        >
          <summary className="cursor-pointer select-none text-sm font-medium text-muted-foreground hover:text-foreground">
            时间与场地限制（选填）
          </summary>
          <div className="mt-3 grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="signup-item-slots">不可上场时段</Label>
              <Input id="signup-item-slots" placeholder="如 10:00-10:30" value={unavailableSlots} onChange={(e) => setUnavailableSlots(e.target.value)} />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="signup-item-changeover">最短换装间隔（分钟）</Label>
              <Input id="signup-item-changeover" type="number" min={0} max={1440} value={minChangeoverMin} onChange={(e) => setMinChangeoverMin(e.target.value)} />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="signup-item-props">道具说明</Label>
              <Input id="signup-item-props" value={propsNote} onChange={(e) => setPropsNote(e.target.value)} />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="signup-item-venue">场地需求</Label>
              <Input id="signup-item-venue" value={venueNote} onChange={(e) => setVenueNote(e.target.value)} />
            </div>
          </div>
        </details>

        <div className="space-y-1.5">
          <Label htmlFor="signup-item-note">备注</Label>
          <Textarea id="signup-item-note" rows={2} value={note} onChange={(e) => setNote(e.target.value)} />
        </div>

        <Button type="submit" className="w-full" disabled={submitting}>
          {submitting ? '提交中…' : item ? '保存' : '添加'}
        </Button>
      </form>
    </FormOverlay>
  );
}
