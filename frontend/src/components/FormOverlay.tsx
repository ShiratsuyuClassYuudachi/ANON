import type { ReactNode } from 'react';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: string;
  size?: 'wide';
  children: ReactNode;
}

/** 各「新建/编辑」表单弹层容器。统一浮动居中 Dialog：底部 Sheet 在移动端会被虚拟键盘盖住输入区。 */
export function FormOverlay({ open, onOpenChange, title, description, size, children }: Props) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent data-form-overlay="" {...(!description && { 'aria-describedby': undefined })} className={`max-h-[85dvh] overflow-y-auto overscroll-contain ${size === 'wide' ? 'sm:max-w-3xl' : 'sm:max-w-lg'}`}>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          {description && <DialogDescription>{description}</DialogDescription>}
        </DialogHeader>
        {children}
      </DialogContent>
    </Dialog>
  );
}
