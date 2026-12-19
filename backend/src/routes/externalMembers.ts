import { createHash } from 'crypto';
import { Router, type Request } from 'express';
import { isValidObjectId, Types } from 'mongoose';
import { authRequired, rejectApiKey } from '../middleware/auth';
import { loadMembership, requirePermission } from '../middleware/projectAccess';
import { ExternalMember } from '../models/ExternalMember';
import { ACTIVE_MEMBERSHIP_FILTER, Membership } from '../models/Membership';
import { ExternalMemberBatchReceipt } from '../models/ExternalMemberBatchReceipt';
import { User, ACTIVE_USER_FILTER } from '../models/User';
import { Transaction } from '../models/Transaction';
import { assertGrantableRole } from '../services/roleDelegation';
import { bindingBusy, invitationView, issuePersonalInvite, useInviteQuota } from '../services/personalInvites';
import { bindPerson } from '../services/personBinding';
import { hasExplicitFinanceRule } from '../services/financeRules';
import { financeHistoryFilter } from '../services/personRefs';
import { assertSameTrialEnvironment } from '../services/trialIdentity';
import { externalMemberJson } from '../services/projectPeople';
import { logActivity } from '../services/activity';
import { ah } from '../utils/async';
import { AppError } from '../utils/errors';

export const externalMembersRouter = Router({ mergeParams: true });
externalMembersRouter.use(authRequired, loadMembership);

function parseProfile(body: Record<string, unknown>) {
  const out: { roleName?: string; name?: string; duty?: string; contacts?: { platform: string; value: string }[] } = {};
  if (body.name !== undefined) {
    if (typeof body.name !== 'string' || !body.name.trim() || body.name.trim().length > 120) throw new AppError(400, 'bad_request', '姓名必填');
    out.name = body.name.trim();
  }
  if (body.duty !== undefined) {
    if (typeof body.duty !== 'string' || body.duty.length > 500) throw new AppError(400, 'bad_request', '岗位须为文字');
    out.duty = body.duty.trim();
  }
  if (body.roleName !== undefined) {
    if (typeof body.roleName !== 'string' || body.roleName.length > 120) throw new AppError(400, 'bad_request', '角色无效');
    out.roleName = body.roleName.trim();
  }
  if (body.contacts !== undefined) {
    if (!Array.isArray(body.contacts) || body.contacts.length > 20) throw new AppError(400, 'bad_request', '联系方式须为数组');
    out.contacts = body.contacts.map((c) => {
      if (!c || typeof c.platform !== 'string' || typeof c.value !== 'string' || !c.platform.trim() || !c.value.trim() || c.platform.length > 50 || c.value.length > 300) {
        throw new AppError(400, 'bad_request', '联系方式的平台和内容均需填写');
      }
      return { platform: c.platform.trim(), value: c.value.trim() };
    });
  }
  return out;
}

externalMembersRouter.get('/', ah(async (req, res) => {
  const filter: Record<string, unknown> = { projectId: req.project!._id };
  for (const key of ['includeArchived', 'includeLinked']) {
    if (req.query[key] !== undefined && !['true', 'false'].includes(String(req.query[key]))) throw new AppError(400, 'bad_request', `${key} 须为布尔值`);
  }
  if (req.query.includeArchived !== 'true') filter.archivedAt = null;
  if (req.query.includeLinked !== 'true') filter.linkedUserId = null;
  const members = await ExternalMember.find(filter).sort({ createdAt: 1 });
  const canSeeHistory = ['member:manage', 'project:manage', 'finance:manage'].some((p) => req.myPermissions?.has(p));
  const linked = canSeeHistory ? [] : await Membership.find({
    projectId: req.project!._id, ...ACTIVE_MEMBERSHIP_FILTER,
    userId: { $in: members.flatMap((m) => m.linkedUserId ?? []) },
  }).distinct('userId');
  const active = new Set(linked.map(String));
  res.json({ externalMembers: members.map((m) => {
    const json = externalMemberJson(m);
    if (m.linkedUserId && !canSeeHistory && !active.has(String(m.linkedUserId))) json.contacts = [];
    return json;
  }) });
}));

