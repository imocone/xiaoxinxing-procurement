export interface LetterTemplate {
  name: string;
  kind: 'inquiry' | 'clarification' | 'other';
  title: string;
  intro: string;
  body?: string;
  closing: string;
  issuer: string;
}
export interface SavedTemplate extends LetterTemplate {
  id: string;
  lockVersion: number;
}
export interface LetterContent extends LetterTemplate {
  supplier: string;
  project: string;
  reference: string;
  date: string;
  items: { title: string; basis: string; fact: string; request: string }[];
}
export interface ClarificationAction {
  action: 'send' | 'reply' | 'end' | 'undo' | 'supplement' | 'verify' | 'delete';
  decision?: 'satisfied'|'revise'|'accepted'|'mistake'|'pending';
  invitationId: string;
  expectedLockVersion: number;
  idempotencyKey: string;
  channel?: 'phone' | 'wechat' | 'letter';
  summary: string;
  requestId?: string;
  versionId?: string;
  documentIds?: string[];
  issues: { id: string; lockVersion: number }[];
  newQuestions?: string[];
  scopeUpdates?: Array<{
    projectItemId: string;
    itemRequirementRevisionId: string;
    inquiryQuantity?: string;
  }>;
}
