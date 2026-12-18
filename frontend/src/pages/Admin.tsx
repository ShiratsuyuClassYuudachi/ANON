import { useEffect, useState } from 'react';
import { Copy } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '../api/client';
import { useAuth } from '../auth';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';

interface InviteCode {
  id: string;
  code: string;
  used: boolean;
  usedAt: string | null;
  createdAt: string | null;
}

export default function Admin() {
  const { user } = useAuth();
  const [codes, setCodes] = useState<InviteCode[]>([]);
  const [loadFailed, setLoadFailed] = useState(false);
  const [grants, setGrants] = useState<{ users: { id: string; name: string; email: string; isSuperAdmin: boolean; allowed: boolean }[];
    projects: { id: string; name: string; allowed: boolean }[] } | null>(null);
  const [updating, setUpdating] = useState(false);
  const [custom, setCustom] = useState('');

  const load = () =>
    api<{ inviteCodes: InviteCode[] }>('/api/admin/invite-codes').then((d) => {
      setCodes(d.inviteCodes);
      setLoadFailed(false);
    });
  const loadGrants = () => api<NonNullable<typeof grants>>('/api/admin/direct-invites').then(setGrants);
  const changeGrant = async (kind: 'users' | 'projects', id: string, allowed: boolean) => {
    setUpdating(true);
    try {
      await api(`/api/admin/${kind}/${id}/direct-invite`, { method: 'PATCH', body: kind === 'users'
        ? { canIssueDirectRegisterInvite: allowed } : { allowDirectRegisterInvite: allowed } });
      await loadGrants();
      toast.success('免码授权已更新');
    } catch (e) { toast.error((e as Error).message); }
    finally { setUpdating(false); }
  };
  useEffect(() => {
    if (!user?.isSuperAdmin) return;
    loadGrants().catch((e: Error) => toast.error(e.message));
    load().catch((e) => {
      setLoadFailed(true);
      toast.error((e as Error).message);
    });
  }, [user?.isSuperAdmin]);

  if (!user?.isSuperAdmin) return <p className="text-sm text-destructive">仅超级管理员可访问此页面</p>;

  const create = async () => {
    try {
      await api('/api/admin/invite-codes', { body: custom ? { code: custom } : {} });
      setCustom('');
      await load();
    } catch (e) {
      toast.error((e as Error).message);
    }
  };

  return (
    <div className="space-y-4">
      <h1 className="editorial-title">邀请码管理</h1>
      <div className="flex flex-wrap items-center gap-2 sm:flex-nowrap">
          <Input
            className="flex-1"
            aria-label="自定义邀请码" placeholder="输入自定义邀请码，留空则随机生成"
            value={custom}
            onChange={(e) => setCustom(e.target.value)}
          />
          <Button onClick={create}>生成邀请码</Button>
      </div>
      {loadFailed ? (
        <div className="flex flex-col items-center gap-3 py-12 text-center">
          <p className="text-sm text-destructive">加载邀请码失败</p>
          <Button
            onClick={() =>
              load().catch((e) => {
                setLoadFailed(true);
                toast.error((e as Error).message);
              })
            }
          >
            重试
          </Button>
        </div>
      ) : (
        <div className="editorial-list">
        {codes.map((c) => (
          <div key={c.id} className="editorial-row flex flex-wrap items-center gap-3">
              <code className="min-w-0 rounded bg-muted px-2 py-0.5 wrap-anywhere">{c.code}</code>
              {c.used ? (
                <Badge variant="secondary">已使用</Badge>
              ) : (
                <Badge variant="outline" className="border-success text-success">
                  可用
                </Badge>
              )}
              <span className="ml-auto text-sm text-muted-foreground">
                创建于 {c.createdAt?.slice(0, 10) ?? '-'}
              </span>
              {!c.used && (
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label="复制邀请码"
                  onClick={() => {
                    navigator.clipboard?.writeText(c.code).then(
                      () => toast.success('已复制'),
                      () => toast.error('复制失败'),
                    );
                  }}
                >
                  <Copy className="size-4" />
                </Button>
              )}
          </div>
        ))}
        </div>
      )}
      <section className="space-y-3">
        <h2 className="editorial-heading">专属邀请免码授权</h2>
        {!grants ? <Button variant="outline" onClick={() => void loadGrants().catch((e: Error) => toast.error(e.message))}>加载授权列表</Button> : <>
          <h3 className="editorial-subheading">正式账号</h3>
          <div className="editorial-list">{grants.users.map((u) => <div className="editorial-row flex flex-wrap items-center justify-between gap-2" key={u.id}>
            <span className="wrap-anywhere">{u.name} · {u.email}</span>
            <Button variant="outline" className="min-h-11" disabled={updating || u.isSuperAdmin} onClick={() => void changeGrant('users', u.id, !u.allowed)}>
              {u.isSuperAdmin ? '超管已授权' : u.allowed ? '撤销授权' : '授予免码资格'}
            </Button>
          </div>)}</div>
          <h3 className="editorial-subheading">正式活动</h3>
          <div className="editorial-list">{grants.projects.map((p) => <div className="editorial-row flex flex-wrap items-center justify-between gap-2" key={p.id}>
            <span>{p.name}</span><Button variant="outline" className="min-h-11" disabled={updating} onClick={() => void changeGrant('projects', p.id, !p.allowed)}>
              {p.allowed ? '撤销授权' : '授予免码资格'}
            </Button>
          </div>)}</div>
        </>}
      </section>
    </div>
  );
}
