import { expect, it } from 'vitest';
import { buildSeed, DB_VERSION } from '../../frontend/src/demo/seed';
import { route } from '../../frontend/src/demo/router';
import { defaultRule } from '../src/services/financeRuleLogic';

it('演示站镜像规则试算、版本冲突、绑定裁决、记账与严格响应裁剪', async () => {
  const db = await buildSeed();
  expect(DB_VERSION).toBe(23);
  const projectPath = '/api/projects/p-demo';
  const financePath = projectPath + '/finance';
  const mock = (path: string, method = 'GET', body?: unknown, token = 'demo-token:' + db.currentUserId) =>
    route(db, method, new URL(path, 'https://demo.example'), {
      headers: { Authorization: 'Bearer ' + token }, body: body === undefined ? undefined : JSON.stringify(body),
    }, async () => new Response(null, { status: 404 }), () => {});
  const rules = await (await mock(financePath + '/rules')).json();
  const summary = (await (await mock(financePath)).json()).summary;
  expect(summary.lossFallbackTriggered).toBe(true);
  expect(rules.rules.find((r: { id: string }) => r.id === 'ext-01').source).toBe('explicit');
  const rows = [{ person: { kind: 'external', id: 'ext-01' }, ...defaultRule(false), subsidyCents: 2_000 }];
  const preview = await (await mock(financePath + '/preview', 'POST', { rules: rows })).json();
  expect(preview.preview.totalSubsidyCents).toBe(2_000);
  expect((await (await mock(financePath + '/rules')).json()).revision).toBe(rules.revision);
  expect((await mock(financePath + '/rules', 'PUT', { expectedRevision: rules.revision, rules: rows })).status).toBe(200);
  expect((await mock(financePath + '/rules', 'PUT', { expectedRevision: rules.revision, rules: rows })).status).toBe(409);
  const link = await mock(projectPath + '/external-members/ext-01/link', 'POST', { userId: 'u-demo', confirmFinanceMerge: true });
  expect(link.status).toBe(200);
  const conflict = (await (await mock(financePath + '/rules')).json());
  expect(conflict.conflicts).toHaveLength(1);
  expect((await mock(financePath + '/rules/conflicts/' + conflict.conflicts[0].conflictId + '/resolve', 'POST', {
    expectedRevision: conflict.revision, resolution: 'keep_user',
  })).status).toBe(200);
  const newEntry = await mock(financePath, 'POST', {
    type: 'expense', amount: '1.00', payerUserId: 'u-demo',
    allocation: { mode: 'amount', entries: [{ person: { kind: 'user', id: 'u-01' }, amountCents: 100 }] },
  });
  expect(newEntry.status).toBe(201);
  const tx = (await newEntry.json()).transaction;
  expect(tx.splitAmong).toBeNull();
  expect((await mock(financePath + '/' + tx.id, 'PATCH', { amount: '2.00' })).status).toBe(400);
  expect((await (await mock(financePath + '/export?scope=settlement')).text())).toContain('净资金缺口');
  db.currentUserId = 'u-01';
  const membership = db.memberships.find((m) => m.projectId === 'p-demo' && m.userId === 'u-01')!;
  db.projects.find((p) => p.id === 'p-demo')!.roles.push({ name: '项目管理员', permissions: ['project:manage'] });
  membership.roleName = '项目管理员';
  const reduced = await (await mock(financePath)).json();
  expect(Object.keys(reduced.summary).sort()).toEqual([
    'expenseCents', 'incomeCents', 'profitCents', 'ticketCount', 'ticketIncomeCents', 'ticketPriceCents', 'ticketTypes',
  ]);
  expect((await mock(financePath + '/rules')).status).toBe(403);
  expect((await mock(financePath + '/export?scope=settlement')).status).toBe(403);

  // F1 演示镜像：相似账检查、更正原因校验、乐观锁 409 与审计读取
  db.currentUserId = 'u-demo';
  const f1Create = await mock(financePath, 'POST', {
    type: 'expense', amount: '300', payerUserId: 'u-demo', note: '演示印刷定金', attachmentDeferred: true,
  });
  expect(f1Create.status).toBe(201);
  const f1Tx = (await f1Create.json()).transaction;
  expect(f1Tx.attachmentDeferred).toBe(true);
  const simRes = await mock(financePath + '/check-similar', 'POST', {
    type: 'expense', amount: '300', payer: { kind: 'user', id: 'u-demo' },
  });
  expect((await simRes.json()).similar.length).toBeGreaterThanOrEqual(1);
  expect((await mock(financePath + '/' + f1Tx.id, 'PATCH', { amount: '350', expectedVersion: 0 })).status).toBe(400);
  const okAmend = await mock(financePath + '/' + f1Tx.id, 'PATCH', { amount: '350', expectedVersion: 0, reason: '加急费 50 元' });
  expect(okAmend.status).toBe(200);
  const txConflict = await mock(financePath + '/' + f1Tx.id, 'PATCH', { amount: '360', expectedVersion: 0, reason: '过期提交' });
  expect(txConflict.status).toBe(409);
  expect((await txConflict.json()).error.code).toBe('tx_version_conflict');
  const audits = await (await mock(financePath + '/' + f1Tx.id + '/audits')).json();
  expect(audits.audits).toHaveLength(1);
  expect(audits.audits[0].changes).toEqual([{ field: 'amount', before: '300.00', after: '350.00' }]);
});
