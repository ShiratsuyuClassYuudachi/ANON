const TOKEN_KEY = 'anon-token';
const REFRESH_KEY = 'anon-refresh-token';
const SESSION_KEY = 'anon-session-id';
export const STAGE_CACHE_INDEX_KEY = 'anon-stage-cache-index';
const SESSION_CACHE_PREFIXES = [
  'anon-stage-release-cache:',
  'anon-stage-pinned:',
  'anon-mediapack-synced:',
];
const SESSION_FIXED_CACHE_KEYS = [
  'anon-stage-ack-queue',
  'anon-offline-queue',
];

/** 清理全部与当前登录态绑定的离线定稿缓存、固定行与待同步队列（兼容无 length/key 的测试存储） */
export function clearSessionScopedCaches() {
  try {
    const rawIdx = localStorage.getItem(STAGE_CACHE_INDEX_KEY);
    if (rawIdx) {
      const keys = JSON.parse(rawIdx) as unknown;
      if (Array.isArray(keys)) {
        for (const k of keys) {
          if (typeof k === 'string') localStorage.removeItem(k);
        }
      }
    }
  } catch {
    // 忽略损坏索引
  }
  localStorage.removeItem(STAGE_CACHE_INDEX_KEY);
  for (const k of SESSION_FIXED_CACHE_KEYS) {
    localStorage.removeItem(k);
  }
  if (typeof localStorage.length === 'number' && typeof localStorage.key === 'function') {
    const toRemove: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && SESSION_CACHE_PREFIXES.some((p) => k.startsWith(p))) {
        toRemove.push(k);
      }
    }
    for (const k of toRemove) localStorage.removeItem(k);
  }
}

/** 登记带前缀缓存键到固定索引，确保退出/换号时可精确清理 */
export function registerSessionCacheKey(key: string) {
  try {
    const raw = localStorage.getItem(STAGE_CACHE_INDEX_KEY);
    const list = raw ? (JSON.parse(raw) as unknown) : [];
    const set = new Set<string>(Array.isArray(list) ? list.filter((x): x is string => typeof x === 'string') : []);
    if (!set.has(key)) {
      set.add(key);
      localStorage.setItem(STAGE_CACHE_INDEX_KEY, JSON.stringify([...set]));
    }
  } catch {
    // 忽略存储异常
  }
}

const newSessionId = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');

export function getToken() {
  return localStorage.getItem(TOKEN_KEY);
}
function storeTokens(token: string | null, refreshToken: string | null) {
  if (token) localStorage.setItem(TOKEN_KEY, token);
  else localStorage.removeItem(TOKEN_KEY);
  if (refreshToken) localStorage.setItem(REFRESH_KEY, refreshToken);
  else localStorage.removeItem(REFRESH_KEY);
}

/** 登录/退出才切换会话标识；刷新令牌保留标识，避免旧请求影响新账号。 */
export function setTokens(token: string | null, refreshToken?: string | null) {
  clearSessionScopedCaches();
  storeTokens(token, refreshToken ?? null);
  if (token) localStorage.setItem(SESSION_KEY, newSessionId());
  else localStorage.removeItem(SESSION_KEY);
}

export function getSessionId(): string | null {
  if (!getToken()) return null;
  let id = localStorage.getItem(SESSION_KEY);
  // 为升级前已有的登录态补齐标识，无需重新登录。
  if (!id) {
    id = newSessionId();
    localStorage.setItem(SESSION_KEY, id);
  }
  return id;
}

function assertSession(sessionId: string | null) {
  if (getSessionId() !== sessionId) throw new DOMException('登录状态已变化，请重新操作', 'AbortError');
}

const PUBLIC_PATHS = ['/login', '/register'];

function handleUnauthorized(sessionId: string | null) {
  assertSession(sessionId);
  setTokens(null, null);
  const p = location.pathname;
  if (!PUBLIC_PATHS.includes(p) && !p.startsWith('/invite/') && !p.startsWith('/lf/') && !p.startsWith('/screen/') && !p.startsWith('/s/')) location.href = '/login';
}

let refreshFlight: { sessionId: string; token: string; promise: Promise<boolean> } | null = null;

