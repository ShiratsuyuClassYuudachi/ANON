import { randomUUID } from 'crypto';
import { Types } from 'mongoose';
import { ExternalMember, type BindingKind, type IExternalMember } from '../models/ExternalMember';
import { ExternalMemberBatchReceipt } from '../models/ExternalMemberBatchReceipt';
import { InviteCode } from '../models/InviteCode';
import { InviteQuota } from '../models/InviteQuota';
import { ACTIVE_MEMBERSHIP_FILTER, Membership } from '../models/Membership';
import { Project } from '../models/Project';
import { User } from '../models/User';
import { AppError } from '../utils/errors';
import { mergeFinanceRules } from './financeRules';
import { bindingBusy, canDirectRegister, inviteGone } from './personalInvites';

type Profile = IExternalMember & { _id: Types.ObjectId };

const idleFields = {
  bindingState: 'idle', bindingOpId: null, bindingTargetUserId: null,
  bindingKind: null, bindingStartedAt: null, bindingPendingEmail: null,
} as const;

export async function reserveInviteCode(code: unknown, userId: Types.ObjectId, reservationOpId?: string) {
  if (typeof code !== 'string' || !code) throw new AppError(400, 'invalid_invite', '邀请码无效或已使用');
  const doc = await InviteCode.findOneAndUpdate({ code, usedBy: null },
    { $set: { usedBy: userId, usedAt: new Date(), ...(reservationOpId ? { reservationOpId } : {}) } }, { returnDocument: 'after' });
  if (!doc) throw new AppError(400, 'invalid_invite', '邀请码无效或已使用');
  return doc._id;
}

export async function releaseInviteCode(userId: Types.ObjectId, reservationOpId?: string) {
  await InviteCode.updateOne({ usedBy: userId, ...(reservationOpId ? { reservationOpId } : {}) }, { $unset: { usedBy: 1, usedAt: 1, reservationOpId: 1 } });
}

async function discardPending(projectId: Types.ObjectId, opId: string, target: Types.ObjectId | null, kind: BindingKind | null) {
  await Membership.deleteMany({ projectId, status: 'pending_bind', bindingOpId: opId });
  if (target && kind === 'register') {
    // 账号与邀请码均由同一操作预留，先回收邀请码以便失败后可以重试。
    const user = await User.findById(target).lean();
    if (user && (user.accountStatus !== 'pending_invite' || user.pendingBindingOpId !== opId)) return;
    await releaseInviteCode(target, opId);
    await User.deleteOne({ _id: target, accountStatus: 'pending_invite', pendingBindingOpId: opId });
  }
}

export async function mergeMemberDuty(projectId: Types.ObjectId, userId: Types.ObjectId, profile: Profile) {
  while (true) {
    const member = await Membership.findOne({ projectId, userId, ...ACTIVE_MEMBERSHIP_FILTER }).lean();
    if (!member || (member.dutyMergedFromIds ?? []).some((id) => id.equals(profile._id))) return;
    const duty = [...new Set([...(member.duty ?? '').split('；'), profile.duty].filter(Boolean))].join('；');
    const updated = await Membership.updateOne({
      _id: member._id, ...ACTIVE_MEMBERSHIP_FILTER, duty: member.duty ?? { $in: [null, ''] },
      dutyMergedFromIds: { $ne: profile._id },
    }, { $set: { duty }, $addToSet: { dutyMergedFromIds: profile._id } });
    if (updated.matchedCount === 1) return;
  }
}

async function finalize(profile: Profile, target: Types.ObjectId, opId: string) {
  const committed = await ExternalMember.findOne({
    _id: profile._id, projectId: profile.projectId, bindingState: 'completed', linkedUserId: target, bindingOpId: opId,
  }).lean();
  if (!committed) {
    const done = await ExternalMember.exists({ _id: profile._id, linkedUserId: target, bindingState: 'completed', bindingOpId: null });
    if (!done) throw bindingBusy();
    return;
  }
  await mergeFinanceRules(committed, target, opId);
  await User.updateOne({ _id: target, accountStatus: 'pending_invite', pendingBindingOpId: opId },
    { $set: { accountStatus: 'active', pendingBindingOpId: null, pendingInviteExternalId: null } });
  await Membership.updateOne({ projectId: profile.projectId, userId: target, status: 'pending_bind', bindingOpId: opId },
    { $set: { status: 'active', bindingOpId: null } });
  if (committed.bindingKind === 'register') {
    await InviteCode.updateOne({ usedBy: target, reservationOpId: opId }, { $unset: { reservationOpId: 1 } });
  }
  await mergeMemberDuty(profile.projectId, target, committed);
  await ExternalMember.updateOne({ _id: profile._id, bindingState: 'completed', bindingOpId: opId, linkedUserId: target },
    { $set: { bindingOpId: null, bindingTargetUserId: null, bindingPendingEmail: null, bindingStartedAt: null } });
}

