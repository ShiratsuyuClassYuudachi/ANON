import { useRef, useState, type FormEvent } from 'react';
import { Paperclip, Upload, X } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '@/api/client';
import { FormOverlay } from '@/components/FormOverlay';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { formatCents } from '@/lib/financeMoney';
import type { TransactionItem } from '@/types';

interface Props {
  path: string;
  tx: TransactionItem | null;
  onClose: () => void;
  onAttached: () => Promise<void>;
}

export default function FinanceAttachDialog({ path, tx, onClose, onAttached }: Props) {
  const [files, setFiles] = useState<File[]>([]);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);

  const resetAndClose = () => {
    setFiles([]);
    setReason('');
    setErr('');
    onClose();
  };

  const handleFiles = (list: FileList | null) => {
    const next = list ? Array.from(list) : [];
    if (!next.length) return;
    setFiles((prev) => [...prev, ...next].slice(0, 10));
    setErr('');
    if (inputRef.current) inputRef.current.value = '';
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!tx || busy || !files.length) return;
    setBusy(true);
    setErr('');
    try {
      const form = new FormData();
      for (const file of files) form.append('files', file);
      if (reason.trim()) form.set('reason', reason.trim());
      await api(`${path}/${tx.id}/attachments`, { formData: form });
      toast.success(`已向原账目补传 ${files.length} 份凭证`);
      await onAttached();
      resetAndClose();
    } catch (error) {
      const msg = (error as Error).message || '凭证上传失败，请重试';
      setErr(msg);
      toast.error(msg);
    } finally {
      setBusy(false);
    }
  };

  return (
    <FormOverlay
      open={!!tx}
      onOpenChange={(open) => { if (!open && !busy) resetAndClose(); }}
      title="原账补传凭证"
      description={tx ? `挂载到原账目：${tx.note || (tx.type === 'income' ? '收入' : '支出')}（¥${formatCents(tx.amountCents)}），不会新建重复账目。` : undefined}
    >
      <form onSubmit={submit} className="space-y-3">
        {err && (
          <p role="alert" className="rounded bg-destructive-soft p-2.5 text-xs text-destructive-soft-foreground">
            {err}（已选文件已保留，可直接点击重试，不会重复建账）
          </p>
        )}
        <div className="space-y-1.5">
          <Label htmlFor="attach-receipt-files">选择凭证图片或文件（单次最多 10 份）</Label>
          <Input
            ref={inputRef}
            id="attach-receipt-files"
            type="file"
            multiple
            className="min-h-11"
            disabled={busy}
            onChange={(e) => handleFiles(e.target.files)}
          />
        </div>

        {files.length > 0 && (
          <ul className="space-y-1 rounded-md border bg-muted/30 p-2 text-xs">
            {files.map((file, idx) => (
              <li key={`${file.name}-${file.size}-${idx}`} className="flex items-center justify-between gap-2">
                <span className="flex min-w-0 items-center gap-1.5">
                  <Paperclip className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                  <span className="truncate">{file.name}</span>
                </span>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label={`移除 ${file.name}`}
                  disabled={busy}
                  onClick={() => setFiles((prev) => prev.filter((_, i) => i !== idx))}
                >
                  <X className="size-3.5" aria-hidden="true" />
                </Button>
              </li>
            ))}
          </ul>
        )}

        <div className="space-y-1.5">
          <Label htmlFor="attach-receipt-reason">补充说明（选填）</Label>
          <Input
            id="attach-receipt-reason"
            placeholder="例如：补传支付宝转账截图 / 印厂电子发票"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            maxLength={500}
            disabled={busy}
          />
        </div>

        <div className="flex flex-wrap justify-end gap-2">
          <Button type="button" variant="outline" className="min-h-11" disabled={busy} onClick={resetAndClose}>
            取消
          </Button>
          <Button type="submit" className="min-h-11" disabled={busy || !files.length}>
            <Upload className="size-4" aria-hidden="true" />
            {busy ? '上传中…' : `确认补传（${files.length}）`}
          </Button>
        </div>
      </form>
    </FormOverlay>
  );
}
