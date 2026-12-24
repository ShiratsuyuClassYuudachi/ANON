import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import {
  Check,
  CheckCircle2,
  Copy,
  Download,
  FilePlus2,
  Link2,
  Play,
  ShieldAlert,
  SlidersHorizontal,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import { ApiError, api, downloadFile } from '../../../api/client';
import { fmtLocal, toLocalInput } from '../../../lib/datetime';
import type {
  Member,
  StageDeliverable,
  StageDeliverableAccess,
  StageDeliverableKind,
  StageDeliverableStatus,
  StageProductionSpec,
} from '../../../types';
import AuthMedia, { useAuthorizedObjectUrl } from '@/components/AuthMedia';
import { FormOverlay } from '@/components/FormOverlay';
import { formatFileSize } from '@/components/stage/stageDuration';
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
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Sheet, SheetContent, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { Skeleton } from '@/components/ui/skeleton';
import { Textarea } from '@/components/ui/textarea';

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projectId: string;
  signupId: string;
  itemId: string;
  itemCode?: string;
  itemName: string;
  members?: Member[];
  onChanged?: () => void;
}

const KIND_LABELS: Record<StageDeliverableKind, string> = {
  audio_track: '伴奏 / 音频',
  bg_video: '背景视频',
  lighting_cue: '灯光方案',
  stage_plot: '舞台平面图',
  other: '其他正式件',
};

const STATUS_META: Record<
  StageDeliverableStatus,
  { label: string; variant: 'default' | 'secondary' | 'destructive' | 'outline' | 'warning-soft' | 'success' }
> = {
  pending: { label: '待提交', variant: 'warning-soft' },
  uploaded_pending_check: { label: '待试播', variant: 'secondary' },
  check_failed: { label: '试播未通过', variant: 'destructive' },
  checked_ok: { label: '试播通过', variant: 'outline' },
  adopted: { label: '已采纳', variant: 'success' },
  waived: { label: '已免交', variant: 'outline' },
  closed: { label: '已关闭', variant: 'secondary' },
};

const SOURCE_LABELS: Record<string, string> = {
  member: '成员上传',
  qq: 'QQ 私聊交件',
  public_deliverable: '补交链接',
};

function InlineImagePreview({ fileId, alt }: { fileId: string; alt: string }) {
  const { url, failed } = useAuthorizedObjectUrl(`/api/files/${fileId}?inline=1`);
  if (failed) return <p className="text-xs text-muted-foreground">无法加载预览，请下载查看。</p>;
  if (!url) return <p className="text-xs text-muted-foreground">加载预览中…</p>;
  return <img src={url} alt={alt} className="max-h-64 w-full rounded border object-contain bg-muted/20" />;
}

