import { ApiError, api, getSessionId, registerSessionCacheKey, clearSessionScopedCaches, STAGE_CACHE_INDEX_KEY } from '@/api/client';
import type {
  StageReleaseAckMode,
  StageReleaseAcksResponse,
  StageReleasePost,
  StageReleaseProxyChannel,
  StageReleaseSupersededData,
  StageReleaseViewKind,
  StageReleaseViewResponse,
} from '@/types';

const CACHE_PREFIX = 'anon-stage-release-cache:';
const PIN_PREFIX = 'anon-stage-pinned:';
const ACK_QUEUE_KEY = 'anon-stage-ack-queue';

export interface CachedStageRelease {
  savedAt: string;
  userId: string;
  projectId: string;
  rundownId: string;
  view: StageReleaseViewKind;
  data: StageReleaseViewResponse;
}

export interface QueuedStageAck {
  id: string;
  sessionId: string | null;
  ownerUserId: string;
  projectId: string;
  rundownId: string;
  releaseVersion: number;
  post: StageReleasePost;
  clientOpId: string;
  mode: StageReleaseAckMode;
  proxyChannel?: StageReleaseProxyChannel;
  actualResponderLabel?: string;
  note?: string;
  queuedAt: number;
}

function cacheKey(userId: string, projectId: string, rundownId: string, view: StageReleaseViewKind) {
  return `${CACHE_PREFIX}${userId}:${projectId}:${rundownId}:${view}`;
}

function pinKey(userId: string, projectId: string, rundownId: string) {
  return `${PIN_PREFIX}${userId}:${projectId}:${rundownId}`;
}

export function saveStageReleaseCache(
  userId: string,
  projectId: string,
  rundownId: string,
  view: StageReleaseViewKind,
  data: StageReleaseViewResponse,
): CachedStageRelease | null {
  if (!userId) return null;
  const entry: CachedStageRelease = {
    savedAt: new Date().toISOString(),
    userId,
    projectId,
    rundownId,
    view,
    data,
  };
  const key = cacheKey(userId, projectId, rundownId, view);
  try {
    localStorage.setItem(key, JSON.stringify(entry));
    registerSessionCacheKey(key);
    return entry;
  } catch {
    return null;
  }
}

export function loadStageReleaseCache(
  userId: string,
  projectId: string,
  rundownId: string,
  view: StageReleaseViewKind,
): CachedStageRelease | null {
  if (!userId) return null;
  try {
    const raw = localStorage.getItem(cacheKey(userId, projectId, rundownId, view));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as CachedStageRelease;
    if (!parsed || parsed.userId !== userId || parsed.projectId !== projectId || parsed.rundownId !== rundownId) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function getStageReleaseCacheSavedAt(
  userId: string,
  projectId: string,
  rundownId: string,
  view: StageReleaseViewKind,
): string | null {
  return loadStageReleaseCache(userId, projectId, rundownId, view)?.savedAt ?? null;
}

export function loadPinnedItemId(userId: string, projectId: string, rundownId: string): string | null {
  if (!userId) return null;
  try {
    return localStorage.getItem(pinKey(userId, projectId, rundownId)) || null;
  } catch {
    return null;
  }
}

export function savePinnedItemId(userId: string, projectId: string, rundownId: string, itemId: string | null) {
  if (!userId) return;
  const key = pinKey(userId, projectId, rundownId);
  try {
    if (itemId) {
      localStorage.setItem(key, itemId);
      registerSessionCacheKey(key);
    } else {
      localStorage.removeItem(key);
    }
  } catch {
    // 忽略存储异常
  }
}

export function listOfflineStageAcks(): QueuedStageAck[] {
  try {
    const raw = localStorage.getItem(ACK_QUEUE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as QueuedStageAck[]) : [];
  } catch {
    return [];
  }
}

function saveOfflineStageAcks(queue: QueuedStageAck[]) {
  try {
    if (queue.length === 0) localStorage.removeItem(ACK_QUEUE_KEY);
    else localStorage.setItem(ACK_QUEUE_KEY, JSON.stringify(queue));
  } catch {
    // 忽略存储异常
  }
}

export function enqueueOfflineStageAck(
  input: Omit<QueuedStageAck, 'id' | 'sessionId' | 'queuedAt'>,
): QueuedStageAck {
  const queue = listOfflineStageAcks();
  const id =
    typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const item: QueuedStageAck = {
    ...input,
    id,
    sessionId: getSessionId(),
    queuedAt: Date.now(),
  };
  queue.push(item);
  saveOfflineStageAcks(queue);
  return item;
}

/** 被撤权（403）或离项时清理对应项目的离线定稿缓存、固定行与回执队列 */
export function clearProjectStageCache(projectId: string) {
  const marker = `:${projectId}:`;
  const removeKey = (k: string) => {
    if ((k.startsWith(CACHE_PREFIX) || k.startsWith(PIN_PREFIX)) && k.includes(marker)) {
      localStorage.removeItem(k);
    }
  };
  try {
    const rawIdx = localStorage.getItem(STAGE_CACHE_INDEX_KEY);
    if (rawIdx) {
      const list = JSON.parse(rawIdx) as unknown;
      if (Array.isArray(list)) {
        const kept: string[] = [];
        for (const k of list) {
          if (typeof k !== 'string') continue;
          if ((k.startsWith(CACHE_PREFIX) || k.startsWith(PIN_PREFIX)) && k.includes(marker)) {
            localStorage.removeItem(k);
          } else {
            kept.push(k);
          }
        }
        localStorage.setItem(STAGE_CACHE_INDEX_KEY, JSON.stringify(kept));
      }
    }
  } catch {
    // 忽略异常
  }
  if (typeof localStorage.length === 'number' && typeof localStorage.key === 'function') {
    const keys: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k) keys.push(k);
    }
    keys.forEach(removeKey);
  }
  const restQueue = listOfflineStageAcks().filter((q) => q.projectId !== projectId);
  saveOfflineStageAcks(restQueue);
}

