import { useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';

const SLIDES = [
  {
    title: '欢迎使用 ANON',
    body: '专为展会、演出与同人企划团队打造的活动全流程协作工具。\n\n在这里，一场活动就是一本独立协作册，按「看板、待办、财务、物料、账号、现场、工具、人员」清晰分章；界面按成员角色权限动态裁剪，只呈现与你相关的板块。',
  },
  {
    title: '从筹备到复用的完整闭环',
    body: '1. 多场统筹：顶部「今天待我处理」跨活动聚合待办与确认，往届结构可一键预览复制到下一届\n2. 组队排期：在「人员」花名册直接录入全体岗位与临时协作者，用开展倒排追踪待办进度\n3. 钱物收口：记账补凭证留痕、固化结算快照发脱敏个人对账单；50 稿批量上传与送印分批验收\n4. 现场与舞台：舞台审片定稿免计时查表、离线现场模式打卡、失物扫码公开查找',
  },
  {
    title: '随时查阅图文帮助中心',
    body: '点击头像菜单中的「帮助中心」，即可按角色场景或筹备全流程查阅 13 章图文手册，支持多关键词全文检索、一键复制指令与分享小节直链。\n\n接下来用一分钟带你快速认清各处入口（可随时跳过）。',
  },
];

export function OnboardingDialog({
  open,
  onSkip,
  onStartTour,
}: {
  open: boolean;
  onSkip: () => void;
  onStartTour: () => void;
}) {
  const [idx, setIdx] = useState(0);
  useEffect(() => { if (open) setIdx(0); }, [open]);
  const last = idx === SLIDES.length - 1;
  return (
    <Dialog open={open} onOpenChange={(o) => !o && onSkip()}>
      <DialogContent className="sm:max-w-md" onInteractOutside={(e) => e.preventDefault()}>
        <DialogHeader>
          <DialogTitle>{SLIDES[idx].title}</DialogTitle>
          <DialogDescription className="sr-only">新手引导 {idx + 1}/{SLIDES.length}</DialogDescription>
        </DialogHeader>
        <p className="whitespace-pre-line text-sm leading-6">{SLIDES[idx].body}</p>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Button variant="ghost" size="sm" onClick={onSkip}>跳过</Button>
          {last ? (
            <Button size="sm" onClick={onStartTour}>开始导览</Button>
          ) : (
            <Button size="sm" onClick={() => setIdx(idx + 1)}>下一步</Button>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
