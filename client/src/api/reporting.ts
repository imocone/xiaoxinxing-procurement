import { axiosForBackend } from '@client/src/api/procurement-http';
import {
  formatShanghaiDate,
  type ExportLiveComparisonExcelRequest,
  type ProjectOverviewResponse,
} from '@shared/api.interface';

export const getProjectOverview = async (projectId: string): Promise<ProjectOverviewResponse> => {
  const res = await axiosForBackend<ProjectOverviewResponse>({
    url: `/api/reporting/projects/${projectId}/overview`,
    method: 'GET',
  });
  return res.data;
};

const triggerBlobDownload = (blob: Blob, fileName: string): void => {
  const url: string = URL.createObjectURL(blob);
  const a: HTMLAnchorElement = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
};

export const downloadScenarioExcel = async (
  projectId: string,
  scenarioId: string,
  suggestedName: string,
): Promise<void> => {
  const res = await axiosForBackend<Blob>({
    url: `/api/reporting/projects/${projectId}/scenarios/${scenarioId}/export-excel`,
    method: 'GET',
    responseType: 'blob',
  });
  triggerBlobDownload(res.data, `${suggestedName}.xlsx`);
};

export const downloadLiveComparisonExcel = async (
  projectId: string,
  data: ExportLiveComparisonExcelRequest,
): Promise<void> => {
  const res = await axiosForBackend<Blob>({
    url: `/api/reporting/projects/${projectId}/comparison/export-excel`,
    method: 'POST',
    data,
    responseType: 'blob',
  });
  const baseName: string = (data.title?.trim() || '并排比价表').replace(/[^\w\u4e00-\u9fa5-]+/g, '_');
  triggerBlobDownload(res.data, `${baseName}_${formatShanghaiDate()}.xlsx`);
};
