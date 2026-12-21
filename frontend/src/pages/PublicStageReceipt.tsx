import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { useParams } from 'react-router-dom';
import { ExternalLink, Plus, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { ApiError, clearPublicStageUploadCache, publicApi } from '../api/client';
import { fmtLocal } from '../lib/datetime';
import { ModeToggle, StylePicker } from '../theme';
import type { PublicStageReceiptResponse } from '../types';
import Logo from '../components/Logo';
import StageMediaUploader from '../components/stage/StageMediaUploader';
import { formatFileSize, parseStageDurationInput } from '../components/stage/stageDuration';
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
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';

const STATUS_BADGE = {
  pending: { label: '审核中', variant: 'secondary' as const },
  approved: { label: '已录用', variant: 'default' as const },
  rejected: { label: '未通过', variant: 'destructive' as const },
};

export default function PublicStageReceipt() {
  const { token = '' } = useParams<{ token: string }>();
  const uploadStorageKey = `anon-stage-upload:receipt:${token}`;

  const [data, setData] = useState<PublicStageReceiptResponse | null>(null);
  const [loadErr, setLoadErr] = useState<{ status: number; message: string } | null>(null);

  const [name, setName] = useState('');
  const [programType, setProgramType] = useState('');
  const [durationRaw, setDurationRaw] = useState('');
  const [contactName, setContactName] = useState('');
  const [contactValue, setContactValue] = useState('');
  const [participants, setParticipants] = useState<Array<{ cn: string; contact: string }>>([]);
  const [note, setNote] = useState('');

  const [replaceMode, setReplaceMode] = useState<'none' | 'upload' | 'external_link'>('none');
  const [newUploadId, setNewUploadId] = useState<string | null>(null);
  const [newFileName, setNewFileName] = useState<string | null>(null);
  const [newFileSize, setNewFileSize] = useState<number | null>(null);
  const [newUrl, setNewUrl] = useState('');
  const [newUrlNote, setNewUrlNote] = useState('');

  const [saving, setSaving] = useState(false);
  const [durationConfirm, setDurationConfirm] = useState<{ raw: string; ceilMin: number } | null>(null);

  const hydrate = useCallback((res: PublicStageReceiptResponse) => {
    setData(res);
    setName(res.item.name);
    setProgramType(res.item.programType);
    setDurationRaw(String(res.item.durationMin));
    setContactName(res.item.primaryContact.name);
    setContactValue(res.item.primaryContact.contact);
    setParticipants(res.item.participants.length > 0 ? res.item.participants : [{ cn: '', contact: '' }]);
    setNote(res.item.note);
    setReplaceMode('none');
    setNewUploadId(null);
    setNewFileName(null);
    setNewFileSize(null);
    setNewUrl('');
    setNewUrlNote('');
  }, []);

  useEffect(() => {
    let active = true;
    publicApi<PublicStageReceiptResponse>(`/api/public/stage-submissions/${token}`)
      .then((res) => {
        if (active) hydrate(res);
      })
      .catch((e) => {
        if (!active) return;
        setLoadErr({
          status: e instanceof ApiError ? e.status : 0,
          message: (e as Error).message || '回执无法加载',
        });
      });
    return () => {
      active = false;
    };
  }, [token, hydrate]);

  const doSave = async (durationMin: number) => {
    if (!data) return;
    setSaving(true);
    try {
      const body: Record<string, unknown> = {
        name: name.trim(),
        programType,
        durationMin,
        primaryContact: { name: contactName.trim(), contact: contactValue.trim() },
        participants: participants.map((p) => ({ cn: p.cn.trim(), contact: p.contact.trim() })).filter((p) => p.cn),
        note: note.trim(),
      };
      if (replaceMode === 'upload') {
        if (!newUploadId) {
          toast.error('请等待新试演文件上传完成');
          setSaving(false);
          return;
        }
        body.auditionUploadId = newUploadId;
      } else if (replaceMode === 'external_link') {
        if (!newUrl.trim() || !/^https?:\/\//i.test(newUrl.trim())) {
          toast.error('请填写完整的 http(s) 视频链接');
          setSaving(false);
          return;
        }
        body.auditionUrl = newUrl.trim();
        body.auditionNote = newUrlNote.trim();
      }
      const res = await publicApi<{
        editable: boolean;
        editClosedReason: string;
        effectiveDeadlineAt: string | null;
        item: PublicStageReceiptResponse['item'];
      }>(`/api/public/stage-submissions/${token}`, { method: 'PATCH', body });
      clearPublicStageUploadCache(uploadStorageKey);
      hydrate({ ...data, ...res });
      toast.success('修改已保存');
    } catch (err) {
      toast.error((err as Error).message || '保存失败');
    } finally {
      setSaving(false);
    }
  };

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (saving || !data?.editable) return;
    if (!name.trim()) {
      toast.error('节目名称不能为空');
      return;
    }
    if (!contactName.trim() || !contactValue.trim()) {
      toast.error('请填写主要对接人与联系方式');
      return;
    }
    const dur = parseStageDurationInput(durationRaw);
    if (!dur.valid || dur.minutes === null) {
      toast.error(dur.error ?? '时长格式无效');
      return;
    }
    if (dur.needsConfirm) {
      setDurationConfirm({ raw: dur.rawDisplay, ceilMin: dur.minutes });
      return;
    }
    void doSave(dur.minutes);
  };

  const latestActive = data?.item.auditions.find((a) => a.status === 'active') ?? data?.item.auditions[0] ?? null;
  const st = data ? (data.item.withdrawnAt ? { label: '已退演', variant: 'destructive' as const } : STATUS_BADGE[data.item.status]) : null;

  return (
    <main className="editorial min-h-dvh bg-background pb-16">
      <div className="mx-auto flex w-full max-w-lg items-center justify-end gap-1 px-4 pt-3">
        <StylePicker />
        <ModeToggle />
      </div>

      <div className="mx-auto w-full max-w-lg space-y-6 px-4 pb-10 pt-2">
        <div className="flex justify-center">
          <Logo />
        </div>

        {loadErr ? (
          <Card className="editorial-card">
            <CardContent className="space-y-2 py-10 text-center">
              <p className="text-lg font-semibold">
                {loadErr.status === 410 ? '该回执链接已作废' : '无法查看报名回执'}
              </p>
              <p className="text-sm text-muted-foreground">{loadErr.message}</p>
            </CardContent>
          </Card>
        ) : !data ? (
          <Card className="editorial-card">
            <CardContent className="py-10 text-center text-sm text-muted-foreground">正在加载回执…</CardContent>
          </Card>
        ) : (
          <>
            <header className="space-y-2 text-center">
              <p className="text-sm text-muted-foreground">{data.projectName} · {data.batchName}</p>
              <div className="flex flex-wrap items-center justify-center gap-2">
                <span className="font-mono text-2xl font-bold tracking-tight tabular-nums">{data.item.code}</span>
                {st && <Badge variant={st.variant}>{st.label}</Badge>}
              </div>
              <h1 className="text-xl font-semibold">{data.item.name}</h1>
              {data.editable && data.effectiveDeadlineAt && (
                <p className="text-xs text-muted-foreground tabular-nums">
                  {data.item.reopenUntil ? '负责人已限时重开修改至：' : '修改截止时间：'}
                  {fmtLocal(data.effectiveDeadlineAt, true)}
                </p>
              )}
              {!data.editable && (
                <p className="text-xs text-warning">{data.editClosedReason}</p>
              )}
            </header>

            <Card className="editorial-card">
              <CardContent className="space-y-3 pt-6">
                <h2 className="text-sm font-semibold">当前试演视频</h2>
                {latestActive?.kind === 'file' ? (
                  <div className="space-y-2">
                    <p className="text-xs text-muted-foreground">
                      v{latestActive.version} · {latestActive.filename}（{formatFileSize(latestActive.size)}）
                    </p>
                    {latestActive.mime.startsWith('audio/') ? (
                      <audio
                        controls
                        preload="metadata"
                        src={`/api/public/stage-submissions/${token}/media/${latestActive.id}`}
                        className="w-full"
                      />
                    ) : (
                      <video
                        controls
                        preload="metadata"
                        playsInline
                        src={`/api/public/stage-submissions/${token}/media/${latestActive.id}`}
                        className="max-h-72 w-full rounded-md border bg-black"
                      />
                    )}
                  </div>
                ) : latestActive?.kind === 'external_link' || data.item.auditionUrl ? (
                  <div className="space-y-1 text-sm">
                    <a
                      href={latestActive?.externalUrl || data.item.auditionUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 break-all text-primary hover:underline"
                    >
                      <ExternalLink className="size-4 shrink-0" /> {latestActive?.externalUrl || data.item.auditionUrl}
                    </a>
                    {latestActive?.externalNote && (
                      <p className="text-xs text-muted-foreground">{latestActive.externalNote}</p>
                    )}
                  </div>
                ) : (
                  <p className="text-xs text-muted-foreground">暂未提交试演视频</p>
                )}

                {data.item.auditions.length > 1 && (
                  <details className="pt-2 text-xs text-muted-foreground">
                    <summary className="cursor-pointer">查看全部版本（{data.item.auditions.length}）</summary>
                    <ul className="mt-2 space-y-1 border-t pt-2">
                      {data.item.auditions.map((a) => (
                        <li key={a.id} className="flex items-center justify-between gap-2">
                          <span>
                            v{a.version} · {a.kind === 'file' ? a.filename : '外链'}
                            {a.status === 'active' ? '（当前）' : '（历史）'}
                          </span>
                          <span className="tabular-nums">{fmtLocal(a.createdAt)}</span>
                        </li>
                      ))}
                    </ul>
                  </details>
                )}
              </CardContent>
            </Card>

            <Card className="editorial-card">
              <CardContent className="pt-6">
                <form onSubmit={handleSubmit} className="space-y-4 text-sm">
                  <div className="space-y-1.5">
                    <Label htmlFor="rec-name">节目名称</Label>
                    <Input
                      id="rec-name"
                      disabled={!data.editable}
                      className="min-h-12 text-base"
                      value={name}
                      onChange={(e) => setName(e.target.value)}
                    />
                  </div>

                  <div className="grid gap-3 sm:grid-cols-2">
                    <div className="space-y-1.5">
                      <Label htmlFor="rec-type">节目类型</Label>
                      <select
                        id="rec-type"
                        disabled={!data.editable}
                        className="flex min-h-12 w-full rounded-md border border-input bg-background px-3 text-base"
                        value={programType}
                        onChange={(e) => setProgramType(e.target.value)}
                      >
                        {data.formConfig.allowedProgramTypes.map((pt) => (
                          <option key={pt} value={pt}>
                            {pt}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="rec-dur">预计时长（分钟）</Label>
                      <Input
                        id="rec-dur"
                        disabled={!data.editable}
                        className="min-h-12 text-base tabular-nums"
                        value={durationRaw}
                        onChange={(e) => setDurationRaw(e.target.value)}
                      />
                    </div>
                  </div>

                  <div className="grid gap-3 sm:grid-cols-2">
                    <div className="space-y-1.5">
                      <Label htmlFor="rec-cname">主要对接人</Label>
                      <Input
                        id="rec-cname"
                        disabled={!data.editable}
                        className="min-h-12 text-base"
                        value={contactName}
                        onChange={(e) => setContactName(e.target.value)}
                      />
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="rec-cval">联系方式</Label>
                      <Input
                        id="rec-cval"
                        disabled={!data.editable}
                        className="min-h-12 text-base"
                        value={contactValue}
                        onChange={(e) => setContactValue(e.target.value)}
                      />
                    </div>
                  </div>

                  <div className="space-y-2">
                    <div className="flex items-center justify-between">
                      <Label>演员 / 参与者</Label>
                      {data.editable && (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          onClick={() => setParticipants((prev) => [...prev, { cn: '', contact: '' }])}
                        >
                          <Plus className="size-4" /> 添加
                        </Button>
                      )}
                    </div>
                    {participants.map((p, idx) => (
                      <div key={idx} className="flex items-center gap-2">
                        <Input
                          disabled={!data.editable}
                          className="min-h-11 flex-1 text-base"
                          placeholder="CN"
                          value={p.cn}
                          onChange={(e) =>
                            setParticipants((prev) => prev.map((r, i) => (i === idx ? { ...r, cn: e.target.value } : r)))
                          }
                        />
                        <Input
                          disabled={!data.editable}
                          className="min-h-11 flex-1 text-base"
                          placeholder="联系方式"
                          value={p.contact}
                          onChange={(e) =>
                            setParticipants((prev) =>
                              prev.map((r, i) => (i === idx ? { ...r, contact: e.target.value } : r)),
                            )
                          }
                        />
                        {data.editable && participants.length > 1 && (
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon"
                            aria-label="移除演员"
                            onClick={() => setParticipants((prev) => prev.filter((_, i) => i !== idx))}
                          >
                            <Trash2 className="size-4" />
                          </Button>
                        )}
                      </div>
                    ))}
                  </div>

                  {data.formConfig.fieldVisibility.showNote && (
                    <div className="space-y-1.5">
                      <Label htmlFor="rec-note">备注</Label>
                      <Textarea
                        id="rec-note"
                        disabled={!data.editable}
                        rows={2}
                        className="text-base"
                        value={note}
                        onChange={(e) => setNote(e.target.value)}
                      />
                    </div>
                  )}

                  {data.editable && (
                    <div className="border-t pt-3">
                      <fieldset className="space-y-2">
                        <legend className="text-sm font-medium">更换试演视频（可选）</legend>
                      <div className="flex flex-wrap gap-2 text-xs">
                        <label className="flex min-h-10 cursor-pointer items-center gap-1.5 rounded-md border px-3">
                          <input
                            type="radio"
                            name="replaceMode"
                            checked={replaceMode === 'none'}
                            onChange={() => setReplaceMode('none')}
                            className="size-4 accent-primary"
                          />
                          不更换
                        </label>
                        {data.formConfig.auditionMode !== 'external_link' && (
                          <label className="flex min-h-10 cursor-pointer items-center gap-1.5 rounded-md border px-3">
                            <input
                              type="radio"
                              name="replaceMode"
                              checked={replaceMode === 'upload'}
                              onChange={() => setReplaceMode('upload')}
                              className="size-4 accent-primary"
                            />
                            重传视频文件
                          </label>
                        )}
                        {data.formConfig.auditionMode !== 'upload' && (
                          <label className="flex min-h-10 cursor-pointer items-center gap-1.5 rounded-md border px-3">
                            <input
                              type="radio"
                              name="replaceMode"
                              checked={replaceMode === 'external_link'}
                              onChange={() => setReplaceMode('external_link')}
                              className="size-4 accent-primary"
                            />
                            改填外链
                          </label>
                        )}
                      </div>

                      {replaceMode === 'upload' && (
                        <StageMediaUploader
                          token={token}
                          storageKey={uploadStorageKey}
                          maxFileMb={data.limits.maxFileMb}
                          maxFileBytes={data.limits.maxFileBytes}
                          allowedExtensions={data.limits.allowedExtensions}
                          uploadedFileName={newFileName}
                          uploadedFileSize={newFileSize}
                          onUploaded={(res) => {
                            setNewUploadId(res.uploadId);
                            setNewFileName(res.fileName);
                            setNewFileSize(res.fileSize);
                          }}
                          onCleared={() => {
                            setNewUploadId(null);
                            setNewFileName(null);
                            setNewFileSize(null);
                          }}
                        />
                      )}

                      {replaceMode === 'external_link' && (
                        <div className="space-y-2">
                          <Input
                            type="url"
                            placeholder="https://..."
                            className="min-h-12 text-base"
                            value={newUrl}
                            onChange={(e) => setNewUrl(e.target.value)}
                          />
                          <Input
                            placeholder="提取码 / 观看说明（选填）"
                            className="min-h-12 text-base"
                            value={newUrlNote}
                            onChange={(e) => setNewUrlNote(e.target.value)}
                          />
                        </div>
                      )}
                      </fieldset>
                    </div>
                  )}

                  {data.editable && (
                    <Button type="submit" disabled={saving} className="min-h-12 w-full">
                      {saving ? '保存中…' : '保存修改'}
                    </Button>
                  )}
                </form>
              </CardContent>
            </Card>
          </>
        )}
      </div>

      <AlertDialog open={!!durationConfirm} onOpenChange={(o) => { if (!o) setDurationConfirm(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>确认节目预计时长</AlertDialogTitle>
            <AlertDialogDescription>
              你填写了「{durationConfirm?.raw}」，将按向上取整计为{' '}
              <strong className="text-foreground">{durationConfirm?.ceilMin} 分钟</strong> 保存。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>返回修改</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                if (!durationConfirm) return;
                const m = durationConfirm.ceilMin;
                setDurationRaw(String(m));
                setDurationConfirm(null);
                void doSave(m);
              }}
            >
              确认保存
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </main>
  );
}
