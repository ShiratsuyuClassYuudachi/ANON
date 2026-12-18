import { setTokens } from '../api/client';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '../auth';
import { RotateCcw } from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';

/** 演示环境横幅：标注数据为示例 + 一键还原种子数据（版式复制 TrialBanner） */
export default function DemoBanner() {
  const [resetting, setResetting] = useState(false);
  if (import.meta.env.VITE_DEMO !== 'true') return null;
  return (
    <div data-demo-banner className="mb-3 flex flex-wrap items-center justify-between gap-x-3 gap-y-1 rounded-lg border border-warning/40 bg-warning-soft px-3 py-2">
      <div className="flex min-w-0 flex-1 items-start gap-2">
        <Badge variant="secondary" className="bg-warning/20 text-warning-soft-foreground">演示</Badge>
        <p className="text-xs leading-relaxed text-warning-soft-foreground">当前为示例数据，所做修改仅保留在本标签页内</p>
      </div>
      <Button
        size="sm"
        variant="outline"
        className="ml-auto"
        disabled={resetting}
        onClick={async () => {
          if (import.meta.env.VITE_DEMO !== 'true' || resetting) return;
          setResetting(true);
          try {
            const { resetDemo } = await import('../demo/install');
            await resetDemo();
            location.reload();
          } catch {
            toast.error('演示文件清理失败，请重试还原示例数据');
            setResetting(false);
          }
        }}
      >
        <RotateCcw aria-hidden="true" className="size-3.5" /> {resetting ? '正在还原…' : '还原示例数据'}
      </Button>
      <DemoViewSwitcher />
    </div>
  );
}

export function DemoViewSwitcher({ stay = false }: { stay?: boolean }) {
  const auth = useAuth();
  const navigate = useNavigate();
  if (import.meta.env.VITE_DEMO !== 'true') return null;
  const choose = async (view: import('../demo/install').DemoView) => {
    try {
      const { switchDemoView } = await import('../demo/install');
      const session = switchDemoView(view);
      if (!session) {
        if (stay) auth.logout();
        else {
          // 访客进入公开页时重载当前标签页，演示库会按已保存的访客身份恢复。
          setTokens(null, null);
          window.location.replace('/invite/person');
        }
        return;
      }
      auth.login(session.token, session.user, null, session.refreshToken);
      if (!stay) navigate('/p/p-demo?tab=members', { replace: true });
    } catch (e) {
      toast.error((e as Error).message);
    }
  };
  return <div className="flex flex-wrap items-center gap-1" aria-label="演示视角切换">
    <span className="text-xs text-muted-foreground">演示视角</span>
    <Button className="min-h-11" size="sm" variant="ghost" onClick={() => void choose('host')}>主办</Button>
    <Button className="min-h-11" size="sm" variant="ghost" onClick={() => void choose('guest')}>未登录访客</Button>
    <Button className="min-h-11" size="sm" variant="ghost" onClick={() => void choose('existing')}>已有活动成员</Button>
    <Button className="min-h-11" size="sm" variant="ghost" onClick={() => void choose('registered')}>刚注册的新成员</Button>
  </div>;
}