export default function DeliverablesDrawer({
  open,
  onOpenChange,
  projectId,
  signupId,
  itemId,
  itemCode,
  itemName,
  members = [],
  onChanged,
}: Props) {
  const base = `/api/projects/${projectId}/stage-signups/${signupId}/items/${itemId}`;
  const [loading, setLoading] = useState(false);
  const [deliverables, setDeliverables] = useState<StageDeliverable[]>([]);
  const [access, setAccess] = useState<StageDeliverableAccess | null>(null);
  const [spec, setSpec] = useState<StageProductionSpec>({
    cueStart: '',
    fadeOut: '',
    micCount: null,
    entryDirection: '',
    changeoverNote: '',
  });
  const [authorizedQqOpenIds, setAuthorizedQqOpenIds] = useState<string[]>([]);
  const [previewKey, setPreviewKey] = useState<string | null>(null);

  // 编辑规格 / QQ 授权
  const [specDialogOpen, setSpecDialogOpen] = useState(false);
  const [cueStart, setCueStart] = useState('');
  const [fadeOut, setFadeOut] = useState('');
  const [micCount, setMicCount] = useState('');
  const [entryDirection, setEntryDirection] = useState('');
  const [changeoverNote, setChangeoverNote] = useState('');
  const [qqOpenIdsText, setQqOpenIdsText] = useState('');
  const [savingSpec, setSavingSpec] = useState(false);

  // 新增交付项
  const [addOpen, setAddOpen] = useState(false);
  const [newKind, setNewKind] = useState<StageDeliverableKind>('audio_track');
  const [newTitle, setNewTitle] = useState('');
  const [newRequired, setNewRequired] = useState(true);
  const [newSpecNote, setNewSpecNote] = useState('');
  const [newDueAt, setNewDueAt] = useState('');
  const [newAssigneeId, setNewAssigneeId] = useState('none');
  const [adding, setAdding] = useState(false);

  // 试播不通过原因
  const [failTarget, setFailTarget] = useState<{ deliverableId: string; version: number; filename: string } | null>(null);
  const [failNote, setFailNote] = useState('');
  const [checking, setChecking] = useState(false);

  // 免交原因
  const [waiveTarget, setWaiveTarget] = useState<StageDeliverable | null>(null);
  const [waiveReason, setWaiveReason] = useState('');
  const [adopting, setAdopting] = useState(false);

  // 签发补交链接
  const [tokenTarget, setTokenTarget] = useState<StageDeliverable | null>(null);
  const [maxUploads, setMaxUploads] = useState('5');
  const [expiresInDays, setExpiresInDays] = useState('7');
  const [issuingToken, setIssuingToken] = useState(false);
  const [issuedLink, setIssuedLink] = useState<string | null>(null);

  // 上传候选版 + 重复文件确认
  const uploadInputRef = useRef<HTMLInputElement>(null);
  const uploadTargetIdRef = useRef<string | null>(null);
  const [uploadingId, setUploadingId] = useState<string | null>(null);
  const [dupRetry, setDupRetry] = useState<{ deliverableId: string; file: File; message: string } | null>(null);

  const [revokeTarget, setRevokeTarget] = useState<StageDeliverable | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api<{
        deliverables: StageDeliverable[];
        access: StageDeliverableAccess;
        productionSpec: StageProductionSpec;
        authorizedQqOpenIds: string[];
      }>(`${base}/deliverables`);
      setDeliverables(res.deliverables);
      setAccess(res.access);
      setSpec(res.productionSpec);
      setAuthorizedQqOpenIds(res.authorizedQqOpenIds ?? []);
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setLoading(false);
    }
  }, [base]);

  useEffect(() => {
    if (open) {
      setPreviewKey(null);
      setIssuedLink(null);
      void load();
    }
  }, [open, load]);

  const openSpecDialog = () => {
    setCueStart(spec.cueStart ?? '');
    setFadeOut(spec.fadeOut ?? '');
    setMicCount(spec.micCount !== null && spec.micCount !== undefined ? String(spec.micCount) : '');
    setEntryDirection(spec.entryDirection ?? '');
    setChangeoverNote(spec.changeoverNote ?? '');
    setQqOpenIdsText(authorizedQqOpenIds.join('\n'));
    setSpecDialogOpen(true);
  };

  const saveSpec = async (e: FormEvent) => {
    e.preventDefault();
    const parsedMic = micCount.trim() === '' ? null : Number(micCount.trim());
    if (parsedMic !== null && (!Number.isInteger(parsedMic) || parsedMic < 0 || parsedMic > 64)) {
      toast.error('麦克风数量须为 0–64 的整数');
      return;
    }
    setSavingSpec(true);
    try {
      const body: Record<string, unknown> = {
        productionSpec: {
          cueStart: cueStart.trim(),
          fadeOut: fadeOut.trim(),
          micCount: parsedMic,
          entryDirection: entryDirection.trim(),
          changeoverNote: changeoverNote.trim(),
        },
      };
      if (access?.canManage) {
        body.authorizedQqOpenIds = qqOpenIdsText
          .split(/[\s,，]+/)
          .map((s) => s.trim())
          .filter(Boolean);
      }
      const res = await api<{ productionSpec: StageProductionSpec; authorizedQqOpenIds: string[] }>(
        `${base}/production-spec`,
        { method: 'PATCH', body },
      );
      setSpec(res.productionSpec);
      setAuthorizedQqOpenIds(res.authorizedQqOpenIds ?? []);
      setSpecDialogOpen(false);
      toast.success('演出规格已保存');
      onChanged?.();
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setSavingSpec(false);
    }
  };

  const submitAdd = async (e: FormEvent) => {
    e.preventDefault();
    if (!newTitle.trim()) return;
    setAdding(true);
    try {
      const res = await api<{ deliverables: StageDeliverable[] }>(`${base}/deliverables`, {
        method: 'POST',
        body: {
          kind: newKind,
          title: newTitle.trim(),
          required: newRequired,
          specNote: newSpecNote.trim(),
          dueAt: newDueAt ? new Date(newDueAt).toISOString() : null,
          assigneeUserId: newAssigneeId !== 'none' ? newAssigneeId : null,
        },
      });
      setDeliverables(res.deliverables);
      setAddOpen(false);
      setNewTitle('');
      setNewSpecNote('');
      setNewDueAt('');
      setNewAssigneeId('none');
      toast.success('交付项已新增');
      onChanged?.();
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setAdding(false);
    }
  };

  const uploadCandidate = async (deliverableId: string, file: File, allowDuplicate = false) => {
    setUploadingId(deliverableId);
    try {
      const fd = new FormData();
      fd.set('file', file);
      if (allowDuplicate) fd.set('allowDuplicate', 'true');
      const res = await api<{ version: number; deliverables: StageDeliverable[] }>(
        `${base}/deliverables/${deliverableId}/versions`,
        { method: 'POST', formData: fd },
      );
      setDeliverables(res.deliverables);
      setDupRetry(null);
      toast.success(`已上传候选版 v${res.version}（等待控台试播）`);
      onChanged?.();
    } catch (err) {
      if (err instanceof ApiError && err.status === 409 && err.code === 'duplicate_file') {
        setDupRetry({ deliverableId, file, message: err.message });
        return;
      }
      toast.error((err as Error).message);
    } finally {
      setUploadingId(null);
      if (uploadInputRef.current) uploadInputRef.current.value = '';
    }
  };

  const submitCheck = async (
    deliverableId: string,
    version: number,
    checkStatus: 'passed' | 'failed',
    checkNote = '',
  ) => {
    setChecking(true);
    try {
      const res = await api<{ deliverables: StageDeliverable[] }>(
        `${base}/deliverables/${deliverableId}/check`,
        { method: 'POST', body: { version, checkStatus, checkNote } },
      );
      setDeliverables(res.deliverables);
      setFailTarget(null);
      setFailNote('');
      toast.success(checkStatus === 'passed' ? `v${version} 已标记试播通过` : `v${version} 已标记未通过`);
      onChanged?.();
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setChecking(false);
    }
  };

  const submitAdopt = async (deliverableId: string, payload: { version?: number; waive?: boolean; unwaive?: boolean; reason?: string }) => {
    setAdopting(true);
    try {
      const res = await api<{ deliverables: StageDeliverable[] }>(
        `${base}/deliverables/${deliverableId}/adopt`,
        { method: 'POST', body: payload },
      );
      setDeliverables(res.deliverables);
      setWaiveTarget(null);
      setWaiveReason('');
      toast.success(payload.waive ? '已标记免交' : payload.unwaive ? '已取消免交' : `已采纳 v${payload.version} 为正式版`);
      onChanged?.();
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setAdopting(false);
    }
  };

  const submitIssueToken = async (e: FormEvent) => {
    e.preventDefault();
    if (!tokenTarget) return;
    setIssuingToken(true);
    try {
      const res = await api<{ token: string; deliverables: StageDeliverable[] }>(
        `${base}/deliverables/${tokenTarget.id}/token`,
        {
          method: 'POST',
          body: {
            maxUploads: Number(maxUploads) || 5,
            expiresInDays: Number(expiresInDays) || 7,
          },
        },
      );
      setDeliverables(res.deliverables);
      setIssuedLink(`${window.location.origin}/s/deliverable/${res.token}`);
      toast.success('专属补交链接已生成');
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setIssuingToken(false);
    }
  };

  const doRevokeToken = async () => {
    if (!revokeTarget) return;
    try {
      const res = await api<{ deliverables: StageDeliverable[] }>(
        `${base}/deliverables/${revokeTarget.id}/token`,
        { method: 'DELETE' },
      );
      setDeliverables(res.deliverables);
      setRevokeTarget(null);
      toast.success('补交链接已吊销');
    } catch (err) {
      toast.error((err as Error).message);
    }
  };

  const copyText = async (text: string, msg = '已复制到剪贴板') => {
    try {
      await navigator.clipboard.writeText(text);
      toast.success(msg);
    } catch {
      toast.error('复制失败，请手动选中复制');
    }
  };

  const hasSpecSummary =
    spec.cueStart || spec.fadeOut || spec.micCount !== null || spec.entryDirection || spec.changeoverNote;

  return (
    <>
      <Sheet open={open} onOpenChange={onOpenChange}>
        <SheetContent side="right" className="flex w-full flex-col gap-0 p-0 sm:max-w-lg">
          <SheetHeader className="shrink-0 border-b px-5 py-4 pr-12 text-left">
            <SheetTitle className="flex flex-wrap items-center gap-2">
              {itemCode && <span className="font-mono text-sm font-normal text-muted-foreground">{itemCode}</span>}
              <span>{itemName}</span>
              <Badge variant="outline">正式件管理</Badge>
            </SheetTitle>
          </SheetHeader>

          <input
            ref={uploadInputRef}
            type="file"
            className="sr-only"
            accept="audio/*,video/*,.mp4,.mov,.webm,.m4v,.3gp,.mkv,.mp3,.wav,.ogg,.m4a,.aac,.flac,.pdf,.png,.jpg,.jpeg,.webp,.txt"
            onChange={(e) => {
              const file = e.target.files?.[0];
              const targetId = uploadTargetIdRef.current;
              if (file && targetId) void uploadCandidate(targetId, file, false);
            }}
          />

          <div className="flex-1 space-y-5 overflow-y-auto px-5 py-4">
            {loading && deliverables.length === 0 ? (
              <div className="space-y-3">
                <Skeleton className="h-20 w-full" />
                <Skeleton className="h-32 w-full" />
              </div>
            ) : (
              <>
                {/* 演出规格与 QQ 授权 */}
                <section className="space-y-2 rounded-lg border bg-muted/20 p-3.5 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <p className="font-medium text-foreground">演出技术规格与 QQ 交件授权</p>
                    {(access?.canManage || access?.isConsole) && (
                      <Button type="button" size="sm" variant="outline" className="h-7 px-2 text-xs" onClick={openSpecDialog}>
                        <SlidersHorizontal className="size-3.5" /> 编辑
                      </Button>
                    )}
                  </div>
                  {hasSpecSummary ? (
                    <dl className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                      {spec.cueStart && <div><dt className="text-muted-foreground">起播点</dt><dd>{spec.cueStart}</dd></div>}
                      {spec.fadeOut && <div><dt className="text-muted-foreground">收尾 / 淡出</dt><dd>{spec.fadeOut}</dd></div>}
                      {spec.micCount !== null && <div><dt className="text-muted-foreground">麦克风</dt><dd className="tabular-nums">{spec.micCount} 支</dd></div>}
                      {spec.entryDirection && <div><dt className="text-muted-foreground">上下场方向</dt><dd>{spec.entryDirection}</dd></div>}
                      {spec.changeoverNote && <div className="sm:col-span-2"><dt className="text-muted-foreground">换台备注</dt><dd>{spec.changeoverNote}</dd></div>}
                    </dl>
                  ) : (
                    <p className="text-muted-foreground">暂未填写起播点、麦位或上下场要求</p>
                  )}
                  {access?.canManage && (
                    <p className="border-t pt-2 text-muted-foreground">
                      已授权 QQ 私聊交件人：{authorizedQqOpenIds.length > 0 ? `${authorizedQqOpenIds.length} 人（${authorizedQqOpenIds.join('、')}）` : '仅绑定的批次/舞台管理员'}
                    </p>
                  )}
                </section>

                {/* 交付项列表 */}
                <section className="space-y-3">
                  <div className="flex items-center justify-between gap-2">
                    <p className="text-sm font-medium">正式交付清单（{deliverables.length}）</p>
                    {access?.canManage && (
                      <Button type="button" size="sm" variant="outline" onClick={() => setAddOpen(true)}>
                        <FilePlus2 className="size-4" /> 新增交付项
                      </Button>
                    )}
                  </div>

                  {deliverables.length === 0 ? (
                    <div className="rounded-lg border border-dashed py-8 text-center text-xs text-muted-foreground">
                      暂无正式交付项（录用后将自动按节目类型生成默认清单）
                    </div>
                  ) : (
                    deliverables.map((d) => {
                      const sm = STATUS_META[d.status] ?? STATUS_META.pending;
                      const adoptedVerObj = d.adoptedVersion !== null
                        ? d.versions.find((v) => v.version === d.adoptedVersion)
                        : null;
                      return (
                        <div key={d.id} className="space-y-3 rounded-lg border p-3.5">
                          <div className="flex flex-wrap items-start justify-between gap-2">
                            <div className="min-w-0 space-y-1">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="font-medium text-sm">{d.title}</span>
                                <Badge variant="outline" className="text-[11px]">{KIND_LABELS[d.kind] ?? d.kind}</Badge>
                                {!d.required && <Badge variant="secondary" className="text-[11px]">可选</Badge>}
                                <Badge variant={sm.variant}>
                                  {d.status === 'adopted' && d.adoptedVersion !== null ? `已采纳 v${d.adoptedVersion}` : sm.label}
                                </Badge>
                              </div>
                              {d.specNote && <p className="text-xs text-muted-foreground">{d.specNote}</p>}
                              {d.dueAt && <p className="text-[11px] tabular-nums text-muted-foreground">截止：{fmtLocal(d.dueAt, true)}</p>}
                              {d.status === 'waived' && d.waivedReason && (
                                <p className="text-xs text-muted-foreground">免交原因：{d.waivedReason}</p>
                              )}
                            </div>
                          </div>

                          {adoptedVerObj && (
                            <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-success/40 bg-success/10 px-3 py-2 text-xs">
                              <div className="min-w-0">
                                <p className="font-medium text-foreground">
                                  当前正式版：v{adoptedVerObj.version} · {adoptedVerObj.filename}
                                </p>
                                <p className="tabular-nums text-muted-foreground">
                                  {formatFileSize(adoptedVerObj.size)}
                                  {d.adoptedByName ? ` · 由 ${d.adoptedByName} 采纳` : ''}
                                </p>
                              </div>
                              <Button
                                type="button"
                                size="sm"
                                variant="outline"
                                className="h-7 px-2 text-xs"
                                onClick={() => void downloadFile(adoptedVerObj.fileId, adoptedVerObj.filename)}
                              >
                                <Download className="size-3.5" /> 下载正式版
                              </Button>
                            </div>
                          )}

                          {d.activeToken && access?.canManage && (
                            <div className="flex flex-wrap items-center justify-between gap-2 rounded-md bg-muted/40 px-2.5 py-2 text-xs">
                              <span className="tabular-nums text-muted-foreground">
                                补交链接有效 · 剩余 {d.activeToken.remainingUploads}/{d.activeToken.maxUploads} 次
                                {d.activeToken.expiresAt ? ` · 至 ${fmtLocal(d.activeToken.expiresAt)}` : ''}
                              </span>
                              <Button
                                type="button"
                                size="sm"
                                variant="ghost"
                                className="h-6 px-2 text-xs text-destructive"
                                onClick={() => setRevokeTarget(d)}
                              >
                                <Trash2 className="size-3" /> 吊销
                              </Button>
                            </div>
                          )}

                          {/* 交付项操作栏 */}
                          {d.status !== 'closed' && (
                            <div className="flex flex-wrap gap-1.5">
                              {(access?.canManage || access?.isConsole) && d.status !== 'waived' && (
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="outline"
                                  className="h-7 px-2.5 text-xs"
                                  disabled={uploadingId === d.id}
                                  onClick={() => {
                                    uploadTargetIdRef.current = d.id;
                                    uploadInputRef.current?.click();
                                  }}
                                >
                                  <Upload className="size-3.5" />
                                  {uploadingId === d.id ? '上传中…' : '上传候选版'}
                                </Button>
                              )}
                              {access?.canManage && d.status !== 'waived' && (
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="outline"
                                  className="h-7 px-2.5 text-xs"
                                  onClick={() => {
                                    setIssuedLink(null);
                                    setMaxUploads('5');
                                    setExpiresInDays('7');
                                    setTokenTarget(d);
                                  }}
                                >
                                  <Link2 className="size-3.5" /> {d.activeToken ? '重发补交链' : '签发补交链'}
                                </Button>
                              )}
                              {access?.canAdopt && d.status !== 'waived' && (
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="ghost"
                                  className="h-7 px-2.5 text-xs text-muted-foreground"
                                  onClick={() => {
                                    setWaiveReason('');
                                    setWaiveTarget(d);
                                  }}
                                >
                                  标记免交
                                </Button>
                              )}
                              {access?.canAdopt && d.status === 'waived' && (
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="outline"
                                  className="h-7 px-2.5 text-xs"
                                  disabled={adopting}
                                  onClick={() => void submitAdopt(d.id, { unwaive: true })}
                                >
                                  取消免交
                                </Button>
                              )}
                            </div>
                          )}

                          {/* 版本历史 */}
                          {d.versions.length > 0 && (
                            <div className="space-y-2 border-t pt-2.5">
                              <p className="text-[11px] font-medium text-muted-foreground">
                                版本记录（{d.versions.length}）
                              </p>
                              {d.versions.map((v) => {
                                const isAdopted = d.adoptedVersion === v.version;
                                const key = `${d.id}:${v.version}`;
                                const showing = previewKey === key;
                                const isAudio = v.mime.startsWith('audio/');
                                const isVideo = v.mime.startsWith('video/');
                                const isPdf = v.mime === 'application/pdf';
                                const isImage = v.mime.startsWith('image/');
                                const canInline = isAudio || isVideo || isPdf || isImage;
                                return (
                                  <div
                                    key={v.version}
                                    className={`space-y-2 rounded-md border p-2.5 text-xs ${isAdopted ? 'border-success/50 bg-success/5' : 'bg-muted/10'}`}
                                  >
                                    <div className="flex flex-wrap items-start justify-between gap-2">
                                      <div className="min-w-0 space-y-0.5">
                                        <div className="flex flex-wrap items-center gap-1.5">
                                          <span className="font-mono font-semibold">v{v.version}</span>
                                          <span className="truncate font-medium">{v.filename}</span>
                                          {isAdopted && <Badge variant="success" className="text-[10px]">采纳正式版</Badge>}
                                          <Badge variant="outline" className="text-[10px]">
                                            {SOURCE_LABELS[v.source] ?? v.source}
                                          </Badge>
                                          {v.checkStatus === 'passed' && (
                                            <Badge variant="outline" className="border-success/50 text-[10px] text-success">
                                              试播通过
                                            </Badge>
                                          )}
                                          {v.checkStatus === 'failed' && (
                                            <Badge variant="destructive" className="text-[10px]">
                                              试播未通过
                                            </Badge>
                                          )}
                                          {v.checkStatus === 'pending' && (
                                            <Badge variant="warning-soft" className="text-[10px]">
                                              待试播
                                            </Badge>
                                          )}
                                        </div>
                                        <p className="tabular-nums text-muted-foreground">
                                          {formatFileSize(v.size)} · {v.submittedByLabel} · {fmtLocal(v.submittedAt)}
                                        </p>
                                        {v.checkNote && (
                                          <p className={v.checkStatus === 'failed' ? 'text-destructive' : 'text-muted-foreground'}>
                                            核验备注：{v.checkNote}
                                            {v.checkedByName ? `（${v.checkedByName}）` : ''}
                                          </p>
                                        )}
                                      </div>
                                    </div>

                                    <div className="flex flex-wrap gap-1.5">
                                      {canInline && (
                                        <Button
                                          type="button"
                                          size="sm"
                                          variant="outline"
                                          className="h-6 px-2 text-[11px]"
                                          onClick={() => setPreviewKey(showing ? null : key)}
                                        >
                                          <Play className="size-3" /> {showing ? '收起' : '试播'}
                                        </Button>
                                      )}
                                      <Button
                                        type="button"
                                        size="sm"
                                        variant="outline"
                                        className="h-6 px-2 text-[11px]"
                                        onClick={() => void downloadFile(v.fileId, v.filename)}
                                      >
                                        <Download className="size-3" /> 下载
                                      </Button>
                                      {access?.canCheck && d.status !== 'closed' && (
                                        <>
                                          <Button
                                            type="button"
                                            size="sm"
                                            variant="outline"
                                            className="h-6 px-2 text-[11px] text-success"
                                            disabled={checking}
                                            onClick={() => void submitCheck(d.id, v.version, 'passed')}
                                          >
                                            <Check className="size-3" /> 试播通过
                                          </Button>
                                          <Button
                                            type="button"
                                            size="sm"
                                            variant="outline"
                                            className="h-6 px-2 text-[11px] text-destructive"
                                            disabled={checking}
                                            onClick={() => {
                                              setFailNote(v.checkStatus === 'failed' ? v.checkNote : '');
                                              setFailTarget({ deliverableId: d.id, version: v.version, filename: v.filename });
                                            }}
                                          >
                                            <X className="size-3" /> 不通过
                                          </Button>
                                        </>
                                      )}
                                      {access?.canAdopt && !isAdopted && v.checkStatus === 'passed' && d.status !== 'closed' && (
                                        <Button
                                          type="button"
                                          size="sm"
                                          className="h-6 px-2 text-[11px]"
                                          disabled={adopting}
                                          onClick={() => void submitAdopt(d.id, { version: v.version })}
                                        >
                                          <CheckCircle2 className="size-3" /> 采纳为正式版
                                        </Button>
                                      )}
                                    </div>

                                    {showing && (
                                      <div className="pt-1">
                                        {isAudio && <AuthMedia kind="audio" src={`/api/files/${v.fileId}?inline=1`} className="w-full" />}
                                        {isVideo && <AuthMedia kind="video" src={`/api/files/${v.fileId}?inline=1`} className="max-h-56 w-full rounded bg-black" />}
                                        {isPdf && <AuthMedia kind="pdf" src={`/api/files/${v.fileId}?inline=1`} alt={v.filename} className="h-64 w-full rounded border" />}
                                        {isImage && <InlineImagePreview fileId={v.fileId} alt={v.filename} />}
                                      </div>
                                    )}
                                  </div>
                                );
                              })}
                            </div>
                          )}
                        </div>
                      );
                    })
                  )}
                </section>
              </>
            )}
          </div>
        </SheetContent>
      </Sheet>

      {/* 编辑演出规格 / QQ 授权 */}
      <FormOverlay open={specDialogOpen} onOpenChange={setSpecDialogOpen} title="编辑演出技术规格与 QQ 授权">
        <form className="space-y-3.5" onSubmit={saveSpec}>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="spec-cue">起播点说明</Label>
              <Input id="spec-cue" value={cueStart} onChange={(e) => setCueStart(e.target.value)} placeholder="如：定格后起播" />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="spec-fade">收尾 / 淡出</Label>
              <Input id="spec-fade" value={fadeOut} onChange={(e) => setFadeOut(e.target.value)} placeholder="如：结尾 3 秒淡出" />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="spec-mic">麦克风数量</Label>
              <Input id="spec-mic" type="number" min={0} max={64} value={micCount} onChange={(e) => setMicCount(e.target.value)} placeholder="0–64" />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="spec-dir">上下场方向</Label>
              <Input id="spec-dir" value={entryDirection} onChange={(e) => setEntryDirection(e.target.value)} placeholder="如：左上右退" />
            </div>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="spec-changeover">换台备注</Label>
            <Textarea id="spec-changeover" rows={2} value={changeoverNote} onChange={(e) => setChangeoverNote(e.target.value)} />
          </div>
          {access?.canManage && (
            <div className="space-y-1.5 border-t pt-3">
              <Label htmlFor="spec-qq">授权 QQ 私聊交件人 OpenID（每行一个）</Label>
              <Textarea
                id="spec-qq"
                rows={3}
                className="font-mono text-xs"
                placeholder="填写外部演员或对接人的 QQ OpenID，仅允许其私聊提交本节目的候选正式件"
                value={qqOpenIdsText}
                onChange={(e) => setQqOpenIdsText(e.target.value)}
              />
            </div>
          )}
          <Button type="submit" className="w-full" disabled={savingSpec}>
            {savingSpec ? '保存中…' : '保存规格'}
          </Button>
        </form>
      </FormOverlay>

      {/* 新增交付项 */}
      <FormOverlay open={addOpen} onOpenChange={setAddOpen} title="新增正式交付项">
        <form className="space-y-3.5" onSubmit={submitAdd}>
          <div className="space-y-1.5">
            <Label htmlFor="deliv-kind">类型</Label>
            <Select value={newKind} onValueChange={(v) => setNewKind(v as StageDeliverableKind)}>
              <SelectTrigger id="deliv-kind">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {(Object.keys(KIND_LABELS) as StageDeliverableKind[]).map((k) => (
                  <SelectItem key={k} value={k}>{KIND_LABELS[k]}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="deliv-title">交付项名称</Label>
            <Input id="deliv-title" required placeholder="如：正式伴奏 / 灯光 Cue 表" value={newTitle} onChange={(e) => setNewTitle(e.target.value)} />
          </div>
          <div className="flex items-center gap-2">
            <Checkbox id="deliv-req" checked={newRequired} onCheckedChange={(v) => setNewRequired(v === true)} />
            <Label htmlFor="deliv-req" className="text-sm font-normal">设为必交项</Label>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="deliv-spec">格式要求说明</Label>
            <Input id="deliv-spec" placeholder="如：WAV 或 ≥320kbps MP3" value={newSpecNote} onChange={(e) => setNewSpecNote(e.target.value)} />
          </div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="deliv-due">截止时间（可选）</Label>
              <Input id="deliv-due" type="datetime-local" value={newDueAt} onChange={(e) => setNewDueAt(e.target.value)} />
            </div>
            {members.length > 0 && (
              <div className="space-y-1.5">
                <Label htmlFor="deliv-assignee">跟进负责人（可选）</Label>
                <Select value={newAssigneeId} onValueChange={setNewAssigneeId}>
                  <SelectTrigger id="deliv-assignee">
                    <SelectValue placeholder="不指定" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="none">不指定</SelectItem>
                    {members.map((m) => (
                      <SelectItem key={m.userId} value={m.userId}>{m.name}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            )}
          </div>
          <Button type="submit" className="w-full" disabled={adding}>
            {adding ? '创建中…' : '创建交付项'}
          </Button>
        </form>
      </FormOverlay>

      {/* 试播不通过原因 */}
      <FormOverlay open={!!failTarget} onOpenChange={(o) => { if (!o) setFailTarget(null); }} title="标记试播不通过">
        <form
          className="space-y-3.5"
          onSubmit={(e) => {
            e.preventDefault();
            if (!failTarget || !failNote.trim()) return;
            void submitCheck(failTarget.deliverableId, failTarget.version, 'failed', failNote.trim());
          }}
        >
          <p className="text-xs text-muted-foreground">
            版本：v{failTarget?.version} · {failTarget?.filename}
          </p>
          <div className="space-y-1.5">
            <Label htmlFor="check-fail-note">不通过原因（将显示给补交链与催补清单）</Label>
            <Textarea
              id="check-fail-note"
              required
              rows={3}
              placeholder="如：前奏静音 15 秒 / 编码无法在控台解码"
              value={failNote}
              onChange={(e) => setFailNote(e.target.value)}
            />
          </div>
          <Button type="submit" variant="destructive" className="w-full" disabled={checking || !failNote.trim()}>
            {checking ? '提交中…' : '确认不通过'}
          </Button>
        </form>
      </FormOverlay>

      {/* 免交原因 */}
      <FormOverlay open={!!waiveTarget} onOpenChange={(o) => { if (!o) setWaiveTarget(null); }} title="标记该交付项免交">
        <form
          className="space-y-3.5"
          onSubmit={(e) => {
            e.preventDefault();
            if (!waiveTarget || !waiveReason.trim()) return;
            void submitAdopt(waiveTarget.id, { waive: true, reason: waiveReason.trim() });
          }}
        >
          <p className="text-xs text-muted-foreground">交付项：{waiveTarget?.title}（将自动吊销活跃补交链接）</p>
          <div className="space-y-1.5">
            <Label htmlFor="waive-reason">免交原因</Label>
            <Input
              id="waive-reason"
              required
              placeholder="如：清唱无需伴奏 / 现场自备设备"
              value={waiveReason}
              onChange={(e) => setWaiveReason(e.target.value)}
            />
          </div>
          <Button type="submit" className="w-full" disabled={adopting || !waiveReason.trim()}>
            {adopting ? '保存中…' : '确认免交'}
          </Button>
        </form>
      </FormOverlay>

      {/* 签发专属补交链接 */}
      <FormOverlay open={!!tokenTarget} onOpenChange={(o) => { if (!o) setTokenTarget(null); }} title="签发专属补交链接">
        {issuedLink ? (
          <div className="space-y-3">
            <div className="flex items-start gap-2 rounded-md border border-warning/40 bg-warning/10 p-3 text-xs">
              <ShieldAlert className="mt-0.5 size-4 shrink-0 text-warning" />
              <span>该链接仅针对「{tokenTarget?.title}」开放上传（不提供历史已采纳件下载），原文仅展示本次，请立即复制发送给对接人。</span>
            </div>
            <div className="flex gap-2">
              <Input readOnly value={issuedLink} className="font-mono text-xs" />
              <Button type="button" size="sm" onClick={() => void copyText(issuedLink, '补交链接已复制')}>
                <Copy className="size-4" /> 复制
              </Button>
            </div>
            <Button type="button" variant="outline" className="w-full" onClick={() => setTokenTarget(null)}>
              完成
            </Button>
          </div>
        ) : (
          <form className="space-y-3.5" onSubmit={submitIssueToken}>
            <p className="text-xs text-muted-foreground">
              交付项：{tokenTarget?.title}（重发会立即吊销旧链接）
            </p>
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <Label htmlFor="tok-max">最大上传次数</Label>
                <Input id="tok-max" type="number" min={1} max={50} value={maxUploads} onChange={(e) => setMaxUploads(e.target.value)} />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="tok-days">有效天数</Label>
                <Input id="tok-days" type="number" min={1} max={60} value={expiresInDays} onChange={(e) => setExpiresInDays(e.target.value)} />
              </div>
            </div>
            <Button type="submit" className="w-full" disabled={issuingToken}>
              {issuingToken ? '生成中…' : '生成链接'}
            </Button>
          </form>
        )}
      </FormOverlay>

      {/* 重复文件确认 */}
      <AlertDialog open={!!dupRetry} onOpenChange={(o) => { if (!o) setDupRetry(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>检测到重复文件</AlertDialogTitle>
            <AlertDialogDescription>{dupRetry?.message}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction onClick={() => dupRetry && void uploadCandidate(dupRetry.deliverableId, dupRetry.file, true)}>
              仍然上传
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* 吊销补交链确认 */}
      <AlertDialog open={!!revokeTarget} onOpenChange={(o) => { if (!o) setRevokeTarget(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>吊销补交链接</AlertDialogTitle>
            <AlertDialogDescription>
              确定吊销「{revokeTarget?.title}」当前的补交链接？未完成的上传也会被中断。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction onClick={() => void doRevokeToken()}>吊销</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
