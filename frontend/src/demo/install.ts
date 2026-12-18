import { setTokens } from '../api/client';
import { demoSession } from './handlers/auth';
import { route } from './router';
import { buildSeed, DB_VERSION } from './seed';
import type { Db } from './types';
import { deleteDemoFiles, err, restoreDemoFiles } from './helpers';

const STORAGE_KEY = 'anon-demo-db';
export type DemoView = 'host' | 'guest' | 'existing' | 'registered';
let changeView: ((view: DemoView) => ReturnType<typeof demoSession> | null) | null = null;
export function switchDemoView(view: DemoView) {
  return changeView?.(view) ?? null;
}

let resetSession: (() => Promise<void>) | null = null;

export async function resetDemo(): Promise<void> {
  await resetSession?.();
}

/**
 * 演示模式安装入口（main.tsx 在渲染前 await）：
 * 1. 种 token，使 AuthProvider 直接视为已登录；
 * 2. 初始化内存库（sessionStorage 有同版本数据则恢复，否则重建种子）；
 * 3. 包装 window.fetch，拦截全部 /api 请求走内存路由，其余原样透传。
 */
export async function installDemo(): Promise<void> {
  let db: Db;
  const saved = sessionStorage.getItem(STORAGE_KEY);
  if (saved) {
    try {
      const parsed = JSON.parse(saved) as Db;
      db = parsed && parsed.version === DB_VERSION ? parsed : await buildSeed();
    } catch {
      db = await buildSeed();
    }
  } else {
    db = await buildSeed();
  }
  // 禁用 IndexedDB 的浏览器仍可浏览种子；实际上传/重置时会报告存储错误。
  await restoreDemoFiles(db).catch(() => {});

  const persist = () => {
    try {
      sessionStorage.setItem(STORAGE_KEY, JSON.stringify(db));
    } catch {
      // QuotaExceeded：静默退化为当次内存态（同 offlineQueue.ts save 的容错模式）
    }
  };
  const syncTokens = () => {
    const user = db.users.find((u) => u.id === db.currentUserId);
    const session = user ? demoSession(user) : null;
    if (localStorage.getItem('anon-token') !== (session?.token ?? null)) {
      setTokens(session?.token ?? null, session?.refreshToken ?? null);
    }
  };
  syncTokens();
  changeView = (view) => {
    const user = view === 'registered' ? db.users.filter((u) => u.personalInviteAccount).at(-1)
      : db.users.find((u) => u.id === (view === 'host' ? 'u-demo' : view === 'existing' ? 'u-04' : ''));
    if (!user && view !== 'guest') throw new Error('请先通过专属邀请注册演示账号');
    db.currentUserId = user?.id ?? null;
    persist();
    return user ? demoSession(user) : null;
  };
  persist();

  let resetting = false;
  const pending = new Set<Promise<Response>>();
  resetSession = async () => {
    resetting = true;
    try {
      await Promise.allSettled([...pending]);
      await deleteDemoFiles(db, Object.keys(db.files));
      sessionStorage.removeItem(STORAGE_KEY);
    } catch (error) {
      resetting = false;
      throw error;
    }
  };

  const origFetch = window.fetch.bind(window);
  window.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === 'string' ? input : input instanceof Request ? input.url : input.href, location.origin);
    if (!url.pathname.startsWith('/api/')) return origFetch(input as never, init);
    if (resetting) return err(503, 'demo_resetting', '正在还原示例数据，请稍候');
    const method = (init?.method ?? 'GET').toUpperCase();
    const response = route(db, method, url, init, (src: string) => origFetch(src), persist);
    pending.add(response);
    try {
      return await response;
    } finally {
      pending.delete(response);
    }
  };
}
