import { badRequest, bodyObj, currentUser, deleteDemoFiles, err, form, formFiles, json, myPermissions, nameOf, notFound, nowIso, requireProject, storeUpload, uid } from '../helpers';
import { allocationError, allocationShares, computeFinanceSummary, formatCents, MAX_ITEM_CENTS, MAX_TICKET_COUNT, operatingTotals, ticketIncome, validMode, type LedgerEntry } from '../financeKernel';
import { applyRuleDraft, emptyRules, projectRules, resolveRuleConflict, type RuleDirectoryPerson } from '../financeRuleLogic';
import { settlementCsv, transactionsCsv } from '../financeCsv';
import { assertAssignable, financeAllocation, financeEntries, financePayer, keyOf, parseRef, resolveFinancePerson, viewPerson } from '../people';
import type { PersonRef } from '../../types';
import { def, type Route } from '../router';
import type { Ctx, Db, DbFinanceSnapshot, DbFinanceTransfer, DbProject, DbTransaction, DbTransactionAudit } from '../types';

function ensureTransfers(db: Db): DbFinanceTransfer[] {
  if (!db.financeTransfers) db.financeTransfers = [];
  return db.financeTransfers;
}

function demoPartyKey(db: Db, projectId: string, party: DbFinanceTransfer['fromParty']): string {
  if (party.kind === 'pool') return 'pool';
  return keyOf(resolveFinancePerson(db, projectId, { kind: party.kind, id: party.id! }));
}

function serializeDemoTransfer(db: Db, tr: DbFinanceTransfer) {
  const viewParty = (p: DbFinanceTransfer['fromParty']) => {
    if (p.kind === 'pool') return { kind: 'pool' as const, id: null, personKey: 'pool', name: '项目公款池' };
    const ref: PersonRef = { kind: p.kind, id: p.id! };
    const v = viewPerson(db, tr.projectId, ref);
    return { kind: p.kind, id: p.id!, personKey: keyOf(resolveFinancePerson(db, tr.projectId, ref)), name: v.name };
  };
  return {
    id: tr.id, clientOpId: tr.clientOpId, snapshotVersion: tr.snapshotVersion,
    fromParty: viewParty(tr.fromParty), toParty: viewParty(tr.toParty),
    amountCents: tr.amountCents, transferredAt: tr.transferredAt, note: tr.note,
    attachments: tr.attachmentFileIds.flatMap((id) => (db.files[id] ? [{ id, filename: db.files[id].filename }] : [])),
    status: tr.status,
    confirmedBy: tr.confirmedBy ?? null, confirmedByName: tr.confirmedBy ? nameOf(db, tr.confirmedBy) : null,
    confirmedAt: tr.confirmedAt ?? null, confirmMode: tr.confirmMode ?? null, confirmSourceNote: tr.confirmSourceNote ?? '',
    disputeReason: tr.disputeReason ?? '', disputedByName: tr.disputedBy ? nameOf(db, tr.disputedBy) : null, disputedAt: tr.disputedAt ?? null,
    reversalReason: tr.reversalReason ?? '', reversedByName: tr.reversedBy ? nameOf(db, tr.reversedBy) : null, reversedAt: tr.reversedAt ?? null,
    createdBy: tr.createdBy, createdByName: nameOf(db, tr.createdBy), createdAt: tr.createdAt,
  };
}

function demoReconciliation(db: Db, project: DbProject, summary: ReturnType<typeof computeFinanceSummary>, transfers: DbFinanceTransfer[], hasConflicts: boolean) {
  const active = new Set(['paid_pending_confirm', 'confirmed']);
  const stats = new Map<string, { inCents: bigint; outCents: bigint; pIn: bigint; pOut: bigint; dCnt: number; dAmt: bigint }>();
  const touch = (k: string) => {
    let s = stats.get(k);
    if (!s) { s = { inCents: 0n, outCents: 0n, pIn: 0n, pOut: 0n, dCnt: 0, dAmt: 0n }; stats.set(k, s); }
    return s;
  };
  let poolIn = 0n; let poolOut = 0n;
  for (const tr of transfers) {
    const fk = demoPartyKey(db, project.id, tr.fromParty);
    const tk = demoPartyKey(db, project.id, tr.toParty);
    const amt = BigInt(tr.amountCents);
    if (active.has(tr.status)) {
      if (fk === 'pool') poolOut += amt; else { const s = touch(fk); s.outCents += amt; if (tr.status === 'paid_pending_confirm') s.pOut += amt; }
      if (tk === 'pool') poolIn += amt; else { const s = touch(tk); s.inCents += amt; if (tr.status === 'paid_pending_confirm') s.pIn += amt; }
    } else if (tr.status === 'disputed') {
      if (fk !== 'pool') { const s = touch(fk); s.dCnt++; s.dAmt += amt; }
      if (tk !== 'pool') { const s = touch(tk); s.dCnt++; s.dAmt += amt; }
    }
  }
  const perPerson = summary.perPerson.map((p) => {
    const s = stats.get(p.personKey) ?? { inCents: 0n, outCents: 0n, pIn: 0n, pOut: 0n, dCnt: 0, dAmt: 0n };
    const rem = Number(BigInt(p.netCents) - s.inCents + s.outCents);
    const overpaid = (p.netCents < 0 && rem > 0) || (p.netCents > 0 && rem < 0) || (p.netCents === 0 && rem !== 0);
    const reasons: string[] = [];
    if (overpaid) reasons.push('存在超付或方向反转，请财务人工核对');
    if (s.dCnt > 0) reasons.push(`有 ${s.dCnt} 笔争议中转款`);
    if (hasConflicts) reasons.push('存在未裁决人员绑定规则冲突');
    return {
      personKey: p.personKey, kind: p.kind, id: p.id, name: p.name, status: p.status,
      netCents: p.netCents, receivedCents: Number(s.inCents), paidOutCents: Number(s.outCents),
      pendingConfirmInCents: Number(s.pIn), pendingConfirmOutCents: Number(s.pOut),
      disputedCount: s.dCnt, disputedCents: Number(s.dAmt), remainingNetCents: rem,
      needsReview: reasons.length > 0, reviewReason: reasons.join('；'),
    };
  });
  const remPool = BigInt(summary.availablePoolCashCents) + poolIn - poolOut;
  const debtors = perPerson.filter((p) => !p.needsReview && p.remainingNetCents < 0).map((p) => ({ personKey: p.personKey, name: p.name, rem: BigInt(-p.remainingNetCents) }));
  const creditors = perPerson.filter((p) => !p.needsReview && p.remainingNetCents > 0).map((p) => ({ personKey: p.personKey, name: p.name, rem: BigInt(p.remainingNetCents) }));
  const remainingSettlement: { from: { personKey: string; name: string }; to: { personKey: string; name: string }; amountCents: number }[] = [];
  let di = 0; let ci = 0;
  while (di < debtors.length && ci < creditors.length) {
    const pay = debtors[di].rem < creditors[ci].rem ? debtors[di].rem : creditors[ci].rem;
    if (pay > 0n) {
      remainingSettlement.push({ from: { personKey: debtors[di].personKey, name: debtors[di].name }, to: { personKey: creditors[ci].personKey, name: creditors[ci].name }, amountCents: Number(pay) });
      debtors[di].rem -= pay; creditors[ci].rem -= pay;
    }
    if (debtors[di].rem === 0n) di++;
    if (creditors[ci].rem === 0n) ci++;
  }
  let poolAvail = remPool > 0n ? remPool : 0n;
  const remainingProjectRemittances = debtors.filter((d) => d.rem > 0n).map((d) => { poolAvail += d.rem; return { person: { personKey: d.personKey, name: d.name }, amountCents: Number(d.rem) }; });
  const remainingExecutablePayouts: { person: { personKey: string; name: string }; amountCents: number }[] = [];
  const remainingUnfundedPayables: { person: { personKey: string; name: string }; amountCents: number }[] = [];
  for (const c of creditors) {
    if (c.rem <= 0n) continue;
    const pay = poolAvail >= c.rem ? c.rem : poolAvail;
    if (pay > 0n) { remainingExecutablePayouts.push({ person: { personKey: c.personKey, name: c.name }, amountCents: Number(pay) }); poolAvail -= pay; }
    if (c.rem > pay) remainingUnfundedPayables.push({ person: { personKey: c.personKey, name: c.name }, amountCents: Number(c.rem - pay) });
  }
  return {
    availablePoolCashCents: summary.availablePoolCashCents, remainingPoolCashCents: Number(remPool),
    poolRemittedInCents: Number(poolIn), poolPaidOutCents: Number(poolOut), perPerson,
    remainingSettlement, remainingExecutablePayouts, remainingUnfundedPayables, remainingProjectRemittances,
    needsReviewCount: perPerson.filter((p) => p.needsReview).length,
  };
}

