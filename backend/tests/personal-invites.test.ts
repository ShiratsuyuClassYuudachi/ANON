import { createHash } from 'crypto';
import request from 'supertest';
import { Types } from 'mongoose';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../src/app';
import { ApiKey } from '../src/models/ApiKey';
import { CustomTool } from '../src/models/CustomTool';
import { ResourceType } from '../src/models/ResourceType';
import { ExternalMember } from '../src/models/ExternalMember';
import { File } from '../src/models/File';
import { Membership } from '../src/models/Membership';
import { Project } from '../src/models/Project';
import { User } from '../src/models/User';
import { sweepStaleBindings } from '../src/services/personBinding';
import { resolveQqUser } from '../src/services/qqContext';
import { issueRefreshToken } from '../src/services/session';
import { signToken, signToolLaunchToken } from '../src/utils/jwt';
import { createSuperAdmin, createInviteCode, registerUser } from './helpers';

let admin: Awaited<ReturnType<typeof createSuperAdmin>>;
let id: string;
let path: string;
const bearer = (token: string) => ({ Authorization: 'Bearer ' + token });
const preview = (token: string) => request(app).post('/api/public/invites/preview').send({ token });

beforeEach(async () => {
  admin = await createSuperAdmin();
  const result = await request(app).post('/api/projects').set(bearer(admin.token)).send({ name: '人员协作' });
  expect(result.status).toBe(201);
  id = result.body.project.id;
  path = '/api/projects/' + id;
});
afterEach(() => vi.restoreAllMocks());

async function account(serial: string) {
  const code = await createInviteCode(admin.token, 'CODE-' + serial);
  return registerUser(code, serial + '@example.com', serial);
}

async function profile(body: Record<string, unknown> = {}) {
  const response = await request(app).post(path + '/external-members').set(bearer(admin.token)).send({
    name: '小夏', duty: '检票', roleName: '一般staff', contacts: [{ platform: 'QQ', value: '12345' }], ...body,
  });
  expect(response.status).toBe(201);
  return response.body.externalMember as { id: string };
}

async function issue(profileId: string, actor = admin.token) {
  const response = await request(app).post(path + '/external-members/' + profileId + '/invitation').set(bearer(actor)).send({});
  expect(response.status).toBe(201);
  return response.body as { token: string; allowDirectRegister: boolean; generation: number };
}

const accept = (token: string, userToken: string, body: Record<string, unknown> = {}) =>
  request(app).post('/api/invites/accept-personal').set(bearer(userToken)).send({ token, ...body });
const register = (token: string, email = 'new@example.com', inviteCode?: string) =>
  request(app).post('/api/auth/register-with-invite').send({ token, email, name: '新账号', password: 'test-password', inviteCode });

