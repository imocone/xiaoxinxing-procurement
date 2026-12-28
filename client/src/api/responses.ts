import { axiosForBackend } from '@client/src/api/procurement-http';
import type {
  CreateProposalRequest,
  PublishProposalVersionRequest,
  SaveProposalDraftRequest,
  SupplierProposalDto,
} from '@shared/api.interface';

export const listProposals = async (
  projectId: string,
  invitationId?: string,
): Promise<SupplierProposalDto[]> => {
  const res = await axiosForBackend<{ items: SupplierProposalDto[] }>({
    url: `/api/responses/projects/${projectId}/proposals`,
    method: 'GET',
    params: invitationId ? { invitationId } : undefined,
  });
  return res.data.items;
};

export const createProposal = async (
  projectId: string,
  data: CreateProposalRequest,
): Promise<SupplierProposalDto> => {
  const res = await axiosForBackend<SupplierProposalDto>({
    url: `/api/responses/projects/${projectId}/proposals`,
    method: 'POST',
    data,
  });
  return res.data;
};

export const saveDraft = async (
  projectId: string,
  proposalId: string,
  data: SaveProposalDraftRequest,
): Promise<{ lockVersion: number }> => {
  const res = await axiosForBackend<{ lockVersion: number }>({
    url: `/api/responses/projects/${projectId}/proposals/${proposalId}/draft`,
    method: 'POST',
    data,
  });
  return res.data;
};

export const publishVersion = async (
  projectId: string,
  proposalId: string,
  data: PublishProposalVersionRequest,
): Promise<{
  versionId: string;
  supplierVersionNo: number;
  entryRevision: number;
  lineCount: number;
  replayed: boolean;
}> => {
  const res = await axiosForBackend<{
    versionId: string;
    supplierVersionNo: number;
    entryRevision: number;
    lineCount: number;
    replayed: boolean;
  }>({
    url: `/api/responses/projects/${projectId}/proposals/${proposalId}/publish`,
    method: 'POST',
    data,
  });
  return res.data;
};