export async function bindPerson(input: {
  profile: Profile;
  target: Types.ObjectId;
  actor: Types.ObjectId;
  kind: BindingKind;
  invite?: { hash: string; expectedProfileVersion?: number };
  registration?: { email: string; name: string; passwordHash: string; inviteCode?: unknown; direct: boolean };
}) {
  const { profile, target, actor, kind, invite, registration } = input;
  const opId = randomUUID();
  const ref = { _id: profile._id, projectId: profile.projectId };
  const lock = { ...ref, bindingState: 'processing', bindingOpId: opId } as const;
  const previous = await ExternalMember.findOneAndUpdate({
    ...ref, linkedUserId: null, archivedAt: null,
    ...(invite ? {
      inviteTokenHash: invite.hash, inviteGeneration: profile.inviteGeneration,
      inviteExpiresAt: { $gt: new Date() },
      ...(invite.expectedProfileVersion !== undefined ? { profileVersion: invite.expectedProfileVersion } : {}),
    } : {}),
    $or: [
      { bindingState: { $in: ['idle', null] } },
      { bindingState: 'processing', bindingStartedAt: { $lt: new Date(Date.now() - 30_000) } },
    ],
  }, {
    $set: {
      bindingState: 'processing', bindingOpId: opId, bindingKind: kind,
      bindingTargetUserId: target, bindingStartedAt: new Date(), bindingPendingEmail: registration?.email ?? null,
    },
  }, { returnDocument: 'before' }).lean();
  if (!previous) {
    const latest = await ExternalMember.findOne(ref).lean();
    if (kind === 'manual_link' && latest?.linkedUserId?.equals(target)) {
      if (latest.bindingOpId) await finalize(latest, target, latest.bindingOpId);
      return latest;
    }
    if (latest?.bindingState === 'processing') throw bindingBusy();
    if (latest && latest.inviteTokenHash === invite?.hash && invite?.expectedProfileVersion !== undefined &&
        latest.profileVersion !== invite.expectedProfileVersion) {
      throw new AppError(409, 'profile_changed', '档案资料已更新，请重新确认');
    }
    if (kind === 'manual_link' && latest?.linkedUserId) {
      throw new AppError(409, 'member_already_linked', '档案已关联其他账号');
    }
    throw inviteGone();
  }

  try {
    if (previous.bindingState === 'processing' && previous.bindingOpId) {
      await discardPending(previous.projectId, previous.bindingOpId, previous.bindingTargetUserId, previous.bindingKind);
    }
    if (registration) {
      const inviteCodeId = registration.direct ? undefined : await reserveInviteCode(registration.inviteCode, target, opId);
      await User.create({
        _id: target, email: registration.email, name: registration.name, passwordHash: registration.passwordHash,
        contacts: previous.contacts, accountStatus: 'pending_invite', pendingInviteExternalId: previous._id,
        pendingBindingOpId: opId, registeredVia: 'personal_invite', invitedByUserId: previous.inviteIssuedBy,
        invitedProjectId: previous.projectId, inviteCodeId,
      });
    }
    const held = await ExternalMember.updateOne(lock, { $set: { bindingTargetUserId: target } });
    if (held.matchedCount !== 1) throw bindingBusy();
    if (invite) {
      const project = await Project.findById(profile.projectId).lean();
      const role = project?.roles.find((r) => r.name === previous.roleName);
      if (!project || !role || role.permissions.some((p) => !previous.inviteRolePermissionsSnapshot.includes(p))) throw inviteGone();
      if (registration?.direct && !await canDirectRegister(previous, project)) {
        throw new AppError(400, 'invalid_invite', '免码签发资格已撤销，请输入系统邀请码');
      }
    }
    const member = await Membership.findOne({ projectId: profile.projectId, userId: target }).lean();
    if (member?.status === 'pending_bind') throw bindingBusy();
    if (!member) {
      if (kind === 'manual_link') throw new AppError(400, 'bad_request', '只能关联本活动已加入的账号');
      await Membership.create({
        projectId: profile.projectId, userId: target, roleName: previous.roleName,
        duty: previous.duty, dutyMergedFromIds: [previous._id], defaultPoolParticipant: false,
        status: 'pending_bind', bindingOpId: opId,
      });
    }
    const now = new Date();
    const generation = previous.inviteGeneration
      ? previous.inviteGeneration : { $in: [0, null] };
    const committed = await ExternalMember.updateOne({
      ...lock, bindingTargetUserId: target, inviteGeneration: generation, linkedUserId: null, archivedAt: null,
    }, {
      $set: { linkedUserId: target, linkedAt: now, linkedBy: actor, bindingState: 'completed', inviteTokenHash: null, inviteConsumedAt: now },
    });
    if (committed.matchedCount !== 1) throw bindingBusy();
  } catch (error) {
    const latest = await ExternalMember.findOne(ref).lean();
    if (latest?.bindingState !== 'completed' || !latest.linkedUserId?.equals(target) ||
        (latest.bindingOpId !== opId && latest.bindingOpId !== null)) {
      // 先原子撤销提交资格，再补偿，避免清扫与提交交错。
      await ExternalMember.updateOne(lock, { $set: idleFields });
      await discardPending(profile.projectId, opId, target, kind);
      throw error;
    }
  }
  await finalize(profile, target, opId);
  return (await ExternalMember.findOne(ref).lean())!;
}

