import { createHash } from 'node:crypto';
import request from 'supertest';
import { beforeEach, expect, it } from 'vitest';
import { app } from '../src/app';
import { ApiKey } from '../src/models/ApiKey';
import { FinanceRuleSet } from '../src/models/FinanceRuleSet';
import { Membership } from '../src/models/Membership';
import { Project } from '../src/models/Project';
import { TrialSession } from '../src/models/TrialSession';
import { defaultRule } from '../src/services/financeRuleLogic';
import { sweepExpiredTrials } from '../src/services/trial';
import { createSuperAdmin, createInviteCode, registerUser } from './helpers';

type Account = Awaited<ReturnType<typeof registerUser>>;
let admin: Awaited<ReturnType<typeof createSuperAdmin>>;
let id: string;
let project: string;
let finance: string;
const bearer = (token: string) => ({ Authorization: 'Bearer ' + token });
const ref = (id: string, kind: 'user' | 'external' = 'user') => ({ kind, id });
const getRules = (token = admin.token) => request(app).get(finance + '/rules').set(bearer(token));
const saveRules = (expectedRevision: number, rules: unknown[]) =>
  request(app).put(finance + '/rules').set(bearer(admin.token)).send({ expectedRevision, rules });

beforeEach(async () => {
  admin = await createSuperAdmin();
  const created = await request(app).post('/api/projects').set(bearer(admin.token)).send({ name: '分账测试' });
  id = created.body.project.id;
  project = '/api/projects/' + id;
  finance = project + '/finance';
  await FinanceRuleSet.init();
});

async function account(serial: string, roleName?: string): Promise<Account> {
  const code = await createInviteCode(admin.token, 'FINANCE-' + serial);
  const user = await registerUser(code, serial + '@example.com', serial);
  if (roleName) await Membership.create({ projectId: id, userId: user.user.id, roleName });
  return user;
}

async function profile(name: string) {
  const created = await request(app).post(project + '/external-members').set(bearer(admin.token)).send({ name, roleName: '一般staff' });
  expect(created.status).toBe(201);
  return created.body.externalMember.id as string;
}

async function key(scopes: string[]) {
  const token = 'anonk_finance-test-' + scopes.join(',');
  await ApiKey.create({ projectId: id, userId: admin.user.id, name: '测试密钥',
    keyHash: createHash('sha256').update(token).digest('hex'), scopes });
  return token;
}

it('项目管理和 API 密钥严格裁剪，基础统计和门票可用', async () => {
  await Project.updateOne({ _id: id }, { $push: { roles: { name: '项目经理', permissions: ['project:manage'] } } });
  const manager = await account('manager', '项目经理');
  const c = await request(app).patch(finance + '/ticket').set(bearer(manager.token)).send({ ticketPrice: '3.25', ticketCount: 2 });
  expect(c.status).toBe(200);
  const basic = await request(app).get(finance).set(bearer(manager.token));
  const roster = await request(app).get(project + '/people').set(bearer(manager.token));
  expect(roster.text).not.toContain('financeBadge');
  expect(basic.body.summary).toEqual({ ticketPriceCents: 325, ticketCount: 2, ticketTypes: [],
    ticketIncomeCents: 650, incomeCents: 0, expenseCents: 0, profitCents: 650 });
  const restrictedKey = await key(['project:manage']);
  for (const token of [manager.token, restrictedKey]) {
    expect((await getRules(token)).status).toBe(403);
    expect((await request(app).put(finance + '/rules').set(bearer(token)).send({ expectedRevision: 0, rules: [] })).status).toBe(403);
    expect((await request(app).post(finance + '/preview').set(bearer(token)).send({ rules: [] })).status).toBe(403);
    expect((await request(app).post(finance + '/rules/conflicts/test/resolve').set(bearer(token))).status).toBe(403);
    expect((await request(app).get(finance + '/export?scope=settlement').set(bearer(token))).status).toBe(403);
  }
  const strictKey = await key(['finance:manage']);
  expect((await getRules(strictKey)).status).toBe(200);
  expect((await request(app).get(finance).set(bearer(restrictedKey))).body.summary).toBeNull();
});