function ensureSnapshots(db: Db): DbFinanceSnapshot[] {
  if (!db.financeSnapshots) db.financeSnapshots = [];
  return db.financeSnapshots;
}

function normPersonKey(raw: string): string {
  const s = decodeURIComponent(String(raw ?? '')).trim();
  if (s.startsWith('user:')) return 'u:' + s.slice(5);
  if (s.startsWith('external:')) return 'e:' + s.slice(9);
  return s;
}

function buildDemoStatement(projectName: string, snap: DbFinanceSnapshot, rawKey: string) {
  const targetKey = normPersonKey(rawKey);
  const perPerson = (snap.summary?.perPerson ?? []) as ReturnType<typeof computeFinanceSummary>['perPerson'];
  const row = perPerson.find((p) => p.personKey === targetKey);
  if (!row) return null;
  const advances: { txId: string; date: string; amountCents: number; note: string }[] = [];
  const collections: { txId: string; date: string; amountCents: number; note: string }[] = [];
  const specifiedSplits: { txId: string; date: string; mode: 'equal' | 'weighted' | 'amount'; ownShareCents: number; note: string }[] = [];
  for (const tx of snap.transactionRefs ?? []) {
    if (tx.payerKey === targetKey) {
      const e = { txId: tx.txId, date: tx.createdAt, amountCents: tx.amountCents, note: tx.note || (tx.type === 'income' ? '代收款' : '垫付支出') };
      if (tx.type === 'expense') advances.push(e);
      else collections.push(e);
    }
    if (tx.type === 'expense' && tx.allocation && tx.allocation.mode !== 'pool') {
      const shares = allocationShares(tx.amountCents, tx.allocation);
      let own = 0n;
      tx.allocation.entries.forEach((entry, idx) => { if (entry.key === targetKey) own += shares[idx]; });
      if (own > 0n) specifiedSplits.push({ txId: tx.txId, date: tx.createdAt, mode: tx.allocation.mode, ownShareCents: Number(own), note: tx.note || '指定分摊支出' });
    }
  }
  const summary = snap.summary as ReturnType<typeof computeFinanceSummary>;
  const transfers: { direction: 'receive' | 'pay'; channel: string; counterpartyLabel: string; amountCents: number }[] = [];
  for (const s of summary.settlement ?? []) {
    if (s.from.personKey === targetKey) transfers.push({ direction: 'pay', channel: 'member_transfer', counterpartyLabel: `向 ${s.to.name} 转账`, amountCents: s.amountCents });
    else if (s.to.personKey === targetKey) transfers.push({ direction: 'receive', channel: 'member_transfer', counterpartyLabel: `由 ${s.from.name} 转入`, amountCents: s.amountCents });
  }
  for (const p of summary.executablePayouts ?? []) {
    if (p.person.personKey === targetKey) transfers.push({ direction: 'receive', channel: 'pool_payout', counterpartyLabel: '由项目公款拨付', amountCents: p.amountCents });
  }
  for (const r of summary.projectRemittances ?? []) {
    if (r.person.personKey === targetKey) transfers.push({ direction: 'pay', channel: 'pool_remittance', counterpartyLabel: '缴回项目公款', amountCents: r.amountCents });
  }
  for (const u of summary.unfundedPayables ?? []) {
    if (u.person.personKey === targetKey) transfers.push({ direction: 'receive', channel: 'unfunded_payable', counterpartyLabel: '待财务统筹拨付', amountCents: u.amountCents });
  }
  return {
    projectName, snapshotVersion: snap.version, snapshotTitle: snap.title, snapshotCreatedAt: snap.createdAt,
    person: { personKey: row.personKey, kind: row.kind, id: row.id, name: row.name, status: row.status },
    advances, collections, specifiedSplits,
    breakdown: {
      advanceCents: row.advanceCents, collectedCents: row.collectedCents, specifiedSplitCents: row.specifiedSplitCents,
      subsidyCents: row.subsidyCents, profitShareCents: row.profitShareCents, normalLossCents: row.normalLossCents,
      fallbackLossCents: row.fallbackLossCents, netCents: row.netCents,
    },
    transfers,
  };
}

function demoStatementText(st: NonNullable<ReturnType<typeof buildDemoStatement>>): string {
  const sgn = (c: number) => (c > 0 ? `+¥${formatCents(c)}` : c < 0 ? `-¥${formatCents(-c)}` : '¥0.00');
  return [
    `【个人对账单】${st.projectName} · 第 ${st.snapshotVersion} 版（${st.snapshotTitle}）`,
    `成员：${st.person.name}`,
    `最终净额：${sgn(st.breakdown.netCents)}`,
    ...st.transfers.map((t) => `- ${t.counterpartyLabel}：¥${formatCents(t.amountCents)}`),
  ].join('\n');
}

