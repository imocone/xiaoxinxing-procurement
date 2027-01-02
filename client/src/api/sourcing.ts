import type {Follow,Notice} from '@shared/api.interface';
import { axiosForBackend } from '@client/src/api/procurement-http';
import type {
  ExplicitListChangeRequest,
  RevokeListChangeRequest,
  AcceptListChangeResponse,
  ConfirmScopeChangeRequest,
  CorrespondenceDto,
  CreateRfqAndInviteRequest,
  InvitationWorkspaceResponse,
  OpenNextRoundRequest,
  ProjectSupplierDto,
  RecordCorrespondenceRequest,
  UndoSupplierUpdateRequest,
  RfqEventSupplierDto,
  RfqInvitationDto,
  RfqRoundDto,
  SavePendingScopeDraftRequest,
  ScopeDiffResponse,
  UpdateEventSupplierRequest,
  UpdateInvitationMetaRequest,
  UpdateProjectSupplierRequest,
  WorkbenchSupplierNodeDto,
} from '@shared/api.interface';

export const getWorkbenchTree = async (projectId: string): Promise<WorkbenchSupplierNodeDto[]> => {
  const res = await axiosForBackend<{ items: WorkbenchSupplierNodeDto[] }>({
    url: `/api/sourcing/projects/${projectId}/workbench-tree`,
    method: 'GET',
  });
  return res.data.items;
};

export const acceptListChange = async (
  projectId: string,
  invitationId: string,
  data: ExplicitListChangeRequest,
): Promise<AcceptListChangeResponse> => {
  if (!data.items?.length || data.items.some((it) => !it.expectedRevisionId)) throw Error('请选择设备及修订');
  const res = await axiosForBackend<AcceptListChangeResponse>({
    url: `/api/sourcing/projects/${projectId}/invitations/${invitationId}/accept-list-change`,
    method: 'POST',
    data,
  });
  return res.data;
};

export async function revokeListChange(
  projectId: string,
  invitationId: string,
  data: RevokeListChangeRequest,
): Promise<AcceptListChangeResponse> {
  if (!data.items?.length || data.items.some((it) => !it.expectedRevisionId)) throw Error('请选择已认可的设备及修订');
  return (await axiosForBackend<AcceptListChangeResponse>({
    url: `/api/sourcing/projects/${projectId}/invitations/${invitationId}/revoke-list-change`,
    method: 'POST',
    data,
  })).data;
}

export const getInvitationWorkspace = async (
  projectId: string,
  invitationId: string,
): Promise<InvitationWorkspaceResponse> => {
  const res = await axiosForBackend<InvitationWorkspaceResponse>({
    url: `/api/sourcing/projects/${projectId}/invitations/${invitationId}/workspace`,
    method: 'GET',
  });
  return res.data;
};

export const updateProjectSupplier = async (
  projectId: string,
  supplierId: string,
  data: UpdateProjectSupplierRequest,
): Promise<ProjectSupplierDto> => {
  const res = await axiosForBackend<ProjectSupplierDto>({
    url: `/api/sourcing/projects/${projectId}/project-suppliers/${supplierId}`,
    method: 'PATCH',
    data,
  });
  return res.data;
};

export const updateEventSupplier = async (
  projectId: string,
  eventKey: string,
  supplierId: string,
  data: UpdateEventSupplierRequest,
): Promise<RfqEventSupplierDto> => {
  const res = await axiosForBackend<RfqEventSupplierDto>({
    url: `/api/sourcing/projects/${projectId}/events/${encodeURIComponent(eventKey)}/suppliers/${supplierId}`,
    method: 'PATCH',
    data,
  });
  return res.data;
};

export const listRounds = async (projectId: string): Promise<RfqRoundDto[]> => {
  const res = await axiosForBackend<{ items: RfqRoundDto[] }>({
    url: `/api/sourcing/projects/${projectId}/rounds`,
    method: 'GET',
  });
  return res.data.items;
};

export const listInvitations = async (projectId: string): Promise<RfqInvitationDto[]> => {
  const res = await axiosForBackend<{ items: RfqInvitationDto[] }>({
    url: `/api/sourcing/projects/${projectId}/invitations`,
    method: 'GET',
  });
  return res.data.items;
};

export const createRfqAndInvite = async (
  projectId: string,
  data: CreateRfqAndInviteRequest,
): Promise<{ round: RfqRoundDto; invitations: RfqInvitationDto[] }> => {
  const res = await axiosForBackend<{ round: RfqRoundDto; invitations: RfqInvitationDto[] }>({
    url: `/api/sourcing/projects/${projectId}/invite`,
    method: 'POST',
    data,
  });
  return res.data;
};

export const openNextRound = async (
  projectId: string,
  data: OpenNextRoundRequest,
): Promise<{ round: RfqRoundDto; invitations: RfqInvitationDto[] }> => {
  const res = await axiosForBackend<{ round: RfqRoundDto; invitations: RfqInvitationDto[] }>({
    url: `/api/sourcing/projects/${projectId}/next-round`,
    method: 'POST',
    data,
  });
  return res.data;
};

