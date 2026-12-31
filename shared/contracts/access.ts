import type { ProjectMemberRole } from './enums';

/** 项目内拉人 3 选 1 档位（owner 仅项目创建者/管理员自动态） */
export type ProjectAccessLevel =
  | 'owner'
  | 'operator'
  | 'viewer_with_price'
  | 'viewer_no_price';

/** 当前登录用户的全局权限快照（GET /api/auth/me） */
export interface CurrentUserAccessDto {
  userId: string;
  userName: string;
  isAdmin: boolean;
  hasAnyProject: boolean;
  canCreateProject: boolean;
  canMaintainSuppliers: boolean;
  canViewSupplierDocs?: boolean;
}

/** 项目成员行（GET /api/projects/:projectId/members） */
export interface ProjectMemberDto {
  id: string;
  projectId: string;
  userId: string;
  userName: string;
  avatar?: string | null;
  role: ProjectMemberRole;
  canViewPrice: boolean;
  accessLevel: ProjectAccessLevel;
  createdAt: string;
  updatedAt: string;
}

/** 添加或调整项目成员权限（PUT /api/projects/:projectId/members） */
export interface UpsertProjectMemberRequest {
  userId: string;
  userName?: string;
  accessLevel: 'operator' | 'viewer_with_price' | 'viewer_no_price';
}

/** 全局管理员行（GET /api/admin/members） */
export interface AdminMemberDto {
  userId: string;
  userName: string;
  avatar?: string | null;
  email?: string | null;
  isCurrentUser: boolean;
}

/** 添加全局管理员（POST /api/admin/members） */
export interface AddAdminMemberRequest {
  userId: string;
  userName?: string;
}

/** 企业内部成员搜索结果（严禁外部联系人） */
export interface MemberSearchUserDto {
  userId: string;
  name: string;
  avatar?: string | null;
  departmentName?: string | null;
  email?: string | null;
}

/** 权限面板可选项目摘要 */
export interface AccessProjectSummaryDto {
  id: string;
  code: string;
  name: string;
  status: string;
}

/** 单人在单个项目上的授权记录 */
export interface UserProjectGrantDto {
  projectId: string;
  projectCode: string;
  projectName: string;
  accessLevel: ProjectAccessLevel;
}

/** 以人为中心的全局成员权限视图（GET /api/admin/users） */
export interface UserAccessOverviewItemDto {
  userId: string;
  userName: string;
  avatar?: string | null;
  email?: string | null;
  isAdmin: boolean;
  isCurrentUser: boolean;
  projectGrants: UserProjectGrantDto[];
}

export interface UserAccessDirectoryDto {
  projects: AccessProjectSummaryDto[];
  users: UserAccessOverviewItemDto[];
}

/** 按人一次性保存管理员身份及全部勾选项目权限（PUT /api/admin/users/:userId/access） */
export interface SaveUserAccessRequest {
  userName?: string;
  isAdmin: boolean;
  projectGrants: Array<{
    projectId: string;
    accessLevel: 'operator' | 'viewer_with_price' | 'viewer_no_price';
  }>;
}