describe('专属邀请', () => {
  it('公开预览仅返回白名单；重发、修改角色、归档和撤销使旧链接失效', async () => {
    const person = await profile();
    const first = await issue(person.id);
    const response = await preview(first.token);
    expect(response.status).toBe(200);
    expect(Object.keys(response.body.invite).sort()).toEqual([
      'allowDirectRegister', 'duty', 'expiresAt', 'name', 'profileVersion', 'projectName', 'roleName',
    ]);
    expect(await ExternalMember.findOne({ inviteTokenHash: first.token })).toBeNull();
    const second = await issue(person.id);
    expect(second.generation).toBe(first.generation + 1);
    expect((await preview(first.token)).status).toBe(410);
    const edit = await request(app).patch(path + '/external-members/' + person.id).set(bearer(admin.token)).send({ roleName: '美工' });
    expect(edit.body.invitationRevoked).toBe(true);
    expect((await preview(second.token)).status).toBe(410);
    const third = await issue(person.id);
    expect((await request(app).delete(path + '/external-members/' + person.id + '/invitation').set(bearer(admin.token))).status).toBe(200);
    expect((await preview(third.token)).status).toBe(410);
    const fourth = await issue(person.id);
    await request(app).patch(path + '/external-members/' + person.id).set(bearer(admin.token)).send({ archived: true });
    expect((await preview(fourth.token)).status).toBe(410);
  });

  it('角色权限扩大后，旧专属邀请失效', async () => {
    const person = await profile();
    const { token } = await issue(person.id);
    const before = await Project.findById(id);
    const perms = before!.roles.find((r) => r.name === '一般staff')!.permissions;
    const newPermission = before!.roles.find((r) => r.name === '主办')!.permissions.find((p) => !perms.includes(p));
    await request(app).patch(path + '/roles/' + encodeURIComponent('一般staff')).set(bearer(admin.token))
      .send({ permissions: [...perms, newPermission] }).expect(200);
    expect((await preview(token)).status).toBe(410);
  });

  it('无独立授权的主办须配系统码，超管授予和撤销资格影响免码能力', async () => {
    const owner = await account('owner');
    await Membership.findOneAndUpdate({ projectId: id, userId: owner.user.id }, { roleName: '主办' }, { upsert: true });
    const first = await profile();
    const invite = await issue(first.id, owner.token);
    expect(invite.allowDirectRegister).toBe(false);
    expect((await register(invite.token)).status).toBe(400);
    const code = await createInviteCode(admin.token, 'PERSON-CODE');
    const registered = await register(invite.token, 'new@example.com', code);
    expect(registered.status).toBe(201);
    const member = await Membership.findOne({ projectId: id, userId: registered.body.user.id });
    expect(member).toMatchObject({ status: 'active', defaultPoolParticipant: false, duty: '检票' });
    expect(registered.body.user.contacts).toMatchObject([{ platform: 'QQ', value: '12345' }]);
    await request(app).patch('/api/admin/users/' + owner.user.id + '/direct-invite').set(bearer(admin.token))
      .send({ canIssueDirectRegisterInvite: true }).expect(200);
    const second = await profile();
    const direct = await issue(second.id, owner.token);
    expect(direct.allowDirectRegister).toBe(true);
    await request(app).patch('/api/admin/users/' + owner.user.id + '/direct-invite').set(bearer(admin.token))
      .send({ canIssueDirectRegisterInvite: false }).expect(200);
    expect((await preview(direct.token)).body.invite.allowDirectRegister).toBe(false);
  });

  it('旧账号按资料版本确认导入，保留活动角色且可清空合并后的岗位', async () => {
    const user = await account('existing');
    await Membership.create({ projectId: id, userId: user.user.id, roleName: '美工', duty: '海报制作' });
    const file = await profile();
    const { token } = await issue(file.id);
    const shown = await request(app).post('/api/invites/preview-personal-authenticated').set(bearer(user.token)).send({ token });
    expect(shown.body.invite).toMatchObject({ alreadyMember: true, currentRoleName: '美工', contacts: [{ platform: 'QQ', value: '12345' }] });
    await request(app).patch(path + '/external-members/' + file.id).set(bearer(admin.token)).send({ duty: '签到' }).expect(200);
    expect((await accept(token, user.token, { mergeContacts: true, expectedProfileVersion: shown.body.invite.profileVersion })).status).toBe(409);
    expect((await accept(token, user.token, { mergeContacts: true, expectedProfileVersion: shown.body.invite.profileVersion + 1 })).status).toBe(200);
    expect(await Membership.findOne({ projectId: id, userId: user.user.id })).toMatchObject({ roleName: '美工', duty: '海报制作；签到' });
    await request(app).patch(path + '/members/' + user.user.id).set(bearer(admin.token)).send({ duty: '' }).expect(200);
    const detail = await request(app).get(path + '/people').set(bearer(admin.token));
    expect(detail.body.people.filter((p: { id: string }) => p.id === user.user.id)).toMatchObject([{ duty: '', linkedExternalCount: 1 }]);
  });

  it('两个账号同时接受专属邀请，仅一个成员激活', async () => {
    const [a, b] = await Promise.all([account('a'), account('b')]);
    const { token } = await issue((await profile()).id);
    const all = await Promise.all([accept(token, a.token), accept(token, b.token)]);
    expect(all.filter((r) => r.status === 200)).toHaveLength(1);
    expect([409, 410]).toContain(all.find((r) => r.status !== 200)?.status);
    const members = await Membership.find({ projectId: id, userId: { $in: [a.user.id, b.user.id] } });
    expect(members).toHaveLength(1);
    expect(members[0].status).toBe('active');
  });

  it('提交已落库但响应异常时前滚激活', async () => {
    const { token } = await issue((await profile()).id);
    const update = ExternalMember.updateOne.bind(ExternalMember);
    vi.spyOn(ExternalMember, 'updateOne').mockImplementation(((filter, fields) => {
      const result = update(filter, fields);
      if (fields?.$set?.bindingState !== 'completed') return result;
      return result.then(() => { throw new Error('测试用提交响应丢失'); });
    }) as typeof ExternalMember.updateOne);
    const response = await register(token);
    expect(response.status).toBe(201);
    expect(await User.findById(response.body.user.id)).toMatchObject({ accountStatus: 'active' });
    expect(await Membership.findOne({ projectId: id, userId: response.body.user.id })).toMatchObject({ status: 'active' });
  });

  it('超时接管后旧请求不能激活自己的待绑定成员', async () => {
    const [a, b] = await Promise.all([account('old'), account('new')]);
    const person = await profile();
    const { token } = await issue(person.id);
    let resumed!: () => void;
    let reached!: () => void;
    const resume = new Promise<void>((r) => { resumed = r; });
    const arrival = new Promise<void>((r) => { reached = r; });
    const update = ExternalMember.updateOne.bind(ExternalMember);
    vi.spyOn(ExternalMember, 'updateOne').mockImplementation(((filter, fields) => {
      if (fields?.$set?.bindingState !== 'completed' || String(filter.bindingTargetUserId) !== a.user.id) return update(filter, fields);
      reached();
      return resume.then(() => update(filter, fields));
    }) as typeof ExternalMember.updateOne);
    const first = accept(token, a.token).then((r) => r);
    try {
      await arrival;
      expect((await request(app).get(path).set(bearer(a.token))).status).toBe(403);
      await update({ _id: person.id }, { $set: { bindingStartedAt: new Date(Date.now() - 35_000) } });
      expect((await accept(token, b.token)).status).toBe(200);
    } finally { resumed(); }
    expect((await first).status).toBe(409);
    expect(await Membership.exists({ projectId: id, userId: a.user.id })).toBeNull();
    expect(String((await ExternalMember.findById(person.id))?.linkedUserId)).toBe(b.user.id);
  });

  it.each(['register', 'accept_existing', 'manual_link'] as const)('清理 %s 超时锁，仅删同操作的暂态权限', async (bindingKind) => {
    const user = await account('orphan');
    const p = await profile();
    await ExternalMember.updateOne({ _id: p.id }, { $set: {
      bindingKind, bindingOpId: 'old-op', bindingState: 'processing', bindingTargetUserId: user.user.id,
      bindingStartedAt: new Date(Date.now() - 90_000),
    } });
    await Membership.create({ projectId: id, userId: user.user.id, roleName: '主办', status: 'pending_bind', bindingOpId: 'old-op' });
    expect((await request(app).get(path).set(bearer(user.token))).status).toBe(403);
    await sweepStaleBindings();
    expect(await ExternalMember.findById(p.id)).toMatchObject({ bindingState: 'idle', bindingOpId: null });
    expect(await Membership.exists({ projectId: id, userId: user.user.id })).toBeNull();
    expect(await Membership.exists({ projectId: id, userId: admin.user.id })).not.toBeNull();
  });

  it('暂态账号不能登录、刷新、使用密钥、兑换工具令牌或作为 QQ 身份和邀请候选', async () => {
    const user = await account('pending');
    const userId = new Types.ObjectId(user.user.id);
    const refreshToken = await issueRefreshToken(userId);
    await Membership.create({ projectId: id, userId, roleName: '一般staff' });
    const tool = await CustomTool.create({ projectId: id, name: '测试工具', url: 'https://example.invalid', passToken: true, createdBy: admin.user.id });
    const rawKey = 'anonk_test_pending_key';
    await ApiKey.create({ userId, projectId: id, name: '测试密钥', keyHash: createHash('sha256').update(rawKey).digest('hex') });
    await User.updateOne({ _id: userId }, { accountStatus: 'pending_invite', pendingBindingOpId: 'unfinished', qqOpenId: 'pending-qq' });
    expect((await request(app).post('/api/auth/login').send({ email: user.user.email, password: 'password123' })).status).toBe(401);
    expect((await request(app).post('/api/auth/refresh').send({ refreshToken })).status).toBe(401);
    expect((await request(app).get('/api/me').set(bearer(signToken(user.user.id)))).status).toBe(401);
    expect((await request(app).get(path).set(bearer(rawKey))).status).toBe(401);
    const launchToken = signToolLaunchToken({ userId: user.user.id, toolId: String(tool._id), projectId: id });
    expect((await request(app).post('/api/open/exchange').send({ launchToken })).status).toBe(401);
    expect(await resolveQqUser({ author: { user_openid: 'pending-qq' } })).toBeNull();
    expect((await request(app).post(path + '/invites').set(bearer(admin.token)).send({ roleName: '一般staff', targetUserId: user.user.id })).status).toBe(400);
  });

  it('清扫器读取到超时锁后，已提交的请求仍能安全激活', async () => {
    const user = await account('sweep-race');
    const p = await profile();
    const { token } = await issue(p.id);
    const update = ExternalMember.updateOne.bind(ExternalMember);
    const acquire = ExternalMember.findOneAndUpdate.bind(ExternalMember);
    let releaseCommit!: () => void;
    let atCommit!: () => void;
    let releaseSweep!: () => void;
    let atSweep!: () => void;
    const commitBlocked = new Promise<void>((resolve) => { releaseCommit = resolve; });
    const commitArrived = new Promise<void>((resolve) => { atCommit = resolve; });
    const sweepBlocked = new Promise<void>((resolve) => { releaseSweep = resolve; });
    const sweepArrived = new Promise<void>((resolve) => { atSweep = resolve; });
    vi.spyOn(ExternalMember, 'updateOne').mockImplementation(((filter, fields) => {
      if (fields?.$set?.bindingState !== 'completed') return update(filter, fields);
      atCommit();
      return commitBlocked.then(() => update(filter, fields));
    }) as typeof ExternalMember.updateOne);
    vi.spyOn(ExternalMember, 'findOneAndUpdate').mockImplementation(((filter, fields, options) => {
      if (fields?.$set?.bindingState !== 'idle') return acquire(filter, fields, options);
      return { lean: () => { atSweep(); return sweepBlocked.then(() => acquire(filter, fields, options).lean()); } };
    }) as typeof ExternalMember.findOneAndUpdate);
    const binding = accept(token, user.token).then((response) => response);
    try {
      await commitArrived;
      await update({ _id: p.id }, { $set: { bindingStartedAt: new Date(Date.now() - 90_000) } });
      const sweeping = sweepStaleBindings();
      try {
        await sweepArrived;
        releaseCommit();
        expect((await binding).status).toBe(200);
      } finally { releaseSweep(); }
      await sweeping;
      expect(await Membership.findOne({ projectId: id, userId: user.user.id })).toMatchObject({ status: 'active' });
    } finally { releaseCommit(); releaseSweep(); }
  });

  it('通用邀请只能接受一次，已有成员保留原角色', async () => {
    const [existing, other] = await Promise.all([account('invite-existing'), account('invite-other')]);
    await Membership.create({ projectId: id, userId: existing.user.id, roleName: '主办' });
    const invite = await request(app).post(path + '/invites').set(bearer(admin.token)).send({ roleName: '一般staff' });
    const url = '/api/invites/' + invite.body.token + '/accept';
    const results = await Promise.all([
      request(app).post(url).set(bearer(existing.token)),
      request(app).post(url).set(bearer(other.token)),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 410]);
    expect(await Membership.findOne({ projectId: id, userId: existing.user.id })).toMatchObject({ roleName: '主办' });
  });

});

