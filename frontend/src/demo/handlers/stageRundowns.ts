import { currentUser, badRequest, bodyObj, err, form, formFiles, formStr, json, myPermissions, notFound, nowIso, requireProject, storeUpload, uid } from '../helpers';
import { def, type Route } from '../router';
import type {
  Ctx,
  Db,
  DbScreenShare,
  DbStageReleaseAck,
  DbStageRundown,
  DbStageRundownItem,
  DbStageRundownRelease,
  DbStageRundownReleaseItem,
} from '../types';
import type { StageReleaseAckSummary, StageReleasePost } from '../../types';

const DEMO_POST_LABEL: Record<StageReleasePost, string> = { console: '控台岗', stagehand: '催场岗' };

export function computeDemoAckSummary(
  db: Db,
  r: DbStageRundown,
  release: DbStageRundownRelease,
  userId: string,
  isStageAdmin: boolean,
): StageReleaseAckSummary {
  const allPublished = (db.stageRundownReleases ?? [])
    .filter((x) => x.rundownId === r.id && x.status === 'published')
    .sort((a, b) => b.releaseVersion - a.releaseVersion);
  const latestReleaseVersion = allPublished[0]?.releaseVersion ?? release.releaseVersion;
  const acks = (db.stageReleaseAcks ?? []).filter((a) => a.rundownId === r.id);
  const ackByKey = new Map<string, DbStageReleaseAck>();
  for (const a of acks) ackByKey.set(`${a.releaseId}:${a.post}`, a);

  const serAck = (a: DbStageReleaseAck) => ({
    id: a.id,
    releaseId: a.releaseId,
    releaseVersion: a.releaseVersion,
    post: a.post,
    confirmedBy: a.confirmedBy,
    confirmedByName: db.users.find((u) => u.id === a.confirmedBy)?.name ?? '未知用户',
    confirmedAt: a.confirmedAt,
    mode: a.mode,
    proxyChannel: a.proxyChannel,
    actualResponderLabel: a.actualResponderLabel,
    note: a.note,
  });

  const posts = {} as StageReleaseAckSummary['posts'];
  const pendingPosts: StageReleasePost[] = [];
  for (const post of ['console', 'stagehand'] as StageReleasePost[]) {
    const affectedInRelease = release.notifyPosts.includes(post);
    if (affectedInRelease) {
      const hit = ackByKey.get(`${release.id}:${post}`);
      if (hit) {
        posts[post] = { post, affectedInRelease: true, status: 'confirmed', effectiveVersion: release.releaseVersion, pendingVersion: null, ack: serAck(hit) };
      } else {
        pendingPosts.push(post);
        posts[post] = { post, affectedInRelease: true, status: 'pending', effectiveVersion: null, pendingVersion: release.releaseVersion, ack: null };
      }
    } else {
      const prevAffected = allPublished.find((x) => x.releaseVersion < release.releaseVersion && x.notifyPosts.includes(post));
      if (!prevAffected) {
        posts[post] = { post, affectedInRelease: false, status: 'not_affected', effectiveVersion: null, pendingVersion: null, ack: null };
      } else {
        const prevAck = ackByKey.get(`${prevAffected.id}:${post}`);
        if (prevAck) {
          posts[post] = { post, affectedInRelease: false, status: 'carried_over', effectiveVersion: prevAffected.releaseVersion, pendingVersion: null, ack: serAck(prevAck) };
        } else {
          pendingPosts.push(post);
          posts[post] = { post, affectedInRelease: false, status: 'pending_previous', effectiveVersion: null, pendingVersion: prevAffected.releaseVersion, ack: null };
        }
      }
    }
  }
  const pa = r.postAssignments ?? { consoleUserIds: [], stagehandUserIds: [] };
  const myPosts: StageReleasePost[] = [];
  if (pa.consoleUserIds.includes(userId)) myPosts.push('console');
  if (pa.stagehandUserIds.includes(userId)) myPosts.push('stagehand');
  const reminderText =
    release.releaseVersion === latestReleaseVersion && pendingPosts.length > 0
      ? `【${r.name} · 第 ${release.releaseVersion} 版定稿】尚有${pendingPosts.map((p) => DEMO_POST_LABEL[p]).join('、')}未确认变更，请打开 ANON 现场查表核对并确认。`
      : '';
  return { releaseVersion: release.releaseVersion, latestReleaseVersion, posts, pendingPosts, myPosts, canProxyAck: isStageAdmin, reminderText };
}

function itemJson(db: Db, it: DbStageRundownItem) {
  return {
    id: it.id,
    name: it.name,
    durationMin: it.durationMin,
    changeoverMin: it.changeoverMin ?? 0,
    cueNote: it.cueNote ?? '',
    participants: it.participants.map((p) => ({ cn: p.cn, contact: p.contact })),
    attachments: it.attachmentIds
      .map((id) => {
        const f = db.files[id];
        return f ? { id, filename: f.filename, mime: f.mime, size: f.size } : null;
      })
      .filter((x): x is { id: string; filename: string; mime: string; size: number } => !!x),
    note: it.note,
    origin: it.origin ?? null,
    adoptedDeliverables: it.origin
      ? (db.stageDeliverables ?? [])
          .filter((d) => d.signupItemId === it.origin!.signupItemId && d.status === 'adopted' && d.adoptedVersion !== null)
          .map((d) => {
            const v = d.versions.find((x) => x.version === d.adoptedVersion);
            if (!v) return null;
            return {
              deliverableId: d.id,
              kind: d.kind,
              title: d.title,
              adoptedVersion: v.version,
              fileId: v.fileId,
              filename: v.filename,
              size: v.size,
              sha256: v.sha256,
              mime: v.mime,
            };
          })
          .filter((x): x is NonNullable<typeof x> => x !== null)
      : [],
  };
}

function rundownJson(db: Db, r: DbStageRundown) {
  return {
    id: r.id,
    name: r.name,
    startAt: r.startAt,
    note: r.note,
    rev: r.rev ?? 1,
    postAssignments: r.postAssignments ?? { consoleUserIds: [], stagehandUserIds: [] },
    items: r.items.map((it) => itemJson(db, it)),
    execution: r.execution,
    latestReleaseId: r.latestReleaseId ?? null,
    latestReleaseVersion: r.latestReleaseVersion ?? 0,
    createdBy: r.createdBy,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  };
}

function summaryJson(r: DbStageRundown) {
  return {
    id: r.id,
    name: r.name,
    startAt: r.startAt,
    note: r.note,
    rev: r.rev ?? 1,
    itemCount: r.items.length,
    linkedCount: r.items.filter((it) => Boolean(it.origin)).length,
    totalDurationMin: r.items.reduce((sum, it) => sum + it.durationMin, 0),
    executionStatus: r.execution.status,
    latestReleaseId: r.latestReleaseId ?? null,
    latestReleaseVersion: r.latestReleaseVersion ?? 0,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  };
}

function normTitle(s: string) {
  return s.trim().toLowerCase().replace(/[\s《》「」【】()（）·—\-_:：]/g, '');
}