function tryRefresh(sessionId: string | null): Promise<boolean> {
  assertSession(sessionId);
  const rt = localStorage.getItem(REFRESH_KEY);
  if (!sessionId || !rt) return Promise.resolve(false);
  if (!refreshFlight || refreshFlight.sessionId !== sessionId || refreshFlight.token !== rt) {
    const flight = { sessionId, token: rt, promise: Promise.resolve(false) };
    const rotate = async () => {
      try {
        const res = await fetch('/api/auth/refresh', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ refreshToken: rt }),
          cache: 'no-store',
          redirect: 'error',
        });
        if (!res.ok) return false;
        const d = (await res.json()) as { token: string; refreshToken: string };
        if (typeof d.token !== 'string' || !d.token || typeof d.refreshToken !== 'string' || !d.refreshToken) return false;
        if (getSessionId() !== sessionId || localStorage.getItem(REFRESH_KEY) !== rt) {
          // 退出期间仍可能完成服务端轮换，顺手吊销未使用的新凭证。
          void fetch('/api/auth/logout', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ refreshToken: d.refreshToken }),
            cache: 'no-store',
            redirect: 'error',
          }).catch(() => {});
          return false;
        }
        storeTokens(d.token, d.refreshToken);
        return true;
      } catch {
        return false;
      }
    };
    const refresh = async () => {
      assertSession(sessionId);
      // 等待其他标签页的刷新锁期间，凭证可能已经轮换。
      if (localStorage.getItem(REFRESH_KEY) !== rt) return Boolean(getToken() && localStorage.getItem(REFRESH_KEY));
      return rotate();
    };
    // 支持 Web Locks 的浏览器跨标签页单飞，其余环境保留当前页面单飞。
    flight.promise = (async () => {
      if (typeof navigator !== 'undefined' && navigator.locks) {
        return await navigator.locks.request(`anon-refresh:${sessionId}`, refresh);
      }
      return refresh();
    })().catch(() => false).finally(() => {
      if (refreshFlight === flight) refreshFlight = null;
    });
    refreshFlight = flight;
  }
  return refreshFlight.promise;
}

function apiPath(input: string) {
  const url = new URL(input, location.origin);
  if (url.origin !== location.origin || !url.pathname.startsWith('/api/') || url.username || url.password) {
    throw new Error('鉴权请求仅支持本站 API 地址');
  }
  return url.pathname + url.search;
}

/** 带鉴权与过期重试的 fetch：401 时先刷新令牌再重放一次（/api/auth/* 不重放防循环） */
export async function authorizedFetch(input: string, init: RequestInit = {}): Promise<Response> {
  const path = apiPath(input);
  const sessionId = getSessionId();
  const send = () => {
    assertSession(sessionId);
    const headers = new Headers(init.headers);
    const t = getToken();
    if (t) headers.set('Authorization', `Bearer ${t}`);
    return fetch(path, { ...init, headers, cache: 'no-store', redirect: 'error' });
  };
  return retryAuthorized(path, sessionId, send);
}

async function retryAuthorized(path: string, sessionId: string | null, send: () => Promise<Response>): Promise<Response> {
  const initialToken = getToken();
  let res = await send();
  assertSession(sessionId);
  if (res.status === 401 && !path.startsWith('/api/auth/')) {
    // 较晚返回的 401 直接复用同会话已刷新的令牌，避免再次轮换。
    if (getToken() !== initialToken || (await tryRefresh(sessionId)) || getToken() !== initialToken) res = await send();
    assertSession(sessionId);
  }
  return res;
}

export type UploadProgress = (percent: number | null) => void;

/** fetch 尚无通用上传进度事件；上传仍复用相同的令牌刷新与错误处理。 */
function uploadWithProgress(input: string, method: string, formData: FormData, onProgress: UploadProgress) {
  const path = apiPath(input);
  const sessionId = getSessionId();
  return retryAuthorized(path, sessionId, () => new Promise<Response>((resolve, reject) => {
    assertSession(sessionId);
    const xhr = new XMLHttpRequest();
    xhr.open(method, path);
    xhr.timeout = 10 * 60 * 1000;
    const token = getToken();
    if (token) xhr.setRequestHeader('Authorization', `Bearer ${token}`);
    onProgress(0);
    const progress = (percent: number | null) => {
      try { assertSession(sessionId); } catch (error) { reject(error); xhr.abort(); return; }
      onProgress(percent);
    };
    xhr.upload.onprogress = (event) => progress(event.lengthComputable && event.total > 0 ? Math.floor(event.loaded * 100 / event.total) : null);
    xhr.upload.onload = () => progress(100);
    xhr.onload = () => {
      try { assertSession(sessionId); } catch (error) { reject(error); return; }
      if (!xhr.status) { reject(new Error('网络连接中断，请检查网络后重试')); return; }
      resolve(new Response(xhr.responseText || null, { status: xhr.status }));
    };
    xhr.onerror = () => reject(new Error('网络连接失败，文件无法上传，请检查网络后重试'));
    xhr.ontimeout = () => reject(new Error('文件上传超时，请检查网络后重试'));
    xhr.onabort = () => reject(new Error('文件上传已中断，请重新上传'));
    xhr.send(formData);
  }));
}

