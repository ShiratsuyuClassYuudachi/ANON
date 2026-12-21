import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { Link, useParams } from 'react-router-dom';
import { ArrowLeft, ArrowRight, CheckCircle2, Copy, ExternalLink, Plus, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { ApiError, clearPublicStageUploadCache, publicApi } from '../api/client';
import { fmtLocal } from '../lib/datetime';
import { ModeToggle, StylePicker } from '../theme';
import type { PublicStageFormResponse, PublicStageItem } from '../types';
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
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';

const STEPS = ['节目信息', '演员与对接', '试演视频', '核对提交'] as const;

interface ParticipantRow {
  cn: string;
  contact: string;
}

export default function PublicStageForm() {
  const { token = '' } = useParams<{ token: string }>();
  const uploadStorageKey = `anon-stage-upload:form:${token}`;
  const stepHeadingRef = useRef<HTMLHeadingElement>(null);
  const clientSubIdRef = useRef<string>(crypto.randomUUID());

  const [meta, setMeta] = useState<PublicStageFormResponse | null>(null);
  const [loadErr, setLoadErr] = useState<{ status: number; message: string } | null>(null);
  const [step, setStep] = useState(0);

  // 表单字段
  const [name, setName] = useState('');
  const [programType, setProgramType] = useState('');
  const [durationRaw, setDurationRaw] = useState('');
  const [confirmedDurationMin, setConfirmedDurationMin] = useState<number | null>(null);
  const [unavailableSlotsRaw, setUnavailableSlotsRaw] = useState('');
  const [minChangeoverRaw, setMinChangeoverRaw] = useState('');
  const [propsNote, setPropsNote] = useState('');
  const [venueNote, setVenueNote] = useState('');
  const [note, setNote] = useState('');

  const [contactName, setContactName] = useState('');
  const [contactValue, setContactValue] = useState('');
  const [participants, setParticipants] = useState<ParticipantRow[]>([{ cn: '', contact: '' }]);

  const [auditionChoice, setAuditionChoice] = useState<'upload' | 'external_link'>('upload');
  const [uploadId, setUploadId] = useState<string | null>(null);
  const [uploadedFileName, setUploadedFileName] = useState<string | null>(null);
  const [uploadedFileSize, setUploadedFileSize] = useState<number | null>(null);
  const [auditionUrl, setAuditionUrl] = useState('');
  const [auditionNote, setAuditionNote] = useState('');

  const [agreedPrivacy, setAgreedPrivacy] = useState(false);

  // 校验与状态
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [announceText, setAnnounceText] = useState('');
  const [durationConfirm, setDurationConfirm] = useState<{ raw: string; ceilMin: number } | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [submitted, setSubmitted] = useState<{
    code: string;
    receiptToken: string | null;
    item: PublicStageItem;
    deduplicated: boolean;
  } | null>(null);

  const errNameId = useId();
  const errDurationId = useId();
  const errContactNameId = useId();
  const errContactValId = useId();
  const errAuditionId = useId();
  const errPrivacyId = useId();

  useEffect(() => {
    let active = true;
    publicApi<PublicStageFormResponse>(`/api/public/stage-forms/${token}`)
      .then((res) => {
        if (!active) return;
        setMeta(res);
        setProgramType(res.formConfig.allowedProgramTypes[0] ?? '');
        setAuditionChoice(res.formConfig.auditionMode === 'external_link' ? 'external_link' : 'upload');
      })
      .catch((e) => {
        if (!active) return;
        const status = e instanceof ApiError ? e.status : 0;
        setLoadErr({ status, message: (e as Error).message || '报名链接无法打开' });
      });
    return () => {
      active = false;
    };
  }, [token]);

  const moveToStep = (next: number) => {
    setStep(next);
    setTimeout(() => stepHeadingRef.current?.focus(), 0);
  };

  const announce = (msg: string) => {
    setAnnounceText('');
    setTimeout(() => setAnnounceText(msg), 60);
  };

  const clearError = (key: string) => {
    setErrors((prev) => {
      if (!prev[key]) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
  };

  const focusField = (id: string) => {
    const el = document.getElementById(id);
    if (el) el.focus();
  };

  const validateStep1 = (allowPromptConfirm: boolean): number | null => {
    const nextErrs: Record<string, string> = {};
    if (!name.trim()) nextErrs.name = '请填写节目名称';
    const dur = parseStageDurationInput(durationRaw);
    if (!dur.valid || dur.minutes === null) nextErrs.duration = dur.error ?? '时长格式无效';

    if (Object.keys(nextErrs).length > 0) {
      setErrors((prev) => ({ ...prev, ...nextErrs }));
      if (nextErrs.name) {
        announce(nextErrs.name);
        focusField('pub-name');
      } else if (nextErrs.duration) {
        announce(nextErrs.duration);
        focusField('pub-duration');
      }
      return null;
    }

    if (dur.needsConfirm && allowPromptConfirm && confirmedDurationMin !== dur.minutes) {
      setDurationConfirm({ raw: dur.rawDisplay, ceilMin: dur.minutes! });
      return null;
    }
    return dur.minutes;
  };

  const validateStep2 = (): boolean => {
    const nextErrs: Record<string, string> = {};
    if (!contactName.trim()) nextErrs.contactName = '请填写主要对接人称呼';
    if (!contactValue.trim()) nextErrs.contactValue = '请填写微信/QQ/手机号等联系方式';
    if (Object.keys(nextErrs).length > 0) {
      setErrors((prev) => ({ ...prev, ...nextErrs }));
      if (nextErrs.contactName) {
        announce(nextErrs.contactName);
        focusField('pub-contact-name');
      } else if (nextErrs.contactValue) {
        announce(nextErrs.contactValue);
        focusField('pub-contact-val');
      }
      return false;
    }
    return true;
  };

  const validateStep3 = (): boolean => {
    const mode = meta?.formConfig.auditionMode ?? 'both';
    const effective = mode === 'both' ? auditionChoice : mode;
    if (effective === 'upload' && !uploadId) {
      setErrors((prev) => ({ ...prev, audition: '请先上传试演音视频文件并等待上传完成' }));
      announce('请先上传试演音视频文件并等待上传完成');
      return false;
    }
    if (effective === 'external_link') {
      const s = auditionUrl.trim();
      if (!s || !/^https?:\/\//i.test(s)) {
        setErrors((prev) => ({ ...prev, audition: '请填写完整的 http:// 或 https:// 试演视频链接' }));
        announce('请填写完整的视频外链');
        focusField('pub-audition-url');
        return false;
      }
    }
    clearError('audition');
    return true;
  };

  const handleNext = () => {
    if (step === 0) {
      const mins = validateStep1(true);
      if (mins !== null) {
        setConfirmedDurationMin(mins);
        moveToStep(1);
      }
    } else if (step === 1) {
      if (validateStep2()) moveToStep(2);
    } else if (step === 2) {
      if (validateStep3()) moveToStep(3);
    }
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    if (!agreedPrivacy) {
      setErrors((prev) => ({ ...prev, privacy: '请先勾选同意隐私与留存说明' }));
      announce('请先勾选同意隐私与留存说明');
      focusField('pub-privacy');
      return;
    }
    const mins = confirmedDurationMin ?? parseStageDurationInput(durationRaw).minutes;
    if (!mins) {
      moveToStep(0);
      return;
    }
    const mode = meta?.formConfig.auditionMode ?? 'both';
    const effective = mode === 'both' ? auditionChoice : mode;

    setSubmitting(true);
    try {
      const res = await publicApi<{
        deduplicated: boolean;
        code: string;
        item: PublicStageItem;
        receiptToken: string | null;
      }>(`/api/public/stage-forms/${token}`, {
        method: 'POST',
        body: {
          clientSubmissionId: clientSubIdRef.current,
          name: name.trim(),
          programType,
          durationMin: mins,
          primaryContact: { name: contactName.trim(), contact: contactValue.trim() },
          participants: participants
            .map((p) => ({ cn: p.cn.trim(), contact: p.contact.trim() }))
            .filter((p) => p.cn),
          constraints: {
            unavailableSlots: unavailableSlotsRaw
              .split(/[;,；，\n]+/)
              .map((s) => s.trim())
              .filter(Boolean),
            minChangeoverMin: minChangeoverRaw.trim() ? Number(minChangeoverRaw) : null,
            propsNote: propsNote.trim(),
            venueNote: venueNote.trim(),
          },
          note: note.trim(),
          ...(effective === 'upload'
            ? { auditionUploadId: uploadId }
            : { auditionUrl: auditionUrl.trim(), auditionNote: auditionNote.trim() }),
        },
      });
      clearPublicStageUploadCache(uploadStorageKey);
      setSubmitted(res);
      toast.success(`报名成功，编号 ${res.code}`);
    } catch (err) {
      toast.error((err as Error).message || '提交失败，请重试');
      announce((err as Error).message || '提交失败');
    } finally {
      setSubmitting(false);
    }
  };

  const receiptUrl = submitted?.receiptToken ? `${window.location.origin}/s/receipt/${submitted.receiptToken}` : null;

  const copyReceipt = async () => {
    if (!receiptUrl) return;
    try {
      await navigator.clipboard.writeText(receiptUrl);
      toast.success('已复制私人回执链接');
    } catch {
      toast.error('复制失败，请长按链接手动复制');
    }
  };

  const fv = meta?.formConfig.fieldVisibility;
  const effectiveAuditionMode = meta?.formConfig.auditionMode === 'both' ? auditionChoice : (meta?.formConfig.auditionMode ?? 'upload');
  const programTypes = meta?.formConfig.allowedProgramTypes ?? [];

  return (
    <main className="editorial min-h-dvh bg-background pb-16">
      <div className="mx-auto flex w-full max-w-lg items-center justify-end gap-1 px-4 pt-3">
        <StylePicker />
        <ModeToggle />
      </div>

      <div aria-live="polite" className="sr-only">
        {announceText}
      </div>

      <div className="mx-auto w-full max-w-lg space-y-6 px-4 pb-10 pt-2">
        <div className="flex justify-center">
          <Logo />
        </div>

        {loadErr ? (
          <Card className="editorial-card">
            <CardContent className="space-y-2 py-10 text-center">
              <p className="text-lg font-semibold">
                {loadErr.status === 410 ? '该报名链接已关闭或作废' : '无法打开报名表'}
              </p>
              <p className="text-sm text-muted-foreground">{loadErr.message}</p>
            </CardContent>
          </Card>
        ) : !meta ? (
          <Card className="editorial-card">
            <CardContent className="py-10 text-center text-sm text-muted-foreground">正在加载报名表…</CardContent>
          </Card>
        ) : meta.deadlinePassed ? (
          <Card className="editorial-card">
            <CardContent className="space-y-2 py-10 text-center">
              <p className="text-sm text-muted-foreground">{meta.projectName}</p>
              <h1 className="text-xl font-semibold">{meta.batchName}</h1>
              <Badge variant="warning-soft">已截止</Badge>
              <p className="text-sm text-muted-foreground">
                本批次已于 {fmtLocal(meta.formConfig.submitDeadlineAt!, true)} 截止报名，如有疑问请联系活动负责人。
              </p>
            </CardContent>
          </Card>
        ) : submitted ? (
          <Card className="editorial-card">
            <CardContent className="space-y-5 py-8 text-center">
              <div className="flex justify-center">
                <CheckCircle2 className="size-12 text-success" aria-hidden="true" />
              </div>
              <div className="space-y-1">
                <p className="text-sm text-muted-foreground">{meta.projectName} · {meta.batchName}</p>
                <h1 className="text-xl font-semibold">报名已提交</h1>
                <p className="text-xs text-muted-foreground">请记住你的节目编号并妥善保存下方私人回执链接</p>
              </div>

              <div className="rounded-lg border bg-muted/30 py-4">
                <p className="text-xs text-muted-foreground">节目编号</p>
                <p className="mt-1 font-mono text-4xl font-bold tracking-tight tabular-nums">{submitted.code}</p>
              </div>

              <div className="space-y-2 text-left text-sm">
                <p><span className="text-muted-foreground">节目名：</span>{submitted.item.name}</p>
                <p><span className="text-muted-foreground">预计时长：</span>{submitted.item.durationMin} 分钟</p>
              </div>

              {receiptUrl ? (
                <div className="space-y-2 rounded-lg border border-warning/40 bg-warning/5 p-3.5 text-left">
                  <p className="text-xs font-medium">私人回执链接（仅展示一次，请勿外传）</p>
                  <Input readOnly value={receiptUrl} aria-label="私人回执链接" className="font-mono text-xs" />
                  <div className="flex flex-wrap gap-2">
                    <Button type="button" size="sm" className="min-h-11 flex-1" onClick={() => void copyReceipt()}>
                      <Copy className="size-4" /> 复制回执链接
                    </Button>
                    <Button type="button" size="sm" variant="outline" className="min-h-11 flex-1" asChild>
                      <Link to={`/s/receipt/${submitted.receiptToken}`}>
                        <ExternalLink className="size-4" /> 打开我的回执
                      </Link>
                    </Button>
                  </div>
                </div>
              ) : (
                <p className="text-xs text-muted-foreground">
                  已检测到重复提交，本次未重复建档，请使用首次提交时保存的私人回执链接。
                </p>
              )}
            </CardContent>
          </Card>
        ) : (
          <>
            <header className="space-y-1 text-center">
              <p className="text-sm text-muted-foreground">{meta.projectName}</p>
              <h1 className="text-balance text-2xl font-semibold tracking-tight">{meta.batchName}</h1>
              {meta.formConfig.submitDeadlineAt && (
                <p className="text-xs text-muted-foreground tabular-nums">
                  截止时间：{fmtLocal(meta.formConfig.submitDeadlineAt, true)}
                </p>
              )}
            </header>

            <nav aria-label="报名步骤">
              <ol className="grid grid-cols-4 gap-1.5 text-center text-xs">
                {STEPS.map((label, idx) => {
                  const active = idx === step;
                  const done = idx < step;
                  return (
                    <li
                      key={label}
                      aria-current={active ? 'step' : undefined}
                      className={`rounded-md border px-1 py-2 font-medium transition-colors ${
                        active
                          ? 'border-primary bg-primary/10 text-primary'
                          : done
                            ? 'border-success/40 bg-success/5 text-foreground'
                            : 'text-muted-foreground'
                      }`}
                    >
                      <span className="tabular-nums">{idx + 1}. </span>
                      <span>{label}</span>
                    </li>
                  );
                })}
              </ol>
            </nav>

            <Card className="editorial-card">
              <CardContent className="pt-6">
                <form onSubmit={handleSubmit} noValidate className="space-y-5">
                  <h2 ref={stepHeadingRef} tabIndex={-1} className="text-lg font-semibold outline-none">
                    第 {step + 1} 步：{STEPS[step]}
                  </h2>

                  {step === 0 && (
                    <div className="space-y-4">
                      <div className="space-y-1.5">
                        <Label htmlFor="pub-name">
                          节目名称 <span className="text-destructive" aria-hidden="true">*</span>
                        </Label>
                        <Input
                          id="pub-name"
                          name="name"
                          required
                          enterKeyHint="next"
                          className="min-h-12 text-base"
                          value={name}
                          aria-invalid={errors.name ? 'true' : 'false'}
                          aria-describedby={errors.name ? errNameId : undefined}
                          onChange={(e) => {
                            setName(e.target.value);
                            if (e.target.value.trim()) clearError('name');
                          }}
                          onBlur={() => {
                            if (!name.trim()) setErrors((prev) => ({ ...prev, name: '请填写节目名称' }));
                          }}
                          placeholder="例如：星光夜曲翻唱"
                        />
                        {errors.name && (
                          <p id={errNameId} className="text-xs text-destructive">
                            {errors.name}
                          </p>
                        )}
                      </div>

                      {programTypes.length > 0 && (
                        programTypes.length <= 5 ? (
                          <fieldset className="space-y-2">
                            <legend className="text-sm font-medium">节目类型</legend>
                            <div className="flex flex-wrap gap-2">
                              {programTypes.map((pt) => (
                                <label
                                  key={pt}
                                  className={`flex min-h-11 cursor-pointer items-center gap-2 rounded-md border px-3 text-sm ${
                                    programType === pt ? 'border-primary bg-primary/5 font-medium' : ''
                                  }`}
                                >
                                  <input
                                    type="radio"
                                    name="programType"
                                    value={pt}
                                    checked={programType === pt}
                                    onChange={() => setProgramType(pt)}
                                    className="size-4 accent-primary"
                                  />
                                  <span>{pt}</span>
                                </label>
                              ))}
                            </div>
                          </fieldset>
                        ) : (
                          <div className="space-y-1.5">
                            <Label htmlFor="pub-type">节目类型</Label>
                            <select
                              id="pub-type"
                              name="programType"
                              value={programType}
                              onChange={(e) => setProgramType(e.target.value)}
                              className="flex min-h-12 w-full rounded-md border border-input bg-background px-3 text-base"
                            >
                              {programTypes.map((pt) => (
                                <option key={pt} value={pt}>
                                  {pt}
                                </option>
                              ))}
                            </select>
                          </div>
                        )
                      )}

                      <div className="space-y-1.5">
                        <Label htmlFor="pub-duration">
                          预计时长（分钟） <span className="text-destructive" aria-hidden="true">*</span>
                        </Label>
                        <Input
                          id="pub-duration"
                          name="duration"
                          required
                          enterKeyHint="next"
                          className="min-h-12 text-base tabular-nums"
                          value={durationRaw}
                          aria-invalid={errors.duration ? 'true' : 'false'}
                          aria-describedby={errors.duration ? errDurationId : undefined}
                          onChange={(e) => {
                            setDurationRaw(e.target.value);
                            setConfirmedDurationMin(null);
                            clearError('duration');
                          }}
                          onBlur={() => {
                            if (!durationRaw.trim()) return;
                            const d = parseStageDurationInput(durationRaw);
                            if (!d.valid) setErrors((prev) => ({ ...prev, duration: d.error ?? '时长格式无效' }));
                          }}
                          placeholder="如 5 或 4:30"
                        />
                        <p className="text-xs text-muted-foreground">
                          可填整数分钟或分:秒；非整数将在下一步弹窗由你确认向上取整。
                        </p>
                        {errors.duration && (
                          <p id={errDurationId} className="text-xs text-destructive">
                            {errors.duration}
                          </p>
                        )}
                      </div>

                      {fv?.showUnavailableSlots && (
                        <div className="space-y-1.5">
                          <Label htmlFor="pub-slots">不可上场时段（可选，逗号分隔）</Label>
                          <Input
                            id="pub-slots"
                            className="min-h-12 text-base"
                            value={unavailableSlotsRaw}
                            onChange={(e) => setUnavailableSlotsRaw(e.target.value)}
                            placeholder="如 13:00-14:00，上午"
                          />
                        </div>
                      )}

                      {fv?.showMinChangeover && (
                        <div className="space-y-1.5">
                          <Label htmlFor="pub-changeover">最短换装间隔（分钟，可选）</Label>
                          <Input
                            id="pub-changeover"
                            inputMode="numeric"
                            className="min-h-12 text-base tabular-nums"
                            value={minChangeoverRaw}
                            onChange={(e) => setMinChangeoverRaw(e.target.value)}
                            placeholder="如 10"
                          />
                        </div>
                      )}

                      {fv?.showPropsNote && (
                        <div className="space-y-1.5">
                          <Label htmlFor="pub-props">道具需求（可选）</Label>
                          <Input
                            id="pub-props"
                            className="min-h-12 text-base"
                            value={propsNote}
                            onChange={(e) => setPropsNote(e.target.value)}
                            placeholder="如 2 把折椅、需开场摆道具"
                          />
                        </div>
                      )}

                      {fv?.showVenueNote && (
                        <div className="space-y-1.5">
                          <Label htmlFor="pub-venue">场地 / 灯光要求（可选）</Label>
                          <Input
                            id="pub-venue"
                            className="min-h-12 text-base"
                            value={venueNote}
                            onChange={(e) => setVenueNote(e.target.value)}
                            placeholder="如 需要暗场起、手持麦 2 支"
                          />
                        </div>
                      )}

                      {fv?.showNote && (
                        <div className="space-y-1.5">
                          <Label htmlFor="pub-note">备注（可选）</Label>
                          <Textarea
                            id="pub-note"
                            rows={2}
                            className="text-base"
                            value={note}
                            onChange={(e) => setNote(e.target.value)}
                            placeholder="其他需要告知舞台组的说明"
                          />
                        </div>
                      )}
                    </div>
                  )}

                  {step === 1 && (
                    <div className="space-y-4">
                      <div className="space-y-1.5">
                        <Label htmlFor="pub-contact-name">
                          主要对接人姓名 / CN <span className="text-destructive" aria-hidden="true">*</span>
                        </Label>
                        <Input
                          id="pub-contact-name"
                          required
                          autoComplete="name"
                          enterKeyHint="next"
                          className="min-h-12 text-base"
                          value={contactName}
                          aria-invalid={errors.contactName ? 'true' : 'false'}
                          aria-describedby={errors.contactName ? errContactNameId : undefined}
                          onChange={(e) => {
                            setContactName(e.target.value);
                            if (e.target.value.trim()) clearError('contactName');
                          }}
                          onBlur={() => {
                            if (!contactName.trim()) setErrors((prev) => ({ ...prev, contactName: '请填写主要对接人称呼' }));
                          }}
                          placeholder="负责人 CN 或姓名"
                        />
                        {errors.contactName && (
                          <p id={errContactNameId} className="text-xs text-destructive">
                            {errors.contactName}
                          </p>
                        )}
                      </div>

                      <div className="space-y-1.5">
                        <Label htmlFor="pub-contact-val">
                          主要联系方式（QQ / 微信 / 手机） <span className="text-destructive" aria-hidden="true">*</span>
                        </Label>
                        <Input
                          id="pub-contact-val"
                          required
                          autoCorrect="off"
                          autoCapitalize="none"
                          spellCheck={false}
                          enterKeyHint="next"
                          className="min-h-12 text-base"
                          value={contactValue}
                          aria-invalid={errors.contactValue ? 'true' : 'false'}
                          aria-describedby={errors.contactValue ? errContactValId : undefined}
                          onChange={(e) => {
                            setContactValue(e.target.value);
                            if (e.target.value.trim()) clearError('contactValue');
                          }}
                          onBlur={() => {
                            if (!contactValue.trim()) setErrors((prev) => ({ ...prev, contactValue: '请填写联系方式' }));
                          }}
                          placeholder="仅用于舞台审核与排练对接，不对外公开"
                        />
                        {errors.contactValue && (
                          <p id={errContactValId} className="text-xs text-destructive">
                            {errors.contactValue}
                          </p>
                        )}
                      </div>

                      <div className="space-y-2 border-t pt-3">
                        <div className="flex items-center justify-between">
                          <Label className="text-sm font-medium">同台演员 / 参与者（可选）</Label>
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            onClick={() => setParticipants((prev) => [...prev, { cn: '', contact: '' }])}
                          >
                            <Plus className="size-4" /> 添加演员
                          </Button>
                        </div>
                        <div className="space-y-2">
                          {participants.map((p, idx) => (
                            <div key={idx} className="flex items-center gap-2">
                              <Input
                                aria-label={`演员 ${idx + 1} CN`}
                                className="min-h-11 flex-1 text-base"
                                placeholder="CN"
                                value={p.cn}
                                onChange={(e) =>
                                  setParticipants((prev) =>
                                    prev.map((row, i) => (i === idx ? { ...row, cn: e.target.value } : row)),
                                  )
                                }
                              />
                              <Input
                                aria-label={`演员 ${idx + 1} 联系方式`}
                                autoCorrect="off"
                                autoCapitalize="none"
                                spellCheck={false}
                                className="min-h-11 flex-1 text-base"
                                placeholder="联系方式（选填）"
                                value={p.contact}
                                onChange={(e) =>
                                  setParticipants((prev) =>
                                    prev.map((row, i) => (i === idx ? { ...row, contact: e.target.value } : row)),
                                  )
                                }
                              />
                              {participants.length > 1 && (
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="icon"
                                  aria-label={`移除演员 ${idx + 1}`}
                                  onClick={() => setParticipants((prev) => prev.filter((_, i) => i !== idx))}
                                >
                                  <Trash2 className="size-4" />
                                </Button>
                              )}
                            </div>
                          ))}
                        </div>
                      </div>
                    </div>
                  )}

                  {step === 2 && (
                    <div className="space-y-4">
                      {meta.formConfig.auditionMode === 'both' && (
                        <fieldset className="space-y-2">
                          <legend className="text-sm font-medium">选择提交方式</legend>
                          <div className="grid grid-cols-2 gap-2">
                            <label
                              className={`flex min-h-12 cursor-pointer items-center gap-2 rounded-md border px-3 text-sm ${
                                auditionChoice === 'upload' ? 'border-primary bg-primary/5 font-medium' : ''
                              }`}
                            >
                              <input
                                type="radio"
                                name="auditionChoice"
                                value="upload"
                                checked={auditionChoice === 'upload'}
                                onChange={() => {
                                  setAuditionChoice('upload');
                                  clearError('audition');
                                }}
                                className="size-4 accent-primary"
                              />
                              <span>直接上传文件</span>
                            </label>
                            <label
                              className={`flex min-h-12 cursor-pointer items-center gap-2 rounded-md border px-3 text-sm ${
                                auditionChoice === 'external_link' ? 'border-primary bg-primary/5 font-medium' : ''
                              }`}
                            >
                              <input
                                type="radio"
                                name="auditionChoice"
                                value="external_link"
                                checked={auditionChoice === 'external_link'}
                                onChange={() => {
                                  setAuditionChoice('external_link');
                                  clearError('audition');
                                }}
                                className="size-4 accent-primary"
                              />
                              <span>填写视频外链</span>
                            </label>
                          </div>
                        </fieldset>
                      )}

                      {effectiveAuditionMode === 'upload' ? (
                        <StageMediaUploader
                          token={token}
                          storageKey={uploadStorageKey}
                          maxFileMb={meta.limits.maxFileMb}
                          maxFileBytes={meta.limits.maxFileBytes}
                          allowedExtensions={meta.limits.allowedExtensions}
                          uploadedFileName={uploadedFileName}
                          uploadedFileSize={uploadedFileSize}
                          onUploaded={(res) => {
                            setUploadId(res.uploadId);
                            setUploadedFileName(res.fileName);
                            setUploadedFileSize(res.fileSize);
                            clearError('audition');
                          }}
                          onCleared={() => {
                            setUploadId(null);
                            setUploadedFileName(null);
                            setUploadedFileSize(null);
                          }}
                        />
                      ) : (
                        <div className="space-y-3">
                          <div className="space-y-1.5">
                            <Label htmlFor="pub-audition-url">
                              试演视频链接 <span className="text-destructive" aria-hidden="true">*</span>
                            </Label>
                            <Input
                              id="pub-audition-url"
                              type="url"
                              autoCorrect="off"
                              autoCapitalize="none"
                              spellCheck={false}
                              className="min-h-12 text-base"
                              value={auditionUrl}
                              aria-invalid={errors.audition ? 'true' : 'false'}
                              aria-describedby={errors.audition ? errAuditionId : undefined}
                              onChange={(e) => {
                                setAuditionUrl(e.target.value);
                                clearError('audition');
                              }}
                              placeholder="https://www.bilibili.com/video/..."
                            />
                          </div>
                          <div className="space-y-1.5">
                            <Label htmlFor="pub-audition-note">提取码 / 观看说明（可选）</Label>
                            <Input
                              id="pub-audition-note"
                              className="min-h-12 text-base"
                              value={auditionNote}
                              onChange={(e) => setAuditionNote(e.target.value)}
                              placeholder="如提取码 abcd，或从 01:20 开始看"
                            />
                          </div>
                        </div>
                      )}

                      {errors.audition && (
                        <p id={errAuditionId} role="alert" className="text-xs text-destructive">
                          {errors.audition}
                        </p>
                      )}
                    </div>
                  )}

                  {step === 3 && (
                    <div className="space-y-4">
                      <dl className="space-y-2.5 rounded-lg border bg-muted/20 p-4 text-sm">
                        <div className="flex justify-between gap-2">
                          <dt className="text-muted-foreground">节目名称</dt>
                          <dd className="text-right font-medium">{name}</dd>
                        </div>
                        <div className="flex justify-between gap-2">
                          <dt className="text-muted-foreground">类型 / 时长</dt>
                          <dd className="text-right tabular-nums">
                            {programType || '未填'} · {confirmedDurationMin ?? parseStageDurationInput(durationRaw).minutes} 分钟
                          </dd>
                        </div>
                        <div className="flex justify-between gap-2">
                          <dt className="text-muted-foreground">主要对接人</dt>
                          <dd className="text-right">{contactName} · {contactValue}</dd>
                        </div>
                        <div className="flex justify-between gap-2">
                          <dt className="text-muted-foreground">演员人数</dt>
                          <dd className="text-right tabular-nums">
                            {participants.filter((p) => p.cn.trim()).length} 位
                          </dd>
                        </div>
                        <div className="flex justify-between gap-2">
                          <dt className="text-muted-foreground">试演视频</dt>
                          <dd className="max-w-[60%] truncate text-right">
                            {effectiveAuditionMode === 'upload'
                              ? `${uploadedFileName ?? ''}${uploadedFileSize ? `（${formatFileSize(uploadedFileSize)}）` : ''}`
                              : auditionUrl}
                          </dd>
                        </div>
                      </dl>

                      <div className="space-y-2 rounded-lg border bg-background p-3.5 text-xs text-muted-foreground">
                        <p className="font-medium text-foreground">隐私与留存说明（留存 {meta.formConfig.retentionDays} 天）</p>
                        <p className="text-pretty leading-relaxed">{meta.formConfig.privacyNotice}</p>
                      </div>

                      <div className="space-y-1">
                        <label htmlFor="pub-privacy" className="flex min-h-11 cursor-pointer items-start gap-2.5 text-sm">
                          <Checkbox
                            id="pub-privacy"
                            checked={agreedPrivacy}
                            aria-invalid={errors.privacy ? 'true' : 'false'}
                            aria-describedby={errors.privacy ? errPrivacyId : undefined}
                            onCheckedChange={(v) => {
                              setAgreedPrivacy(v === true);
                              if (v === true) clearError('privacy');
                            }}
                            className="mt-0.5"
                          />
                          <span>我已阅读并同意上述隐私与资料留存说明</span>
                        </label>
                        {errors.privacy && (
                          <p id={errPrivacyId} role="alert" className="text-xs text-destructive">
                            {errors.privacy}
                          </p>
                        )}
                      </div>
                    </div>
                  )}

                  <div className="flex items-center justify-between gap-2 border-t pt-4">
                    {step > 0 ? (
                      <Button
                        type="button"
                        variant="outline"
                        className="min-h-12 px-4"
                        onClick={() => moveToStep(step - 1)}
                      >
                        <ArrowLeft className="size-4" /> 上一步
                      </Button>
                    ) : (
                      <span />
                    )}

                    {step < STEPS.length - 1 ? (
                      <Button type="button" className="min-h-12 px-6" onClick={handleNext}>
                        下一步 <ArrowRight className="size-4" />
                      </Button>
                    ) : (
                      <Button type="submit" disabled={submitting} className="min-h-12 px-6">
                        {submitting ? '提交中…' : '确认提交报名'}
                      </Button>
                    )}
                  </div>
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
              你填写了「{durationConfirm?.raw}」，舞台报名按向上取整计为{' '}
              <strong className="text-foreground">{durationConfirm?.ceilMin} 分钟</strong>。确认后将以 {durationConfirm?.ceilMin}{' '}
              分钟继续填报。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>返回修改</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                if (!durationConfirm) return;
                setDurationRaw(String(durationConfirm.ceilMin));
                setConfirmedDurationMin(durationConfirm.ceilMin);
                setDurationConfirm(null);
                moveToStep(1);
              }}
            >
              确认按 {durationConfirm?.ceilMin} 分钟
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </main>
  );
}
