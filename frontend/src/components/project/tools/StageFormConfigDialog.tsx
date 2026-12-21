import { useEffect, useId, useState, type FormEvent } from 'react';
import { Copy, ExternalLink, RefreshCw } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '../../../api/client';
import { toLocalInput } from '../../../lib/datetime';
import type { StageAuditionMode, StageFormConfig, StageSignup } from '../../../types';
import { FormOverlay } from '@/components/FormOverlay';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  base: string;
  signup: StageSignup;
  onUpdated: (signup: StageSignup) => void;
}

const DEFAULT_TYPES = ['宅舞', '翻唱', '乐队', '舞台剧', '走秀', '其他'];
const DEFAULT_PRIVACY =
  '你提交的节目信息、联系方式与试演视频仅用于本次活动舞台报名审核与对接联系，不对外公开，审核结束后按活动安排清理。';

export default function StageFormConfigDialog({ open, onOpenChange, base, signup, onUpdated }: Props) {
  const tokenCacheKey = `anon-stage-form-token:${signup.id}`;
  const modeGroupId = useId();
  const [enabled, setEnabled] = useState(false);
  const [deadlineLocal, setDeadlineLocal] = useState('');
  const [auditionMode, setAuditionMode] = useState<StageAuditionMode>('both');
  const [typesText, setTypesText] = useState(DEFAULT_TYPES.join('、'));
  const [showUnavailableSlots, setShowUnavailableSlots] = useState(true);
  const [showMinChangeover, setShowMinChangeover] = useState(true);
  const [showPropsNote, setShowPropsNote] = useState(true);
  const [showVenueNote, setShowVenueNote] = useState(true);
  const [showNote, setShowNote] = useState(true);
  const [privacyNotice, setPrivacyNotice] = useState(DEFAULT_PRIVACY);
  const [retentionDays, setRetentionDays] = useState('30');
  const [maxBatchStorageMb, setMaxBatchStorageMb] = useState('2048');
  const [saving, setSaving] = useState(false);
  const [rotateConfirmOpen, setRotateConfirmOpen] = useState(false);
  const [knownToken, setKnownToken] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    const cfg: StageFormConfig | undefined = signup.formConfig;
    setEnabled(cfg?.enabled ?? false);
    setDeadlineLocal(cfg?.submitDeadlineAt ? toLocalInput(cfg.submitDeadlineAt) : '');
    setAuditionMode(cfg?.auditionMode ?? 'both');
    setTypesText((cfg?.allowedProgramTypes?.length ? cfg.allowedProgramTypes : DEFAULT_TYPES).join('、'));
    setShowUnavailableSlots(cfg?.fieldVisibility.showUnavailableSlots ?? true);
    setShowMinChangeover(cfg?.fieldVisibility.showMinChangeover ?? true);
    setShowPropsNote(cfg?.fieldVisibility.showPropsNote ?? true);
    setShowVenueNote(cfg?.fieldVisibility.showVenueNote ?? true);
    setShowNote(cfg?.fieldVisibility.showNote ?? true);
    setPrivacyNotice(cfg?.privacyNotice ?? DEFAULT_PRIVACY);
    setRetentionDays(String(cfg?.retentionDays ?? 30));
    setMaxBatchStorageMb(String(cfg?.maxBatchStorageMb ?? 2048));
    try {
      const cached = sessionStorage.getItem(tokenCacheKey);
      setKnownToken(cached || null);
    } catch {
      setKnownToken(null);
    }
  }, [open, signup, tokenCacheKey]);

  const publicUrl = knownToken ? `${window.location.origin}/s/form/${knownToken}` : null;

  const saveConfig = async (rotateToken = false) => {
    const allowedProgramTypes = [...new Set(typesText.split(/[、,，;；\n]+/).map((s) => s.trim()).filter(Boolean))];
    if (allowedProgramTypes.length === 0) {
      toast.error('请至少保留一种节目类型');
      return;
    }
    setSaving(true);
    try {
      const res = await api<{ formToken: string | null; signup: StageSignup }>(`${base}/form-config`, {
        method: 'PUT',
        body: {
          enabled,
          submitDeadlineAt: deadlineLocal ? new Date(deadlineLocal).toISOString() : null,
          auditionMode,
          allowedProgramTypes,
          fieldVisibility: {
            showUnavailableSlots,
            showMinChangeover,
            showPropsNote,
            showVenueNote,
            showNote,
          },
          privacyNotice: privacyNotice.trim() || DEFAULT_PRIVACY,
          retentionDays: Math.min(365, Math.max(1, Number(retentionDays) || 30)),
          maxBatchStorageMb: Math.min(51200, Math.max(50, Number(maxBatchStorageMb) || 2048)),
          rotateToken,
        },
      });
      if (!enabled) {
        setKnownToken(null);
        try { sessionStorage.removeItem(tokenCacheKey); } catch { /* 忽略 */ }
        toast.success('已关闭自助报名，原链接已立即失效');
      } else if (res.formToken) {
        setKnownToken(res.formToken);
        try { sessionStorage.setItem(tokenCacheKey, res.formToken); } catch { /* 忽略 */ }
        toast.success(rotateToken ? '已重置公开报名链接，旧链接已作废' : '自助报名设置已保存，已生成公开链接');
      } else {
        toast.success('自助报名设置已保存');
      }
      onUpdated(res.signup);
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (saving) return;
    void saveConfig(false);
  };

  const copyLink = async () => {
    if (!publicUrl) return;
    try {
      await navigator.clipboard.writeText(publicUrl);
      toast.success('已复制报名链接');
    } catch {
      toast.error('复制失败，请手动选中复制');
    }
  };

  return (
    <>
      <FormOverlay
        open={open}
        onOpenChange={onOpenChange}
        title="自助报名设置"
        description="开启后生成免登录手机端报名链接，选手提交后自动获得稳定编号与私人回执修改链接。"
      >
        <form onSubmit={handleSubmit} className="space-y-5 text-sm">
          <div className="flex items-start gap-2.5 rounded-md border bg-muted/20 p-3">
            <Checkbox
              id="form-cfg-enabled"
              checked={enabled}
              onCheckedChange={(v) => setEnabled(v === true)}
              className="mt-0.5"
            />
            <div className="space-y-0.5">
              <Label htmlFor="form-cfg-enabled" className="font-medium">
                开启手机自助报名
              </Label>
              <p className="text-xs text-muted-foreground">关闭后外部链接与未完成的上传会立即作废。</p>
            </div>
          </div>

          {signup.formLinkActive && (
            <div className="space-y-2 rounded-md border bg-background p-3">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium">当前公开报名链接</span>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-7 px-2 text-xs text-destructive"
                  disabled={saving}
                  onClick={() => setRotateConfirmOpen(true)}
                >
                  <RefreshCw className="size-3.5" /> 重置链接
                </Button>
              </div>
              {publicUrl ? (
                <>
                  <Input readOnly value={publicUrl} aria-label="公开报名链接" className="font-mono text-xs" />
                  <div className="flex flex-wrap gap-2">
                    <Button type="button" size="sm" variant="outline" onClick={() => void copyLink()}>
                      <Copy className="size-3.5" /> 复制链接
                    </Button>
                    <Button type="button" size="sm" variant="outline" asChild>
                      <a href={publicUrl} target="_blank" rel="noopener noreferrer">
                        <ExternalLink className="size-3.5" /> 预览手机效果
                      </a>
                    </Button>
                  </div>
                </>
              ) : (
                <p className="text-xs text-muted-foreground">
                  公开链接明文仅在生成或重置时展示一次。若忘记原链接，请点击右上角「重置链接」（旧链接将立即作废）。
                </p>
              )}
            </div>
          )}

          <div className="space-y-1.5">
            <Label htmlFor="form-cfg-deadline">报名与修改截止时间（可选）</Label>
            <Input
              id="form-cfg-deadline"
              type="datetime-local"
              value={deadlineLocal}
              onChange={(e) => setDeadlineLocal(e.target.value)}
            />
          </div>

          <fieldset className="space-y-2">
            <legend id={modeGroupId} className="text-sm font-medium">
              试演视频提交方式
            </legend>
            <div className="grid gap-2 sm:grid-cols-3">
              {[
                { value: 'both' as const, label: '上传或外链均可' },
                { value: 'upload' as const, label: '仅直接上传视频' },
                { value: 'external_link' as const, label: '仅填写视频外链' },
              ].map((opt) => (
                <label
                  key={opt.value}
                  className="flex min-h-10 cursor-pointer items-center gap-2 rounded-md border px-3 py-2 text-xs hover:bg-muted/40"
                >
                  <input
                    type="radio"
                    name="auditionMode"
                    value={opt.value}
                    checked={auditionMode === opt.value}
                    onChange={() => setAuditionMode(opt.value)}
                    className="size-4 accent-primary"
                  />
                  <span>{opt.label}</span>
                </label>
              ))}
            </div>
          </fieldset>

          <div className="space-y-1.5">
            <Label htmlFor="form-cfg-types">开放节目类型（用顿号或逗号分隔）</Label>
            <Input
              id="form-cfg-types"
              value={typesText}
              onChange={(e) => setTypesText(e.target.value)}
              placeholder="宅舞、翻唱、乐队、舞台剧、走秀、其他"
            />
          </div>

          <fieldset className="space-y-2">
            <legend className="text-sm font-medium">向选手展示的补充字段</legend>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
              {[
                { id: 'fv-slots', label: '不可上场时段', val: showUnavailableSlots, set: setShowUnavailableSlots },
                { id: 'fv-changeover', label: '最短换装间隔', val: showMinChangeover, set: setShowMinChangeover },
                { id: 'fv-props', label: '道具需求', val: showPropsNote, set: setShowPropsNote },
                { id: 'fv-venue', label: '场地要求', val: showVenueNote, set: setShowVenueNote },
                { id: 'fv-note', label: '备注', val: showNote, set: setShowNote },
              ].map((f) => (
                <label key={f.id} htmlFor={f.id} className="flex items-center gap-2 text-xs">
                  <Checkbox id={f.id} checked={f.val} onCheckedChange={(v) => f.set(v === true)} />
                  <span>{f.label}</span>
                </label>
              ))}
            </div>
          </fieldset>

          <div className="space-y-1.5">
            <Label htmlFor="form-cfg-privacy">隐私与留存说明</Label>
            <Textarea
              id="form-cfg-privacy"
              rows={3}
              value={privacyNotice}
              onChange={(e) => setPrivacyNotice(e.target.value)}
            />
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="form-cfg-retention">试演文件留存天数</Label>
              <Input
                id="form-cfg-retention"
                type="number"
                min={1}
                max={365}
                value={retentionDays}
                onChange={(e) => setRetentionDays(e.target.value)}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="form-cfg-quota">本批次存储上限（MB）</Label>
              <Input
                id="form-cfg-quota"
                type="number"
                min={50}
                max={51200}
                value={maxBatchStorageMb}
                onChange={(e) => setMaxBatchStorageMb(e.target.value)}
              />
            </div>
          </div>

          <div className="flex justify-end gap-2 pt-2">
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              关闭
            </Button>
            <Button type="submit" disabled={saving}>
              {saving ? '保存中…' : '保存设置'}
            </Button>
          </div>
        </form>
      </FormOverlay>

      <AlertDialog open={rotateConfirmOpen} onOpenChange={setRotateConfirmOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>重置公开报名链接</AlertDialogTitle>
            <AlertDialogDescription>
              确定重置吗？原报名链接及正在进行但未提交的文件上传将立即失效，已提交节目的私人回执不受影响。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                setRotateConfirmOpen(false);
                void saveConfig(true);
              }}
            >
              确认重置
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