export const updateInvitationMeta = async (
  projectId: string,
  invitationId: string,
  data: UpdateInvitationMetaRequest,
): Promise<RfqInvitationDto> => {
  const res = await axiosForBackend<RfqInvitationDto>({
    url: `/api/sourcing/projects/${projectId}/invitations/${invitationId}`,
    method: 'PATCH',
    data,
  });
  return res.data;
};

export const listCorrespondence = async (
  projectId: string,
  invitationId: string,
): Promise<CorrespondenceDto[]> => {
  const res = await axiosForBackend<{ items: CorrespondenceDto[] }>({
    url: `/api/sourcing/projects/${projectId}/invitations/${invitationId}/correspondence`,
    method: 'GET',
  });
  return res.data.items;
};

export const saveScopeDraft = async (
  projectId: string,
  invitationId: string,
  data: SavePendingScopeDraftRequest,
): Promise<CorrespondenceDto> => {
  const res = await axiosForBackend<CorrespondenceDto>({
    url: `/api/sourcing/projects/${projectId}/invitations/${invitationId}/scope-draft`,
    method: 'POST',
    data,
  });
  return res.data;
};

export const confirmScopeChange = async (
  projectId: string,
  invitationId: string,
  data: ConfirmScopeChangeRequest,
): Promise<{ correspondenceId: string; eventType: string; scopeItemCount: number; replayed: boolean }> => {
  const res = await axiosForBackend<{
    correspondenceId: string;
    eventType: string;
    scopeItemCount: number;
    replayed: boolean;
  }>({
    url: `/api/sourcing/projects/${projectId}/invitations/${invitationId}/confirm-scope`,
    method: 'POST',
    data,
  });
  return res.data;
};

export const recordCorrespondence = async (
  projectId: string,
  invitationId: string,
  data: RecordCorrespondenceRequest,
): Promise<CorrespondenceDto> => {
  const res = await axiosForBackend<CorrespondenceDto>({
    url: `/api/sourcing/projects/${projectId}/invitations/${invitationId}/correspondence`,
    method: 'POST',
    data,
  });
  return res.data;
};

export function recordSupplierUpdate(projectId: string, invitationId: string, data:
  Pick<RecordCorrespondenceRequest, 'summary' | 'occurredAt' | 'channel' | 'supplementTo'> &
  Required<Pick<RecordCorrespondenceRequest, 'targetProposalId' | 'basedOnScopeId' | 'expectedLockVersion' | 'documentLinks' | 'idempotencyKey'>>) {
  return recordCorrespondence(projectId, invitationId, {
    ...data, direction: 'inbound', deliveryStatus: 'received', requestId: null,
    eventType: data.supplementTo ? 'inbound_files' : 'supplier_update',
  });
}

export async function undoSupplierUpdate(projectId: string, invitationId: string, id: string, data: UndoSupplierUpdateRequest) {
  return (await axiosForBackend<{ correspondenceId: string; affected: number; replayed: boolean }>({
    url: `/api/sourcing/projects/${projectId}/invitations/${invitationId}/correspondence/${id}/undo`,
    method: 'POST', data,
  })).data;
}

export const getScopeSnapshot = async (
  projectId: string,
  correspondenceId: string,
): Promise<ScopeDiffResponse> => {
  const res = await axiosForBackend<ScopeDiffResponse>({
    url: `/api/sourcing/projects/${projectId}/scope/${correspondenceId}`,
    method: 'GET',
  });
  return res.data;
};

export const listSupplierHistory = async (
  supplierId: string,
): Promise<
  Array<{
    invitationId: string;
    projectId: string;
    projectCode?: string;
    projectName?: string;
    roundTitle: string;
    roundNo: number;
    status: string;
    dueDate: string | null;
    updatedAt: string;
  }>
> => {
  const res = await axiosForBackend<{
    items: Array<{
      invitationId: string;
      projectId: string;
      projectCode?: string;
      projectName?: string;
      roundTitle: string;
      roundNo: number;
      status: string;
      dueDate: string | null;
      updatedAt: string;
    }>;
  }>({
    url: `/api/sourcing/suppliers/${supplierId}/history`,
    method: 'GET',
  });
  return res.data.items;
};

export async function follow(id?:string){
 return (await axiosForBackend<Follow[]>({url:id?'/api/sourcing/projects/'+id+'/follow':'/api/sourcing/follow',method:'GET'})).data;
}
export async function notice(id:string,data:Notice){
 return (await axiosForBackend({url:'/api/sourcing/projects/'+id+'/notice',method:'POST',data})).data;
}

export async function getComparisonReviews(projectId: string, versionIds: string[]) {
  const res = await axiosForBackend<import('@shared/review').ComparisonReviews>({
    url: `/api/sourcing/projects/${projectId}/review/comparison`,
    method: 'POST',
    data: { versionIds },
  });
  return res.data;
}

export async function getProjectReviewTasks(projectId: string) {
  const res = await axiosForBackend<import('@shared/review').ReviewTask[]>({
    url: `/api/sourcing/projects/${projectId}/review/tasks`,
    method: 'GET',
  });
  return res.data;
}
