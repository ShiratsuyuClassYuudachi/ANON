import { useState } from 'react';
import { MoreHorizontal, Plus } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '../../api/client';
import { useAuth } from '../../auth';
import type { PersonRosterItem, PersonStatus, ProjectDetail, User } from '../../types';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Badge } from '@/components/ui/badge';
import { FormOverlay } from '@/components/FormOverlay';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from '@/components/ui/alert-dialog';

interface Props {
  project: ProjectDetail;
  people: PersonRosterItem[];
  grantableRoles: string[];
  myPermissions: string[];
  onChanged: () => Promise<void>;
}

type Profile = { name: string; roleName: string; duty: string; contacts: User['contacts'] };
type BatchRow = Profile & { row: number; error?: string };
const financeLabel = { pool: '参与公款池', excluded: '不参与公款池', subsidy_only: '仅领补贴', conflict: '分账规则待核对' };
const statusLabel: Record<PersonStatus, string> = {
  bound: '已绑定', unbound: '未绑定', pending: '待加入', archived: '已归档', left: '已离项',
};
const emptyProfile = (roleName = ''): Profile => ({ name: '', roleName, duty: '', contacts: [] });
const selectClass = 'min-h-11 w-full rounded-md border bg-background px-3 text-sm';
type Panel = 'profile' | 'batch' | 'invite' | 'general' | 'link' | null;

