import type { Request } from 'express';
import { Announcement } from '../models/Announcement';
import { PlatformAccount } from '../models/PlatformAccount';
import { ResourceType } from '../models/ResourceType';
import { Resource } from '../models/Resource';
import { AppError } from '../utils/errors';

export function assertPermissionsSubset(req: Request, permissions: readonly string[]) {
  if (!req.myPermissions?.has('project:manage') && permissions.some((p) => !req.myPermissions?.has(p))) {
    throw new AppError(403, 'role_not_grantable', '不能管理权限超出自身范围的角色');
  }
}

export async function grantableRoles(req: Request) {
  const roles = req.project!.roles;
  if (req.myPermissions?.has('project:manage')) return roles.map((r) => r.name);
  const projectId = req.project!._id;
  const [materialRoles, categoryRoles, accountRoles, announcementRoles] = await Promise.all([
    Resource.distinct('visibility.roleNames', { projectId }),
    ResourceType.distinct('visibility.roleNames', { projectId }),
    PlatformAccount.distinct('visibility.roleNames', { projectId }),
    Announcement.distinct('visibility.roleNames', { projectId }),
  ]);
  const restricted = new Set([...materialRoles, ...categoryRoles, ...accountRoles, ...announcementRoles]);
  return roles.filter((r) => r.permissions.every((p) => req.myPermissions?.has(p)) &&
    (!restricted.has(r.name) || req.membership?.roleName === r.name)).map((r) => r.name);
}

export async function assertGrantableRole(req: Request, roleName: unknown) {
  const role = req.project!.roles.find((r) => r.name === roleName);
  if (!role) throw new AppError(400, 'bad_request', '角色不存在');
  if (!(await grantableRoles(req)).includes(role.name)) {
    throw new AppError(403, 'role_not_grantable', '无法委派或管理该角色');
  }
  return role;
}