function demoStatementCsv(st: NonNullable<ReturnType<typeof buildDemoStatement>>): string {
  const esc = (v: string) => { const n = /^[=+\-@\t\r]/.test(v) ? "'" + v : v; return /[",\n\r]/.test(n) ? `"${n.replace(/"/g, '""')}"` : n; };
  const rows: string[][] = [
    ['区块', '日期', '说明', '金额(元)'],
    ['基本信息', st.snapshotCreatedAt.slice(0, 16).replace('T', ' '), `${st.projectName} · 第${st.snapshotVersion}版 · ${st.person.name}`, ''],
    ...st.advances.map((a) => ['本人垫付', a.date.slice(0, 10), a.note, formatCents(a.amountCents)]),
    ...st.collections.map((c) => ['本人代收', c.date.slice(0, 10), c.note, '-' + formatCents(c.amountCents)]),
    ...st.specifiedSplits.map((s) => ['指定分摊(本人承担)', s.date.slice(0, 10), s.note, '-' + formatCents(s.ownShareCents)]),
    ['结算拆解', '', '最终净额(正应收/负应付)', formatCents(st.breakdown.netCents)],
  ];
  return '\uFEFF' + rows.map((r) => r.map(esc).join(',')).join('\r\n') + '\r\n';
}

function diffDemoSnapshots(older: DbFinanceSnapshot, newer: DbFinanceSnapshot) {
  const prevBy = new Map((older.summary.perPerson as ReturnType<typeof computeFinanceSummary>['perPerson']).map((p) => [p.personKey, p]));
  const nextBy = new Map((newer.summary.perPerson as ReturnType<typeof computeFinanceSummary>['perPerson']).map((p) => [p.personKey, p]));
  const keys = [...new Set([...prevBy.keys(), ...nextBy.keys()])];
  const personDiffs = keys.flatMap((key) => {
    const a = prevBy.get(key); const b = nextBy.get(key);
    const deltaCents = (b?.netCents ?? 0) - (a?.netCents ?? 0);
    return deltaCents === 0 ? [] : [{
      personKey: key, name: b?.name ?? a?.name ?? key, status: b?.status ?? a?.status ?? 'unbound',
      beforeNetCents: a?.netCents ?? 0, afterNetCents: b?.netCents ?? 0, deltaCents, changes: [],
    }];
  });
  return {
    fromVersion: older.version, toVersion: newer.version,
    incomeDeltaCents: (newer.summary.ticketIncomeCents + newer.summary.incomeCents) - (older.summary.ticketIncomeCents + older.summary.incomeCents),
    expenseDeltaCents: newer.summary.expenseCents - older.summary.expenseCents,
    profitDeltaCents: newer.summary.profitCents - older.summary.profitCents,
    personDiffs,
  };
}

function ensureAudits(db: Db): DbTransactionAudit[] {
  if (!db.transactionAudits) db.transactionAudits = [];
  return db.transactionAudits;
}

function fmtYuan(cents: number): string {
  const sign = cents < 0 ? '-' : '';
  const abs = Math.abs(cents);
  return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
}

function fmtAlloc(db: Db, projectId: string, type: 'income' | 'expense', alloc: DbTransaction['allocation'] | null): string {
  if (type === 'income') return '无（收入）';
  if (!alloc || alloc.mode === 'pool') return '公款池';
  const labels = { pool: '公款池', equal: '均摊', weighted: '按权重', amount: '按金额' } as const;
  const parts = alloc.entries.map((e) => {
    const name = viewPerson(db, projectId, e.person).name;
    if (alloc.mode === 'weighted') return `${name}(${(e.weightUnits ?? 10_000) / 10_000})`;
    if (alloc.mode === 'amount') return `${name}(¥${fmtYuan(e.amountCents ?? 0)})`;
    return name;
  });
  return `${labels[alloc.mode]}：${parts.join('、')}`;
}

function allocCanon(type: 'income' | 'expense', alloc: DbTransaction['allocation'] | null): string {
  if (type === 'income') return 'income';
  const a = alloc ?? { mode: 'pool' as const, entries: [] };
  return JSON.stringify({
    m: a.mode,
    items: a.entries.map((e) => ({
      p: keyOf(e.person),
      w: a.mode === 'weighted' ? (e.weightUnits ?? 10_000) : undefined,
      a: a.mode === 'amount' ? (e.amountCents ?? 0) : undefined,
    })),
  });
}

function parseBool(value: unknown): boolean {
  return value === true || value === 'true' || value === '1';
}

function txJson(db: Db, t: DbTransaction, showFiles: boolean) {
  const allocation = financeAllocation(t);
  const compatible = !allocation || allocation.mode === 'pool' ||
    (allocation.mode === 'equal' && allocation.entries.every((entry) => entry.person.kind === 'user'));
  const payer = viewPerson(db, t.projectId, financePayer(t));
  const auditCount = ensureAudits(db).filter((a) => a.projectId === t.projectId && a.transactionId === t.id).length;
  return {
    id: t.id, schemaVersion: 2,
    type: t.type,
    amountCents: t.amountCents,
    note: t.note,
    version: t.version ?? 0,
    auditCount,
    attachmentDeferred: Boolean(t.attachmentDeferred),
    payer, payerUserId: t.payerUserId || null,
    allocation: allocation && { mode: allocation.mode, entries: allocation.entries.map(({ person, ...amounts }) => ({
      ...amounts, person: { ...viewPerson(db, t.projectId, person), ...person },
    })) },
    splitAmong: compatible ? (allocation?.entries ?? []).map(({ person }) =>
      ({ userId: person.id, name: nameOf(db, person.id) })) : null,
    createdBy: t.createdBy,
    createdByName: nameOf(db, t.createdBy),
    createdAt: t.createdAt,
    attachments: (showFiles ? t.attachments : [])
      .map((id) => (db.files[id] ? { id, filename: db.files[id].filename } : null))
      .filter((x): x is { id: string; filename: string } => !!x),
  };
}

function findTx(ctx: Ctx): DbTransaction {
  const { db, params } = ctx;
  const t = db.transactions.find((x) => x.id === params.txId && x.projectId === params.pid);
  if (!t) throw notFound('账目不存在');
  return t;
}

/** 元（最多两位小数）→ 整数分（与后端 parseAmount 一致） */
function parseAmount(v: unknown): number {
  if (typeof v === 'string' && /^\d+(?:\.\d{1,2})?$/.test(v.trim())) {
    const [whole, fraction = ''] = v.trim().split('.');
    const cents = BigInt(whole) * 100n + BigInt(fraction.padEnd(2, '0'));
    if (cents < 1n || cents > 10_000_000_000n) throw badRequest('金额必须为有效正数');
    return Number(cents);
  }
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0 || n > 100_000_000 || !Number.isSafeInteger(Math.round(n * 100))) throw badRequest('金额必须为有效正数');
  if (Math.abs(n * 100 - Math.round(n * 100)) > 1e-6) throw badRequest('金额最多两位小数');
  return Math.round(n * 100);
}

/** multipart 中的 splitAmong：JSON 字符串或逗号分隔，去重 */
function parseSplitAmong(v: string): string[] {
  if (!v) return [];
  let ids: string[];
  if (v.startsWith('[')) {
    try {
      const arr = JSON.parse(v);
      ids = Array.isArray(arr) ? arr.map(String) : [];
    } catch {
      throw badRequest('splitAmong 格式无效');
    }
  } else {
    ids = v.split(',').filter(Boolean);
  }
  return [...new Set(ids)];
}

function changePayer(ctx: Ctx, tx: DbTransaction, body: Record<string, unknown>) {
  const legacy = body.payerUserId === undefined ? undefined : parseRef({ kind: 'user', id: body.payerUserId });
  const modern = body.payer === undefined ? undefined : parseRef(typeof body.payer === 'string' ? parseJson(body.payer) : body.payer);
  if (modern && legacy && keyOf(modern) !== keyOf(legacy)) throw badRequest('付款人字段不一致');
  const ref = modern ?? legacy;
  if (!ref) {
    if (!tx.payerUserId && !tx.payerExternalMemberId) throw badRequest('付款人必填');
    return;
  }
  if (keyOf(financePayer(tx)) !== keyOf(ref)) assertAssignable(ctx, ref);
  tx.payerUserId = ref.kind === 'user' ? ref.id : '';
  tx.payerExternalMemberId = ref.kind === 'external' ? ref.id : undefined;
}

function parseJson(text: string): unknown {
  try { return JSON.parse(text); }
  catch { throw badRequest('人员或分摊格式无效'); }
}

function changeAllocation(ctx: Ctx, tx: DbTransaction, body: Record<string, unknown>, original: ReturnType<typeof financeAllocation>) {
  if (body.allocation !== undefined && body.splitAmong !== undefined) throw badRequest('请只提交一种分摊格式');
  if (body.splitAmong !== undefined && (original?.mode === 'weighted' || original?.mode === 'amount')) {
    throw err(409, 'legacy_split_conflict', '该账目已使用新版分摊配置，请使用新版界面编辑');
  }
  if (body.splitAmong !== undefined && original?.entries.some((e) => e.person.kind === 'external')) {
    throw err(409, 'legacy_allocation_incompatible', '该账目已使用新版分摊配置，请使用新版界面编辑');
  }
  if (tx.type === 'income') {
    if (body.allocation !== undefined) throw badRequest('收入不能设置分摊');
    tx.allocation = undefined;
    tx.splitAmong = [];
    return;
  }
  let next: DbTransaction['allocation'];
  if (body.allocation !== undefined) {
    const a = (typeof body.allocation === 'string' ? parseJson(body.allocation) : body.allocation) as DbTransaction['allocation'];
    if (!a || !validMode(a.mode) || !Array.isArray(a.entries)) throw badRequest('分摊配置无效');
    const mode = a.mode;
    next = { mode, entries: a.entries.map((e) => ({
      person: parseRef(e?.person),
      ...(mode === 'weighted' ? { weightUnits: e?.weightUnits } : {}),
      ...(mode === 'amount' ? { amountCents: e?.amountCents } : {}),
    })) };
  } else if (body.splitAmong !== undefined) {
    const ids = Array.isArray(body.splitAmong) ? [...new Set(body.splitAmong)]
      : typeof body.splitAmong === 'string' ? parseSplitAmong(body.splitAmong) : null;
    if (!ids) throw badRequest('splitAmong 须为数组');
    next = { mode: ids.length ? 'equal' : 'pool', entries: ids.map((id) => ({ person: parseRef({ kind: 'user', id }) })) };
  }
  if (next) {
    const refs = next.entries.map((entry) => entry.person);
    const keys = refs.map((ref) => keyOf(resolveFinancePerson(ctx.db, tx.projectId, ref)));
    if (new Set(keys).size !== keys.length) throw err(400, 'duplicate_split_person', '分摊人员重复');
    refs.forEach((p) => assertAssignable(ctx, p));
  }
  const allocation = next ?? original ?? { mode: 'pool', entries: [] };
  const error = allocationError(allocation, tx.amountCents);
  if (error) throw err(400, error, error === 'allocation_amount_mismatch' ? '各人分摊金额之和须等于账目总额' : '分摊配置无效');
  tx.allocation = allocation;
  tx.splitAmong = allocation.mode === 'equal' && allocation.entries.every(({ person }) => person.kind === 'user')
    ? allocation.entries.map(({ person }) => person.id) : [];
}

function ledgerEntry(db: Db, tx: DbTransaction): LedgerEntry {
  const key = (ref: PersonRef) => keyOf(resolveFinancePerson(db, tx.projectId, ref));
  const allocation = financeAllocation(tx);
  return { type: tx.type, amountCents: tx.amountCents, payerKey: key(financePayer(tx)),
    allocation: allocation && { mode: allocation.mode, entries: allocation.entries.map(({ person, ...amounts }) =>
      ({ ...amounts, key: key(person) })) } };
}

function ruleContext(db: Db, project: DbProject) {
  const txs = db.transactions.filter((tx) => tx.projectId === project.id);
  const state = db.financeRules[project.id] ?? emptyRules();
  const people = new Map<string, RuleDirectoryPerson>();
  const members = db.memberships.filter((m) => m.projectId === project.id);
  const register = (ref: PersonRef) => {
    const person = viewPerson(db, project.id, ref);
    const personKey = keyOf(person);
    people.set(personKey, { ...person, personKey, participates: person.kind === 'user' &&
      members.some((m) => m.userId === person.id && m.defaultPoolParticipant !== false) });
  };
  members.forEach((m) => register({ kind: 'user', id: m.userId }));
  db.externalMembers.filter((p) => p.projectId === project.id && !p.linkedUserId && !p.archivedAt)
    .forEach((p) => register({ kind: 'external', id: p.id }));
  txs.forEach((tx) => [financePayer(tx), ...financeEntries(tx)].forEach(register));
  state.rules.filter((row) => row.source === 'explicit').forEach(({ person }) => register(person));
  state.conflicts.forEach((conflict) => register({ kind: 'user', id: conflict.targetUserId }));
  const directory = [...people.values()];
  return { state, txs, directory, view: projectRules(state, directory) };
}

function summarize(db: Db, project: DbProject, txs: DbTransaction[], rules: ReturnType<typeof projectRules>['rules']) {
  const tickets = ticketIncome(project);
  return { ...tickets, ...computeFinanceSummary(tickets.ticketIncomeCents, txs.map((tx) => ledgerEntry(db, tx)), rules) };
}

function revisionError(expected: unknown, view: ReturnType<typeof projectRules>) {
  if (typeof expected !== 'number' || !Number.isSafeInteger(expected) || expected < 0) return badRequest('请提供有效的分账规则版本');
  if (expected !== view.revision) return json({
    error: { code: 'rule_revision_conflict', message: '分账规则已被他人更新，请刷新最新配置后再保存' }, current: view,
  }, 409);
  return null;
}

function flags(ctx: Ctx) {
  const { project, membership } = requireProject(ctx);
  const perms = myPermissions(ctx.db, project, membership);
  const strict = perms.has('finance:manage');
  const manage = strict || (!ctx.authorization.startsWith('Bearer anonk_') && perms.has('project:manage'));
  return { project, strict, manage, add: manage || perms.has('finance:add') };
}

export const financeRoutes: Route[] = [
  def('GET', '/api/projects/:pid/finance', async (ctx) => {
    const { db } = ctx;
    const { project, strict, manage } = flags(ctx);
    const transactions = db.transactions.filter((t) => t.projectId === project.id && (manage || t.createdBy === db.currentUserId))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
    let summary = null;
    if (strict) {
      const { txs, view } = ruleContext(db, project);
      summary = { ...summarize(db, project, txs, view.rules), conflictCount: view.conflicts.length, inactiveActiveCount: view.inactiveActiveCount };
    } else if (manage) {
      const tickets = ticketIncome(project);
      summary = { ...tickets, ...operatingTotals(tickets.ticketIncomeCents, transactions.map((tx) => ledgerEntry(db, tx))) };
    }
    return json({ transactions: transactions.map((t) => txJson(db, t, !ctx.authorization.startsWith('Bearer anonk_') && (strict || t.createdBy === db.currentUserId))), summary });
  }),

  def('GET', '/api/projects/:pid/finance/rules', async (ctx) => {
    const { project, strict } = flags(ctx);
    return strict ? json(ruleContext(ctx.db, project).view) : err(403, 'forbidden', '没有财务管理权限');
  }),

  def('PUT', '/api/projects/:pid/finance/rules', async (ctx) => {
    const { db } = ctx;
    const { project, strict } = flags(ctx);
    if (!strict) return err(403, 'forbidden', '没有财务管理权限');
    const { state, view, directory, txs } = ruleContext(db, project);
    const body = bodyObj(ctx);
    const error = revisionError(body.expectedRevision, view);
    if (error) return error;
    const now = nowIso();
    let next = applyRuleDraft(state, directory, body.rules, now);
    if (body.resolveConflicts !== undefined) {
      if (!Array.isArray(body.resolveConflicts)) return badRequest('冲突处理须为数组');
      for (const item of body.resolveConflicts) {
        const resolved = resolveRuleConflict(next, item?.conflictId, item?.resolution, now);
        if (!resolved) return notFound('规则冲突不存在');
        next = resolved;
      }
    }
    next = { ...next, revision: state.revision + 1 };
    const projected = projectRules(next, directory);
    summarize(db, project, txs, projected.rules);
    db.financeRules[project.id] = next;
    return json(projected);
  }),

  def('POST', '/api/projects/:pid/finance/preview', async (ctx) => {
    const { db } = ctx;
    const { project, strict } = flags(ctx);
    if (!strict) return err(403, 'forbidden', '没有财务管理权限');
    const { state, view, directory, txs } = ruleContext(db, project);
    const draft = applyRuleDraft(state, directory, bodyObj(ctx).rules, nowIso());
    const calculate = (projection: typeof view) => ({
      ...summarize(db, project, txs, projection.rules),
      conflictCount: projection.conflicts.length, inactiveActiveCount: projection.inactiveActiveCount,
    });
    const current = calculate(view);
    const preview = calculate(projectRules(draft, directory));
    const before = new Map(current.perPerson.map((p) => [p.personKey, p.netCents]));
    return json({ current, preview, diffs: preview.perPerson.flatMap((p) => {
      const currentNetCents = before.get(p.personKey) ?? 0;
      return currentNetCents === p.netCents ? [] : [{ personKey: p.personKey, currentNetCents, previewNetCents: p.netCents }];
    }) });
  }),

  def('POST', '/api/projects/:pid/finance/rules/conflicts/:conflictId/resolve', async (ctx) => {
    const { db } = ctx;
    const { project, strict } = flags(ctx);
    if (!strict) return err(403, 'forbidden', '没有财务管理权限');
    const { state, view, directory, txs } = ruleContext(db, project);
    const body = bodyObj(ctx);
    const error = revisionError(body.expectedRevision, view);
    if (error) return error;
    if (body.resolution !== 'keep_user' && body.resolution !== 'use_external') return badRequest('请选择账号或档案规则');
    const resolved = resolveRuleConflict(state, ctx.params.conflictId, body.resolution, nowIso());
    if (!resolved) return notFound('规则冲突不存在');
    const next = { ...resolved, revision: state.revision + 1 };
    const projected = projectRules(next, directory);
    summarize(db, project, txs, projected.rules);
    db.financeRules[project.id] = next;
    return json(projected);
  }),

  def('POST', '/api/projects/:pid/finance/check-similar', async (ctx) => {
    const { db } = ctx;
    const { project, manage, add } = flags(ctx);
    if (!add) return err(403, 'forbidden', '没有权限');
    const b = bodyObj(ctx);
    const type = b.type;
    if (type !== 'income' && type !== 'expense') return badRequest('收支类型无效');
    const amountCents = parseAmount(b.amount);
    const legacy = b.payerUserId === undefined ? undefined : parseRef({ kind: 'user', id: b.payerUserId });
    const modern = b.payer === undefined ? undefined : parseRef(typeof b.payer === 'string' ? parseJson(b.payer) : b.payer);
    const payerRef = modern ?? legacy;
    if (!payerRef) return badRequest('付款人必填');
    const targetKey = keyOf(resolveFinancePerson(db, project.id, payerRef));
    const cutoff = Date.now() - 48 * 60 * 60 * 1000;
    const excludeTxId = typeof b.excludeTxId === 'string' ? b.excludeTxId : '';
    const similar = db.transactions
      .filter((t) =>
        t.projectId === project.id &&
        t.id !== excludeTxId &&
        (manage || t.createdBy === db.currentUserId) &&
        t.type === type &&
        t.amountCents === amountCents &&
        new Date(t.createdAt).getTime() >= cutoff &&
        keyOf(resolveFinancePerson(db, project.id, financePayer(t))) === targetKey,
      )
      .sort((a, b2) => b2.createdAt.localeCompare(a.createdAt))
      .slice(0, 5)
      .map((t) => ({
        id: t.id,
        type: t.type,
        amountCents: t.amountCents,
        note: t.note,
        payerName: viewPerson(db, project.id, financePayer(t)).name,
        createdAt: t.createdAt,
        attachmentCount: t.attachments.length,
      }));
    return json({ similar });
  }),

  def('POST', '/api/projects/:pid/finance', async (ctx) => {
    const { db } = ctx;
    if (!flags(ctx).add) return err(403, 'forbidden', '没有权限');
    const fd = form(ctx);
    const body = ctx.body instanceof FormData ? Object.fromEntries(fd.entries()) : bodyObj(ctx);
    const type = body.type;
    if (type !== 'income' && type !== 'expense') return badRequest('收支类型无效');
    const tx: DbTransaction = {
      id: uid(), projectId: ctx.params.pid, type, amountCents: parseAmount(body.amount),
      note: String(body.note ?? ''), version: 0, attachmentDeferred: false, payerUserId: '', splitAmong: [],
      createdBy: currentUser(db).id, createdAt: nowIso(), attachments: [],
    };
    changePayer(ctx, tx, body);
    changeAllocation(ctx, tx, body, null);
    try {
      for (const file of formFiles(fd)) {
        const id = await storeUpload(db, file);
        tx.attachments.push(id);
        Object.assign(db.files[id], { purpose: 'finance_attachment', projectId: tx.projectId, ownerEntityId: tx.id });
      }
    } catch (error) {
      await deleteDemoFiles(db, tx.attachments);
      throw error;
    }
    tx.attachmentDeferred = tx.attachments.length === 0 && parseBool(body.attachmentDeferred);
    db.transactions.push(tx);
    return json({ transaction: txJson(db, tx, !ctx.authorization.startsWith('Bearer anonk_')) }, 201);
  }),

  // /ticket 与 /export 必须先于 /:txId 注册
  def('PATCH', '/api/projects/:pid/finance/ticket', async (ctx) => {
    const { project, manage } = flags(ctx);
    if (!manage) return err(403, 'forbidden', '没有权限');
    const b = bodyObj(ctx);
    if (b.ticketTypes !== undefined) {
      if (!Array.isArray(b.ticketTypes) || b.ticketTypes.length > 20) return badRequest('票种数量无效（0-20 个）');
      const parsed = b.ticketTypes.map((t: { name?: unknown; price?: unknown; count?: unknown }) => {
        const name = String(t?.name ?? '').trim();
        if (!name || name.length > 20) throw badRequest('票种名称无效');
        const price = Number(t?.price);
        if (!Number.isFinite(price) || price < 0 || price * 100 > MAX_ITEM_CENTS || Math.abs(price * 100 - Math.round(price * 100)) > 1e-6) {
          throw badRequest('票种价格无效');
        }
        const count = Number(t?.count);
        if (!Number.isInteger(count) || count < 0 || count > MAX_TICKET_COUNT) throw badRequest('票种数量无效');
        return { name, priceCents: Math.round(price * 100), count };
      });
      const tickets = ticketIncome({ ticketTypes: parsed });
      Object.assign(project, tickets);
      return json({ ticketTypes: parsed, ticketIncomeCents: tickets.ticketIncomeCents });
    }
    const price = Number(b.ticketPrice);
    const count = Number(b.ticketCount);
    if (!Number.isFinite(price) || price < 0 || price * 100 > MAX_ITEM_CENTS ||
        Math.abs(price * 100 - Math.round(price * 100)) > 1e-6) return badRequest('门票价格无效');
    if (!Number.isInteger(count) || count < 0 || count > MAX_TICKET_COUNT) return badRequest('售票数量无效');
    const tickets = ticketIncome({ ...project, ticketPriceCents: Math.round(price * 100), ticketCount: count });
    project.ticketPriceCents = tickets.ticketPriceCents;
    project.ticketCount = count;
    return json({ ticketPriceCents: tickets.ticketPriceCents, ticketCount: count });
  }),

  def('GET', '/api/projects/:pid/finance/export', async (ctx) => {
    const { db, query } = ctx;
    const { project, manage, strict } = flags(ctx);
    const scope = query.get('scope') ?? 'transactions';
    if (scope !== 'transactions' && scope !== 'settlement') return badRequest('导出范围无效');
    const filtered = ['userId', 'personKind', 'personId'].some((key) => query.has(key));
    if (!manage || ((filtered || scope === 'settlement') && !strict)) return err(403, 'forbidden', '没有权限');
    const context = filtered || scope === 'settlement' ? ruleContext(db, project) : null;
    const ref = filtered ? parseRef({ kind: query.get('personKind') ?? 'user', id: query.get('personId') ?? query.get('userId') }) : null;
    const key = ref ? keyOf(resolveFinancePerson(db, project.id, ref)) : undefined;
    const person = key ? context?.view.rules.find((p) => p.personKey === key) : undefined;
    if (key && !person) return badRequest('人员不属于本活动');
    const all = db.transactions.filter((tx) => tx.projectId === project.id)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
    const csv = scope === 'settlement' ? settlementCsv(summarize(db, project, all, context!.view.rules), key) :
      transactionsCsv(all.map((tx) => ({
        entry: ledgerEntry(db, tx), date: tx.createdAt, payer: viewPerson(db, project.id, financePayer(tx)).name,
        people: financeEntries(tx).map((ref) => viewPerson(db, project.id, ref).name),
        note: tx.note, creator: nameOf(db, tx.createdBy),
      })), person && { key: person.personKey, participates: person.participates });
    return new Response(csv, { headers: { 'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="finance-${scope}-${ref?.id ?? project.id}.csv"` } });
  }),

  // --- F2: 结算快照与脱敏个人对账单 ---
  def('GET', '/api/projects/:pid/finance/snapshots', async (ctx) => {
    const { db } = ctx;
    const { project, strict } = flags(ctx);
    const all = ensureSnapshots(db).filter((s) => s.projectId === project.id).sort((a, b) => b.version - a.version);
    if (strict) {
      const { txs, view } = ruleContext(db, project);
      const summary = summarize(db, project, txs, view.rules);
      const latest = all[0] ?? null;
      let changedTxCount = 0;
      if (latest) {
        const map = new Map(latest.transactionRefs.map((r) => [r.txId, r]));
        const ids = new Set<string>();
        for (const t of txs) {
          ids.add(t.id);
          const ref = map.get(t.id);
          if (!ref || ref.version !== (t.version ?? 0) || ref.amountCents !== t.amountCents || ref.type !== t.type) changedTxCount++;
        }
        for (const id of map.keys()) if (!ids.has(id)) changedTxCount++;
      }
      const ruleChanged = !!latest && view.revision !== latest.ruleRevision;
      const ticketChanged = !!latest && latest.ticketSummary.ticketIncomeCents !== summary.ticketIncomeCents;
      const reasons = [
        ...(changedTxCount > 0 ? [`${changedTxCount} 笔账目新增/修改/删除`] : []),
        ...(ruleChanged ? ['分账规则已更新'] : []),
        ...(ticketChanged ? ['门票收入配置已变更'] : []),
      ];
      return json({
        strict: true,
        snapshots: all.map((s) => ({
          id: s.id, version: s.version, title: s.title, note: s.note, ruleRevision: s.ruleRevision,
          transactionCount: s.transactionRefs.length, incomeCents: s.summary.incomeCents,
          ticketIncomeCents: s.summary.ticketIncomeCents, expenseCents: s.summary.expenseCents,
          profitCents: s.summary.profitCents, warnings: s.warnings,
          createdBy: s.createdBy, createdByName: nameOf(db, s.createdBy), createdAt: s.createdAt,
        })),
        latestSnapshot: latest ? { ...latest, transactionCount: latest.transactionRefs.length } : null,
        dirtyState: {
          isDirty: !!latest && (changedTxCount > 0 || ruleChanged || ticketChanged),
          latestVersion: latest?.version ?? null, changedTxCount, ruleChanged, ticketChanged, reasons,
        },
        precheck: {
          canSave: view.conflicts.length === 0, conflictCount: view.conflicts.length,
          fundingGapCents: summary.fundingGapCents, unallocatedCents: summary.unallocatedCents,
          inactiveActiveCount: view.inactiveActiveCount, lossFallbackTriggered: summary.lossFallbackTriggered,
          ruleRevision: view.revision, transactionCount: txs.length,
        },
      });
    }
    const myKey = 'u:' + db.currentUserId;
    return json({
      strict: false,
      myPersonKey: myKey,
      snapshots: all.flatMap((s) => {
        const me = (s.summary?.perPerson ?? []).find((p: { personKey: string }) => p.personKey === myKey);
        return me ? [{ version: s.version, title: s.title, createdAt: s.createdAt, myNetCents: me.netCents }] : [];
      }),
    });
  }),

  def('POST', '/api/projects/:pid/finance/snapshots', async (ctx) => {
    const { db } = ctx;
    const { project, strict } = flags(ctx);
    if (!strict || ctx.authorization.startsWith('Bearer anonk_')) return err(403, 'forbidden', '没有财务管理权限');
    const { txs, view } = ruleContext(db, project);
    if (view.conflicts.length > 0) return err(409, 'unresolved_rule_conflicts', '存在未裁决的人员绑定规则冲突，请先处理后再保存快照');
    const b = bodyObj(ctx);
    if (b.expectedRuleRevision !== undefined && Number(b.expectedRuleRevision) !== view.revision) {
      return err(409, 'rule_revision_conflict', '分账规则已更新，请刷新最新试算后再保存快照');
    }
    const summary = summarize(db, project, txs, view.rules);
    const list = ensureSnapshots(db);
    const prevMax = list.filter((s) => s.projectId === project.id).reduce((m, s) => Math.max(m, s.version), 0);
    const version = prevMax + 1;
    const snap: DbFinanceSnapshot = {
      id: uid(), projectId: project.id, version,
      title: (typeof b.title === 'string' && b.title.trim().slice(0, 80)) || `第 ${version} 版结算`,
      note: typeof b.note === 'string' ? b.note.trim().slice(0, 500) : '',
      ruleRevision: view.revision,
      ticketSummary: {
        ticketPriceCents: summary.ticketPriceCents, ticketCount: summary.ticketCount,
        ticketTypes: summary.ticketTypes, ticketIncomeCents: summary.ticketIncomeCents,
      },
      transactionRefs: txs.map((tx) => {
        const le = ledgerEntry(db, tx);
        return {
          txId: tx.id, version: tx.version ?? 0, type: tx.type, amountCents: tx.amountCents,
          note: tx.note, payerKey: le.payerKey, createdAt: tx.createdAt, allocation: le.allocation,
        };
      }),
      summary,
      warnings: {
        fundingGapCents: summary.fundingGapCents, unallocatedCents: summary.unallocatedCents,
        inactiveActiveCount: view.inactiveActiveCount, lossFallbackTriggered: summary.lossFallbackTriggered,
      },
      createdBy: currentUser(db).id,
      createdAt: nowIso(),
    };
    list.push(snap);
    return json({ snapshot: { ...snap, transactionCount: snap.transactionRefs.length, createdByName: currentUser(db).name } }, 201);
  }),

  def('GET', '/api/projects/:pid/finance/snapshots/:ver', async (ctx) => {
    const { db } = ctx;
    const { project, strict } = flags(ctx);
    if (!strict) return err(403, 'forbidden', '没有财务管理权限');
    const ver = Number(ctx.params.ver);
    const snap = ensureSnapshots(db).find((s) => s.projectId === project.id && s.version === ver);
    if (!snap) return notFound('结算快照不存在');
    const prev = ver > 1 ? ensureSnapshots(db).find((s) => s.projectId === project.id && s.version === ver - 1) : null;
    return json({
      snapshot: { ...snap, transactionCount: snap.transactionRefs.length, createdByName: nameOf(db, snap.createdBy) },
      diffFromPrevious: prev ? diffDemoSnapshots(prev, snap) : null,
    });
  }),

  def('GET', '/api/projects/:pid/finance/snapshots/:ver/statements/:personKey', async (ctx) => {
    const { db } = ctx;
    const { project, strict } = flags(ctx);
    const targetKey = normPersonKey(ctx.params.personKey);
    if (!strict && targetKey !== 'u:' + db.currentUserId) return err(403, 'forbidden', '仅可查看本人对账单');
    const ver = Number(ctx.params.ver);
    const snap = ensureSnapshots(db).find((s) => s.projectId === project.id && s.version === ver);
    if (!snap) return notFound('结算快照不存在');
    const statement = buildDemoStatement(project.name, snap, targetKey);
    if (!statement) return notFound('该人员不在该版结算快照中');
    const fmt = ctx.query.get('format') ?? 'json';
    if (fmt === 'text') return new Response(demoStatementText(statement), { headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
    if (fmt === 'csv') return new Response(demoStatementCsv(statement), { headers: { 'Content-Type': 'text/csv; charset=utf-8' } });
    return json({ statement });
  }),

  // --- F3: 实付转款登记、收讫、争议、冲销与剩余差额 ---
  def('GET', '/api/projects/:pid/finance/transfers', async (ctx) => {
    const { db } = ctx;
    const { project, strict } = flags(ctx);
    const { txs, view } = ruleContext(db, project);
    const summary = summarize(db, project, txs, view.rules);
    const all = ensureTransfers(db).filter((t) => t.projectId === project.id).sort((a, b) => b.transferredAt.localeCompare(a.transferredAt));
    const rec = demoReconciliation(db, project, summary, all, view.conflicts.length > 0);
    if (strict) return json({ strict: true, transfers: all.map((t) => serializeDemoTransfer(db, t)), reconciliation: rec });
    const myKey = 'u:' + db.currentUserId;
    const mine = all.filter((t) => demoPartyKey(db, project.id, t.fromParty) === myKey || demoPartyKey(db, project.id, t.toParty) === myKey);
    return json({ strict: false, myPersonKey: myKey, transfers: mine.map((t) => serializeDemoTransfer(db, t)), myReconciliation: rec.perPerson.find((p) => p.personKey === myKey) ?? null });
  }),

  def('POST', '/api/projects/:pid/finance/transfers', async (ctx) => {
    const { db } = ctx;
    const { project, strict } = flags(ctx);
    if (!strict || ctx.authorization.startsWith('Bearer anonk_')) return err(403, 'forbidden', '没有财务管理权限');
    const fd = form(ctx);
    const body = ctx.body instanceof FormData ? Object.fromEntries(fd.entries()) : bodyObj(ctx);
    const clientOpId = typeof body.clientOpId === 'string' && body.clientOpId.trim() ? body.clientOpId.trim() : `tr-${uid()}`;
    const list = ensureTransfers(db);
    const dup = list.find((t) => t.projectId === project.id && t.clientOpId === clientOpId);
    if (dup) return json({ deduplicated: true, transfer: serializeDemoTransfer(db, dup) });
    const fromParty = (typeof body.fromParty === 'string' ? parseJson(body.fromParty) : body.fromParty) as DbFinanceTransfer['fromParty'];
    const toParty = (typeof body.toParty === 'string' ? parseJson(body.toParty) : body.toParty) as DbFinanceTransfer['toParty'];
    if (!fromParty || !toParty) return badRequest('转款参与方必填');
    const amountCents = parseAmount(body.amount);
    const attachmentFileIds: string[] = [];
    for (const file of formFiles(fd)) {
      const id = await storeUpload(db, file);
      attachmentFileIds.push(id);
    }
    const tr: DbFinanceTransfer = {
      id: uid(), projectId: project.id, clientOpId,
      snapshotVersion: body.snapshotVersion ? Number(body.snapshotVersion) : null,
      fromParty, toParty, amountCents,
      transferredAt: typeof body.transferredAt === 'string' ? body.transferredAt : nowIso(),
      note: typeof body.note === 'string' ? body.note.trim().slice(0, 500) : '',
      attachmentFileIds, status: 'paid_pending_confirm',
      createdBy: currentUser(db).id, createdAt: nowIso(),
    };
    list.push(tr);
    return json({ deduplicated: false, transfer: serializeDemoTransfer(db, tr) }, 201);
  }),

  def('POST', '/api/projects/:pid/finance/transfers/:tid/confirm', async (ctx) => {
    const { db } = ctx;
    const { project, strict } = flags(ctx);
    const tr = ensureTransfers(db).find((t) => t.id === ctx.params.tid && t.projectId === project.id);
    if (!tr) return notFound('转款记录不存在');
    const myKey = 'u:' + db.currentUserId;
    const isSelf = demoPartyKey(db, project.id, tr.toParty) === myKey;
    if (!strict && !isSelf) return err(403, 'forbidden', '仅收款人本人或财务管理者可确认收讫');
    if (tr.status === 'reversed') return err(409, 'invalid_transfer_state', '已冲销的转款无法确认收讫');
    if (tr.status === 'confirmed') return json({ deduplicated: true, transfer: serializeDemoTransfer(db, tr) });
    const b = bodyObj(ctx);
    const mode: 'self' | 'proxy' = isSelf && b.mode !== 'proxy' ? 'self' : (tr.toParty.kind === 'pool' && strict ? 'self' : 'proxy');
    const sourceNote = typeof b.sourceNote === 'string' ? b.sourceNote.trim().slice(0, 300) : '';
    if (mode === 'proxy' && !sourceNote) return err(400, 'source_note_required', '财务代记收讫时须填写确认来源');
    tr.status = 'confirmed'; tr.confirmedBy = currentUser(db).id; tr.confirmedAt = nowIso(); tr.confirmMode = mode; tr.confirmSourceNote = sourceNote; tr.disputeReason = '';
    return json({ deduplicated: false, transfer: serializeDemoTransfer(db, tr) });
  }),

  def('POST', '/api/projects/:pid/finance/transfers/:tid/dispute', async (ctx) => {
    const { db } = ctx;
    const { project, strict } = flags(ctx);
    const tr = ensureTransfers(db).find((t) => t.id === ctx.params.tid && t.projectId === project.id);
    if (!tr) return notFound('转款记录不存在');
    const myKey = 'u:' + db.currentUserId;
    const isPart = demoPartyKey(db, project.id, tr.fromParty) === myKey || demoPartyKey(db, project.id, tr.toParty) === myKey;
    if (!strict && !isPart) return err(403, 'forbidden', '仅转款双方本人或财务管理者可提出异议');
    if (tr.status === 'reversed') return err(409, 'invalid_transfer_state', '已冲销的转款无法提出异议');
    const reason = typeof bodyObj(ctx).reason === 'string' ? String(bodyObj(ctx).reason).trim().slice(0, 500) : '';
    if (!reason) return err(400, 'reason_required', '请填写异议说明');
    tr.status = 'disputed'; tr.disputeReason = reason; tr.disputedBy = currentUser(db).id; tr.disputedAt = nowIso();
    return json({ transfer: serializeDemoTransfer(db, tr) });
  }),

  def('POST', '/api/projects/:pid/finance/transfers/:tid/reverse', async (ctx) => {
    const { db } = ctx;
    const { project, strict } = flags(ctx);
    if (!strict) return err(403, 'forbidden', '没有财务管理权限');
    const tr = ensureTransfers(db).find((t) => t.id === ctx.params.tid && t.projectId === project.id);
    if (!tr) return notFound('转款记录不存在');
    if (tr.status === 'reversed') return json({ deduplicated: true, transfer: serializeDemoTransfer(db, tr) });
    const reason = typeof bodyObj(ctx).reason === 'string' ? String(bodyObj(ctx).reason).trim().slice(0, 500) : '';
    if (!reason) return err(400, 'reason_required', '冲销转款须填写冲销原因');
    tr.status = 'reversed'; tr.reversalReason = reason; tr.reversedBy = currentUser(db).id; tr.reversedAt = nowIso();
    return json({ deduplicated: false, transfer: serializeDemoTransfer(db, tr) });
  }),

  def('GET', '/api/projects/:pid/finance/:txId/audits', async (ctx) => {
    const { db } = ctx;
    const { manage } = flags(ctx);
    const tx = findTx(ctx);
    if (!manage && tx.createdBy !== db.currentUserId) return err(403, 'forbidden', '没有权限查看该账目');
    const audits = ensureAudits(db)
      .filter((a) => a.projectId === tx.projectId && a.transactionId === tx.id)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.toVersion - a.toVersion)
      .map((a) => ({
        ...a,
        operatorName: nameOf(db, a.operatorUserId),
      }));
    return json({ audits });
  }),

  def('POST', '/api/projects/:pid/finance/:txId/attachments', async (ctx) => {
    const { db } = ctx;
    const { manage, add, strict } = flags(ctx);
    if (!add) return err(403, 'forbidden', '没有权限');
    const tx = findTx(ctx);
    if (!manage && tx.createdBy !== db.currentUserId) return err(403, 'forbidden', '没有权限');
    const fd = form(ctx);
    const files = formFiles(fd);
    if (!files.length) return badRequest('请至少选择一张凭证文件');
    const prevNames = tx.attachments.map((id) => db.files[id]?.filename).filter((x): x is string => Boolean(x));
    const addedAttachments: { id: string; filename: string }[] = [];
    try {
      for (const file of files) {
        const id = await storeUpload(db, file);
        Object.assign(db.files[id], { purpose: 'finance_attachment', projectId: tx.projectId, ownerEntityId: tx.id });
        addedAttachments.push({ id, filename: db.files[id].filename });
      }
    } catch (error) {
      await deleteDemoFiles(db, addedAttachments.map((a) => a.id));
      throw error;
    }
    const fromVersion = tx.version ?? 0;
    tx.attachments.push(...addedAttachments.map((a) => a.id));
    tx.attachmentDeferred = false;
    tx.version = fromVersion + 1;
    const reasonRaw = ctx.body instanceof FormData ? String(fd.get('reason') ?? '') : '';
    const reason = reasonRaw.trim().slice(0, 500) || '补充凭证';
    ensureAudits(db).push({
      id: uid(),
      projectId: tx.projectId,
      transactionId: tx.id,
      action: 'attach',
      fromVersion,
      toVersion: tx.version,
      changes: [{
        field: 'attachments',
        before: prevNames.length ? `${prevNames.length} 份（${prevNames.join('、')}）` : '无凭证',
        after: `新增 ${addedAttachments.length} 份：${addedAttachments.map((a) => a.filename).join('、')}`,
      }],
      reason,
      operatorUserId: currentUser(db).id,
      createdAt: nowIso(),
    });
    return json({
      transaction: txJson(db, tx, !ctx.authorization.startsWith('Bearer anonk_') && (strict || tx.createdBy === db.currentUserId)),
      addedAttachments,
    }, 201);
  }),

  def('DELETE', '/api/projects/:pid/finance/:txId/attachments/:fileId', async (ctx) => {
    const { db } = ctx;
    const { manage, add, strict } = flags(ctx);
    if (!add) return err(403, 'forbidden', '没有权限');
    const tx = findTx(ctx);
    if (!manage && tx.createdBy !== db.currentUserId) return err(403, 'forbidden', '没有权限');
    const idx = tx.attachments.indexOf(ctx.params.fileId);
    if (idx === -1) return notFound('凭证附件不存在');
    const filename = db.files[ctx.params.fileId]?.filename ?? '未知凭证';
    const fromVersion = tx.version ?? 0;
    tx.attachments.splice(idx, 1);
    tx.version = fromVersion + 1;
    await deleteDemoFiles(db, [ctx.params.fileId]);
    const b = bodyObj(ctx);
    const reason = typeof b.reason === 'string' && b.reason.trim() ? b.reason.trim().slice(0, 500) : '移除凭证';
    ensureAudits(db).push({
      id: uid(),
      projectId: tx.projectId,
      transactionId: tx.id,
      action: 'detach',
      fromVersion,
      toVersion: tx.version,
      changes: [{ field: 'attachments', before: filename, after: '已移除' }],
      reason,
      operatorUserId: currentUser(db).id,
      createdAt: nowIso(),
    });
    return json({
      transaction: txJson(db, tx, !ctx.authorization.startsWith('Bearer anonk_') && (strict || tx.createdBy === db.currentUserId)),
    });
  }),

  def('PATCH', '/api/projects/:pid/finance/:txId', async (ctx) => {
    const { db } = ctx;
    const { manage: canManage, add, strict } = flags(ctx);
    if (!add) return err(403, 'forbidden', '没有权限');
    const tx = findTx(ctx);
    if (!canManage && tx.createdBy !== db.currentUserId) return err(403, 'forbidden', '没有权限');
    const b = bodyObj(ctx);
    const currentVersion = tx.version ?? 0;
    const hasExpected = b.expectedVersion !== undefined;
    if (hasExpected) {
      if (typeof b.expectedVersion !== 'number' || !Number.isSafeInteger(b.expectedVersion) || b.expectedVersion < 0) {
        return badRequest('请提供有效的账目版本号');
      }
      if (b.expectedVersion !== currentVersion) {
        return json({
          error: { code: 'tx_version_conflict', message: '该账目已被他人更新，请刷新对照最新内容后再保存' },
          latestTransaction: txJson(db, tx, !ctx.authorization.startsWith('Bearer anonk_') && (strict || tx.createdBy === db.currentUserId)),
        }, 409);
      }
    }
    const before = {
      type: tx.type,
      amountCents: tx.amountCents,
      note: tx.note,
      payer: financePayer(tx),
      allocation: financeAllocation(tx),
      attachmentDeferred: Boolean(tx.attachmentDeferred),
    };
    // 校验通过后再写回，非法输入不改变原账目。
    const updated = { ...tx };
    if (b.type !== undefined) {
      if (b.type !== 'income' && b.type !== 'expense') return badRequest('type 必须是 income 或 expense');
      updated.type = b.type;
    }
    if (b.amount !== undefined) updated.amountCents = parseAmount(b.amount);
    if (b.note !== undefined) updated.note = String(b.note);
    if (b.attachmentDeferred !== undefined) {
      updated.attachmentDeferred = updated.attachments.length === 0 && parseBool(b.attachmentDeferred);
    }
    changePayer(ctx, updated, b);
    changeAllocation(ctx, updated, b, financeAllocation(tx));

    const afterPayer = financePayer(updated);
    const afterAlloc = financeAllocation(updated);
    const changes: { field: string; before: string; after: string }[] = [];
    let requiresReason = false;
    if (before.type !== updated.type) {
      requiresReason = true;
      changes.push({ field: 'type', before: before.type === 'income' ? '收入' : '支出', after: updated.type === 'income' ? '收入' : '支出' });
    }
    if (before.amountCents !== updated.amountCents) {
      requiresReason = true;
      changes.push({ field: 'amount', before: fmtYuan(before.amountCents), after: fmtYuan(updated.amountCents) });
    }
    if (keyOf(before.payer) !== keyOf(afterPayer)) {
      requiresReason = true;
      changes.push({ field: 'payer', before: viewPerson(db, tx.projectId, before.payer).name, after: viewPerson(db, tx.projectId, afterPayer).name });
    }
    if (allocCanon(before.type, before.allocation) !== allocCanon(updated.type, afterAlloc)) {
      requiresReason = true;
      changes.push({ field: 'allocation', before: fmtAlloc(db, tx.projectId, before.type, before.allocation), after: fmtAlloc(db, tx.projectId, updated.type, afterAlloc) });
    }
    if ((before.note ?? '') !== (updated.note ?? '')) {
      changes.push({ field: 'note', before: before.note || '（空）', after: updated.note || '（空）' });
    }
    if (before.attachmentDeferred !== Boolean(updated.attachmentDeferred)) {
      changes.push({ field: 'attachmentDeferred', before: before.attachmentDeferred ? '稍后补凭证' : '正常', after: updated.attachmentDeferred ? '稍后补凭证' : '正常' });
    }
    const reason = typeof b.reason === 'string' ? b.reason.trim().slice(0, 500) : '';
    if (hasExpected && requiresReason && !reason) {
      return err(400, 'reason_required', '修改金额、类型、付款人或分摊时请填写更正原因');
    }
    if (changes.length > 0) {
      updated.version = currentVersion + 1;
      Object.assign(tx, updated);
      ensureAudits(db).push({
        id: uid(),
        projectId: tx.projectId,
        transactionId: tx.id,
        action: 'amend',
        fromVersion: currentVersion,
        toVersion: tx.version!,
        changes,
        reason,
        operatorUserId: currentUser(db).id,
        createdAt: nowIso(),
      });
    } else {
      Object.assign(tx, updated);
    }
    return json({ transaction: txJson(db, tx, !ctx.authorization.startsWith('Bearer anonk_') && (strict || tx.createdBy === db.currentUserId)) });
  }),

  def('DELETE', '/api/projects/:pid/finance/:txId', async (ctx) => {
    const { db } = ctx;
    const { manage, add } = flags(ctx);
    const tx = findTx(ctx);
    if (!add || (!manage && tx.createdBy !== db.currentUserId)) return err(403, 'forbidden', '没有权限');
    await deleteDemoFiles(db, tx.attachments);
    db.transactions.splice(db.transactions.indexOf(tx), 1);
    db.transactionAudits = ensureAudits(db).filter((a) => a.transactionId !== tx.id);
    return json({ ok: true });
  }),
];