it('首次及已有文档并发 CAS，默认来源逐行判定，试算不落库', async () => {
  const staff = await account('staff', '一般staff');
  const initial = (await getRules()).body;
  expect(initial.revision).toBe(0);
  const changed = { person: ref(admin.user.id), ...defaultRule(true), subsidyCents: 501 };
  const rows = [changed, { person: ref(staff.user.id), ...defaultRule(true) }];
  const preview = await request(app).post(finance + '/preview').set(bearer(admin.token)).send({ rules: rows });
  expect(preview.status).toBe(200);
  expect(preview.body.preview.totalSubsidyCents).toBe(501);
  expect(preview.body.diffs).toHaveLength(2);
  expect(await FinanceRuleSet.countDocuments()).toBe(0);
  for (const revision of [0, 1]) {
    const results = await Promise.all([saveRules(revision, rows), saveRules(revision, rows)]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(results.find((r) => r.status === 409)?.body).toMatchObject({
      error: { code: 'rule_revision_conflict' }, current: { revision: revision + 1 },
    });
  }
  const saved = (await getRules()).body.rules;
  expect(saved.find((p: { id: string }) => p.id === admin.user.id).source).toBe('explicit');
  expect(saved.find((p: { id: string }) => p.id === staff.user.id).source).toBe('default');
  const pin = await saveRules(2, [{ ...rows[1], pinExplicit: true }]);
  expect(pin.body.rules.find((p: { id: string }) => p.id === staff.user.id).source).toBe('explicit');
});

it('离项默认退出，显式规则与归档补贴保留，支持停用', async () => {
  const normal = await account('normal', '一般staff');
  const explicit = await account('explicit', '一般staff');
  const external = await profile('档案');
  const put = await saveRules(0, [
    { ...defaultRule(true), person: ref(explicit.user.id), pinExplicit: true },
    { ...defaultRule(false), person: ref(external, 'external'), subsidyCents: 100 },
  ]);
  expect(put.status).toBe(200);
  const add = await request(app).post(finance).set(bearer(admin.token)).send({
    type: 'expense', amount: '2.00', payerUserId: normal.user.id,
  });
  expect(add.status).toBe(201);
  await Membership.deleteMany({ userId: { $in: [normal.user.id, explicit.user.id] } });
  expect((await request(app).patch(project + '/external-members/' + external).set(bearer(admin.token)).send({ archived: true })).status).toBe(200);
  const rules = (await getRules()).body;
  expect(rules.inactiveActiveCount).toBe(2);
  expect(rules.rules.find((p: { id: string }) => p.id === normal.user.id)).toMatchObject({ participates: false, inactiveRuleActive: false, status: 'left' });
  expect(rules.rules.find((p: { id: string }) => p.id === external)).toMatchObject({ subsidyCents: 100, inactiveRuleActive: true, status: 'archived' });
  const roster = await request(app).get(project + '/people').set(bearer(admin.token));
  expect(roster.body.people.find((p: { id: string }) => p.id === external)).toMatchObject({ financeBadge: 'subsidy_only', inactiveFinanceRule: true });
  const disabled = await saveRules(rules.revision, [{ ...defaultRule(false), person: ref(external, 'external') }]);
  expect(disabled.body.inactiveActiveCount).toBe(1);
});

it('同账号并发绑定多份档案保留逐项冲突和原账号规则', async () => {
  const x = await profile('甲档案');
  const y = await profile('乙档案');
  const staff = await account('target', '一般staff');
  const saved = await saveRules(0, [
    { ...defaultRule(true), person: ref(staff.user.id), subsidyCents: 1 },
    { ...defaultRule(false), person: ref(x, 'external'), subsidyCents: 2 },
    { ...defaultRule(false), person: ref(y, 'external'), subsidyCents: 3 },
  ]);
  expect(saved.status).toBe(200);
  const link = (profileId: string, confirmFinanceMerge: boolean) => request(app)
    .post(project + '/external-members/' + profileId + '/link').set(bearer(admin.token)).send({ userId: staff.user.id, confirmFinanceMerge });
  expect((await link(x, false)).status).toBe(409);
  const done = await Promise.all([link(x, true), link(y, true)]);
  expect(done.map((r) => r.status)).toEqual([200, 200]);
  const view = (await getRules()).body;
  expect(view.rules.find((p: { id: string }) => p.id === staff.user.id).subsidyCents).toBe(1);
  expect(view.conflicts.map((c: { sourceExternalMemberId: string }) => c.sourceExternalMemberId).sort()).toEqual([x, y].sort());
  const one = await request(app).post(finance + '/rules/conflicts/' + x + '/resolve').set(bearer(admin.token))
    .send({ expectedRevision: view.revision, resolution: 'use_external' });
  expect(one.status).toBe(200);
  expect(one.body.conflicts).toMatchObject([{ sourceExternalMemberId: y }]);
  expect(one.body.rules.find((p: { id: string }) => p.id === staff.user.id).subsidyCents).toBe(2);
});

it('首次入项继承档案规则，重入项保留账号的显式规则', async () => {
  const user = await account('join');
  const x = await profile('首次加入');
  const y = await profile('重新加入');
  const saved = await saveRules(0, [
    { ...defaultRule(false), person: ref(x, 'external'), subsidyCents: 200 },
    { ...defaultRule(true), person: ref(y, 'external'), subsidyCents: 300 },
  ]);
  expect(saved.status).toBe(200);
  const join = async (profileId: string) => {
    const invitation = await request(app).post(project + '/external-members/' + profileId + '/invitation')
      .set(bearer(admin.token)).send({});
    expect(invitation.status).toBe(201);
    return request(app).post('/api/invites/accept-personal').set(bearer(user.token)).send({ token: invitation.body.token });
  };
  expect((await join(x)).status).toBe(200);
  expect((await getRules()).body.rules.find((p: { id: string }) => p.id === user.user.id)).toMatchObject({ subsidyCents: 200, participates: false, source: 'explicit' });
  await Membership.deleteOne({ projectId: id, userId: user.user.id });
  expect((await join(y)).status).toBe(200);
  const view = (await getRules()).body;
  expect(view.rules.find((p: { id: string }) => p.id === user.user.id).subsidyCents).toBe(200);
  expect(view.conflicts).toMatchObject([{ targetUserId: user.user.id, sourceExternalMemberId: y }]);
});

it('试用清扫级联删除分账规则', async () => {
  const login = await request(app).post('/api/auth/login').send({ email: 'admin@test.com', password: 'test-finance-trial' });
  const session = await TrialSession.findOne({ userId: login.body.user.id }).orFail();
  const trialPath = '/api/projects/' + session.projectId + '/finance/rules';
  expect((await request(app).put(trialPath).set(bearer(login.body.token)).send({ expectedRevision: 0, rules: [] })).status).toBe(200);
  await TrialSession.updateOne({ _id: session._id }, { expiresAt: new Date(0) });
  await sweepExpiredTrials();
  expect(await FinanceRuleSet.exists({ projectId: session.projectId })).toBeNull();
});

it('仅有待裁决规则冲突的账号离项后仍可采用档案规则', async () => {
  const external = await profile('保留补贴档案');
  const staff = await account('departing', '一般staff');
  expect((await saveRules(0, [{ ...defaultRule(false), person: ref(external, 'external'), subsidyCents: 77 }])).status).toBe(200);
  expect((await request(app).post(project + '/external-members/' + external + '/link').set(bearer(admin.token))
    .send({ userId: staff.user.id, confirmFinanceMerge: true })).status).toBe(200);
  await Membership.deleteOne({ projectId: id, userId: staff.user.id });
  const view = (await getRules()).body;
  expect(view.rules.find((p: { id: string }) => p.id === staff.user.id)).toMatchObject({ status: 'left', source: 'default' });
  const resolved = await request(app).post(finance + '/rules/conflicts/' + external + '/resolve').set(bearer(admin.token))
    .send({ expectedRevision: view.revision, resolution: 'use_external' });
  expect(resolved.status).toBe(200);
  expect(resolved.body.inactiveActiveCount).toBe(1);
  expect(resolved.body.rules.find((p: { id: string }) => p.id === staff.user.id))
    .toMatchObject({ status: 'left', source: 'explicit', subsidyCents: 77 });
});
