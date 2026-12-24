import { useEffect, useId, useRef, useState } from 'react';
import { CheckCircle2, Pause, Play, RefreshCw, Trash2, UploadCloud } from 'lucide-react';
import { clearPublicStageUploadCache, publicApi, uploadPublicStageMedia } from '../../api/client';
import { Button } from '@/components/ui/button';
import { formatFileSize } from './stageDuration';

interface Props {
  token: string;
  storageKey: string;
  maxFileMb: number;
  maxFileBytes: number;
  allowedExtensions: string[];
  uploadedFileName: string | null;
  uploadedFileSize: number | null;
  onUploaded: (res: { uploadId: string; fileName: string; fileSize: number }) => void;
  onCleared: () => void;
  accept?: string;
  idleTitle?: string;
  hintText?: string;
  progressLabel?: string;
  statusUploadingText?: string;
  unsupportedExtMessage?: string;
  oversizeMessage?: string;
}

type UploadPhase = 'idle' | 'uploading' | 'paused' | 'error' | 'done';

export default function StageMediaUploader({
  token,
  storageKey,
  maxFileMb,
  maxFileBytes,
  allowedExtensions,
  uploadedFileName,
  uploadedFileSize,
  onUploaded,
  onCleared,
  accept,
  idleTitle,
  hintText,
  progressLabel,
  statusUploadingText,
  unsupportedExtMessage,
  oversizeMessage,
}: Props) {
  const inputId = useId();
  const progressId = useId();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const abortRef = useRef<AbortController | null>(null);

  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [phase, setPhase] = useState<UploadPhase>(uploadedFileName ? 'done' : 'idle');
  const [percent, setPercent] = useState(uploadedFileName ? 100 : 0);
  const [uploadedBytes, setUploadedBytes] = useState(0);
  const [errorMsg, setErrorMsg] = useState('');
  const [statusMsg, setStatusMsg] = useState('');
  const [lastUploadId, setLastUploadId] = useState<string | null>(null);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  const acceptAttr = accept ?? ['video/*', 'audio/*', ...allowedExtensions].join(',');

  const startOrResume = async (file: File) => {
    const ext = file.name.includes('.') ? `.${file.name.split('.').pop()!.toLowerCase()}` : '';
    if (allowedExtensions.length > 0 && !allowedExtensions.includes(ext)) {
      setPhase('error');
      setErrorMsg(unsupportedExtMessage ?? `不支持的文件格式（${ext || '无扩展名'}），请上传音视频文件`);
      return;
    }
    if (file.size > maxFileBytes) {
      setPhase('error');
      setErrorMsg(oversizeMessage ?? `文件超过 ${maxFileMb} MB 上限，请压缩后重试或改用视频外链`);
      return;
    }
    setErrorMsg('');
    setPhase('uploading');
    setStatusMsg(statusUploadingText ?? '正在上传试演文件…');
    const controller = new AbortController();
    abortRef.current = controller;
    try {
      const { uploadId } = await uploadPublicStageMedia({
        token,
        file,
        storageKey,
        signal: controller.signal,
        onProgress: (pct, bytes) => {
          setPercent(pct);
          setUploadedBytes(bytes);
        },
      });
      setLastUploadId(uploadId);
      setPhase('done');
      setPercent(100);
      setStatusMsg(`上传完成：${file.name}`);
      onUploaded({ uploadId, fileName: file.name, fileSize: file.size });
    } catch (err) {
      if ((err as Error).name === 'AbortError') {
        setPhase('paused');
        setStatusMsg('已暂停上传，可点击继续续传');
      } else {
        setPhase('error');
        setErrorMsg((err as Error).message || '上传中断，请点击继续续传');
        setStatusMsg('');
      }
    } finally {
      if (abortRef.current === controller) abortRef.current = null;
    }
  };

  const handlePick = (file: File | undefined) => {
    if (!file) return;
    clearPublicStageUploadCache(storageKey);
    setSelectedFile(file);
    setLastUploadId(null);
    setPercent(0);
    setUploadedBytes(0);
    void startOrResume(file);
  };

  const handlePause = () => {
    abortRef.current?.abort();
  };

  const handleClear = () => {
    abortRef.current?.abort();
    if (lastUploadId) {
      void publicApi(`/api/public/stage-uploads/${lastUploadId}`, { method: 'DELETE', token }).catch(() => {});
    }
    clearPublicStageUploadCache(storageKey);
    setSelectedFile(null);
    setLastUploadId(null);
    setPercent(0);
    setUploadedBytes(0);
    setErrorMsg('');
    setStatusMsg('');
    setPhase('idle');
    if (fileInputRef.current) fileInputRef.current.value = '';
    onCleared();
  };

  const displayFileName = selectedFile?.name ?? uploadedFileName ?? '';
  const displayFileSize = selectedFile?.size ?? uploadedFileSize ?? 0;

  return (
    <div className="space-y-3 rounded-lg border bg-muted/20 p-4">
      <input
        ref={fileInputRef}
        id={inputId}
        type="file"
        accept={acceptAttr}
        className="sr-only"
        onChange={(e) => handlePick(e.target.files?.[0])}
      />

      {phase === 'idle' && (
        <div className="flex flex-col items-center justify-center gap-2 rounded-md border border-dashed bg-background px-4 py-6 text-center">
          <UploadCloud className="size-8 text-muted-foreground" aria-hidden="true" />
          <div className="space-y-1">
            <p className="text-sm font-medium">{idleTitle ?? '选择试演视频或音频文件'}</p>
            <p className="text-xs text-muted-foreground">
              {hintText ?? `支持 MP4 / MOV / WEBM / MP3 / WAV 等常见音视频 · 单个 ≤ ${maxFileMb} MB · 支持断网续传`}
            </p>
          </div>
          <Button
            type="button"
            variant="outline"
            className="mt-2 min-h-12 px-5"
            onClick={() => fileInputRef.current?.click()}
          >
            选择文件
          </Button>
        </div>
      )}

      {phase !== 'idle' && (
        <div className="space-y-3">
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <p className="truncate text-sm font-medium">{displayFileName}</p>
              <p className="text-xs tabular-nums text-muted-foreground">
                {displayFileSize > 0 ? formatFileSize(displayFileSize) : ''}
                {phase === 'uploading' && displayFileSize > 0
                  ? ` · 已传 ${formatFileSize(uploadedBytes)}（${percent}%）`
                  : phase === 'done'
                    ? ' · 已上传完成'
                    : phase === 'paused'
                      ? ` · 已暂停（${percent}%）`
                      : ''}
              </p>
            </div>
            {phase === 'done' && <CheckCircle2 className="size-5 shrink-0 text-success" aria-hidden="true" />}
          </div>

          {(phase === 'uploading' || phase === 'paused' || phase === 'error') && (
            <div className="space-y-1">
              <label htmlFor={progressId} className="sr-only">
                {progressLabel ?? '试演文件上传进度'}
              </label>
              <progress
                id={progressId}
                className="stage-upload-progress"
                max={100}
                value={percent > 0 || phase !== 'uploading' ? percent : undefined}
              />
            </div>
          )}

          {errorMsg && (
            <p role="alert" className="text-xs text-destructive">
              {errorMsg}
            </p>
          )}

          <div className="flex flex-wrap gap-2">
            {phase === 'uploading' && (
              <Button type="button" variant="outline" size="sm" className="min-h-10" onClick={handlePause}>
                <Pause className="size-4" /> 暂停
              </Button>
            )}
            {(phase === 'paused' || phase === 'error') && selectedFile && (
              <Button type="button" size="sm" className="min-h-10" onClick={() => void startOrResume(selectedFile)}>
                {phase === 'error' ? <RefreshCw className="size-4" /> : <Play className="size-4" />} 继续续传
              </Button>
            )}
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="min-h-10"
              onClick={() => fileInputRef.current?.click()}
            >
              重新选择
            </Button>
            <Button type="button" variant="ghost" size="sm" className="min-h-10 text-destructive" onClick={handleClear}>
              <Trash2 className="size-4" /> 移除
            </Button>
          </div>
        </div>
      )}

      <p role="status" aria-live="polite" className="sr-only">
        {statusMsg}
      </p>
    </div>
  );
}
