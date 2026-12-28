import { axiosForBackend } from '@client/src/api/procurement-http';
import type { DocumentDto, RegisterDocumentRequest } from '@shared/api.interface';

export const listDocuments = async (projectId: string): Promise<DocumentDto[]> => {
  const res = await axiosForBackend<{ items: DocumentDto[] }>({
    url: `/api/documents/project/${projectId}`,
    method: 'GET',
  });
  return res.data.items;
};

export const listSupplierQualifications = async (supplierId: string): Promise<DocumentDto[]> => {
  const res = await axiosForBackend<{ items: DocumentDto[] }>({
    url: `/api/documents/suppliers/${supplierId}/qualifications`,
    method: 'GET',
  });
  return res.data.items;
};

export const registerDocument = async (data: RegisterDocumentRequest): Promise<DocumentDto> => {
  const res = await axiosForBackend<DocumentDto>({
    url: '/api/documents',
    method: 'POST',
    data,
  });
  return res.data;
};

export const deleteDocument = async (
  documentId: string,
): Promise<{ deleted: true; documentId: string }> => {
  const res = await axiosForBackend<{ deleted: true; documentId: string }>({
    url: `/api/documents/${documentId}`,
    method: 'DELETE',
  });
  return res.data;
};