export class ApiError extends Error {
  constructor(
    message: string,
    public status: number,
    public code?: string,
    public data?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export async function api<T = unknown>(
  path: string,
  opts: { method?: string; body?: unknown; formData?: FormData; onUploadProgress?: UploadProgress } = {},
): Promise<T> {
  const sessionId = getSessionId();
  const headers: Record<string, string> = {};
  let body: BodyInit | undefined;
  if (opts.formData) body = opts.formData;
  else if (opts.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(opts.body);
  }
  const method = opts.method ?? (body ? 'POST' : 'GET');
  const res = opts.formData && opts.onUploadProgress && import.meta.env.MODE !== 'demo'
    ? await uploadWithProgress(path, method, opts.formData, opts.onUploadProgress)
    : await authorizedFetch(path, { method, headers, body });
  if (res.status === 401) {
    const data = (await res.json().catch(() => ({}))) as { error?: { code?: string; message?: string } };
    assertSession(sessionId);
    if (data.error?.code === 'bad_credentials') {
      throw new Error(data.error.message ?? '用户名或密码错误');
    }
    handleUnauthorized(sessionId);
    throw new Error('未登录或登录已过期');
  }
  const data = (await res.json().catch(() => ({}))) as { error?: { code?: string; message?: string }; [key: string]: unknown };
  assertSession(sessionId);
  if (!res.ok) {
    throw new ApiError(
      data.error?.message ?? (res.status === 413 ? '上传请求超过服务器或代理的大小限制' : `请求失败 (${res.status})`),
      res.status,
      data.error?.code,
      data,
    );
  }
  return data as T;
}

export const MATERIAL_MAX_BYTES = 1024 * 1024 * 1024;
const MATERIAL_CHUNK_BYTES = 8 * 1024 * 1024;

export function validateMaterialFile(file: File) {
  if (file.size > MATERIAL_MAX_BYTES) throw new Error('单个物料文件不能超过 1 GB（1024 MB），请选择较小的文件');
}

export async function uploadMaterial<T = unknown>(path: string, file: File, fields: Record<string, string>, onProgress: UploadProgress): Promise<T> {
  try {
    return await sendMaterial<T>(path, file, fields, onProgress);
  } catch (error) {
    if (error instanceof TypeError) throw new Error('网络连接失败，文件无法上传，请检查网络后重试');
    throw error;
  }
}

async function sendMaterial<T>(path: string, file: File, fields: Record<string, string>, onProgress: UploadProgress): Promise<T> {
  validateMaterialFile(file);
  onProgress(0);
  if (file.size <= MATERIAL_CHUNK_BYTES) {
    const formData = new FormData();
    for (const [key, value] of Object.entries(fields)) formData.set(key, value);
    formData.set('file', file);
    // 演示站走内存 fetch mock，不向真实后端发送请求。
    if (import.meta.env.MODE === 'demo') onProgress(null);
    return api<T>(path, { formData, onUploadProgress: onProgress });
  }
  const base = path.replace(/\/materials(?:\/.*)?$/, '/materials/uploads');
  const { uploadId, chunkSize } = await api<{ uploadId: string; chunkSize: number }>(base, {
    body: { filename: file.name, mime: file.type, size: file.size },
  });
  try {
    for (let offset = 0; offset < file.size; offset += chunkSize) {
      const chunk = file.slice(offset, offset + chunkSize);
      const formData = new FormData();
      formData.set('offset', String(offset));
      formData.set('file', chunk, 'chunk');
      await api(`${base}/${uploadId}`, {
        method: 'PUT', formData,
        onUploadProgress: (percent) => onProgress(percent === null ? null : Math.floor((offset + chunk.size * percent / 100) * 100 / file.size)),
      });
      onProgress(Math.floor(Math.min(offset + chunk.size, file.size) * 100 / file.size));
    }
    onProgress(100);
    return await api<T>(path, { body: { ...fields, uploadId } });
  } catch (error) {
    await api(`${base}/${uploadId}`, { method: 'DELETE' }).catch(() => {});
    throw error;
  }
}

/** M1 批量上传暂存：统一经分片接口暂存至服务端（未落库），返回 uploadId 供预览与确认 */
export async function stageMaterialFile(
  projectId: string,
  file: File,
  onProgress?: UploadProgress,
): Promise<string> {
  validateMaterialFile(file);
  if (file.size <= 0) throw new Error(`「${file.name}」是空文件（0 字节），无法上传`);
  onProgress?.(0);
  const base = `/api/projects/${projectId}/materials/uploads`;
  const { uploadId, chunkSize } = await api<{ uploadId: string; chunkSize: number }>(base, {
    body: { filename: file.name, mime: file.type || 'application/octet-stream', size: file.size },
  });
  try {
    for (let offset = 0; offset < file.size; offset += chunkSize) {
      const chunk = file.slice(offset, offset + chunkSize);
      const formData = new FormData();
      formData.set('offset', String(offset));
      formData.set('file', chunk, 'chunk');
      await api(`${base}/${uploadId}`, {
        method: 'PUT',
        formData,
        onUploadProgress: onProgress
          ? (percent) =>
              onProgress(
                percent === null ? null : Math.floor(((offset + (chunk.size * percent) / 100) * 100) / file.size),
              )
          : undefined,
      });
      onProgress?.(Math.floor((Math.min(offset + chunk.size, file.size) * 100) / file.size));
    }
    onProgress?.(100);
    return uploadId;
  } catch (error) {
    await api(`${base}/${uploadId}`, { method: 'DELETE' }).catch(() => {});
    if (error instanceof TypeError) throw new Error('网络连接失败，文件无法上传，请检查网络后重试');
    throw error;
  }
}

export async function downloadFile(id: string, filename: string) {
  await downloadUrl(`/api/files/${id}`, filename);
}

export async function downloadUrl(url: string, filename: string) {
  const sessionId = getSessionId();
  const res = await authorizedFetch(url);
  if (res.status === 401) {
    handleUnauthorized(sessionId);
    throw new Error('未登录或登录已过期');
  }
  if (!res.ok) throw new Error('下载失败');
  const blob = await res.blob();
  assertSession(sessionId);
  const blobUrl = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = blobUrl;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(blobUrl), 1000);
}

/** 公开免登录 API 请求（绝不携带登录态 Bearer，支持 X-Stage-Token） */
export async function publicApi<T = unknown>(
  input: string,
  opts: {
    method?: string;
    body?: unknown;
    token?: string;
    formData?: FormData;
    signal?: AbortSignal;
    onUploadProgress?: UploadProgress;
  } = {},
): Promise<T> {
  const path = apiPath(input);
  const headers: Record<string, string> = {};
  if (opts.token) headers['X-Stage-Token'] = opts.token;
  let body: BodyInit | undefined;
  if (opts.formData) body = opts.formData;
  else if (opts.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(opts.body);
  }
  const method = opts.method ?? (body ? 'POST' : 'GET');
  let res: Response;
  if (opts.formData && opts.onUploadProgress && import.meta.env.MODE !== 'demo') {
    res = await new Promise<Response>((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open(method, path);
      xhr.timeout = 10 * 60 * 1000;
      if (opts.token) xhr.setRequestHeader('X-Stage-Token', opts.token);
      opts.onUploadProgress?.(0);
      if (opts.signal) {
        if (opts.signal.aborted) {
          reject(new DOMException('上传已取消', 'AbortError'));
          return;
        }
        opts.signal.addEventListener('abort', () => xhr.abort(), { once: true });
      }
      xhr.upload.onprogress = (ev) => {
        opts.onUploadProgress?.(ev.lengthComputable && ev.total > 0 ? Math.floor((ev.loaded * 100) / ev.total) : null);
      };
      xhr.upload.onload = () => opts.onUploadProgress?.(100);
      xhr.onload = () => {
        if (!xhr.status) { reject(new Error('网络连接中断，请检查网络后重试')); return; }
        resolve(new Response(xhr.responseText || null, { status: xhr.status }));
      };
      xhr.onerror = () => reject(new Error('网络连接失败，请稍后重试续传'));
      xhr.ontimeout = () => reject(new Error('分片上传超时，请点击继续续传'));
      xhr.onabort = () => reject(new DOMException('上传已暂停', 'AbortError'));
      xhr.send(opts.formData);
    });
  } else {
    res = await fetch(path, { method, headers, body, cache: 'no-store', redirect: 'error', signal: opts.signal });
  }
  const data = (await res.json().catch(() => ({}))) as { error?: { code?: string; message?: string }; [key: string]: unknown };
  if (!res.ok) {
    throw new ApiError(
      data.error?.message ?? (res.status === 413 ? '文件超出大小上限' : `请求失败 (${res.status})`),
      res.status,
      data.error?.code,
      data,
    );
  }
  return data as T;
}

interface CachedStageUpload {
  uploadId: string;
  name: string;
  size: number;
  lastModified: number;
}

function readCachedUpload(key: string): CachedStageUpload | null {
  try {
    const raw = sessionStorage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as CachedStageUpload;
    if (typeof parsed.uploadId === 'string' && typeof parsed.size === 'number') return parsed;
    return null;
  } catch {
    return null;
  }
}

function writeCachedUpload(key: string, val: CachedStageUpload | null) {
  try {
    if (val) sessionStorage.setItem(key, JSON.stringify(val));
    else sessionStorage.removeItem(key);
  } catch {
    /* sessionStorage 不可用时不阻塞上传 */
  }
}

/** 公开试演音视频 8 MB 断点续传上传器 */
export async function uploadPublicStageMedia(opts: {
  token: string;
  file: File;
  storageKey: string;
  onProgress: (percent: number, uploadedBytes: number) => void;
  signal?: AbortSignal;
}): Promise<{ uploadId: string }> {
  const { token, file, storageKey, onProgress, signal } = opts;
  const cached = readCachedUpload(storageKey);
  let uploadId = '';
  let chunkSize = 8 * 1024 * 1024;
  let offset = 0;

  if (cached && cached.name === file.name && cached.size === file.size && cached.lastModified === file.lastModified) {
    try {
      const st = await publicApi<{ uploadId: string; received: number; chunkSize: number; completed: boolean }>(
        `/api/public/stage-uploads/${cached.uploadId}`,
        { token, signal },
      );
      uploadId = st.uploadId;
      offset = st.received;
      chunkSize = st.chunkSize || chunkSize;
      if (st.completed) {
        onProgress(100, file.size);
        return { uploadId };
      }
    } catch {
      writeCachedUpload(storageKey, null);
    }
  }

  if (!uploadId) {
    const started = await publicApi<{ uploadId: string; chunkSize: number; received: number }>(
      '/api/public/stage-uploads',
      {
        method: 'POST',
        token,
        signal,
        body: { filename: file.name, mime: file.type, size: file.size },
      },
    );
    uploadId = started.uploadId;
    chunkSize = started.chunkSize || chunkSize;
    offset = started.received || 0;
    writeCachedUpload(storageKey, { uploadId, name: file.name, size: file.size, lastModified: file.lastModified });
  }

  onProgress(file.size > 0 ? Math.floor((offset * 100) / file.size) : 0, offset);

  while (offset < file.size) {
    if (signal?.aborted) throw new DOMException('上传已暂停', 'AbortError');
    const chunk = file.slice(offset, offset + chunkSize);
    const fd = new FormData();
    fd.set('offset', String(offset));
    fd.set('file', chunk, 'chunk');
    try {
      const res = await publicApi<{ received: number; completed: boolean }>(
        `/api/public/stage-uploads/${uploadId}`,
        {
          method: 'PUT',
          token,
          formData: fd,
          signal,
          onUploadProgress: (pct) => {
            if (pct === null) return;
            const bytes = Math.min(file.size, offset + Math.round((chunk.size * pct) / 100));
            onProgress(Math.floor((bytes * 100) / file.size), bytes);
          },
        },
      );
      offset = res.received;
      onProgress(Math.floor((offset * 100) / file.size), offset);
    } catch (err) {
      if (err instanceof ApiError && err.status === 409 && typeof err.data?.received === 'number') {
        offset = err.data.received;
        continue;
      }
      if (err instanceof ApiError && (err.status === 404 || err.status === 410)) {
        writeCachedUpload(storageKey, null);
      }
      throw err;
    }
  }
  onProgress(100, file.size);
  return { uploadId };
}

export function clearPublicStageUploadCache(storageKey: string) {
  writeCachedUpload(storageKey, null);
}
