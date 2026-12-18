import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { toast } from 'sonner';
import { api } from '../api/client';
import { useAuth } from '../auth';
import type { PersonalInvitePreview, User } from '../types';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { DemoViewSwitcher } from '../components/DemoBanner';

type AuthenticatedPreview = PersonalInvitePreview & {
  contacts: User['contacts']; alreadyMember: boolean; currentRoleName: string | null;
};
type SessionResult = { token: string; refreshToken: string; user: User; trialExpiresAt?: string; projectId?: string };

export default function PersonalInvite() {
  const auth = useAuth();
  const navigate = useNavigate();
  const [token, setToken] = useState('');
  const [paste, setPaste] = useState('');
  const [preview, setPreview] = useState<PersonalInvitePreview | null>(null);
  const [authenticated, setAuthenticated] = useState<AuthenticatedPreview | null>(null);
  const [form, setForm] = useState({ name: '', email: '', password: '', inviteCode: '' });
  const [register, setRegister] = useState(true);
  const [mergeContacts, setMergeContacts] = useState(true);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [reload, setReload] = useState(0);
  const trial = auth.user?.isTrial || !!auth.trialExpiresAt;

  useEffect(() => {
    const readFragment = () => {
      const hash = window.location.hash.slice(1);
      if (!hash) return;
      window.history.replaceState(window.history.state, '', '/invite/person');
      setToken(hash);
    };
    readFragment();
    window.addEventListener('hashchange', readFragment);
    return () => window.removeEventListener('hashchange', readFragment);
  }, []);
  useEffect(() => {
    if (!token || auth.loading) return;
    let current = true;
    setError('');
    setPreview(null);
    setAuthenticated(null);
    const load = async () => {
      const response = await api<{ invite: PersonalInvitePreview }>('/api/public/invites/preview', { body: { token } });
      if (!current) return;
      setPreview(response.invite);
      setForm((previous) => ({ ...previous, name: response.invite.name }));
      if (auth.user && !trial) {
        const { invite } = await api<{ invite: AuthenticatedPreview }>('/api/invites/preview-personal-authenticated', { body: { token } });
        if (current) { setMergeContacts(true); setAuthenticated(invite); }
      }
    };
    void load().catch((e: Error) => { if (current) setError(e.message); });
    return () => { current = false; };
  }, [token, auth.user?.id, auth.loading, trial, reload]);

  const usePaste = () => {
    const candidate = paste.trim().match(/(?:#|^)([a-f0-9]{64})(?:\s|$)/)?.[1];
    if (!candidate) { setError('请粘贴收到的完整邀请链接或 64 位口令'); return; }
    setPaste('');
    setToken(candidate);
    setReload((n) => n + 1);
  };

  const submit = async () => {
    setBusy(true);
    setError('');
    try {
      if (authenticated && auth.user) {
        const result = await api<{ projectId: string; contactsSyncWarning: boolean }>('/api/invites/accept-personal', {
          body: { token, mergeContacts, expectedProfileVersion: authenticated.profileVersion },
        });
        if (result.contactsSyncWarning) toast.warning('已加入活动，联系方式可在个人资料中手动补填');
        navigate('/p/' + result.projectId, { replace: true });
      } else if (!auth.user) {
        const result = register
          ? await api<SessionResult>('/api/auth/register-with-invite', { body: { ...form, token } })
          : await api<SessionResult>('/api/auth/login', { body: { email: form.email, password: form.password } });
        auth.login(result.token, result.user, result.trialExpiresAt, result.refreshToken);
        setForm((previous) => ({ ...previous, password: '', inviteCode: '' }));
        if (result.projectId) navigate('/p/' + result.projectId, { replace: true });
      }
    } catch (e) {
      const message = (e as Error).message;
      setError(message);
      if (message.includes('重新确认')) { setAuthenticated(null); setReload((n) => n + 1); toast.warning(message); }
    } finally { setBusy(false); }
  };
  return (
    <main className="mx-auto max-w-xl space-y-5 px-4 py-8">
      <DemoViewSwitcher stay />
      <h1 className="editorial-title">活动专属邀请</h1>
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      {token && !preview && !error && <p role="status" className="text-sm text-muted-foreground">正在读取邀请…</p>}
      {(!preview && (!token || error)) && <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); usePaste(); }}>
        <label className="block text-sm">链接不完整？请粘贴收到的完整邀请链接或口令
          <Input className="min-h-11" autoComplete="off" value={paste} onChange={(e) => setPaste(e.target.value)} />
        </label>
        <Button className="min-h-11" type="submit">读取邀请</Button>
      </form>}
      {preview && <>
        <section className="editorial-list"><div className="editorial-row space-y-2">
          <h2 className="editorial-heading">{preview.projectName}</h2>
          <p>{preview.name} · {preview.roleName}</p>
          {preview.duty && <p className="text-sm text-muted-foreground">{preview.duty}</p>}
          <p className="text-sm text-muted-foreground">有效至 {new Date(preview.expiresAt).toLocaleString('zh-CN')}</p>
        </div></section>
        {trial ? <div className="space-y-2 rounded bg-warning-soft p-3 text-warning-soft-foreground">
          <p>当前为试用账号，不能绑定正式活动档案。</p>
          <Button className="min-h-11" variant="outline" onClick={auth.logout}>退出试用并继续</Button>
        </div> : auth.user ? <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
          <p>当前账号 · {auth.user.name}（{auth.user.email}）</p>
          {authenticated?.alreadyMember && <p className="text-sm text-muted-foreground">当前活动角色 · {authenticated.currentRoleName}</p>}
          {!!authenticated?.contacts.length && <div className="editorial-list">
            {authenticated.contacts.map((c, i) => <p className="editorial-row text-sm" key={i}>{c.platform} · {c.value}</p>)}
            <label className="editorial-row flex min-h-11 items-center gap-2 text-sm">
              <input type="checkbox" checked={mergeContacts} onChange={(e) => setMergeContacts(e.target.checked)} />
              同步导入以上联系方式至我的个人资料，保留已有项
            </label>
          </div>}
          <Button className="min-h-11" disabled={busy || !authenticated} type="submit">确认接受并绑定</Button>
        </form> : !auth.loading && <>
          <div className="flex flex-wrap gap-2">
            <Button className="min-h-11" variant={register ? 'secondary' : 'ghost'} onClick={() => setRegister(true)}>注册新账号并加入</Button>
            <Button className="min-h-11" variant={register ? 'ghost' : 'secondary'} onClick={() => setRegister(false)}>已有账号登录并绑定</Button>
          </div>
          <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
            {register && <label className="block text-sm">姓名<Input className="min-h-11" required value={form.name} maxLength={120} onChange={(e) => setForm({ ...form, name: e.target.value })} /></label>}
            <label className="block text-sm">邮箱<Input className="min-h-11" type="email" required autoComplete="email" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} /></label>
            <label className="block text-sm">密码<Input className="min-h-11" type="password" minLength={register ? 8 : undefined} required autoComplete={register ? 'new-password' : 'current-password'} value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} /></label>
            {register && !preview.allowDirectRegister && <label className="block text-sm">系统邀请码<Input className="min-h-11" required value={form.inviteCode} onChange={(e) => setForm({ ...form, inviteCode: e.target.value })} /></label>}
            <Button className="min-h-11" disabled={busy} type="submit">{busy ? '正在处理…' : register ? '注册并加入' : '登录并查看绑定详情'}</Button>
          </form>
        </>}
      </>}
    </main>
  );
}