function titleScore(a: string, b: string) {
  const na = normTitle(a);
  const nb = normTitle(b);
  if (!na || !nb) return 0;
  if (na === nb) return 1;
  if (na.includes(nb) || nb.includes(na)) return 0.78;
  if (na.length < 2 || nb.length < 2) return 0;
  const g = new Map<string, number>();
  for (let i = 0; i < na.length - 1; i++) g.set(na.slice(i, i + 2), (g.get(na.slice(i, i + 2)) ?? 0) + 1);
  let overlap = 0;
  for (let i = 0; i < nb.length - 1; i++) {
    const k = nb.slice(i, i + 2);
    const c = g.get(k) ?? 0;
    if (c > 0) { overlap++; g.set(k, c - 1); }
  }
  return (2 * overlap) / (na.length - 1 + nb.length - 1);
}

function findRundown(ctx: Ctx): DbStageRundown {
  const r = ctx.db.stageRundowns.find((x) => x.id === ctx.params.rid && x.projectId === ctx.params.pid);
  if (!r) throw notFound('流程单不存在');
  return r;
}

function assertDurationMin(v: string): number {
  const n = Number(v);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < 1 || n > 1440) {
    throw badRequest('时长必须为 1–1440 分钟的整数');
  }
  return n;
}

function parseStartAt(v: unknown): string {
  const d = new Date(String(v));
  if (Number.isNaN(d.getTime())) throw badRequest('开始时间格式无效');
  return d.toISOString();
}

function parseParticipants(v: string): { cn: string; contact: string }[] {
  if (!v) return [];
  let arr: unknown;
  try {
    arr = JSON.parse(v);
  } catch {
    throw badRequest('participants 格式无效');
  }
  if (!Array.isArray(arr)) throw badRequest('participants 格式无效');
  return arr
    .map((p) => {
      const o: Record<string, unknown> = p !== null && typeof p === 'object' ? p : {};
      return {
        cn: String(o.cn ?? '').trim(),
        contact: String(o.contact ?? '').trim(),
      };
    })
    .filter((p) => p.cn);
}

function parseIdArray(v: string, field: string): string[] {
  if (!v) return [];
  let arr: unknown;
  try {
    arr = JSON.parse(v);
  } catch {
    throw badRequest(`${field} 格式无效`);
  }
  if (!Array.isArray(arr) || !arr.every((x) => typeof x === 'string')) throw badRequest(`${field} 格式无效`);
  return arr as string[];
}

/** 演示站文件即 db.files 条目，级联直接从记录中移除 */
function dropFiles(db: Db, ids: string[]) {
  for (const id of ids) delete db.files[id];
}

/** 惰性创建大屏分享（每 Rundown 一份） */
function loadOrCreateShare(db: Db, r: DbStageRundown): DbScreenShare {
  const existing = db.screenShares.find((s) => s.rundownId === r.id);
  if (existing) return existing;
  const share: DbScreenShare = { id: uid(), projectId: r.projectId, rundownId: r.id, token: uid(), enabled: false };
  db.screenShares.push(share);
  return share;
}

/** 执行中锁定编排（与后端 assertNotRunning 一致） */
function assertNotRunning(r: DbStageRundown) {
  if (r.execution.status === 'running') throw err(409, 'EXECUTION_RUNNING', '执行中，请先结束或重置执行');
}

async function saveAttachments(db: Db, fd: FormData): Promise<string[]> {
  const ids: string[] = [];
  for (const f of formFiles(fd)) ids.push(await storeUpload(db, f));
  return ids;
}