async function createProfile(req: Request, body: Record<string, unknown>, id = new Types.ObjectId()) {
  const old = await ExternalMember.findById(id);
  if (old) return externalMemberJson(old);
  const profile = parseProfile(body);
  if (!profile.name) throw new AppError(400, 'bad_request', '姓名必填');
  if (profile.roleName) await assertGrantableRole(req, profile.roleName);
  const projectId = req.project!._id;
  let member;
  try {
    member = await ExternalMember.create({ ...profile, _id: id, projectId, createdBy: req.userId });
  } catch (error) {
    if ((error as { code?: number }).code !== 11000) throw error;
    member = await ExternalMember.findById(id);
    if (!member) throw error;
    return externalMemberJson(member);
  }
  logActivity({ projectId, actorId: req.userId!, type: 'member:external_create',
    message: `${req.user!.name}录入了人员「${member.name}」`, sourceType: 'member', sourceId: member._id });
  return externalMemberJson(member);
}

externalMembersRouter.post('/', ...requirePermission('member:manage'), ah(async (req, res) => {
  res.status(201).json({ externalMember: await createProfile(req, req.body ?? {}) });
}));

externalMembersRouter.post('/batch', ...requirePermission('member:manage'), ah(async (req, res) => {
  const { idempotencyKey, items } = req.body ?? {};
  if (typeof idempotencyKey !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(idempotencyKey) ||
      !Array.isArray(items) || !items.length || items.length > 100) {
    throw new AppError(400, 'bad_request', '每批须提交 1 至 100 行及有效的幂等键');
  }
  await useInviteQuota('batch:' + req.userId, 30, 60_000);
  const requestHash = createHash('sha256').update(JSON.stringify(items, (_key, value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, value[key]]));
  })).digest('hex');
  const key = { projectId: req.project!._id, actorId: req.user!._id, idempotencyKey };
  let receipt = await ExternalMemberBatchReceipt.findOne(key);
  if (!receipt) {
    try {
      receipt = await ExternalMemberBatchReceipt.create({
        ...key, requestHash, rowIds: items.map(() => new Types.ObjectId()), expiresAt: new Date(Date.now() + 86_400_000),
      });
    } catch (error) {
      if ((error as { code?: number }).code !== 11000) throw error;
      receipt = await ExternalMemberBatchReceipt.findOne(key);
      if (!receipt) throw error;
    }
  }
  if (receipt.requestHash !== requestHash) throw new AppError(409, 'idempotency_conflict', '该批次已提交不同的人员资料');
  if (receipt.responseBody) {
    res.status(201).json(receipt.responseBody);
    return;
  }
  const results = [];
  for (const [rowIndex, row] of items.entries()) {
    try {
      const externalMember = await createProfile(req, row ?? {}, receipt.rowIds[rowIndex]);
      results.push({ rowIndex, status: 'created', externalMember });
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
      results.push({ rowIndex, status: 'error', error: { code: error.code, message: error.message } });
    }
  }
  const created = results.filter((r) => r.status === 'created').length;
  const responseBody = { results, summary: { total: results.length, created, failed: results.length - created } };
  const completed = await ExternalMemberBatchReceipt.findOneAndUpdate({ _id: receipt._id, status: 'processing' },
    { $set: { status: 'completed', responseBody } }, { returnDocument: 'after' }).lean();
  res.status(201).json(completed?.responseBody ?? (await ExternalMemberBatchReceipt.findById(receipt._id).lean())?.responseBody ?? responseBody);
}));

async function loadProfile(req: Request) {
  const member = await ExternalMember.findOne({ _id: req.params.memberId, projectId: req.project!._id }).lean();
  if (!member) throw new AppError(404, 'not_found', '人员档案不存在');
  return member;
}

externalMembersRouter.patch('/:memberId', ...requirePermission('member:manage'), ah(async (req, res) => {
  const current = await loadProfile(req);
  if (current.linkedUserId) throw new AppError(409, 'member_already_linked', '请在绑定账号上编辑角色和岗位');
  const profile = parseProfile(req.body ?? {});
  const archived = req.body?.archived;
  if (archived !== undefined && typeof archived !== 'boolean') throw new AppError(400, 'bad_request', '归档状态须为布尔值');
  const roleExists = req.project!.roles.some((r) => r.name === current.roleName);
  if (current.roleName && roleExists) await assertGrantableRole(req, current.roleName);
  if (profile.roleName) await assertGrantableRole(req, profile.roleName);
  const roleCleared = archived === false && !!current.roleName && !roleExists && profile.roleName === undefined;
  if (roleCleared) profile.roleName = '';
  const revoke = archived === true || (profile.roleName !== undefined && profile.roleName !== (current.roleName ?? ''));
  const fields = { ...profile,
    ...(archived !== undefined ? { archivedAt: archived ? new Date() : null } : {}),
    ...(revoke ? { inviteTokenHash: null, inviteRevokedAt: new Date() } : {}),
  };
  const hasDetails = ['name', 'duty', 'contacts'].some((key) => key in profile);
  const member = await ExternalMember.findOneAndUpdate({
    _id: current._id, projectId: current.projectId, linkedUserId: null, bindingState: { $in: ['idle', null] },
    roleName: current.roleName ?? { $in: [null, ''] },
    inviteGeneration: current.inviteGeneration ?? { $in: [0, null] },
  }, { $set: fields, ...(hasDetails ? { $inc: { profileVersion: 1 } } : {}) },
  { returnDocument: 'after', runValidators: true });
  if (!member) throw bindingBusy();
  logActivity({ projectId: current.projectId, actorId: req.userId!, type: 'member:external_update',
    message: `${req.user!.name}更新了人员档案「${member.name}」`, sourceType: 'member', sourceId: member._id });
  res.json({ externalMember: externalMemberJson(member), invitationRevoked: revoke && !!invitationView(current), roleCleared });
}));