export default function MembersTab({ project, people, grantableRoles, myPermissions, onChanged }: Props) {
  const { user, trialExpiresAt } = useAuth();
  const trial = user?.isTrial || !!trialExpiresAt || project.isTrial;
  const canManage = myPermissions.includes('project:manage') || myPermissions.includes('member:manage');
  const base = '/api/projects/' + project.id;
  const external = base + '/external-members';
  const memoryKey = `anon-last-roster-role:${user?.id}:${project.id}`;
  const defaultRole = () => {
    const remembered = localStorage.getItem(memoryKey);
    if (remembered === '' || (remembered && grantableRoles.includes(remembered))) return remembered;
    return [...project.roles].sort((a, b) => a.permissions.length - b.permissions.length)
      .find((r) => grantableRoles.includes(r.name))?.name ?? '';
  };
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState('');
  const [panel, setPanel] = useState<Panel>(null);
  const [person, setPerson] = useState<PersonRosterItem | null>(null);
  const [profile, setProfile] = useState(emptyProfile());
  const [rows, setRows] = useState<BatchRow[]>([]);
  const [paste, setPaste] = useState('');
  const [batchMode, setBatchMode] = useState<'paste' | 'grid'>('paste');
  const [batchKey, setBatchKey] = useState('');
  const [target, setTarget] = useState('');
  const [hours, setHours] = useState('72');
  const [url, setUrl] = useState('');
  const [txCount, setTxCount] = useState(0);
  const [explicitRule, setExplicitRule] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [remove, setRemove] = useState<PersonRosterItem | null>(null);
  const [busy, setBusy] = useState(false);

  const run = async (fn: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    try { await fn(); } catch (error) { toast.error((error as Error).message); }
    finally { setBusy(false); }
  };
  const open = (type: Panel, item: PersonRosterItem | null = null) => {
    setPanel(type); setPerson(item); setTarget(''); setUrl(''); setConfirm(false); setTxCount(0); setExplicitRule(false);
    setProfile(item ? { name: item.name, duty: item.duty, roleName: item.roleName, contacts: item.contacts } : emptyProfile(defaultRole()));
  };
  const close = () => { setPanel(null); setUrl(''); };
  const role = project.roles.find((r) => r.name === profile.roleName);
  const highPrivilege = role?.permissions.some((p) => p.endsWith(':manage'));
  const openInvite = (item: PersonRosterItem) => {
    open('invite', item);
    const role = project.roles.find((r) => r.name === item.roleName);
    setHours(role?.permissions.some((p) => p.endsWith(':manage')) ? '24' : '72');
  };
  const change = async (path: string, method: string, body?: unknown) => {
    await api(path, { method, body });
    await onChanged();
  };
  const saveProfile = (again: boolean) => run(async () => {
    if (person?.kind === 'user') await change(base + '/members/' + person.id, 'PATCH', { roleName: profile.roleName, duty: profile.duty });
    else if (person) await change(external + '/' + person.id, 'PATCH', profile);
    else {
      await change(external, 'POST', profile);
      localStorage.setItem(memoryKey, profile.roleName);
    }
    toast.success('人员资料已保存');
    if (again) setProfile(emptyProfile(profile.roleName));
    else close();
  });
  const newBatch = () => { setRows([]); setPaste(''); setBatchMode('paste'); setBatchKey(crypto.randomUUID()); open('batch'); };
  const parsePaste = () => {
    const lines = paste.trim().split(/\r?\n/).filter((line) => line.trim()).map((line) => line.split(line.includes('\t') ? '\t' : ',').map((c) => c.trim()));
    const header = lines[0]?.[0] === '姓名' ? lines.shift() : undefined;
    return lines.map((cells, row) => {
      const at = (name: string, index: number) => cells[header ? header.indexOf(name) : index] ?? '';
      const contacts = [{ platform: 'QQ', value: at('QQ', 3) }, { platform: '电话', value: at('电话', 4) }].filter((c) => c.value);
      return { row: row + 1, name: at('姓名', 0), roleName: at('角色', 1), duty: at('岗位', 2), contacts };
    });
  };
  const sendBatch = () => run(async () => {
    if (!rows.length || rows.length > 100) throw new Error('每批可录入 1 至 100 人');
    const result = await api<{ results: { rowIndex: number; status: string; error?: { message: string } }[]; summary: { created: number } }>(
      external + '/batch', { body: { idempotencyKey: batchKey, items: rows.map(({ row, error, ...item }) => item) } },
    );
    const failed = result.results.flatMap((r) => r.error ? [{ ...rows[r.rowIndex], error: r.error.message }] : []);
    setRows(failed);
    setBatchKey(crypto.randomUUID());
    toast.success(`已录入 ${result.summary.created} 人${failed.length ? `，${failed.length} 行待修正` : ''}`);
    await onChanged();
    if (!failed.length) close();
  });
  const copy = (text: string) => run(async () => { await navigator.clipboard.writeText(text); toast.success('已复制'); });
  const normalized = query.trim().toLowerCase();
  const visible = people.filter((p) =>
    (filter === 'archived' ? p.status === 'archived' || p.status === 'left'
      : filter ? p.status === filter : p.status !== 'archived' && p.status !== 'left') &&
    [p.name, p.email, p.roleName, p.duty, ...p.contacts.map((c) => c.value)].some((value) => value?.toLowerCase().includes(normalized)),
  );
  const rolePicker = (value: string, setValue: (name: string) => void, blank: string) => (
    <select aria-label="角色" className={selectClass} value={value} onChange={(e) => setValue(e.target.value)}>
      <option value="">{blank}</option>
      {grantableRoles.map((name) => <option key={name}>{name}</option>)}
    </select>
  );
  const setRole = (roleName: string) => setProfile({ ...profile, roleName });

  return (
    <div data-tour="tab-members" className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="editorial-heading">人员</h1>
        {canManage && <div className="flex flex-wrap items-center gap-2">
          <Button className="min-h-11" onClick={() => open('profile')}><Plus className="size-4" />录入人员</Button>
          <Button className="min-h-11" variant="outline" onClick={newBatch}>批量录入</Button>
          <DropdownMenu><DropdownMenuTrigger asChild><Button className="size-11" size="icon" variant="ghost" aria-label="更多人员操作"><MoreHorizontal /></Button></DropdownMenuTrigger>
            <DropdownMenuContent align="end"><DropdownMenuItem onSelect={() => { open('general'); setHours('72'); }}>通用邀请链接</DropdownMenuItem></DropdownMenuContent>
          </DropdownMenu>
        </div>}
      </div>
      <Input className="min-h-11" aria-label="搜索人员" placeholder="搜索姓名、岗位、联系方式" value={query} onChange={(e) => setQuery(e.target.value)} />
      <div className="flex flex-wrap gap-1">
        {(['', 'bound', 'unbound', 'pending', 'archived'] as const).map((value) =>
          <Button key={value} variant={value === filter ? 'secondary' : 'ghost'} aria-pressed={value === filter} className="min-h-11 rounded-full" onClick={() => setFilter(value)}>
            {value ? statusLabel[value] : '全部'}
          </Button>)}
      </div>
      <div className="editorial-list">
        {!visible.length && <p className="py-8 text-center text-sm text-muted-foreground">没有符合条件的人员</p>}
        {visible.map((p) => <article className="editorial-row grid gap-2 sm:grid-cols-[minmax(0,2fr)_minmax(0,1fr)_auto] sm:items-center" key={p.personKey}>
          <div className="min-w-0">
            <p className="wrap-anywhere font-medium">{p.name} <Badge variant="outline">{statusLabel[p.status]}</Badge>{p.financeBadge && <Badge variant="outline" className={p.inactiveFinanceRule || p.financeBadge === 'conflict' ? 'ml-1 bg-warning-soft text-warning-soft-foreground' : 'ml-1'}>
              {p.inactiveFinanceRule && p.financeBadge !== 'conflict' ? '规则仍生效' : financeLabel[p.financeBadge]}
            </Badge>}</p>
            {p.email && <p className="wrap-anywhere text-sm text-muted-foreground">{p.email}</p>}
            {p.contacts.map((c, i) => <p className="wrap-anywhere text-sm text-muted-foreground" key={i}>{c.platform} · {c.value}</p>)}
          </div>
          <div className="wrap-anywhere text-sm"><p>{p.roleName || '暂不指定'}</p>{p.duty && <p className="text-muted-foreground">{p.duty}</p>}
            {p.invitation && <p className="text-muted-foreground">有效至 {new Date(p.invitation.expiresAt).toLocaleString('zh-CN')}</p>}</div>
          {canManage && (!p.roleName || grantableRoles.includes(p.roleName) || p.status === 'archived') && p.status !== 'left' &&
            <div className="flex flex-wrap gap-1 sm:justify-end">
              {(p.status === 'unbound' || p.status === 'pending') && !trial &&
                <Button variant="outline" className="min-h-11" onClick={() => openInvite(p)}>{p.status === 'pending' ? '重新生成邀请' : '生成邀请'}</Button>}
              {p.status === 'archived' ?
                <Button variant="outline" className="min-h-11" onClick={() => void run(() => change(external + '/' + p.id, 'PATCH', { archived: false }))}>恢复</Button> :
                <DropdownMenu>
                  <DropdownMenuTrigger asChild><Button className="size-11" size="icon" variant="ghost" aria-label={`${p.name}的操作`}><MoreHorizontal /></Button></DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    <DropdownMenuItem onSelect={() => open('profile', p)}>编辑</DropdownMenuItem>
                    {p.status === 'pending' && <DropdownMenuItem onSelect={() => void run(() => change(external + '/' + p.id + '/invitation', 'DELETE'))}>撤销邀请</DropdownMenuItem>}
                    {p.kind === 'external' && <>
                      <DropdownMenuItem onSelect={() => void run(async () => {
                        const history = await api<{ txCount: number; hasExplicitFinanceRule: boolean }>(external + '/' + p.id + '/link-check');
                        open('link', p); setTxCount(history.txCount); setExplicitRule(history.hasExplicitFinanceRule);
                      })}>手动关联账号</DropdownMenuItem>
                      <DropdownMenuItem onSelect={() => setRemove(p)}>归档</DropdownMenuItem>
                    </>}
                    {p.kind === 'user' && p.id !== user?.id && <DropdownMenuItem onSelect={() => setRemove(p)}>移出活动</DropdownMenuItem>}
                  </DropdownMenuContent>
                </DropdownMenu>}
            </div>}
        </article>)}
      </div>
      <FormOverlay open={panel === 'profile'} onOpenChange={(value) => !value && close()} title={person ? '编辑人员' : '录入人员'}>
        <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); void saveProfile(false); }}>
          {person?.kind !== 'user' && <label className="block text-sm">姓名<Input autoFocus required maxLength={120} value={profile.name} onChange={(e) => setProfile({ ...profile, name: e.target.value })} /></label>}
          <label className="block text-sm">角色{rolePicker(profile.roleName, setRole, '暂不指定')}</label>
          <label className="block text-sm">岗位<Input maxLength={500} value={profile.duty} onChange={(e) => setProfile({ ...profile, duty: e.target.value })} /></label>
          {person?.kind !== 'user' && <>
            <p className="text-xs text-muted-foreground">岗位会展示在公开邀请页，请勿填写电话或其他私人联系方式。</p>
            {profile.contacts.map((c, i) => <div className="flex gap-2" key={i}>
              <Input aria-label="联系方式平台" required maxLength={50} placeholder="平台" value={c.platform} onChange={(e) => setProfile({ ...profile, contacts: profile.contacts.map((item, j) => j === i ? { ...item, platform: e.target.value } : item) })} />
              <Input aria-label="联系方式内容" required maxLength={300} placeholder="内容" value={c.value} onChange={(e) => setProfile({ ...profile, contacts: profile.contacts.map((item, j) => j === i ? { ...item, value: e.target.value } : item) })} />
              <Button type="button" variant="ghost" className="min-h-11" onClick={() => setProfile({ ...profile, contacts: profile.contacts.filter((_, j) => j !== i) })}>移除</Button>
            </div>)}
            {profile.contacts.length < 20 && <Button type="button" variant="outline" className="min-h-11" onClick={() => setProfile({ ...profile, contacts: [...profile.contacts, { platform: '', value: '' }] })}>添加联系方式</Button>}
          </>}
          <div className="flex flex-wrap justify-end gap-2">
            {!person && <Button type="submit" variant="outline" className="min-h-11" disabled={busy} onClick={(e) => {
              if (!e.currentTarget.form?.reportValidity()) return;
              e.preventDefault(); void saveProfile(true);
            }}>保存并继续添加</Button>}
            <Button type="submit" className="min-h-11" disabled={busy}>保存</Button>
          </div>
        </form>
      </FormOverlay>
      <FormOverlay size="wide" open={panel === 'batch'} onOpenChange={(value) => !value && close()} title="批量录入">
        <div className="flex gap-2">
          <Button variant={batchMode === 'paste' ? 'secondary' : 'ghost'} onClick={() => setBatchMode('paste')}>粘贴表格</Button>
          <Button variant={batchMode === 'grid' ? 'secondary' : 'ghost'} onClick={() => setBatchMode('grid')}>逐行录入</Button>
        </div>
        {batchMode === 'paste' ? <>
          <Textarea aria-label="人员表格" value={paste} onChange={(e) => setPaste(e.target.value)} placeholder={'姓名\t角色\t岗位\tQQ\t电话'} rows={6} />
          <Button onClick={() => { setRows(parsePaste()); setBatchKey(crypto.randomUUID()); setBatchMode('grid'); }}>预览</Button>
        </> : <>
          {rows.map((r, i) => {
            const duplicate = people.some((p) => p.name === r.name) || rows.some((other, j) => j !== i && other.name === r.name);
            const update = (data: Partial<BatchRow>) => {
              setRows(rows.map((row, j) => j === i ? { ...row, ...data, error: undefined } : row));
              setBatchKey(crypto.randomUUID());
            };
            return <div className="editorial-row space-y-2" key={r.row}>
              <div className="grid gap-2 sm:grid-cols-3">
                <Input aria-label={`第 ${r.row} 行姓名`} value={r.name} onChange={(e) => update({ name: e.target.value })} placeholder="姓名" />
                {rolePicker(r.roleName, (roleName) => update({ roleName }), '暂不指定')}
                <Input aria-label={`第 ${r.row} 行岗位`} value={r.duty} onChange={(e) => update({ duty: e.target.value })} placeholder="岗位" />
              </div>
              <div className="grid gap-2 sm:grid-cols-2">
                {['QQ', '电话'].map((platform) => <Input key={platform} aria-label={`第 ${r.row} 行${platform}`} placeholder={platform}
                  value={r.contacts.find((c) => c.platform === platform)?.value ?? ''} onChange={(e) => update({
                    contacts: [...r.contacts.filter((c) => c.platform !== platform), ...(e.target.value ? [{ platform, value: e.target.value }] : [])],
                  })} />)}
              </div>
              {(r.error || !r.name.trim() || (r.roleName && !grantableRoles.includes(r.roleName))) &&
                <p className="text-sm text-destructive">第 {r.row} 行 · {r.error || (!r.name.trim() ? '姓名必填' : '角色无效')}</p>}
              {duplicate && r.name && <p className="text-sm text-warning">第 {r.row} 行 · 名称重复，可以继续录入</p>}
              <Button variant="ghost" onClick={() => { setRows(rows.filter((_, j) => j !== i)); setBatchKey(crypto.randomUUID()); }}>移除本行</Button>
            </div>;
          })}
          <div className="flex flex-wrap justify-between gap-2">
            <Button variant="outline" disabled={rows.length >= 100} onClick={() => {
              setRows([...rows, { ...emptyProfile(), row: (rows.at(-1)?.row ?? 0) + 1 }]); setBatchKey(crypto.randomUUID());
            }}>新增一行</Button>
            <Button disabled={busy || !rows.length || rows.length > 100} onClick={() => void sendBatch()}>{rows.some((r) => r.error) ? '重试失败行' : '提交录入'}</Button>
          </div>
        </>}
      </FormOverlay>
      <FormOverlay open={panel === 'invite' || panel === 'general'} onOpenChange={(value) => !value && close()}
        title={url ? '邀请链接已生成' : panel === 'general' ? '通用邀请链接' : '生成专属邀请'}>
        {url ? <>
          <Input aria-label="邀请链接" value={url} readOnly onFocus={(e) => e.target.select()} />
          {panel === 'invite' && <p className="text-sm text-muted-foreground">请私聊发送完整链接。若聊天软件截断链接，受邀人可把完整链接或口令粘贴到邀请页。</p>}
          <div className="flex flex-wrap gap-2">
            <Button className="min-h-11" onClick={() => void copy(url)}>复制链接</Button>
            <Button className="min-h-11" variant="outline" onClick={() => void copy(`邀请你加入「${project.name}」\n${url}`)}>复制邀请文案</Button>
          </div>
        </> : <>
          {rolePicker(profile.roleName, (name) => { setRole(name); setHours(project.roles.find((r) => r.name === name)?.permissions.some((p) => p.endsWith(':manage')) ? '24' : '72'); }, '请选择角色')}
          <label className="block text-sm">有效期（小时）<Input type="number" min={1} max={720} value={hours} onChange={(e) => setHours(e.target.value)} /></label>
          {panel === 'general' && <Input aria-label="指定账号 ID" placeholder="指定账号 ID（可留空）" value={target} onChange={(e) => setTarget(e.target.value)} />}
          {panel === 'invite' && <p className="text-sm text-muted-foreground">
            {user?.canIssueDirectRegisterInvite || project.allowDirectRegisterInvite ? '受邀人可免系统邀请码注册，或登录已有账号绑定。' : '受邀人可登录已有账号绑定，或凭系统邀请码注册绑定。'}
          </p>}
          {highPrivilege && panel === 'invite' && <p className="rounded bg-warning-soft p-3 text-sm text-warning-soft-foreground">此角色拥有管理权限。请私聊发送链接，并使用较短的有效期。</p>}
          <Button className="min-h-11" disabled={busy || !profile.roleName || !Number(hours)} onClick={() => void run(async () => {
            if (panel === 'invite' && person) {
              if (person.roleName !== profile.roleName) await api(external + '/' + person.id, { method: 'PATCH', body: { roleName: profile.roleName } });
              const result = await api<{ url: string }>(external + '/' + person.id + '/invitation', { body: { expiresInHours: Number(hours) } });
              setUrl(location.origin + result.url);
              await onChanged();
            } else {
              const result = await api<{ url: string }>(base + '/invites', { body: { roleName: profile.roleName, expiresInHours: Number(hours), targetUserId: target.trim() || undefined } });
              setUrl(location.origin + result.url);
            }
          })}>{person?.status === 'pending' ? '重新生成并作废旧链接' : '生成邀请链接'}</Button>
        </>}
      </FormOverlay>
      <FormOverlay open={panel === 'link'} onOpenChange={(value) => !value && close()} title="手动关联账号" description={person?.name}>
        <select className={selectClass} aria-label="选择关联账号" value={target} onChange={(e) => setTarget(e.target.value)}>
          <option value="">选择活动账号</option>
          {people.filter((p) => p.status === 'bound' && grantableRoles.includes(p.roleName)).map((p) => <option value={p.id} key={p.id}>{p.name} · {p.email}</option>)}
        </select>
        {(txCount > 0 || explicitRule) && <label className="flex min-h-11 items-start gap-2 rounded bg-warning-soft p-3 text-sm text-warning-soft-foreground">
          <input type="checkbox" checked={confirm} onChange={(e) => setConfirm(e.target.checked)} />
          我已知晓：该档案有 {txCount} 笔历史收支{explicitRule ? '，且有显式分账规则' : ''}，关联后将永久归并至目标账号。
        </label>}
        <Button className="min-h-11" disabled={!target || busy || ((txCount > 0 || explicitRule) && !confirm)} onClick={() => void run(async () => {
          await change(external + '/' + person?.id + '/link', 'POST', { userId: target, confirmFinanceMerge: confirm }); close();
        })}>确认关联</Button>
      </FormOverlay>
      <AlertDialog open={!!remove} onOpenChange={(value) => !value && setRemove(null)}>
        <AlertDialogContent><AlertDialogHeader><AlertDialogTitle>{remove?.kind === 'user' ? '移出活动' : '归档人员'}「{remove?.name}」？</AlertDialogTitle>
          <AlertDialogDescription>{remove?.kind === 'user' ? '移出后将撤销此人的活动访问权限。' : '归档后将作废当前专属邀请，可以之后恢复档案。'}</AlertDialogDescription>
        </AlertDialogHeader><AlertDialogFooter><AlertDialogCancel>取消</AlertDialogCancel><AlertDialogAction onClick={() => void run(async () => {
          if (!remove) return;
          if (remove.kind === 'user') await change(base + '/members/' + remove.id, 'DELETE');
          else await change(external + '/' + remove.id, 'PATCH', { archived: true });
          setRemove(null);
        })}>确认</AlertDialogAction></AlertDialogFooter></AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