export const stageRundownRoutes: Route[] = [
  def('GET', '/api/projects/:pid/stage-rundowns', async (ctx) => {
    requireProject(ctx);
    const rundowns = ctx.db.stageRundowns
      .filter((r) => r.projectId === ctx.params.pid)
      .sort((a, b) => a.startAt.localeCompare(b.startAt) || a.createdAt.localeCompare(b.createdAt));
    return json({ rundowns: rundowns.map(summaryJson) });
  }),

  def('POST', '/api/projects/:pid/stage-rundowns', async (ctx) => {
    requireProject(ctx);
    const b = bodyObj(ctx);
    const name = String(b.name ?? '').trim();
    if (!name) throw badRequest('名称不能为空');
    const startAt = parseStartAt(b.startAt);
    const now = nowIso();
    const rundown: DbStageRundown = {
      id: uid(),
      projectId: ctx.params.pid,
      name,
      startAt,
      note: String(b.note ?? '').trim(),
      rev: 1,
      postAssignments: { consoleUserIds: [], stagehandUserIds: [] },
      items: [],
      execution: { status: 'idle', currentItemId: null, startedAt: null, finishedAt: null, shiftMin: 0, actuals: [] },
      createdBy: currentUser(ctx.db).id,
      createdAt: now,
      updatedAt: now,
    };
    ctx.db.stageRundowns.push(rundown);
    return json({ rundown: rundownJson(ctx.db, rundown) }, 201);
  }),

  // 注意：sync-proposals 必须注册在 :rid 之前
  def('GET', '/api/projects/:pid/stage-rundowns/sync-proposals', async (ctx) => {
    requireProject(ctx);
    const rid = ctx.query.get('rundownId');
    const list = (ctx.db.stageSyncProposals ?? [])
      .filter((p) => p.projectId === ctx.params.pid && p.status === 'pending')
      .filter((p) => !rid || !p.targetRundownId || p.targetRundownId === rid)
      .map((p) => ({
        id: p.id,
        signupId: p.signupId,
        signupName: p.signupName,
        targetRundownId: p.targetRundownId,
        suggestedRundownName: p.suggestedRundownName,
        itemIds: [...p.itemIds],
        itemCount: p.itemIds.length,
        note: p.note,
        status: p.status,
        createdBy: p.createdBy,
        createdByName: ctx.db.users.find((u) => u.id === p.createdBy)?.name ?? '未知用户',
        createdAt: p.createdAt,
      }));
    return json({ proposals: list });
  }),

  def('POST', '/api/projects/:pid/stage-rundowns/sync-proposals/:proposalId/dismiss', async (ctx) => {
    requireProject(ctx);
    const p = (ctx.db.stageSyncProposals ?? []).find((x) => x.id === ctx.params.proposalId && x.projectId === ctx.params.pid && x.status === 'pending');
    if (!p) throw notFound('待接收选单不存在');
    p.status = 'dismissed';
    p.resolvedBy = currentUser(ctx.db).id;
    p.resolvedAt = nowIso();
    return json({ ok: true });
  }),

  def('GET', '/api/projects/:pid/stage-rundowns/:rid', async (ctx) => {
    requireProject(ctx);
    return json({ rundown: rundownJson(ctx.db, findRundown(ctx)) });
  }),

  def('PATCH', '/api/projects/:pid/stage-rundowns/:rid', async (ctx) => {
    requireProject(ctx);
    const r = findRundown(ctx);
    const b = bodyObj(ctx);
    if (b.startAt !== undefined) assertNotRunning(r);
    if (b.name !== undefined) {
      const name = String(b.name).trim();
      if (!name) throw badRequest('名称不能为空');
      r.name = name;
    }
    if (b.startAt !== undefined) r.startAt = parseStartAt(b.startAt);
    if (b.note !== undefined) r.note = String(b.note).trim();
    r.rev = (r.rev ?? 1) + 1;
    r.updatedAt = nowIso();
    return json({ rundown: rundownJson(ctx.db, r) });
  }),

  def('DELETE', '/api/projects/:pid/stage-rundowns/:rid', async (ctx) => {
    requireProject(ctx);
    const r = findRundown(ctx);
    assertNotRunning(r);
    dropFiles(ctx.db, r.items.flatMap((it) => it.attachmentIds));
    ctx.db.stageRundowns = ctx.db.stageRundowns.filter((x) => x.id !== r.id);
    ctx.db.screenShares = ctx.db.screenShares.filter((s) => s.rundownId !== r.id);
    return json({ ok: true });
  }),

  def('POST', '/api/projects/:pid/stage-rundowns/:rid/items', async (ctx) => {
    requireProject(ctx);
    const r = findRundown(ctx);
    assertNotRunning(r);
    const fd = form(ctx);
    const name = formStr(fd, 'name').trim();
    if (!name) throw badRequest('节目名称不能为空');
    const durationMin = assertDurationMin(formStr(fd, 'durationMin'));
    const item: DbStageRundownItem = {
      id: uid(),
      name,
      durationMin,
      changeoverMin: Math.max(0, Number(formStr(fd, 'changeoverMin') || 0)),
      cueNote: formStr(fd, 'cueNote').trim(),
      participants: parseParticipants(formStr(fd, 'participants')),
      attachmentIds: await saveAttachments(ctx.db, fd),
      note: formStr(fd, 'note').trim(),
      origin: null,
    };
    r.items.push(item);
    r.rev = (r.rev ?? 1) + 1;
    r.updatedAt = nowIso();
    return json({ item: itemJson(ctx.db, item) }, 201);
  }),

  // 注意：items/reorder 必须注册在 items/:itemId 之前，否则会被 :itemId 捕获
  def('PATCH', '/api/projects/:pid/stage-rundowns/:rid/items/reorder', async (ctx) => {
    requireProject(ctx);
    const r = findRundown(ctx);
    const order = bodyObj(ctx).order;
    const current = r.items.map((it) => it.id);
    const bad = badRequest('order 必须与现有节目一一对应');
    if (!Array.isArray(order) || !order.every((x) => typeof x === 'string')) throw bad;
    if (order.length !== current.length) throw bad;
    const set = new Set(order as string[]);
    if (set.size !== current.length || !current.every((id) => set.has(id))) throw bad;
    // 执行中仅允许在未执行节目槽位内重排：有实际记录或为当前节目的位置必须原样
    const e = r.execution;
    if (e.status === 'running') {
      const locked = (id: string) => e.currentItemId === id || e.actuals.some((a) => a.itemId === id);
      for (let i = 0; i < current.length; i++) {
        if (locked(current[i]!) && (order as string[])[i] !== current[i]) {
          throw err(409, 'EXECUTION_RUNNING', '执行中仅可调整未执行节目的顺序');
        }
      }
    }
    const byId = new Map(r.items.map((it) => [it.id, it]));
    r.items = (order as string[]).map((id) => byId.get(id)!);
    r.rev = (r.rev ?? 1) + 1;
    r.updatedAt = nowIso();
    return json({ rundown: rundownJson(ctx.db, r) });
  }),

  def('PATCH', '/api/projects/:pid/stage-rundowns/:rid/items/:itemId', async (ctx) => {
    requireProject(ctx);
    const r = findRundown(ctx);
    assertNotRunning(r);
    const item = r.items.find((x) => x.id === ctx.params.itemId);
    if (!item) throw notFound('节目不存在');
    const fd = form(ctx);
    if (fd.has('name')) {
      const name = formStr(fd, 'name').trim();
      if (!name) throw badRequest('节目名称不能为空');
      item.name = name;
    }
    if (fd.has('durationMin')) item.durationMin = assertDurationMin(formStr(fd, 'durationMin'));
    if (fd.has('changeoverMin')) item.changeoverMin = Math.max(0, Number(formStr(fd, 'changeoverMin') || 0));
    if (fd.has('cueNote')) item.cueNote = formStr(fd, 'cueNote').trim();
    if (fd.has('participants')) item.participants = parseParticipants(formStr(fd, 'participants'));
    if (fd.has('note')) item.note = formStr(fd, 'note').trim();
    const removeIds = parseIdArray(formStr(fd, 'removeAttachmentIds'), 'removeAttachmentIds');
    if (removeIds.length) {
      const removeSet = new Set(removeIds);
      dropFiles(ctx.db, item.attachmentIds.filter((id) => removeSet.has(id)));
      item.attachmentIds = item.attachmentIds.filter((id) => !removeSet.has(id));
    }
    item.attachmentIds.push(...(await saveAttachments(ctx.db, fd)));
    r.rev = (r.rev ?? 1) + 1;
    r.updatedAt = nowIso();
    return json({ item: itemJson(ctx.db, item) });
  }),

  def('DELETE', '/api/projects/:pid/stage-rundowns/:rid/items/:itemId', async (ctx) => {
    requireProject(ctx);
    const r = findRundown(ctx);
    assertNotRunning(r);
    const item = r.items.find((x) => x.id === ctx.params.itemId);
    if (!item) throw notFound('节目不存在');
    dropFiles(ctx.db, item.attachmentIds);
    r.items = r.items.filter((x) => x.id !== item.id);
    r.rev = (r.rev ?? 1) + 1;
    r.updatedAt = nowIso();
    return json({ ok: true });
  }),

  def('GET', '/api/projects/:pid/stage-rundowns/:rid/claim-candidates', async (ctx) => {
    requireProject(ctx);
    const r = findRundown(ctx);
    const signups = ctx.db.stageSignups.filter((s) => s.projectId === ctx.params.pid);
    const linked = new Set(r.items.filter((it) => it.origin).map((it) => `${it.origin!.signupId}:${it.origin!.signupItemId}`));
    const items = r.items.filter((it) => !it.origin).map((rItem) => {
      const candidates = signups.flatMap((s) =>
        s.items
          .filter((si) => !linked.has(`${s.id}:${si.id}`))
          .map((si) => ({
            signupId: s.id,
            signupName: s.name,
            signupItemId: si.id,
            signupCode: si.code ?? '',
            name: si.name,
            durationMin: si.durationMin,
            participantCns: si.participants.map((p) => p.cn),
            status: si.withdrawnAt ? 'withdrawn' : si.isWaitlist ? 'waitlist' : si.status,
            score: Math.round(titleScore(rItem.name, si.name) * 100) / 100,
          }))
          .filter((c) => c.score >= 0.35 || (c.durationMin === rItem.durationMin && c.score >= 0.2)),
      ).sort((a, b) => b.score - a.score).slice(0, 5);
      return { rundownItemId: rItem.id, name: rItem.name, durationMin: rItem.durationMin, candidates };
    });
    return json({ rundownId: r.id, rundownRev: r.rev ?? 1, items });
  }),

  def('POST', '/api/projects/:pid/stage-rundowns/:rid/claim-links', async (ctx) => {
    requireProject(ctx);
    const r = findRundown(ctx);
    assertNotRunning(r);
    const b = bodyObj(ctx);
    if (b.expectedRundownRev !== undefined && Number(b.expectedRundownRev) !== (r.rev ?? 1)) {
      throw err(409, 'sync_stale', '流程单已更新，请刷新候选列表后再认领');
    }
    const links = Array.isArray(b.links) ? (b.links as Array<{ rundownItemId: string; signupId: string; signupItemId: string }>) : [];
    const now = nowIso();
    let linkedCount = 0;
    for (const l of links) {
      const rItem = r.items.find((x) => x.id === l.rundownItemId && !x.origin);
      const s = ctx.db.stageSignups.find((x) => x.id === l.signupId && x.projectId === ctx.params.pid);
      const si = s?.items.find((x) => x.id === l.signupItemId);
      if (!rItem || !s || !si) continue;
      rItem.origin = {
        signupId: s.id,
        signupItemId: si.id,
        signupCode: si.code ?? '',
        lastSyncedSource: {
          name: si.name,
          durationMin: si.durationMin,
          participantCns: si.participants.map((p) => p.cn),
          programType: si.programType ?? '',
          syncedAt: now,
          sourceItemRev: si.rev ?? 1,
        },
      };
      linkedCount++;
    }
    if (linkedCount > 0) {
      r.rev = (r.rev ?? 1) + 1;
      r.updatedAt = now;
    }
    return json({ linkedCount, rundown: rundownJson(ctx.db, r) });
  }),

  // ---------- 执行控制（语义同后端 stageRundowns.ts） ----------

  def('POST', '/api/projects/:pid/stage-rundowns/:rid/execution/start', async (ctx) => {
    requireProject(ctx);
    const r = findRundown(ctx);
    const e = r.execution;
    if (e.status === 'running') throw err(409, 'ALREADY_RUNNING', '已在执行中');
    if (r.items.length === 0) throw badRequest('请先添加节目');
    let target = r.items[0];
    const b = bodyObj(ctx);
    if (b.itemId !== undefined) {
      const found = r.items.find((x) => x.id === String(b.itemId));
      if (!found) throw badRequest('节目不存在');
      target = found;
    }
    // 总是重置后重记：idle→开始；finished→重新执行（清旧记录）
    const now = nowIso();
    r.execution = {
      status: 'running',
      currentItemId: target.id,
      startedAt: now,
      finishedAt: null,
      shiftMin: 0,
      actuals: [{ itemId: target.id, startedAt: now, endedAt: null }],
    };
    r.updatedAt = now;
    return json({ rundown: rundownJson(ctx.db, r) });
  }),

  def('POST', '/api/projects/:pid/stage-rundowns/:rid/execution/advance', async (ctx) => {
    requireProject(ctx);
    const r = findRundown(ctx);
    const e = r.execution;
    if (e.status !== 'running') throw err(409, 'NOT_RUNNING', '当前不在执行中');
    const now = nowIso();
    const cur = e.actuals.find((a) => a.itemId === e.currentItemId);
    if (cur) cur.endedAt = now;
    const idx = r.items.findIndex((it) => it.id === e.currentItemId);
    if (idx >= 0 && idx + 1 < r.items.length) {
      const next = r.items[idx + 1];
      e.currentItemId = next.id;
      e.actuals = e.actuals.filter((a) => a.itemId !== next.id);
      e.actuals.push({ itemId: next.id, startedAt: now, endedAt: null });
    } else {
      e.status = 'finished';
      e.finishedAt = now;
      e.currentItemId = null;
    }
    r.updatedAt = now;
    return json({ rundown: rundownJson(ctx.db, r) });
  }),

  def('POST', '/api/projects/:pid/stage-rundowns/:rid/execution/jump', async (ctx) => {
    requireProject(ctx);
    const r = findRundown(ctx);
    const b = bodyObj(ctx);
    const itemId = String(b.itemId ?? '');
    if (!itemId) throw badRequest('缺少节目');
    const e = r.execution;
    if (e.status !== 'running') throw err(409, 'NOT_RUNNING', '当前不在执行中');
    const target = r.items.find((x) => x.id === itemId);
    if (!target) throw badRequest('节目不存在');
    if (e.currentItemId === target.id) return json({ rundown: rundownJson(ctx.db, r) }); // 幂等
    const now = nowIso();
    const cur = e.actuals.find((a) => a.itemId === e.currentItemId);
    if (cur) cur.endedAt = now;
    e.actuals = e.actuals.filter((a) => a.itemId !== target.id);
    e.actuals.push({ itemId: target.id, startedAt: now, endedAt: null });
    e.currentItemId = target.id;
    r.updatedAt = now;
    return json({ rundown: rundownJson(ctx.db, r) });
  }),

  def('POST', '/api/projects/:pid/stage-rundowns/:rid/execution/shift', async (ctx) => {
    requireProject(ctx);
    const r = findRundown(ctx);
    const e = r.execution;
    if (e.status !== 'running') throw err(409, 'NOT_RUNNING', '当前不在执行中');
    const minutes = Number(bodyObj(ctx).minutes);
    if (!Number.isInteger(minutes) || Math.abs(minutes) > 240) throw badRequest('顺延分钟数必须为 ±240 内的整数');
    const next = e.shiftMin + minutes;
    if (Math.abs(next) > 1440) throw badRequest('顺延累计超出 ±1440 分钟');
    e.shiftMin = next;
    r.updatedAt = nowIso();
    return json({ rundown: rundownJson(ctx.db, r) });
  }),

  def('POST', '/api/projects/:pid/stage-rundowns/:rid/execution/finish', async (ctx) => {
    requireProject(ctx);
    const r = findRundown(ctx);
    const e = r.execution;
    if (e.status !== 'running') throw err(409, 'NOT_RUNNING', '当前不在执行中');
    const now = nowIso();
    const cur = e.actuals.find((a) => a.itemId === e.currentItemId);
    if (cur && !cur.endedAt) cur.endedAt = now;
    e.status = 'finished';
    e.finishedAt = now;
    e.currentItemId = null;
    r.updatedAt = now;
    return json({ rundown: rundownJson(ctx.db, r) });
  }),

  def('POST', '/api/projects/:pid/stage-rundowns/:rid/execution/reset', async (ctx) => {
    requireProject(ctx);
    const r = findRundown(ctx);
    r.execution = { status: 'idle', currentItemId: null, startedAt: null, finishedAt: null, shiftMin: 0, actuals: [] };
    r.updatedAt = nowIso();
    return json({ rundown: rundownJson(ctx.db, r) });
  }),

  // ---------- 岗位委派与定稿快照发布（A6 演示站镜像） ----------

  def('PATCH', '/api/projects/:pid/stage-rundowns/:rid/post-assignments', async (ctx) => {
    requireProject(ctx);
    const r = findRundown(ctx);
    const b = bodyObj(ctx);
    r.postAssignments = {
      consoleUserIds: Array.isArray(b.consoleUserIds) ? [...new Set(b.consoleUserIds.map(String))] : [],
      stagehandUserIds: Array.isArray(b.stagehandUserIds) ? [...new Set(b.stagehandUserIds.map(String))] : [],
    };
    r.rev = (r.rev ?? 1) + 1;
    r.updatedAt = nowIso();
    return json({ postAssignments: r.postAssignments, rundown: rundownJson(ctx.db, r) });
  }),

  def('GET', '/api/projects/:pid/stage-rundowns/:rid/releases', async (ctx) => {
    requireProject(ctx);
    const r = findRundown(ctx);
    const list = (ctx.db.stageRundownReleases ?? [])
      .filter((x) => x.rundownId === r.id && x.status === 'published')
      .sort((a, b) => b.releaseVersion - a.releaseVersion)
      .map((x) => demoRelSummary(ctx.db, x));
    return json({ latestReleaseVersion: r.latestReleaseVersion ?? 0, releases: list });
  }),

  def('POST', '/api/projects/:pid/stage-rundowns/:rid/releases/preview', async (ctx) => {
    requireProject(ctx);
    const r = findRundown(ctx);
    const b = bodyObj(ctx);
    const basedOn = b.basedOnReleaseVersion ? Number(b.basedOnReleaseVersion) : null;
    const built = demoBuildReleasePreview(ctx.db, r, basedOn);
    return json({
      rundownId: r.id,
      rundownName: r.name,
      rundownRev: r.rev ?? 1,
      latestReleaseVersion: built.latestReleaseVersion,
      nextReleaseVersion: built.latestReleaseVersion + 1,
      basedOnReleaseVersion: basedOn,
      canPublish: built.blockers.length === 0,
      blockers: built.blockers,
      warnings: built.warnings,
      changes: built.changes,
      suggestedNotifyPosts: built.suggestedNotifyPosts,
      affectedFollowingCount: built.affectedFollowingCount,
      itemCount: built.items.length,
      totalFileCount: built.items.reduce((s, it) => s + it.deliverables.length + it.manualAttachments.length, 0),
    });
  }),

  def('POST', '/api/projects/:pid/stage-rundowns/:rid/releases', async (ctx) => {
    requireProject(ctx);
    const r = findRundown(ctx);
    const b = bodyObj(ctx);
    const opId = String(b.clientOpId ?? '').trim();
    if (!opId) throw badRequest('缺少 clientOpId');
    if (!ctx.db.stageRundownReleases) ctx.db.stageRundownReleases = [];
    const dup = ctx.db.stageRundownReleases.find((x) => x.rundownId === r.id && x.clientOpId === opId);
    if (dup) {
      return json({ deduplicated: true, release: demoRelSummary(ctx.db, dup), latestReleaseVersion: r.latestReleaseVersion ?? dup.releaseVersion });
    }
    if (Number(b.expectedRundownRev ?? b.rundownRev) !== (r.rev ?? 1)) {
      return json({ error: { code: 'release_stale', message: '流程单草稿已更新，请刷新预检差异后再发布' } }, 409);
    }
    const basedOn = b.basedOnReleaseVersion ? Number(b.basedOnReleaseVersion) : null;
    const built = demoBuildReleasePreview(ctx.db, r, basedOn);
    if (built.blockers.length > 0) {
      return json({ error: { code: 'release_blocked', message: `存在 ${built.blockers.length} 项发布阻断` }, blockers: built.blockers }, 422);
    }
    const warningAck = String(b.warningAck ?? '').trim();
    if (built.warnings.length > 0 && !warningAck) {
      return json({ error: { code: 'warning_ack_required', message: `存在 ${built.warnings.length} 项警告` }, warnings: built.warnings }, 422);
    }
    const nextVer = built.latestReleaseVersion + 1;
    const me = currentUser(ctx.db);
    const created: DbStageRundownRelease = {
      id: `srr-${uid()}`,
      projectId: r.projectId,
      rundownId: r.id,
      releaseVersion: nextVer,
      status: 'published',
      clientOpId: opId,
      sourceRundownRev: r.rev ?? 1,
      rundownName: r.name,
      startAt: r.startAt,
      note: r.note,
      releaseNote: String(b.releaseNote ?? '').trim(),
      warningAck,
      notifyPosts: Array.isArray(b.notifyPosts) ? b.notifyPosts : built.suggestedNotifyPosts,
      basedOnReleaseVersion: basedOn,
      items: built.items,
      changes: built.changes,
      affectedFollowingCount: built.affectedFollowingCount,
      publishedBy: me.id,
      publishedAt: nowIso(),
    };
    ctx.db.stageRundownReleases.push(created);
    r.latestReleaseId = created.id;
    r.latestReleaseVersion = nextVer;
    return json({ deduplicated: false, release: demoRelSummary(ctx.db, created), latestReleaseVersion: nextVer }, 201);
  }),

  def('GET', '/api/projects/:pid/stage-rundowns/:rid/releases/:ver/acks', async (ctx) => {
    const { project, membership } = requireProject(ctx);
    const r = findRundown(ctx);
    const perms = myPermissions(ctx.db, project, membership);
    const isStageAdmin = perms.has('project:manage') || perms.has('tools:manage');
    const rels = (ctx.db.stageRundownReleases ?? []).filter((x) => x.rundownId === r.id && x.status === 'published').sort((a, b) => b.releaseVersion - a.releaseVersion);
    const cur = ctx.params.ver === 'latest' ? rels[0] : rels.find((x) => x.releaseVersion === Number(ctx.params.ver));
    if (!cur) throw notFound('未找到指定定稿版本');
    const ackSummary = computeDemoAckSummary(ctx.db, r, cur, currentUser(ctx.db).id, isStageAdmin);
    return json({
      rundownId: r.id,
      releaseId: cur.id,
      releaseVersion: cur.releaseVersion,
      latestReleaseVersion: rels[0].releaseVersion,
      postAssignments: r.postAssignments ?? { consoleUserIds: [], stagehandUserIds: [] },
      ackSummary,
    });
  }),

  def('POST', '/api/projects/:pid/stage-rundowns/:rid/releases/:ver/acks', async (ctx) => {
    const { project, membership } = requireProject(ctx);
    const r = findRundown(ctx);
    const me = currentUser(ctx.db);
    const perms = myPermissions(ctx.db, project, membership);
    const isStageAdmin = perms.has('project:manage') || perms.has('tools:manage');
    const b = bodyObj(ctx);
    const post = String(b.post ?? '') as StageReleasePost;
    if (post !== 'console' && post !== 'stagehand') throw badRequest('post 须为 console 或 stagehand');
    const clientOpId = String(b.clientOpId ?? '').trim();
    if (!clientOpId) throw badRequest('缺少 clientOpId');
    const mode = String(b.mode ?? 'self');
    if (mode === 'proxy') {
      if (!isStageAdmin) throw err(403, 'forbidden', '仅舞台管理者可代记岗位回执');
      if (!['qq', 'intercom', 'onsite'].includes(String(b.proxyChannel ?? ''))) throw badRequest('代记回执须选择回复渠道');
      if (!String(b.actualResponderLabel ?? '').trim()) throw badRequest('代记回执须填写实际回复人姓名');
    } else if (!isStageAdmin) {
      const pa = r.postAssignments ?? { consoleUserIds: [], stagehandUserIds: [] };
      if ((post === 'console' && !pa.consoleUserIds.includes(me.id)) || (post === 'stagehand' && !pa.stagehandUserIds.includes(me.id))) {
        throw err(403, 'forbidden', `仅${DEMO_POST_LABEL[post]}成员或舞台管理者可确认该岗位回执`);
      }
    }
    const rels = (ctx.db.stageRundownReleases ?? []).filter((x) => x.rundownId === r.id && x.status === 'published').sort((a, b) => b.releaseVersion - a.releaseVersion);
    const cur = ctx.params.ver === 'latest' ? rels[0] : rels.find((x) => x.releaseVersion === Number(ctx.params.ver));
    if (!cur) throw notFound('未找到指定定稿版本');
    const latestAffected = rels.find((x) => x.notifyPosts.includes(post));
    if (latestAffected && cur.releaseVersion < latestAffected.releaseVersion) {
      return json({
        error: {
          code: 'release_superseded',
          message: `第 ${cur.releaseVersion} 版回执已过期，${DEMO_POST_LABEL[post]}存在更新的第 ${latestAffected.releaseVersion} 版定稿变更`,
        },
        latestReleaseVersion: rels[0].releaseVersion,
        latestAffectedVersion: latestAffected.releaseVersion,
        latestReleaseNote: rels[0].releaseNote,
        latestChanges: rels[0].changes,
        latestAffectedChanges: latestAffected.changes,
      }, 409);
    }
    if (!cur.notifyPosts.includes(post)) throw err(400, 'post_not_affected', `第 ${cur.releaseVersion} 版未涉及${DEMO_POST_LABEL[post]}变更`);
    if (!ctx.db.stageReleaseAcks) ctx.db.stageReleaseAcks = [];
    const existing = ctx.db.stageReleaseAcks.find((a) => a.releaseId === cur.id && a.post === post);
    if (existing) {
      return json({
        deduplicated: true,
        ack: { ...existing, confirmedByName: ctx.db.users.find((u) => u.id === existing.confirmedBy)?.name ?? '未知用户' },
        ackSummary: computeDemoAckSummary(ctx.db, r, cur, me.id, isStageAdmin),
      });
    }
    const created: DbStageReleaseAck = {
      id: `sra-${uid()}`,
      projectId: r.projectId,
      rundownId: r.id,
      releaseId: cur.id,
      releaseVersion: cur.releaseVersion,
      post,
      clientOpId,
      confirmedBy: me.id,
      confirmedAt: nowIso(),
      mode: mode === 'proxy' ? 'proxy' : 'self',
      proxyChannel: mode === 'proxy' ? String(b.proxyChannel) : '',
      actualResponderLabel: mode === 'proxy' ? String(b.actualResponderLabel).trim() : '',
      note: String(b.note ?? '').trim(),
    };
    ctx.db.stageReleaseAcks.push(created);
    return json({
      deduplicated: false,
      ack: { ...created, confirmedByName: me.name },
      ackSummary: computeDemoAckSummary(ctx.db, r, cur, me.id, isStageAdmin),
    }, 201);
  }),

  def('GET', '/api/projects/:pid/stage-rundowns/:rid/releases/:ver/media-pack', async (ctx) => {
    requireProject(ctx);
    const r = findRundown(ctx);
    const rels = (ctx.db.stageRundownReleases ?? []).filter((x) => x.rundownId === r.id && x.status === 'published');
    const cur = ctx.params.ver === 'latest'
      ? rels.sort((a, b) => b.releaseVersion - a.releaseVersion)[0]
      : rels.find((x) => x.releaseVersion === Number(ctx.params.ver));
    if (!cur) throw notFound('未找到指定定稿版本');
    const cmpParam = ctx.query.get('compareTo');
    const cmpVer = cmpParam !== null && cmpParam !== '' ? Number(cmpParam) : cur.releaseVersion > 1 ? cur.releaseVersion - 1 : null;
    const prev = cmpVer ? rels.find((x) => x.releaseVersion === cmpVer && x.releaseVersion !== cur.releaseVersion) ?? null : null;
    const prevByHash = new Map<string, string>();
    if (prev) {
      for (const it of prev.items) {
        for (const d of it.deliverables) prevByHash.set(d.sha256 || d.fileId, d.packFilename);
        for (const a of it.manualAttachments) prevByHash.set(a.sha256 || a.fileId, a.packFilename);
      }
    }
    const files = cur.items.flatMap((it) => [
      ...it.deliverables.map((d) => {
        const key = d.sha256 || d.fileId;
        const prevName = prevByHash.get(key) ?? null;
        const syncAction: 'download' | 'rename_only' | 'unchanged' = !prev ? 'download' : prevName === null ? 'download' : prevName === d.packFilename ? 'unchanged' : 'rename_only';
        return {
          order: it.order, signupCode: it.signupCode, itemName: it.name, entryType: 'deliverable' as const,
          title: d.title, version: d.version, fileId: d.fileId, filename: d.filename, packFilename: d.packFilename,
          previousPackFilename: prevName, mime: d.mime, size: d.size, sha256: d.sha256,
          cueStart: it.productionSpec.cueStart, fadeOut: it.productionSpec.fadeOut, syncAction,
        };
      }),
      ...it.manualAttachments.map((a) => {
        const key = a.sha256 || a.fileId;
        const prevName = prevByHash.get(key) ?? null;
        const syncAction: 'download' | 'rename_only' | 'unchanged' = !prev ? 'download' : prevName === null ? 'download' : prevName === a.packFilename ? 'unchanged' : 'rename_only';
        return {
          order: it.order, signupCode: it.signupCode, itemName: it.name, entryType: 'attachment' as const,
          title: a.filename, version: null, fileId: a.fileId, filename: a.filename, packFilename: a.packFilename,
          previousPackFilename: prevName, mime: a.mime, size: a.size, sha256: a.sha256,
          cueStart: it.productionSpec.cueStart, fadeOut: it.productionSpec.fadeOut, syncAction,
        };
      }),
    ]);
    const renames = files.filter((f) => f.syncAction === 'rename_only' && f.previousPackFilename);
    return json({
      rundownId: r.id, rundownName: r.name, releaseVersion: cur.releaseVersion, compareToVersion: prev?.releaseVersion ?? null,
      summary: {
        totalFiles: files.length,
        downloadCount: files.filter((f) => f.syncAction === 'download').length,
        renameOnlyCount: renames.length,
        unchangedCount: files.filter((f) => f.syncAction === 'unchanged').length,
        downloadBytes: files.filter((f) => f.syncAction === 'download').reduce((s, f) => s + f.size, 0),
      },
      files,
      renameScripts: {
        sh: ['#!/usr/bin/env bash', ...renames.map((x) => `[ -f '${x.previousPackFilename}' ] && mv -n '${x.previousPackFilename}' '${x.packFilename}'`)].join('\n') + '\n',
        bat: ['@echo off', ...renames.map((x) => `if exist "${x.previousPackFilename}" ren "${x.previousPackFilename}" "${x.packFilename}"`)].join('\r\n') + '\r\n',
      },
      endpointHint: 'media-pack',
    });
  }),

  def('GET', '/api/projects/:pid/stage-rundowns/:rid/releases/:ver', async (ctx) => {
    const { project, membership } = requireProject(ctx);
    const r = findRundown(ctx);
    const perms = myPermissions(ctx.db, project, membership);
    const isStageAdmin = perms.has('project:manage') || perms.has('tools:manage');
    const rels = (ctx.db.stageRundownReleases ?? []).filter((x) => x.rundownId === r.id && x.status === 'published');
    const cur = ctx.params.ver === 'latest'
      ? rels.sort((a, b) => b.releaseVersion - a.releaseVersion)[0]
      : rels.find((x) => x.releaseVersion === Number(ctx.params.ver));
    if (!cur) throw notFound('未找到指定定稿版本');
    const rawView = ctx.query.get('view') || 'public_summary';
    const view = rawView === 'console' || rawView === 'stagehand' || rawView === 'public_summary' ? rawView : 'public_summary';
    const items = cur.items.map((it, idx) => {
      const nextIt = cur.items[idx + 1] ?? null;
      if (view === 'public_summary') {
        return { order: it.order, rundownItemId: it.rundownItemId, signupCode: it.signupCode, name: it.name, durationMin: it.durationMin, changeoverMin: it.changeoverMin, plannedStartAt: it.plannedStartAt, plannedEndAt: it.plannedEndAt, participantCns: it.participantCns };
      }
      if (view === 'stagehand') {
        return { order: it.order, rundownItemId: it.rundownItemId, signupCode: it.signupCode, name: it.name, programType: it.programType, durationMin: it.durationMin, changeoverMin: it.changeoverMin, plannedStartAt: it.plannedStartAt, plannedEndAt: it.plannedEndAt, participantCns: it.participantCns, entryDirection: it.productionSpec.entryDirection, changeoverNote: it.productionSpec.changeoverNote, nextItemName: nextIt?.name ?? '', deliverableReadyCount: it.deliverableReadyCount, deliverableRequiredCount: it.deliverableRequiredCount };
      }
      return { order: it.order, rundownItemId: it.rundownItemId, signupCode: it.signupCode, name: it.name, programType: it.programType, durationMin: it.durationMin, changeoverMin: it.changeoverMin, plannedStartAt: it.plannedStartAt, plannedEndAt: it.plannedEndAt, participantCns: it.participantCns, cueNote: it.cueNote, productionSpec: it.productionSpec, deliverables: it.deliverables, manualAttachments: it.manualAttachments };
    });
    const pub = ctx.db.users.find((u) => u.id === cur.publishedBy);
    return json({
      release: {
        id: cur.id, rundownId: cur.rundownId, rundownName: cur.rundownName, startAt: cur.startAt,
        releaseVersion: cur.releaseVersion, releaseNote: cur.releaseNote, warningAck: cur.warningAck,
        notifyPosts: cur.notifyPosts, basedOnReleaseVersion: cur.basedOnReleaseVersion,
        publishedByName: pub?.name ?? '未知用户', publishedAt: cur.publishedAt,
        changes: cur.changes, affectedFollowingCount: cur.affectedFollowingCount,
      },
      view,
      items,
      ackSummary: computeDemoAckSummary(ctx.db, r, cur, currentUser(ctx.db).id, isStageAdmin),
    });
  }),

  // ---------- 现场大屏分享 ----------

  def('GET', '/api/projects/:pid/stage-rundowns/:rid/screen-share', async (ctx) => {
    requireProject(ctx);
    const share = loadOrCreateShare(ctx.db, findRundown(ctx));
    return json({ share: { enabled: share.enabled, token: share.token } });
  }),

  def('PUT', '/api/projects/:pid/stage-rundowns/:rid/screen-share', async (ctx) => {
    requireProject(ctx);
    const share = loadOrCreateShare(ctx.db, findRundown(ctx));
    const b = bodyObj(ctx);
    if (typeof b.enabled === 'boolean') share.enabled = b.enabled;
    if (b.regenerate === true) share.token = uid();
    return json({ share: { enabled: share.enabled, token: share.token } });
  }),

  // ---------- 对外免登录公开端点（白名单：无 contact/note/attachments） ----------

  def('GET', '/api/public/rundown-screen/:token', async (ctx) => {
    const share = ctx.db.screenShares.find((s) => s.token === ctx.params.token);
    if (!share || !share.enabled) throw notFound('链接不存在或已关闭');
    const r = ctx.db.stageRundowns.find((x) => x.id === share.rundownId && x.projectId === share.projectId);
    if (!r) throw notFound('链接不存在或已关闭');
    const project = ctx.db.projects.find((p) => p.id === share.projectId);
    if (!project) throw notFound('链接不存在或已关闭');
    const nowMs = Date.now();
    const announcements = ctx.db.announcements
      .filter((a) => a.projectId === share.projectId && a.type === 'emergency')
      .filter((a) => !a.expiresAt || new Date(a.expiresAt).getTime() > nowMs)
      .filter((a) => a.visibility.userIds.length === 0 && a.visibility.roleNames.length === 0)
      .sort(
        (a, b) =>
          Number(b.isPinned) - Number(a.isPinned) || new Date(b.publishedAt).getTime() - new Date(a.publishedAt).getTime(),
      )
      .slice(0, 5)
      .map((a) => ({ id: a.id, title: a.title, content: a.content, publishedAt: a.publishedAt }));
    const pubRel = r.latestReleaseId
      ? (ctx.db.stageRundownReleases ?? []).find((x) => x.id === r.latestReleaseId && x.status === 'published')
      : null;
    return json({
      projectName: project.name,
      now: nowIso(),
      rundown: pubRel
        ? {
            name: pubRel.rundownName,
            startAt: pubRel.startAt,
            releaseVersion: pubRel.releaseVersion,
            publishedAt: pubRel.publishedAt,
            items: pubRel.items.map((it) => ({
              id: it.rundownItemId,
              name: it.name,
              durationMin: it.durationMin,
              participants: it.participantCns.map((cn) => ({ cn })),
            })),
            execution: r.execution,
          }
        : {
            name: r.name,
            startAt: r.startAt,
            releaseVersion: null,
            publishedAt: null,
            items: r.items.map((it) => ({
              id: it.id,
              name: it.name,
              durationMin: it.durationMin,
              participants: it.participants.map((p) => ({ cn: p.cn })),
            })),
            execution: r.execution,
          },
      announcements,
    });
  }),
];