externalMembersRouter.post('/:memberId/invitation', rejectApiKey, ...requirePermission('member:manage'), ah(async (req, res) => {
  const invitation = await issuePersonalInvite(req, req.params.memberId);
  logActivity({ projectId: req.project!._id, actorId: req.userId!, type: 'member:personal_invite',
    message: `${req.user!.name}签发了${invitation.allowDirectRegister ? '免码直注' : ''}专属邀请`,
    sourceType: 'member', sourceId: req.params.memberId, permissionGate: 'member:manage' });
  res.status(201).json(invitation);
}));

externalMembersRouter.delete('/:memberId/invitation', rejectApiKey, ...requirePermission('member:manage'), ah(async (req, res) => {
  const profile = await loadProfile(req);
  if (profile.roleName) await assertGrantableRole(req, profile.roleName);
  const result = await ExternalMember.updateOne({
    _id: profile._id, projectId: profile.projectId, bindingState: { $in: ['idle', null] },
    inviteGeneration: profile.inviteGeneration ?? { $in: [0, null] }, linkedUserId: null,
  }, { $set: { inviteTokenHash: null, inviteRevokedAt: new Date() } });
  if (result.matchedCount !== 1) throw bindingBusy();
  res.json({ ok: true });
}));

async function checkFinance(profile: Awaited<ReturnType<typeof loadProfile>>) {
  const person = { kind: 'external' as const, id: profile._id };
  const [txCount, explicit] = await Promise.all([
    Transaction.countDocuments(financeHistoryFilter(profile.projectId, person)),
    hasExplicitFinanceRule(profile.projectId, person),
  ]);
  return { txCount, hasFinanceHistory: txCount > 0, hasExplicitFinanceRule: !!explicit };
}

externalMembersRouter.get('/:memberId/link-check', ...requirePermission('member:manage'), ah(async (req, res) => {
  res.json(await checkFinance(await loadProfile(req)));
}));

externalMembersRouter.post('/:memberId/link', ...requirePermission('member:manage'), ah(async (req, res) => {
  const userId = req.body?.userId;
  if (typeof userId !== 'string' || !isValidObjectId(userId)) throw new AppError(400, 'bad_request', '用户 ID 非法');
  const [profile, user, membership] = await Promise.all([
    loadProfile(req), User.findOne({ _id: userId, ...ACTIVE_USER_FILTER }),
    Membership.findOne({ projectId: req.project!._id, userId, ...ACTIVE_MEMBERSHIP_FILTER }),
  ]);
  if (!user || !membership) throw new AppError(400, 'bad_request', '只能关联本活动已加入的账号');
  if (profile.roleName) await assertGrantableRole(req, profile.roleName);
  await assertGrantableRole(req, membership.roleName);
  await assertSameTrialEnvironment(user, req.project!);
  const history = await checkFinance(profile);
  if (!profile.linkedUserId && (history.hasFinanceHistory || history.hasExplicitFinanceRule) && req.body.confirmFinanceMerge !== true) {
    throw new AppError(409, 'finance_merge_confirmation_required', '该档案有财务记录，请二次确认关联');
  }
  const member = await bindPerson({ profile, target: user._id, actor: req.user!._id, kind: 'manual_link' });
  if (!profile.linkedUserId) logActivity({
    projectId: profile.projectId, actorId: req.userId!, type: 'member:external_link',
    message: `${req.user!.name}关联了人员档案「${member.name}」${history.hasFinanceHistory || history.hasExplicitFinanceRule ? `（已复核财务记录，共 ${history.txCount} 笔历史收支）` : ''}`,
    sourceType: 'member', sourceId: member._id,
  });
  res.json({ externalMember: externalMemberJson(member) });
}));