describe('阶段一身份联动', () => {
  it('角色委派保护可见范围与高权目标，工具启动拒绝 API 密钥', async () => {
    const manager = await account('roster-manager');
    const privileged = await account('roster-owner');
    const roles = (name: string, permissions: string[]) => request(app).post(path + '/roles').set(bearer(admin.token)).send({ name, permissions });
    await roles('人员管理员', ['role:manage', 'member:manage']).expect(201);
    await roles('仅内部资料', []).expect(201);
    await Membership.create({ projectId: id, userId: manager.user.id, roleName: '人员管理员' });
    await Membership.create({ projectId: id, userId: privileged.user.id, roleName: '主办' });
    await ResourceType.create({ projectId: id, name: '内部资料', visibility: { roleNames: ['仅内部资料'] } });
    const managerHeaders = bearer(manager.token);
    await request(app).post(path + '/roles').set(managerHeaders).send({ name: '越权角色', permissions: ['project:manage'] }).expect(403);
    await request(app).patch(path + '/roles/' + encodeURIComponent('主办')).set(managerHeaders).send({ permissions: [] }).expect(403);
    await request(app).patch(path + '/members/' + privileged.user.id).set(managerHeaders).send({ duty: '越权操作' }).expect(403);
    await request(app).delete(path + '/members/' + privileged.user.id).set(managerHeaders).expect(403);
    await request(app).post(path + '/external-members').set(managerHeaders).send({ name: '预录入', roleName: '仅内部资料' }).expect(403);
    const tool = await CustomTool.create({ projectId: id, name: '测试工具', url: 'https://example.invalid', passToken: true, createdBy: admin.user.id });
    const rawKey = 'anonk_test_low_scope';
    await ApiKey.create({ userId: admin.user.id, projectId: id, name: '低权密钥', keyHash: createHash('sha256').update(rawKey).digest('hex'), scopes: [] });
    const rejected = await request(app).post(path + '/custom-tools/' + tool._id + '/launch').set(bearer(rawKey));
    expect(rejected.body.error.code).toBe('api_key_forbidden');
  });

  it('未绑定实物负责人归档可保留，恢复并关联后按真实账号筛选', async () => {
    const person = await profile();
    const member = await account('physical');
    await Membership.create({ projectId: id, userId: member.user.id, roleName: '一般staff' });
    const cats = await request(app).get(path + '/physical/categories').set(bearer(admin.token));
    const created = await request(app).post(path + '/physical/items').set(bearer(admin.token)).send({
      name: '引导牌', categoryId: cats.body.categories[0].id, responsible: { kind: 'external', id: person.id },
    });
    expect(created.status).toBe(201);
    expect(created.body.item.responsible).toMatchObject({ kind: 'external', id: person.id });
    const p = path + '/external-members/' + person.id;
    await request(app).patch(p).set(bearer(admin.token)).send({ archived: true }).expect(200);
    await request(app).patch(path + '/physical/items/' + created.body.item.id).set(bearer(admin.token))
      .send({ note: '保留归档负责人', responsible: { kind: 'external', id: person.id } }).expect(200);
    await request(app).patch(p).set(bearer(admin.token)).send({ archived: false }).expect(200);
    await request(app).post(p + '/link').set(bearer(admin.token)).send({ userId: member.user.id }).expect(200);
    const list = await request(app).get(path + '/physical/items').query({ responsibleKind: 'user', responsibleTargetId: member.user.id })
      .set(bearer(admin.token));
    expect(list.body.items).toHaveLength(1);
    expect(list.body.items[0].responsible).toMatchObject({ kind: 'user', id: member.user.id });
  });

  it('批量录入部分成功，同键重放不会重复建档', async () => {
    const body = { idempotencyKey: 'record-batch', items: [{ name: '同名' }, { name: '同名' }, { name: '' }] };
    const batch = (data: unknown) => request(app).post(path + '/external-members/batch').set(bearer(admin.token)).send(data);
    const result = await batch(body);
    expect(result.status).toBe(201);
    expect(result.body.summary).toEqual({ total: 3, failed: 1, created: 2 });
    expect(result.body.results[2]).toMatchObject({ rowIndex: 2, status: 'error' });
    expect((await batch(body)).body).toEqual(result.body);
    expect((await batch({ ...body, items: [{ name: '改动' }] })).status).toBe(409);
    expect(await ExternalMember.countDocuments({ projectId: id })).toBe(2);
  });

  it('归并前逐条算余分，离项后仍保留净额；财务历史关联须二次确认', async () => {
    const user = await account('settled');
    await Membership.create({ projectId: id, userId: user.user.id, roleName: '一般staff' });
    const person = await profile();
    const result = await request(app).post(path + '/finance').set(bearer(admin.token)).send({
      type: 'expense', amount: 1, payerUserId: admin.user.id,
      allocation: { mode: 'equal', entries: [
        { person: { kind: 'external', id: person.id } }, { person: { kind: 'user', id: user.user.id } },
        { person: { kind: 'user', id: admin.user.id } },
      ] },
    });
    expect(result.status).toBe(201);
    expect(result.body.transaction).toMatchObject({ schemaVersion: 2, splitAmong: null });
    const link = (confirmFinanceMerge?: boolean) => request(app).post(path + '/external-members/' + person.id + '/link')
      .set(bearer(admin.token)).send({ userId: user.user.id, confirmFinanceMerge });
    expect((await link()).body.error.code).toBe('finance_merge_confirmation_required');
    expect((await request(app).get(path + '/external-members/' + person.id + '/link-check').set(bearer(admin.token))).body)
      .toEqual({ hasFinanceHistory: true, hasExplicitFinanceRule: false, txCount: 1 });
    expect((await link(true)).status).toBe(200);
    await request(app).delete(path + '/members/' + user.user.id).set(bearer(admin.token)).expect(200);
    const list = await request(app).get(path + '/finance').set(bearer(admin.token));
    expect(list.body.summary.perPerson).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: user.user.id, status: 'left', netCents: -67 }),
      expect.objectContaining({ id: admin.user.id, netCents: 67 }),
    ]));
  });

  it('仅项目管理角色读取基础汇总，凭证仅在项的创建者和严格财务管理者可下载', async () => {
    const manager = await account('manager');
    const keeper = await account('keeper');
    await request(app).post(path + '/roles').set(bearer(admin.token))
      .send({ name: '项目管理', permissions: ['project:manage'] }).expect(201);
    await Membership.create({ projectId: id, userId: manager.user.id, roleName: '项目管理' });
    await Membership.create({ projectId: id, userId: keeper.user.id, roleName: '一般staff' });
    const created = await request(app).post(path + '/finance').set(bearer(keeper.token))
      .field('type', 'expense').field('amount', '1').field('payerUserId', keeper.user.id)
      .attach('files', Buffer.from('test'), 'test.txt');
    expect(created.status).toBe(201);
    const tx = created.body.transaction;
    const fileId = tx.attachments[0].id;
    const file = await File.findById(fileId);
    expect(file?.purpose).toBe('finance_attachment');
    expect(String(file?.ownerEntityId)).toBe(tx.id);
    const visible = await request(app).get(path + '/finance').set(bearer(manager.token));
    expect(visible.body.summary).toMatchObject({ expenseCents: 100 });
    expect(visible.body.summary).not.toHaveProperty('perPerson');
    expect((await request(app).get('/api/files/' + fileId).set(bearer(manager.token))).status).toBe(403);
    expect((await request(app).get('/api/files/' + fileId).set(bearer(keeper.token))).status).toBe(200);
    await request(app).delete(path + '/members/' + keeper.user.id).set(bearer(admin.token)).expect(200);
    expect((await request(app).get('/api/files/' + fileId).set(bearer(keeper.token))).status).toBe(403);
    await request(app).delete(path + '/finance/' + tx.id).set(bearer(admin.token)).expect(200);
    expect(await File.findById(fileId)).toBeNull();
  });
});
