import type {
  Award,
  AwardChange,
  ItemBudgetEstimateDto,
  UpsertItemBudgetEstimateRequest,
} from '@shared/api.interface';
import { axiosForBackend } from '@client/src/api/procurement-http';
import type {
  ClarificationDto,
  ComparisonEvaluationResponse,
  ComparisonScenarioDto,
  ComparisonScenarioSummaryDto,
  CreateClarificationRequest,
  CreateReviewRecordRequest,
  EvaluateComparisonRequest,
  PackageCompareTargetsResponse,
  ResolveClarificationRequest,
  ReviewRecordDto,
  SaveComparisonScenarioRequest,
  SendClarificationBatchRequest,
} from '@shared/api.interface';

export const listClarifications = async (
  projectId: string,
  invitationId?: string,
): Promise<ClarificationDto[]> => {
  const res = await axiosForBackend<{ items: ClarificationDto[] }>({
    url: `/api/evaluation/projects/${projectId}/clarifications`,
    method: 'GET',
    params: invitationId ? { invitationId } : undefined,
  });
  return res.data.items;
};

export const createClarification = async (
  projectId: string,
  data: CreateClarificationRequest,
): Promise<ClarificationDto> => {
  const res = await axiosForBackend<ClarificationDto>({
    url: `/api/evaluation/projects/${projectId}/clarifications`,
    method: 'POST',
    data,
  });
  return res.data;
};

export const sendClarificationBatch = async (
  projectId: string,
  data: SendClarificationBatchRequest,
): Promise<{ correspondenceId: string | null; clarifications: ClarificationDto[] }> => {
  const res = await axiosForBackend<{
    correspondenceId: string | null;
    clarifications: ClarificationDto[];
  }>({
    url: `/api/evaluation/projects/${projectId}/clarifications/send-batch`,
    method: 'POST',
    data,
  });
  return res.data;
};

export const resolveClarification = async (
  projectId: string,
  clarificationId: string,
  data: ResolveClarificationRequest,
): Promise<{ clarificationId: string; status: string }> => {
  const res = await axiosForBackend<{ clarificationId: string; status: string }>({
    url: `/api/evaluation/projects/${projectId}/clarifications/${clarificationId}`,
    method: 'PATCH',
    data,
  });
  return res.data;
};

export const listReviews = async (projectId: string): Promise<ReviewRecordDto[]> => {
  const res = await axiosForBackend<{ items: ReviewRecordDto[] }>({
    url: `/api/evaluation/projects/${projectId}/reviews`,
    method: 'GET',
  });
  return res.data.items;
};

export const createReview = async (
  projectId: string,
  data: CreateReviewRecordRequest,
): Promise<ReviewRecordDto> => {
  const res = await axiosForBackend<ReviewRecordDto>({
    url: `/api/evaluation/projects/${projectId}/reviews`,
    method: 'POST',
    data,
  });
  return res.data;
};

export const evaluateComparison = async (
  projectId: string,
  data: EvaluateComparisonRequest,
): Promise<ComparisonEvaluationResponse> => {
  const res = await axiosForBackend<ComparisonEvaluationResponse>({
    url: `/api/evaluation/projects/${projectId}/comparison/evaluate`,
    method: 'POST',
    data,
  });
  return res.data;
};

export const getPackageCompareTargets = async (
  projectId: string,
  packageId: string,
): Promise<PackageCompareTargetsResponse> => {
  const res = await axiosForBackend<PackageCompareTargetsResponse>({
    url: `/api/evaluation/projects/${projectId}/packages/${packageId}/compare-targets`,
    method: 'GET',
  });
  return res.data;
};

export const listScenarios = async (
  projectId: string,
): Promise<ComparisonScenarioSummaryDto[]> => {
  const res = await axiosForBackend<{ items: ComparisonScenarioSummaryDto[] }>({
    url: `/api/evaluation/projects/${projectId}/comparison/scenarios`,
    method: 'GET',
  });
  return res.data.items;
};

export const getScenario = async (
  projectId: string,
  scenarioId: string,
): Promise<ComparisonScenarioDto> => {
  const res = await axiosForBackend<ComparisonScenarioDto>({
    url: `/api/evaluation/projects/${projectId}/comparison/scenarios/${scenarioId}`,
    method: 'GET',
  });
  return res.data;
};

export const saveScenario = async (
  projectId: string,
  data: SaveComparisonScenarioRequest,
): Promise<{ scenarioId: string; replayed: boolean; snapshot: ComparisonEvaluationResponse }> => {
  const res = await axiosForBackend<{
    scenarioId: string;
    replayed: boolean;
    snapshot: ComparisonEvaluationResponse;
  }>({
    url: `/api/evaluation/projects/${projectId}/comparison/scenarios`,
    method: 'POST',
    data,
  });
  return res.data;
};

export async function awards(projectId:string){
  return (await axiosForBackend<Award[]>({url:`/api/evaluation/projects/${projectId}/awards`,method:'GET'})).data;
}
export async function decide(projectId:string,changes:AwardChange[],idempotencyKey:string){
  return (await axiosForBackend({url:`/api/evaluation/projects/${projectId}/awards`,method:'POST',data:{changes,idempotencyKey}})).data;
}

export const listBudgetEstimates = async (projectId: string): Promise<ItemBudgetEstimateDto[]> => {
  const res = await axiosForBackend<{ items: ItemBudgetEstimateDto[] }>({
    url: `/api/evaluation/projects/${projectId}/budget-estimates`,
    method: 'GET',
  });
  return res.data.items;
};

export const upsertBudgetEstimate = async (
  projectId: string,
  itemId: string,
  data: UpsertItemBudgetEstimateRequest,
): Promise<ItemBudgetEstimateDto> => {
  const res = await axiosForBackend<ItemBudgetEstimateDto>({
    url: `/api/evaluation/projects/${projectId}/budget-estimates/${itemId}`,
    method: 'PUT',
    data,
  });
  return res.data;
};

export const deleteBudgetEstimate = async (
  projectId: string,
  itemId: string,
): Promise<{ deleted: boolean }> => {
  const res = await axiosForBackend<{ deleted: boolean }>({
    url: `/api/evaluation/projects/${projectId}/budget-estimates/${itemId}`,
    method: 'DELETE',
  });
  return res.data;
};
