import { axiosForBackend } from '@client/src/api/procurement-http';
import type {
  CommitImportItemsRequest,
  CommitImportItemsResponse,
  CreatePackagePlanRequest,
  CreatePackageRequest,
  CreateProjectRequest,
  CreateSupplierRequest,
  ImportItemsPreviewResponse,
  ItemRequirementRevisionDto,
  PackageDto,
  PackagePlanDto,
  ProjectDto,
  ProjectItemDto,
  ProjectListVersionDto,
  SaveItemRevisionRequest,
  SheetChange,
  SupplierDto,
  UpdateItemMetadataRequest,
  UpdatePackageItemsRequest,
  UpdateProjectRequest,
  UpdateSupplierRequest,
} from '@shared/api.interface';

export const listProjects = async (): Promise<ProjectDto[]> => {
  const res = await axiosForBackend<{ items: ProjectDto[] }>({
    url: '/api/requirements/projects',
    method: 'GET',
  });
  return res.data.items;
};

export const getProject = async (projectId: string): Promise<ProjectDto> => {
  const res = await axiosForBackend<ProjectDto>({
    url: `/api/requirements/projects/${projectId}`,
    method: 'GET',
  });
  return res.data;
};

export const createProject = async (data: CreateProjectRequest): Promise<ProjectDto> => {
  const res = await axiosForBackend<ProjectDto>({
    url: '/api/requirements/projects',
    method: 'POST',
    data,
  });
  return res.data;
};

export const updateProject = async (
  projectId: string,
  data: UpdateProjectRequest,
): Promise<ProjectDto> => {
  const res = await axiosForBackend<ProjectDto>({
    url: `/api/requirements/projects/${projectId}`,
    method: 'PATCH',
    data,
  });
  return res.data;
};

export const deleteProject = async (projectId: string): Promise<{ deleted: true }> => {
  const res = await axiosForBackend<{ deleted: true }>({
    url: `/api/requirements/projects/${projectId}`,
    method: 'DELETE',
  });
  return res.data;
};

export const listSuppliers = async (): Promise<SupplierDto[]> => {
  const res = await axiosForBackend<{ items: SupplierDto[] }>({
    url: '/api/requirements/suppliers',
    method: 'GET',
  });
  return res.data.items;
};

export const createSupplier = async (data: CreateSupplierRequest): Promise<SupplierDto> => {
  const res = await axiosForBackend<SupplierDto>({
    url: '/api/requirements/suppliers',
    method: 'POST',
    data,
  });
  return res.data;
};

export const updateSupplier = async (
  supplierId: string,
  data: UpdateSupplierRequest,
): Promise<SupplierDto> => {
  const res = await axiosForBackend<SupplierDto>({
    url: `/api/requirements/suppliers/${supplierId}`,
    method: 'PATCH',
    data,
  });
  return res.data;
};

export const deleteSupplier = async (
  supplierId: string,
): Promise<{ mode: 'deleted' | 'archived'; supplierId: string }> => {
  const res = await axiosForBackend<{ mode: 'deleted' | 'archived'; supplierId: string }>({
    url: `/api/requirements/suppliers/${supplierId}`,
    method: 'DELETE',
  });
  return res.data;
};

export const listProjectListVersions = async (
  projectId: string,
): Promise<{ activeListVersionNo: number; items: ProjectListVersionDto[] }> => {
  const res = await axiosForBackend<{ activeListVersionNo: number; items: ProjectListVersionDto[] }>({
    url: `/api/requirements/projects/${projectId}/item-list-versions`,
    method: 'GET',
  });
  return res.data;
};

export const listProjectItems = async (projectId: string): Promise<ProjectItemDto[]> => {
  const res = await axiosForBackend<{ items: ProjectItemDto[] }>({
    url: `/api/requirements/projects/${projectId}/items`,
    method: 'GET',
  });
  return res.data.items;
};

export const listItemRevisions = async (
  projectId: string,
  itemId: string,
): Promise<ItemRequirementRevisionDto[]> => {
  const res = await axiosForBackend<{ items: ItemRequirementRevisionDto[] }>({
    url: `/api/requirements/projects/${projectId}/items/${itemId}/revisions`,
    method: 'GET',
  });
  return res.data.items;
};

export const saveItemRevision = async (
  projectId: string,
  data: SaveItemRevisionRequest,
): Promise<{ itemId: string; revisionId: string; revisionNo: number; replayed: boolean }> => {
  const res = await axiosForBackend<{
    itemId: string;
    revisionId: string;
    revisionNo: number;
    replayed: boolean;
  }>({
    url: `/api/requirements/projects/${projectId}/items/save-revision`,
    method: 'POST',
    data,
  });
  return res.data;
};

export const updateItemMetadata = async (
  projectId: string,
  itemId: string,
  data: UpdateItemMetadataRequest,
): Promise<ProjectItemDto> => {
  const res = await axiosForBackend<ProjectItemDto>({
    url: `/api/requirements/projects/${projectId}/items/${itemId}/metadata`,
    method: 'PATCH',
    data,
  });
  return res.data;
};

export const previewStandardExcel = async (
  projectId: string,
  data: { fileName: string; base64Content: string },
): Promise<ImportItemsPreviewResponse> => {
  const res = await axiosForBackend<ImportItemsPreviewResponse>({
    url: `/api/requirements/projects/${projectId}/items/import-preview`,
    method: 'POST',
    data,
  });
  return res.data;
};

export const commitImportItems = async (
  projectId: string,
  data: CommitImportItemsRequest,
): Promise<CommitImportItemsResponse> => {
  const res = await axiosForBackend<CommitImportItemsResponse>({
    url: `/api/requirements/projects/${projectId}/items/import-commit`,
    method: 'POST',
    data,
  });
  return res.data;
};

export const listPackagePlans = async (projectId: string): Promise<PackagePlanDto[]> => {
  const res = await axiosForBackend<{ items: PackagePlanDto[] }>({
    url: `/api/requirements/projects/${projectId}/package-plans`,
    method: 'GET',
  });
  return res.data.items;
};

export const createPackagePlan = async (
  projectId: string,
  data: CreatePackagePlanRequest,
): Promise<PackagePlanDto> => {
  const res = await axiosForBackend<PackagePlanDto>({
    url: `/api/requirements/projects/${projectId}/package-plans`,
    method: 'POST',
    data,
  });
  return res.data;
};

export const createPackage = async (
  projectId: string,
  data: CreatePackageRequest,
): Promise<PackageDto> => {
  const res = await axiosForBackend<PackageDto>({
    url: `/api/requirements/projects/${projectId}/packages`,
    method: 'POST',
    data,
  });
  return res.data;
};

export const updatePackageItems = async (
  projectId: string,
  packageId: string,
  data: UpdatePackageItemsRequest,
): Promise<PackageDto> => {
  const res = await axiosForBackend<PackageDto>({
    url: `/api/requirements/projects/${projectId}/packages/${packageId}/items`,
    method: 'PATCH',
    data,
  });
  return res.data;
};

export const deletePackage = async (
  projectId: string,
  packageId: string,
): Promise<{ deleted: true }> => {
  const res = await axiosForBackend<{ deleted: true }>({
    url: `/api/requirements/projects/${projectId}/packages/${packageId}`,
    method: 'DELETE',
  });
  return res.data;
};

export async function saveSheet(projectId:string, rows:SheetChange[], idempotencyKey:string) {
  return (await axiosForBackend<{saved:string[];affected:string[]}>({
    url:`/api/requirements/projects/${projectId}/items/sheet`, method:'POST', data:{rows,idempotencyKey}
  })).data;
}