export async function sweepStaleBindings(now = new Date()) {
  const cutoff = new Date(now.getTime() - 60_000);
  for await (const profile of ExternalMember.find({ bindingStartedAt: { $lt: cutoff }, bindingOpId: { $ne: null } }).lean().cursor()) {
    if (!profile.bindingOpId) continue;
    if (profile.bindingState === 'completed' && profile.linkedUserId) {
      await finalize(profile, profile.linkedUserId, profile.bindingOpId);
    } else {
      const claimed = await ExternalMember.findOneAndUpdate({
        _id: profile._id, bindingState: 'processing', bindingOpId: profile.bindingOpId,
        bindingStartedAt: { $lt: cutoff },
      }, { $set: idleFields }, { returnDocument: 'before' }).lean();
      if (claimed?.bindingOpId) await discardPending(claimed.projectId, claimed.bindingOpId, claimed.bindingTargetUserId, claimed.bindingKind);
    }
  }
  for await (const user of User.find({ accountStatus: 'pending_invite', createdAt: { $lt: cutoff } }).lean().cursor()) {
    const profile = await ExternalMember.findById(user.pendingInviteExternalId).lean();
    if (profile?.bindingState === 'completed' && profile.linkedUserId?.equals(user._id) && user.pendingBindingOpId) {
      await finalize(profile, user._id, user.pendingBindingOpId);
    } else if (!profile || profile.bindingOpId !== user.pendingBindingOpId) {
      await releaseInviteCode(user._id, user.pendingBindingOpId ?? undefined);
      await User.deleteOne({ _id: user._id, accountStatus: 'pending_invite', pendingBindingOpId: user.pendingBindingOpId });
    }
  }
  for await (const member of Membership.find({ status: 'pending_bind', createdAt: { $lt: cutoff } }).lean().cursor()) {
    if (!await ExternalMember.exists({ projectId: member.projectId, bindingOpId: member.bindingOpId, bindingTargetUserId: member.userId })) {
      await Membership.deleteOne({ _id: member._id, status: 'pending_bind', bindingOpId: member.bindingOpId });
    }
  }
  for await (const code of InviteCode.find({ reservationOpId: { $ne: null }, usedAt: { $lt: cutoff } }).lean().cursor()) {
    if (code.usedBy && code.reservationOpId &&
      !await ExternalMember.exists({ bindingOpId: code.reservationOpId, bindingTargetUserId: code.usedBy }) &&
      !await User.exists({ _id: code.usedBy })) await releaseInviteCode(code.usedBy, code.reservationOpId);
  }
  await Promise.all([
    ExternalMemberBatchReceipt.deleteMany({ expiresAt: { $lte: now } }),
    InviteQuota.deleteMany({ expiresAt: { $lte: now } }),
  ]);
}

export async function migrateLinkedDuties() {
  for await (const profile of ExternalMember.find({ linkedUserId: { $ne: null }, archivedAt: null }).lean().cursor()) {
    if (profile.linkedUserId) await mergeMemberDuty(profile.projectId, profile.linkedUserId, profile);
  }
}
