import type {
  AddAdminMemberRequest,
  AdminMemberDto,
  CurrentUserAccessDto,
  MemberSearchUserDto,
  ProjectMemberDto,
  SaveUserAccessRequest,
  UpsertProjectMemberRequest,
  UserAccessDirectoryDto,
  UserAccessOverviewItemDto,
} from '@shared/api.interface';
import { axiosForBackend } from './procurement-http';

export const getCurrentUserAccess = async (): Promise<CurrentUserAccessDto> => {
  const { data } = await axiosForBackend.get<CurrentUserAccessDto>('/api/auth/me');
  return data;
};

export const listProjectMembers = async (projectId: string): Promise<ProjectMemberDto[]> => {
  const { data } = await axiosForBackend.get<ProjectMemberDto[]>(
    `/api/projects/${encodeURIComponent(projectId)}/members`,
  );
  return data;
};

export const upsertProjectMember = async (
  projectId: string,
  body: UpsertProjectMemberRequest,
): Promise<ProjectMemberDto> => {
  const { data } = await axiosForBackend.put<ProjectMemberDto>(
    `/api/projects/${encodeURIComponent(projectId)}/members`,
    body,
  );
  return data;
};

export const removeProjectMember = async (
  projectId: string,
  userId: string,
): Promise<{ deleted: true; projectId: string; userId: string }> => {
  const { data } = await axiosForBackend.delete<{
    deleted: true;
    projectId: string;
    userId: string;
  }>(
    `/api/projects/${encodeURIComponent(projectId)}/members/${encodeURIComponent(userId)}`,
  );
  return data;
};

export const listAdminMembers = async (): Promise<AdminMemberDto[]> => {
  const { data } = await axiosForBackend.get<AdminMemberDto[]>('/api/admin/members');
  return data;
};

export const addAdminMember = async (body: AddAdminMemberRequest): Promise<AdminMemberDto> => {
  const { data } = await axiosForBackend.post<AdminMemberDto>('/api/admin/members', body);
  return data;
};

export const removeAdminMember = async (
  userId: string,
): Promise<{ deleted: true; userId: string }> => {
  const { data } = await axiosForBackend.delete<{ deleted: true; userId: string }>(
    `/api/admin/members/${encodeURIComponent(userId)}`,
  );
  return data;
};

export const listUserAccessDirectory = async (): Promise<UserAccessDirectoryDto> => {
  const { data } = await axiosForBackend.get<UserAccessDirectoryDto>('/api/admin/users');
  return data;
};

export const saveUserAccess = async (
  userId: string,
  body: SaveUserAccessRequest,
): Promise<{ removed: boolean; user: UserAccessOverviewItemDto | null }> => {
  const { data } = await axiosForBackend.put<{
    removed: boolean;
    user: UserAccessOverviewItemDto | null;
  }>(`/api/admin/users/${encodeURIComponent(userId)}/access`, body);
  return data;
};

export const searchInternalUsers = async (query: string): Promise<MemberSearchUserDto[]> => {
  const { data } = await axiosForBackend.post<MemberSearchUserDto[]>('/api/admin/users/search', {
    query,
  });
  return data;
};
