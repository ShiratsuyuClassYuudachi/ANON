import { useCallback, useEffect, useState } from 'react';
import { useParams } from 'react-router-dom';
import { AlertTriangle, CheckCircle2, Clock, Upload } from 'lucide-react';
import { toast } from 'sonner';
import { ApiError, publicApi } from '../api/client';
import { fmtLocal } from '../lib/datetime';
import type { PublicStageDeliverableResponse, StageDeliverableKind } from '../types';
import StageMediaUploader from '@/components/stage/StageMediaUploader';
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
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Skeleton } from '@/components/ui/skeleton';
import { Textarea } from '@/components/ui/textarea';

const KIND_LABELS: Record<StageDeliverableKind, string> = {
  audio_track: '伴奏 / 音频',
  bg_video: '背景视频',
  lighting_cue: '灯光方案',
  stage_plot: '舞台平面图',
  other: '其他正式件',
};

export default function PublicDeliverableUpload() {
  const { token = '' } = useParams();
  const [data, setData] = useState<PublicStageDeliverableResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [errorState, setErrorState] = useState<{ status: number; message: string } | null>(null);

  const [uploadId, setUploadId] = useState<string | null>(null);
  const [uploadedName, setUploadedName] = useState<string | null>(null);
  const [uploadedSize, setUploadedSize] = useState<number | null>(null);

  const [cueStart, setCueStart] = useState('');
  const [fadeOut, setFadeOut] = useState('');
  const [micCount, setMicCount] = useState('');
  const [entryDirection, setEntryDirection] = useState('');
  const [changeoverNote, setChangeoverNote] = useState('');

  const [submitting, setSubmitting] = useState(false);
  const [dupInfo, setDupInfo] = useState<{ message: string; existingVersion?: number } | null>(null);
  const [submittedResult, setSubmittedResult] = useState<{
    version: number;
    filename: string;
    remainingUploads: number;
    message: string;
  } | null>(null);

  const storageKey = `anon-deliv-upload:${token}`;

  const load = useCallback(async () => {
    if (!token) {
      setErrorState({ status: 404, message: '补交链接无效' });
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      const res = await publicApi<PublicStageDeliverableResponse>(`/api/public/stage-deliverables/${token}`);
      setData(res);
      setErrorState(null);
      setCueStart(res.productionSpec?.cueStart ?? '');
      setFadeOut(res.productionSpec?.fadeOut ?? '');
      setMicCount(
        res.productionSpec?.micCount !== null && res.productionSpec?.micCount !== undefined
          ? String(res.productionSpec.micCount)
          : '',
      );
      setEntryDirection(res.productionSpec?.entryDirection ?? '');
      setChangeoverNote(res.productionSpec?.changeoverNote ?? '');
    } catch (err) {
      if (err instanceof ApiError) {
        setErrorState({ status: err.status, message: err.message });
      } else {
        setErrorState({ status: 500, message: (err as Error).message || '加载失败，请稍后重试' });
      }
      setData(null);
    } finally {
      setLoading(false);
    }
  }, [token]);

  useEffect(() => {
    void load();
  }, [load]);

  const submit = async (allowDuplicate = false) => {
    if (!uploadId) {
      toast.error('请先上传正式交付文件');
      return;
    }
    const parsedMic = micCount.trim() === '' ? null : Number(micCount.trim());
    if (parsedMic !== null && (!Number.isInteger(parsedMic) || parsedMic < 0 || parsedMic > 64)) {
      toast.error('麦克风数量须为 0–64 的整数');
      return;
    }
    setSubmitting(true);
    try {
      const res = await publicApi<{
        version: number;
        filename: string;
        size: number;
        remainingUploads: number;
        message: string;
      }>(`/api/public/stage-deliverables/${token}`, {
        method: 'POST',
        body: {
          uploadId,
          allowDuplicate,
          productionSpec: {
            cueStart: cueStart.trim(),
            fadeOut: fadeOut.trim(),
            micCount: parsedMic,
            entryDirection: entryDirection.trim(),
            changeoverNote: changeoverNote.trim(),
          },
        },
      });
      setDupInfo(null);
      setSubmittedResult(res);
      setUploadId(null);
      setUploadedName(null);
      setUploadedSize(null);
      toast.success(`已提交候选版 v${res.version}`);
      await load();
    } catch (err) {
      if (err instanceof ApiError && err.status === 409 && err.code === 'duplicate_file') {
        const d = err.data?.data as { existingVersion?: number } | undefined;
        setDupInfo({ message: err.message, existingVersion: d?.existingVersion });
        return;
      }
      if (err instanceof ApiError && err.status === 410) {
        setErrorState({ status: 410, message: err.message });
        setData(null);
        return;
      }
      toast.error((err as Error).message);
    } finally {
      setSubmitting(false);
    }
  };

  if (loading && !data) {
    return (
      <div className="mx-auto max-w-2xl space-y-4 px-4 py-8">
        <Skeleton className="h-8 w-2/3" />
        <Skeleton className="h-48 w-full" />
        <Skeleton className="h-40 w-full" />
      </div>
    );
  }

  if (errorState) {
    return (
      <div className="mx-auto max-w-xl px-4 py-12">
        <Card>
          <CardHeader className="text-center">
            <div className="mx-auto mb-2 flex size-11 items-center justify-center rounded-full bg-muted text-muted-foreground">
              <Clock className="size-5" aria-hidden="true" />
            </div>
            <CardTitle className="text-lg">
              {errorState.status === 410 ? '补交链接已失效' : '无法打开补交页面'}
            </CardTitle>
            <CardDescription className="text-pretty">{errorState.message}</CardDescription>
          </CardHeader>
          <CardContent className="text-center text-xs text-muted-foreground">
            {submittedResult ? (
              <p className="mb-2 text-sm text-foreground">
                你刚才提交的候选版 <strong>v{submittedResult.version}（{submittedResult.filename}）</strong> 已成功接收，请等待控台试播。
              </p>
            ) : null}
            如需重新提交或延期，请联系本场次舞台负责人重发专属补交链接。
          </CardContent>
        </Card>
      </div>
    );
  }

  if (!data) return null;

  const { deliverable, tokenMeta, limits } = data;
  const acceptAttr = limits.allowedExtensions.join(',');

  return (
    <div className="mx-auto max-w-2xl space-y-5 px-4 py-6 pb-12">
      <div className="space-y-1.5">
        <p className="text-xs text-muted-foreground">
          {data.projectName} · {data.batchName}
        </p>
        <h1 className="text-balance text-xl font-semibold tracking-tight">
          {data.itemCode ? `${data.itemCode} ` : ''}
          {data.itemName}｜正式件补交
        </h1>
        <div className="flex flex-wrap items-center gap-2 pt-1">
          <Badge variant="outline">{KIND_LABELS[deliverable.kind] ?? deliverable.kind}</Badge>
          <Badge variant={deliverable.required ? 'default' : 'secondary'}>
            {deliverable.required ? '必交项' : '可选项'}
          </Badge>
          {deliverable.hasAdoptedVersion && (
            <Badge variant="success">已有采纳正式版（新提交仅作候选）</Badge>
          )}
          <span className="text-xs tabular-nums text-muted-foreground">
            剩余可上传 {tokenMeta.remainingUploads} / {tokenMeta.maxUploads} 次
            {tokenMeta.expiresAt ? ` · 有效期至 ${fmtLocal(tokenMeta.expiresAt, true)}` : ''}
          </span>
        </div>
      </div>

      {submittedResult && (
        <div className="flex items-start gap-2.5 rounded-lg border border-success/40 bg-success/10 p-3.5 text-sm">
          <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-success" aria-hidden="true" />
          <div className="space-y-0.5">
            <p className="font-medium">候选版 v{submittedResult.version} 已提交</p>
            <p className="text-xs text-muted-foreground">
              {submittedResult.filename} · {submittedResult.message}（剩余可上传 {submittedResult.remainingUploads} 次）
            </p>
          </div>
        </div>
      )}

      {deliverable.latestFeedback && (
        <div className="flex items-start gap-2.5 rounded-lg border border-warning/40 bg-warning/10 p-3.5 text-sm">
          <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden="true" />
          <div className="space-y-1">
            <p className="font-medium">上一版（v{deliverable.latestFeedback.version}）试播未通过，请重新上传</p>
            <p className="text-xs text-foreground">{deliverable.latestFeedback.checkNote}</p>
            {deliverable.latestFeedback.checkedAt && (
              <p className="text-[11px] tabular-nums text-muted-foreground">
                核验时间：{fmtLocal(deliverable.latestFeedback.checkedAt, true)}
              </p>
            )}
          </div>
        </div>
      )}

      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="text-base">{deliverable.title}</CardTitle>
          <CardDescription className="text-pretty">
            {deliverable.specNote || '请按场次技术要求上传正式演出交付文件。'}
            {deliverable.dueAt ? ` · 截止：${fmtLocal(deliverable.dueAt, true)}` : ''}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-5">
          <div className="space-y-2">
            <Label>上传正式文件（仅作候选版本，控台试播通过后由负责人采纳）</Label>
            <StageMediaUploader
              token={token}
              storageKey={storageKey}
              maxFileMb={limits.maxFileSizeMb}
              maxFileBytes={limits.maxFileSizeBytes}
              allowedExtensions={limits.allowedExtensions}
              uploadedFileName={uploadedName}
              uploadedFileSize={uploadedSize}
              accept={acceptAttr}
              idleTitle="选择正式演出交付文件"
              hintText={`支持常见音视频、PDF、PNG/JPG/WEBP、TXT · 单个 ≤ ${limits.maxFileSizeMb} MB · 8 MB 分片断点续传`}
              progressLabel="正式件上传进度"
              statusUploadingText="正在分片上传正式文件…"
              unsupportedExtMessage="不支持的文件格式，请上传音视频、PDF、图片（png/jpg/webp）或纯文本（txt）"
              oversizeMessage={`文件超过 ${limits.maxFileSizeMb} MB 上限，请压缩后重试或联系负责人`}
              onUploaded={(res) => {
                setUploadId(res.uploadId);
                setUploadedName(res.fileName);
                setUploadedSize(res.fileSize);
              }}
              onCleared={() => {
                setUploadId(null);
                setUploadedName(null);
                setUploadedSize(null);
              }}
            />
            <p className="text-xs text-muted-foreground">
              出于素材保密与防误删考虑，本页面不提供历史已采纳正式件下载，仅用于上传新候选版。
            </p>
          </div>

          <div className="space-y-3 border-t pt-4">
            <p className="text-sm font-medium">演出技术规格（可选补充，将同步给控台核对）</p>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="pub-cue-start">起播点说明</Label>
                <Input
                  id="pub-cue-start"
                  placeholder="如：演员上台摆好pose后起播"
                  value={cueStart}
                  onChange={(e) => setCueStart(e.target.value)}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="pub-fade-out">收尾 / 淡出要求</Label>
                <Input
                  id="pub-fade-out"
                  placeholder="如：尾奏 3 秒淡出"
                  value={fadeOut}
                  onChange={(e) => setFadeOut(e.target.value)}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="pub-mic-count">需要麦克风数量</Label>
                <Input
                  id="pub-mic-count"
                  type="number"
                  min={0}
                  max={64}
                  placeholder="如：2"
                  value={micCount}
                  onChange={(e) => setMicCount(e.target.value)}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="pub-entry-dir">上下场方向</Label>
                <Input
                  id="pub-entry-dir"
                  placeholder="如：左上右退"
                  value={entryDirection}
                  onChange={(e) => setEntryDirection(e.target.value)}
                />
              </div>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="pub-changeover">换台备注</Label>
              <Textarea
                id="pub-changeover"
                rows={2}
                placeholder="如：需提前摆两把折叠椅"
                value={changeoverNote}
                onChange={(e) => setChangeoverNote(e.target.value)}
              />
            </div>
          </div>

          <Button
            type="button"
            className="min-h-11 w-full"
            disabled={!uploadId || submitting}
            onClick={() => void submit(false)}
          >
            <Upload className="size-4" />
            {submitting ? '正在提交…' : '提交为候选版本'}
          </Button>
        </CardContent>
      </Card>

      <AlertDialog open={!!dupInfo} onOpenChange={(o) => { if (!o) setDupInfo(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>检测到重复文件</AlertDialogTitle>
            <AlertDialogDescription>{dupInfo?.message}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction onClick={() => void submit(true)}>仍然重复提交</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