function demoRelSummary(db: Db, d: DbStageRundownRelease) {
  const pub = db.users.find((u) => u.id === d.publishedBy);
  return {
    id: d.id, releaseVersion: d.releaseVersion, releaseNote: d.releaseNote, warningAck: d.warningAck,
    notifyPosts: d.notifyPosts, basedOnReleaseVersion: d.basedOnReleaseVersion,
    itemCount: d.items.length,
    fileCount: d.items.reduce((s, it) => s + it.deliverables.length + it.manualAttachments.length, 0),
    changeCount: d.changes.length, affectedFollowingCount: d.affectedFollowingCount,
    publishedBy: d.publishedBy, publishedByName: pub?.name ?? '未知用户', publishedAt: d.publishedAt,
  };
}

function demoPackName(order: number, code: string, name: string, title: string, ver: number | null, orig: string) {
  const ext = orig.includes('.') ? `.${orig.split('.').pop()!.toLowerCase()}` : '.bin';
  const parts = [String(order).padStart(2, '0'), code, name, title].filter(Boolean);
  if (ver !== null) parts.push(`v${ver}`);
  return `${parts.join('_').replace(/[\\/:*?"<>|\s]+/g, '_')}${ext}`;
}

function demoBuildReleasePreview(db: Db, r: DbStageRundown, basedOn: number | null) {
  const rels = (db.stageRundownReleases ?? []).filter((x) => x.rundownId === r.id && x.status === 'published').sort((a, b) => b.releaseVersion - a.releaseVersion);
  const prev = rels[0] ?? null;
  const blockers: Array<{ code: string; rundownItemId: string | null; signupCode: string; itemName: string; message: string }> = [];
  const warnings: Array<{ code: string; rundownItemId: string | null; signupCode: string; itemName: string; message: string }> = [];
  let items: DbStageRundownReleaseItem[] = [];

  if (basedOn) {
    const src = rels.find((x) => x.releaseVersion === basedOn);
    if (!src) throw notFound(`未找到第 ${basedOn} 版定稿`);
    items = src.items.map((x) => ({ ...x }));
  } else {
    let cursor = new Date(r.startAt).getTime();
    items = r.items.map((it, idx) => {
      if (idx > 0) cursor += (r.items[idx - 1].changeoverMin ?? 0) * 60_000;
      const start = new Date(cursor);
      const end = new Date(cursor + it.durationMin * 60_000);
      cursor = end.getTime();
      const signup = it.origin ? db.stageSignups.find((s) => s.id === it.origin!.signupId) : null;
      const si = signup && it.origin ? signup.items.find((x) => x.id === it.origin!.signupItemId) : null;
      const delivs = it.origin ? (db.stageDeliverables ?? []).filter((d) => d.signupItemId === it.origin!.signupItemId) : [];
      const lockedDelivs: DbStageRundownReleaseItem['deliverables'] = [];
      let readyCnt = 0;
      let reqCnt = 0;
      if (it.origin && si) {
        if (si.withdrawnAt || si.status !== 'approved') {
          blockers.push({ code: 'withdrawn_or_revoked', rundownItemId: it.id, signupCode: it.origin.signupCode, itemName: it.name, message: '关联节目已退演或撤销录用' });
        }
        for (const d of delivs) {
          if (d.required) reqCnt++;
          if (d.status === 'waived') { if (d.required) readyCnt++; continue; }
          if (d.status !== 'adopted' || d.adoptedVersion === null) {
            if (d.required) blockers.push({ code: 'missing_required_deliverable', rundownItemId: it.id, signupCode: it.origin.signupCode, itemName: it.name, message: `必交正式件「${d.title}」尚未采纳通过` });
            continue;
          }
          const v = d.versions.find((x) => x.version === d.adoptedVersion);
          if (!v || v.checkStatus !== 'passed') continue;
          if (d.required) readyCnt++;
          lockedDelivs.push({
            deliverableId: d.id, kind: d.kind, title: d.title, version: v.version,
            fileId: v.fileId, filename: v.filename, mime: v.mime, size: v.size, sha256: v.sha256,
            packFilename: demoPackName(idx + 1, it.origin.signupCode, it.name, d.title, v.version, v.filename),
          });
        }
        if (si.durationMin !== it.origin.lastSyncedSource.durationMin) {
          warnings.push({ code: 'pending_sync_diff', rundownItemId: it.id, signupCode: it.origin.signupCode, itemName: it.name, message: `报名侧时长已改为 ${si.durationMin} 分钟，尚有未处理同步差异` });
        }
      }
      return {
        order: idx + 1, rundownItemId: it.id, signupId: it.origin?.signupId ?? null, signupItemId: it.origin?.signupItemId ?? null,
        signupCode: it.origin?.signupCode ?? '', name: it.name, programType: si?.programType ?? '',
        durationMin: it.durationMin, changeoverMin: it.changeoverMin ?? 0,
        plannedStartAt: start.toISOString(), plannedEndAt: end.toISOString(),
        participantCns: it.participants.map((p) => p.cn), cueNote: it.cueNote ?? '',
        productionSpec: si?.productionSpec ?? { cueStart: '', fadeOut: '', micCount: null, entryDirection: '', changeoverNote: '' },
        deliverables: lockedDelivs, manualAttachments: [], deliverableReadyCount: readyCnt, deliverableRequiredCount: reqCnt,
      };
    });
  }

  const changes: DbStageRundownRelease['changes'] = [];
  if (prev) {
    const pMap = new Map(prev.items.map((x) => [x.rundownItemId, x]));
    for (const cur of items) {
      const old = pMap.get(cur.rundownItemId);
      if (!old) {
        changes.push({ kind: 'added', rundownItemId: cur.rundownItemId, signupCode: cur.signupCode, itemName: cur.name, summary: `新增 #${cur.order} ${cur.name}`, affectedPosts: ['console', 'stagehand'], oldOrder: null, newOrder: cur.order, detail: '' });
        continue;
      }
      const oldSig = old.deliverables.map((d) => `${d.title}:v${d.version}`).join('|');
      const curSig = cur.deliverables.map((d) => `${d.title}:v${d.version}`).join('|');
      if (oldSig !== curSig) {
        changes.push({
          kind: 'media_replaced', rundownItemId: cur.rundownItemId, signupCode: cur.signupCode, itemName: cur.name,
          summary: `正式件更新：${old.deliverables.map((d) => `${d.title} v${d.version}`).join('、') || '无'} → ${cur.deliverables.map((d) => `${d.title} v${d.version}`).join('、') || '无'}`,
          affectedPosts: ['console'], oldOrder: old.order, newOrder: cur.order, detail: '需控台按增量清单核对并更新文件',
        });
      }
      if (old.order !== cur.order) {
        changes.push({ kind: 'reordered', rundownItemId: cur.rundownItemId, signupCode: cur.signupCode, itemName: cur.name, summary: `出场序 #${old.order} → #${cur.order}`, affectedPosts: ['console', 'stagehand'], oldOrder: old.order, newOrder: cur.order, detail: '仅需重命名，无需重下' });
      }
    }
  }
  return {
    latestReleaseVersion: prev?.releaseVersion ?? 0,
    items,
    blockers,
    warnings,
    changes,
    suggestedNotifyPosts: [...new Set(changes.flatMap((c) => c.affectedPosts))] as ('console' | 'stagehand')[],
    affectedFollowingCount: changes.some((c) => c.kind === 'added' || c.kind === 'reordered') ? items.length : 0,
  };
}
