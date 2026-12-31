import { axiosForBackend } from '@client/src/api/procurement-http';
import type {
  LetterContent,
  LetterTemplate,
  SavedTemplate,
  ClarificationAction,
} from '@shared/contracts/letters';
const path = (p: string) => `/api/sourcing/projects/${p}/letters`;
export async function listTemplates(projectId: string): Promise<SavedTemplate[]> {
  return (await axiosForBackend<SavedTemplate[]>({ url: path(projectId), method: 'GET' })).data;
}
export async function saveTemplate(
  projectId: string,
  template: LetterTemplate & { id?: string; lockVersion?: number },
  idempotencyKey: string,
): Promise<SavedTemplate> {
  return (
    await axiosForBackend<SavedTemplate>({
      url: path(projectId),
      method: 'POST',
      data: { template, idempotencyKey },
    })
  ).data;
}
export async function exportLetter(
  projectId: string,
  content: LetterContent,
  format: 'docx' | 'pdf',
): Promise<Blob> {
  return (
    await axiosForBackend<Blob>({
      url: path(projectId) + '/' + format,
      method: 'POST',
      data: content,
      responseType: 'blob',
    })
  ).data;
}
export async function actOnClarification(
  projectId: string,
  data: ClarificationAction,
): Promise<{ id: string }> {
  const { scopeUpdates, ...action } = data;
  return (await axiosForBackend<{ id: string }>({
    url: path(projectId) + '/action', method: 'POST',
    data: action.action === 'send' && scopeUpdates?.length ? { ...action, scopeUpdates } : action,
  }))
    .data;
}