export function clearAllStageOfflineData() {
  clearSessionScopedCaches();
}

function emitSuperseded(detail: StageReleaseSupersededData) {
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(new CustomEvent<StageReleaseSupersededData>('anon:stage-ack-superseded', { detail }));
  }
}

export interface FlushAckResult {
  synced: number;
  superseded: number;
  revoked: number;
}

let flushingAcks = false;

export async function flushOfflineStageAcks(): Promise<FlushAckResult> {
  if (flushingAcks) return { synced: 0, superseded: 0, revoked: 0 };
  flushingAcks = true;
  try {
    const sessionId = getSessionId();
    const queue = listOfflineStageAcks();
    if (queue.length === 0) return { synced: 0, superseded: 0, revoked: 0 };
    if (!sessionId) {
      saveOfflineStageAcks([]);
      return { synced: 0, superseded: 0, revoked: 0 };
    }

    const remaining: QueuedStageAck[] = [];
    let synced = 0;
    let superseded = 0;
    let revoked = 0;

    for (let i = 0; i < queue.length; i++) {
      const item = queue[i];
      if (item.sessionId !== sessionId) continue;

      const base = `/api/projects/${item.projectId}/stage-rundowns/${item.rundownId}/releases`;
      try {
        // 先校验最新定稿版本，避免旧回执误以为已同步
        const latestRes = await api<StageReleaseAcksResponse>(`${base}/latest/acks`);
        const latestState = latestRes.ackSummary.posts[item.post];
        const latestPendingOrEffective =
          latestState.affectedInRelease
            ? latestRes.latestReleaseVersion
            : (latestState.pendingVersion ?? latestState.effectiveVersion ?? 0);

        if (latestPendingOrEffective > item.releaseVersion) {
          superseded++;
          emitSuperseded({
            rundownId: item.rundownId,
            post: item.post,
            targetVersion: item.releaseVersion,
            latestReleaseVersion: latestRes.latestReleaseVersion,
            latestAffectedVersion: latestPendingOrEffective,
            latestReleaseNote: '',
            latestChanges: [],
            latestAffectedChanges: [],
            message: `离线确认的第 ${item.releaseVersion} 版已被更新的第 ${latestPendingOrEffective} 版替代，请核对新差异后重新确认`,
          });
          continue;
        }

        await api(`${base}/${item.releaseVersion}/acks`, {
          method: 'POST',
          body: {
            post: item.post,
            clientOpId: item.clientOpId,
            mode: item.mode,
            proxyChannel: item.proxyChannel,
            actualResponderLabel: item.actualResponderLabel,
            note: item.note,
          },
        });
        synced++;
      } catch (e) {
        if (e instanceof ApiError) {
          if (e.status === 409 && e.code === 'release_superseded') {
            superseded++;
            const d = (e.data ?? {}) as Partial<StageReleaseSupersededData>;
            emitSuperseded({
              rundownId: item.rundownId,
              post: item.post,
              targetVersion: item.releaseVersion,
              latestReleaseVersion: d.latestReleaseVersion ?? 0,
              latestAffectedVersion: d.latestAffectedVersion ?? d.latestReleaseVersion ?? 0,
              latestReleaseNote: d.latestReleaseNote ?? '',
              latestChanges: d.latestChanges ?? [],
              latestAffectedChanges: d.latestAffectedChanges ?? d.latestChanges ?? [],
              message: e.message,
            });
            continue;
          }
          if (e.status === 403 || e.status === 404) {
            revoked++;
            clearProjectStageCache(item.projectId);
            continue;
          }
          // 其他 4xx（如本版未受影响）直接丢弃，避免死循环
          if (e.status >= 400 && e.status < 500 && e.status !== 408 && e.status !== 429) {
            continue;
          }
        }
        remaining.push(item);
        if (!navigator.onLine || e instanceof TypeError) {
          remaining.push(...queue.slice(i + 1).filter((x) => x.sessionId === sessionId));
          break;
        }
      }
    }

    saveOfflineStageAcks(remaining);
    return { synced, superseded, revoked };
  } finally {
    flushingAcks = false;
  }
}
