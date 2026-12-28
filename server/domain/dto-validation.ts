import {
  isCommercialConditionRuleType,
  isCoverageRole,
  isDeviationLevel,
  isFeeBindingMode,
  isPositiveDecimal,
  isQuotePricingRole,
  isQuoteResponseType,
  tryParseMinorBigInt,
  type CommercialConditionRule,
  type ComparisonColumnInput,
  type ComparisonSelectionInput,
  type DocumentPurpose,
  type ExchangeRateEntry,
  type PublishProposalVersionRequest,
} from '@shared/api.interface';
import { validateDocumentPurposesWrite } from './document-purposes';
import {
  validateGroupIdentityPair,
  validateOriginAndLineGroupIdentity,
} from './group-identity';
import { isUuidString as isUuid } from './uuid-validation';

const DECIMAL_STR_RE = /^-?\d+(?:\.\d+)?$/;

export type ValidationResult<T> =
  | { ok: true; value: T; error?: undefined }
  | { ok: false; error: string; value?: undefined };

export const isPlainRecord = (val: unknown): val is Record<string, unknown> =>
  typeof val === 'object' && val !== null && !Array.isArray(val);

export const parseRequiredString = (
  val: unknown,
  errorMessage: string,
): ValidationResult<string> => {
  if (typeof val !== 'string' || !val.trim()) {
    return { ok: false, error: errorMessage };
  }
  return { ok: true, value: val.trim() };
};

export const parseOptionalTrimmedString = (
  val: unknown,
  fieldLabel: string,
): ValidationResult<string | null> => {
  if (val === undefined || val === null) {
    return { ok: true, value: null };
  }
  if (typeof val !== 'string') {
    return { ok: false, error: `${fieldLabel}必须为文本` };
  }
  const trimmed: string = val.trim();
  return { ok: true, value: trimmed || null };
};

export const parseStrictBoolean = (
  val: unknown,
  defaultValue: boolean,
  fieldLabel: string,
): ValidationResult<boolean> => {
  if (val === undefined) {
    return { ok: true, value: defaultValue };
  }
  if (typeof val !== 'boolean') {
    return { ok: false, error: `${fieldLabel}必须为布尔值` };
  }
  return { ok: true, value: val };
};

export const parsePositiveSafeInt = (
  val: unknown,
  fieldLabel: string,
  options?: { required?: boolean },
): ValidationResult<number | undefined> => {
  if (val === undefined) {
    if (options?.required) {
      return { ok: false, error: `${fieldLabel}不能为空且必须为正整数` };
    }
    return { ok: true, value: undefined };
  }
  // 显式传入 null 不得静默视为省略（防止跳过客户端乐观锁 expectedLockVersion 校验）
  if (typeof val !== 'number' || !Number.isSafeInteger(val) || val < 1) {
    return { ok: false, error: `${fieldLabel}必须为正整数` };
  }
  return { ok: true, value: val };
};

export const parseRequiredUuid = (
  val: unknown,
  fieldLabel: string,
): ValidationResult<string> => {
  if (typeof val !== 'string' || !isUuid(val.trim())) {
    return { ok: false, error: `${fieldLabel}必须为有效 UUID` };
  }
  return { ok: true, value: val.trim().toLowerCase() };
};

export const parseOptionalUuid = (
  val: unknown,
  fieldLabel: string,
  options?: { rejectEmptyString?: boolean },
): ValidationResult<string | null> => {
  if (val === undefined || val === null) {
    return { ok: true, value: null };
  }
  if (val === '' && !options?.rejectEmptyString) {
    return { ok: true, value: null };
  }
  if (typeof val !== 'string' || !isUuid(val.trim())) {
    return { ok: false, error: `${fieldLabel}必须为有效 UUID` };
  }
  return { ok: true, value: val.trim().toLowerCase() };
};

export const parseUuidArray = (
  val: unknown,
  fieldLabel: string,
  options?: { required?: boolean; allowUndefined?: boolean },
): ValidationResult<string[]> => {
  if (val === undefined) {
    if (options?.required || options?.allowUndefined === false) {
      return { ok: false, error: `${fieldLabel}不能为空且必须为数组` };
    }
    return { ok: true, value: [] };
  }
  if (!Array.isArray(val)) {
    return { ok: false, error: `${fieldLabel}必须为数组` };
  }
  const seen: Set<string> = new Set();
  const out: string[] = [];
  for (const item of val) {
    if (typeof item !== 'string' || !isUuid(item.trim())) {
      return { ok: false, error: `${fieldLabel}包含无效 UUID` };
    }
    const clean: string = item.trim().toLowerCase();
    if (!seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  if (options?.required && out.length === 0) {
    return { ok: false, error: `${fieldLabel}至少包含一项` };
  }
  return { ok: true, value: out };
};

export const parseStringArrayInput = (
  val: unknown,
  fieldLabel: string,
): ValidationResult<string[] | undefined> => {
  if (val === undefined) {
    return { ok: true, value: undefined };
  }
  if (!Array.isArray(val)) {
    return { ok: false, error: `${fieldLabel}必须为文本数组` };
  }
  const out: string[] = [];
  for (const entry of val) {
    if (typeof entry !== 'string') {
      return { ok: false, error: `${fieldLabel}的元素必须为文本` };
    }
    const trimmed: string = entry.trim();
    if (trimmed) out.push(trimmed);
  }
  return { ok: true, value: out };
};

export const validateDocumentLinksInput = (
  val: unknown,
  fieldLabel: string = 'documentLinks',
  options?: { requirePurposes?: boolean },
): ValidationResult<Array<{ documentId: string; purposes?: DocumentPurpose[] }>> => {
  if (val === undefined) return { ok: true, value: [] };
  if (!Array.isArray(val)) {
    return { ok: false, error: `${fieldLabel}必须为数组` };
  }
  const out: Array<{ documentId: string; purposes?: DocumentPurpose[] }> = [];
  const seenDocIds = new Set<string>();
  for (const entry of val) {
    if (!isPlainRecord(entry)) {
      return { ok: false, error: `${fieldLabel}条目格式不正确` };
    }
    const idRes = parseRequiredUuid(entry.documentId, `${fieldLabel}[].documentId`);
    if (!idRes.ok) return { ok: false, error: idRes.error };
    if (seenDocIds.has(idRes.value)) {
      return { ok: false, error: `${fieldLabel} 中存在重复附件 documentId` };
    }
    seenDocIds.add(idRes.value);
    if (entry.purposes !== undefined) {
      const validPurposes = validateDocumentPurposesWrite(entry.purposes);
      if (!validPurposes) {
        return { ok: false, error: `${fieldLabel}[].purposes 必须为非空合法文件用途数组` };
      }
      out.push({ documentId: idRes.value, purposes: validPurposes });
    } else if (options?.requirePurposes) {
      return { ok: false, error: `${fieldLabel}[].purposes 必须为非空合法文件用途数组` };
    } else {
      out.push({ documentId: idRes.value });
    }
  }
  return { ok: true, value: out };
};

/** 统一校验商务条件数组（草稿与正式发布共用同一结构契约，杜绝 requiredLineIds 非数组导致前后端 TypeError） */
export const validateCommercialConditionsInput = (
  val: unknown,
  fieldLabel: string = 'commercialConditions',
  options?: { allowedLineIds?: ReadonlySet<string> },
): ValidationResult<CommercialConditionRule[]> => {
  if (val === undefined) return { ok: true, value: [] };
  if (!Array.isArray(val)) {
    return { ok: false, error: `${fieldLabel}必须为数组` };
  }
  const out: CommercialConditionRule[] = [];
  for (const entry of val) {
    if (!isPlainRecord(entry)) {
      return { ok: false, error: `${fieldLabel}条目必须为对象` };
    }
    if (typeof entry.ruleType !== 'string' || !isCommercialConditionRuleType(entry.ruleType)) {
      return { ok: false, error: `${fieldLabel}[].ruleType 类型不合法` };
    }
    let targetLineId: string | null | undefined;
    if (entry.targetLineId !== undefined && entry.targetLineId !== null) {
      if (typeof entry.targetLineId !== 'string') {
        return { ok: false, error: `${fieldLabel}[].targetLineId 必须为文本` };
      }
      const trimmed = entry.targetLineId.trim();
      if (trimmed && options?.allowedLineIds && !options.allowedLineIds.has(trimmed) && !isUuid(trimmed)) {
        return { ok: false, error: `${fieldLabel}[].targetLineId 必须引用本版有效行或合法 UUID` };
      }
      targetLineId = trimmed || null;
    } else {
      targetLineId = entry.targetLineId as null | undefined;
    }
    let requiredLineIds: string[] | undefined;
    if (entry.requiredLineIds !== undefined && entry.requiredLineIds !== null) {
      if (
        !Array.isArray(entry.requiredLineIds) ||
        entry.requiredLineIds.some((rid) => typeof rid !== 'string')
      ) {
        return { ok: false, error: `${fieldLabel}[].requiredLineIds 必须为文本数组` };
      }
      const normalizedIds: string[] = [];
      for (const rawId of entry.requiredLineIds) {
        const trimmed = (rawId as string).trim();
        if (!trimmed) continue;
        if (options?.allowedLineIds && !options.allowedLineIds.has(trimmed) && !isUuid(trimmed)) {
          return { ok: false, error: `${fieldLabel}[].requiredLineIds 必须引用本版有效行或合法 UUID` };
        }
        normalizedIds.push(trimmed);
      }
      requiredLineIds = normalizedIds;
    }
    if (entry.note !== undefined && entry.note !== null && typeof entry.note !== 'string') {
      return { ok: false, error: `${fieldLabel}[].note 必须为文本` };
    }
    out.push({
      ruleType: entry.ruleType,
      ...(targetLineId !== undefined ? { targetLineId } : {}),
      ...(requiredLineIds !== undefined ? { requiredLineIds } : {}),
      ...(typeof entry.note === 'string' ? { note: entry.note } : {}),
    });
  }
  return { ok: true, value: out };
};

export const validateSupplierContactsInput = (
  val: unknown,
): ValidationResult<Array<Record<string, unknown>> | undefined> => {
  if (val === undefined) return { ok: true, value: undefined };
  if (!Array.isArray(val)) {
    return { ok: false, error: '联系人列表必须为数组' };
  }
  const allowedTextFields = ['name', 'role', 'phone', 'wechat', 'email', 'notes'];
  const out: Array<Record<string, unknown>> = [];
  for (const entry of val) {
    if (!isPlainRecord(entry)) {
      return { ok: false, error: '联系人条目格式不正确' };
    }
    for (const key of allowedTextFields) {
      if (entry[key] !== undefined && entry[key] !== null && typeof entry[key] !== 'string') {
        return { ok: false, error: `联系人字段 ${key} 必须为文本` };
      }
    }
    out.push(entry);
  }
  return { ok: true, value: out };
};

export const validateExchangeRatesInput = (
  val: unknown,
): ValidationResult<ExchangeRateEntry[]> => {
  if (val === undefined) return { ok: true, value: [] };
  if (!Array.isArray(val)) {
    return { ok: false, error: 'exchangeRates 必须为数组' };
  }
  const out: ExchangeRateEntry[] = [];
  for (const entry of val) {
    if (!isPlainRecord(entry)) {
      return { ok: false, error: '汇率项格式不正确' };
    }
    const fromRes = parseRequiredString(entry.fromCurrency, '汇率源币种不能为空');
    if (!fromRes.ok) return { ok: false, error: fromRes.error };
    const toRes = parseRequiredString(entry.toCurrency, '汇率目标币种不能为空');
    if (!toRes.ok) return { ok: false, error: toRes.error };
    if (typeof entry.rate !== 'string' || !isPositiveDecimal(entry.rate)) {
      return { ok: false, error: `汇率必须为大于 0 的合法正数（${fromRes.value} → ${toRes.value}）` };
    }
    const dateRes = parseOptionalTrimmedString(entry.rateDate, '汇率日期');
    if (!dateRes.ok) return { ok: false, error: dateRes.error };
    const noteRes = parseOptionalTrimmedString(entry.basisNote, '汇率备注');
    if (!noteRes.ok) return { ok: false, error: noteRes.error };
    out.push({
      fromCurrency: fromRes.value.toUpperCase(),
      toCurrency: toRes.value.toUpperCase(),
      rate: entry.rate.trim(),
      rateDate: dateRes.value ?? '',
      ...(noteRes.value !== null ? { basisNote: noteRes.value } : {}),
    });
  }
  return { ok: true, value: out };
};

export const validateComparisonColumnsInput = (
  val: unknown,
): ValidationResult<ComparisonColumnInput[]> => {
  if (val === undefined) return { ok: true, value: [] };
  if (!Array.isArray(val)) {
    return { ok: false, error: 'columns 必须为数组' };
  }
  const out: ComparisonColumnInput[] = [];
  for (const entry of val) {
    if (!isPlainRecord(entry)) {
      return { ok: false, error: '比价列格式不正确' };
    }
    const propRes = parseRequiredUuid(entry.proposalId, 'proposalId');
    if (!propRes.ok) return { ok: false, error: propRes.error };
    const verRes = parseRequiredUuid(entry.proposalVersionId, 'proposalVersionId');
    if (!verRes.ok) return { ok: false, error: verRes.error };
    out.push({
      proposalId: propRes.value,
      proposalVersionId: verRes.value,
    });
  }
  return { ok: true, value: out };
};

export const validateComparisonSelectedLinesInput = (
  val: unknown,
): ValidationResult<ComparisonSelectionInput[]> => {
  if (val === undefined) return { ok: true, value: [] };
  if (!Array.isArray(val)) {
    return { ok: false, error: 'selectedLines 必须为数组' };
  }
  const out: ComparisonSelectionInput[] = [];
  const seenLineIds = new Set<string>();
  for (const entry of val) {
    if (!isPlainRecord(entry)) {
      return { ok: false, error: '组合选中行格式不正确' };
    }
    const lineRes = parseRequiredUuid(entry.quoteLineId, 'quoteLineId');
    if (!lineRes.ok) return { ok: false, error: lineRes.error };
    if (seenLineIds.has(lineRes.value)) {
      return { ok: false, error: 'selectedLines 中存在重复的报价行 quoteLineId' };
    }
    seenLineIds.add(lineRes.value);
    const qtyRes = parseOptionalTrimmedString(entry.selectedQtyNum, 'selectedQtyNum');
    if (!qtyRes.ok) return { ok: false, error: qtyRes.error };
    out.push({
      quoteLineId: lineRes.value,
      ...(entry.selectedQtyNum !== undefined ? { selectedQtyNum: qtyRes.value } : {}),
    });
  }
  return { ok: true, value: out };
};

export const validateClarificationQuestionsInput = (
  val: unknown,
): ValidationResult<
  Array<{
    issueType: string;
    question: string;
    sourceDocumentId: string | null;
    sourcePageRef: string | null;
    targetItemIds: string[];
  }>
> => {
  if (!Array.isArray(val) || val.length === 0) {
    return { ok: false, error: '至少填写一条澄清问题' };
  }
  const out: Array<{
    issueType: string;
    question: string;
    sourceDocumentId: string | null;
    sourcePageRef: string | null;
    targetItemIds: string[];
  }> = [];
  for (const entry of val) {
    if (!isPlainRecord(entry)) {
      return { ok: false, error: '澄清问题条目格式不正确' };
    }
    if (entry.question === undefined || entry.question === null) continue;
    if (typeof entry.question !== 'string') {
      return { ok: false, error: '澄清问题内容必须为文本' };
    }
    const question: string = entry.question.trim();
    if (!question) continue;
    const issueTypeRes = parseOptionalTrimmedString(entry.issueType, '澄清问题类型');
    if (!issueTypeRes.ok) return { ok: false, error: issueTypeRes.error };
    const srcDocRes = parseOptionalUuid(entry.sourceDocumentId, 'sourceDocumentId');
    if (!srcDocRes.ok) return { ok: false, error: srcDocRes.error };
    const pageRes = parseOptionalTrimmedString(entry.sourcePageRef, '原件出处页码');
    if (!pageRes.ok) return { ok: false, error: pageRes.error };
    const itemIdsRes = parseUuidArray(entry.targetItemIds, 'targetItemIds');
    if (!itemIdsRes.ok) return { ok: false, error: itemIdsRes.error };
    out.push({
      issueType: issueTypeRes.value ?? 'technical',
      question,
      sourceDocumentId: srcDocRes.value,
      sourcePageRef: pageRes.value,
      targetItemIds: itemIdsRes.value,
    });
  }
  if (out.length === 0) {
    return { ok: false, error: '澄清问题内容不能为空' };
  }
  return { ok: true, value: out };
};

export const validateSaveProposalDraftInput = (
  dto: unknown,
): ValidationResult<{
  expectedLockVersion: number;
  draftPayload: PublishProposalVersionRequest | null;
}> => {
  if (!isPlainRecord(dto)) {
    return { ok: false, error: '草稿请求体格式不正确' };
  }
  const lockRes = parsePositiveSafeInt(dto.expectedLockVersion, 'expectedLockVersion', {
    required: true,
  });
  if (!lockRes.ok || lockRes.value === undefined) {
    return { ok: false, error: lockRes.error ?? 'expectedLockVersion 必须为正整数' };
  }
  const payload = dto.draftPayload;
  if (payload === null) {
    return { ok: true, value: { expectedLockVersion: lockRes.value, draftPayload: null } };
  }
  if (!isPlainRecord(payload)) {
    return { ok: false, error: 'draftPayload 必须为对象或 null' };
  }
  const optionalTopStrings = [
    'currency',
    'coverTotalMinor',
    'taxRate',
    'quoteDate',
    'validUntil',
    'deliveryTerms',
    'notes',
  ];
  for (const field of optionalTopStrings) {
    if (payload[field] !== undefined && payload[field] !== null && typeof payload[field] !== 'string') {
      return { ok: false, error: `草稿字段 ${field} 必须为文本` };
    }
  }
  if (
    payload.minorUnit !== undefined &&
    payload.minorUnit !== null &&
    (typeof payload.minorUnit !== 'number' ||
      !Number.isSafeInteger(payload.minorUnit) ||
      payload.minorUnit < 0 ||
      payload.minorUnit > 4)
  ) {
    return { ok: false, error: '草稿小数精度 minorUnit 必须在 0 到 4 之间' };
  }
  const optionalLineStrings = [
    'supplierItemName',
    'supplierSpecText',
    'quantityRaw',
    'quantityNum',
    'unit',
    'unitPriceDecimal',
    'supplierLineTotalMinor',
    'sourcePageRef',
    'techNote',
    'deviationNote',
    'conditionNote',
  ];
  if (payload.lines !== undefined) {
    if (!Array.isArray(payload.lines)) {
      return { ok: false, error: '草稿报价明细 lines 必须为数组' };
    }
    for (const ln of payload.lines) {
      if (!isPlainRecord(ln)) {
        return { ok: false, error: '草稿报价明细行格式不正确' };
      }
      for (const field of optionalLineStrings) {
        if (ln[field] !== undefined && ln[field] !== null && typeof ln[field] !== 'string') {
          return { ok: false, error: `草稿报价行字段 ${field} 必须为文本` };
        }
      }
      if (ln.itemLinks !== undefined) {
        if (
          !Array.isArray(ln.itemLinks) ||
          ln.itemLinks.some(
            (lk) =>
              !isPlainRecord(lk) ||
              typeof lk.projectItemId !== 'string' ||
              (lk.offeredQtyRaw !== undefined && lk.offeredQtyRaw !== null && typeof lk.offeredQtyRaw !== 'string') ||
              (lk.offeredQtyNum !== undefined && lk.offeredQtyNum !== null && typeof lk.offeredQtyNum !== 'string') ||
              (lk.offeredUnit !== undefined && lk.offeredUnit !== null && typeof lk.offeredUnit !== 'string'),
          )
        ) {
          return { ok: false, error: '草稿报价行 itemLinks 必须为合法对象数组' };
        }
      }
    }
  }
  if (payload.documentLinks !== undefined) {
    const draftDocsRes = validateDocumentLinksInput(payload.documentLinks, '草稿附件 documentLinks', {
      requirePurposes: true,
    });
    if (!draftDocsRes.ok) {
      return { ok: false, error: draftDocsRes.error };
    }
  }
  if (payload.commercialConditions !== undefined) {
    const condRes = validateCommercialConditionsInput(
      payload.commercialConditions,
      '草稿商务条件 commercialConditions',
    );
    if (!condRes.ok) {
      return { ok: false, error: condRes.error };
    }
  }
  if (payload.commercialTerms !== undefined && payload.commercialTerms !== null) {
    if (!isPlainRecord(payload.commercialTerms)) {
      return { ok: false, error: '草稿商务条款 commercialTerms 必须为对象' };
    }
    for (const termKey of ['freight', 'installation', 'paymentTerms', 'warranty', 'remarks']) {
      const val = payload.commercialTerms[termKey];
      if (val !== undefined && val !== null && typeof val !== 'string') {
        return { ok: false, error: `草稿商务条款 ${termKey} 必须为文本` };
      }
    }
  }

  return {
    ok: true,
    value: {
      expectedLockVersion: lockRes.value,
      draftPayload: payload as unknown as PublishProposalVersionRequest,
    },
  };
};

/** 正式发布报价版本结构前哨校验：在业务核验和落库前统一阻断非对象行、非文本字段、非法标量、显式 null 锁及非法 UUID，杜绝 500 TypeError / SQL 22P02 */
export const validatePublishProposalBodyStructure = (
  dto: unknown,
): ValidationResult<{
  documentLinks: Array<{ documentId: string; purposes?: DocumentPurpose[] }>;
  expectedLockVersion: number | null;
  baseVersionId: string | null;
  basedOnScopeCorrespondenceId: string | null;
  expectedPreviousVersionId?: string | null;
  expectedInvitationLockVersion?: number;
  primaryCorrespondenceId: string | null;
  requestId: string | null;
  clearDraft: boolean;
  commercialConditions: CommercialConditionRule[];
}> => {
  if (!isPlainRecord(dto)) {
    return { ok: false, error: '报价发布请求体格式不正确' };
  }
  if (!Array.isArray(dto.lines)) {
    return { ok: false, error: '报价明细 lines 必须为数组' };
  }
  const docLinksRes = validateDocumentLinksInput(dto.documentLinks, 'documentLinks');
  if (!docLinksRes.ok) return { ok: false, error: docLinksRes.error };

  // 顶层 UUID / 乐观锁 / 布尔 / 整数 / 小数 / 文本字段统一前哨拦截（拒绝空串 UUID、显式 null 乐观锁与非布尔 clearDraft）
  const baseVersionRes = parseOptionalUuid(dto.baseVersionId, 'baseVersionId', { rejectEmptyString: true });
  if (!baseVersionRes.ok) return { ok: false, error: baseVersionRes.error };
  const scopeCorrRes = parseOptionalUuid(
    dto.basedOnScopeCorrespondenceId,
    'basedOnScopeCorrespondenceId',
    { rejectEmptyString: true },
  );
  if (!scopeCorrRes.ok) return { ok: false, error: scopeCorrRes.error };
  const primaryCorrRes = parseOptionalUuid(
    dto.primaryCorrespondenceId,
    'primaryCorrespondenceId',
    { rejectEmptyString: true },
  );
  if (!primaryCorrRes.ok) return { ok: false, error: primaryCorrRes.error };
  const previous = parseOptionalUuid(dto.expectedPreviousVersionId, 'expectedPreviousVersionId', { rejectEmptyString: true });
  if (!previous.ok) return { ok: false, error: previous.error };
  const invitationLock = parsePositiveSafeInt(dto.expectedInvitationLockVersion, 'expectedInvitationLockVersion');
  if (!invitationLock.ok) return { ok: false, error: invitationLock.error };
  const requestIdRes = parseOptionalUuid(dto.requestId, 'requestId', { rejectEmptyString: true });
  if (!requestIdRes.ok) return { ok: false, error: requestIdRes.error };

  const lockRes = parsePositiveSafeInt(dto.expectedLockVersion, 'expectedLockVersion');
  if (!lockRes.ok) return { ok: false, error: lockRes.error };
  const clearDraftRes = parseStrictBoolean(dto.clearDraft, true, 'clearDraft');
  if (!clearDraftRes.ok) return { ok: false, error: clearDraftRes.error };

  if (dto.targetSupplierVersionNo !== undefined && dto.targetSupplierVersionNo !== null) {
    const verNoRes = parsePositiveSafeInt(dto.targetSupplierVersionNo, 'targetSupplierVersionNo');
    if (!verNoRes.ok) return { ok: false, error: verNoRes.error };
  }
  if (
    dto.minorUnit !== undefined &&
    dto.minorUnit !== null &&
    (typeof dto.minorUnit !== 'number' ||
      !Number.isSafeInteger(dto.minorUnit) ||
      dto.minorUnit < 0 ||
      dto.minorUnit > 4)
  ) {
    return { ok: false, error: 'minorUnit 必须为 0 到 4 的整数' };
  }
  if (dto.taxRate !== undefined && dto.taxRate !== null) {
    if (typeof dto.taxRate !== 'string') {
      return { ok: false, error: 'taxRate 必须为文本格式数值' };
    }
    const trimmedTax = dto.taxRate.trim();
    if (trimmedTax && !DECIMAL_STR_RE.test(trimmedTax)) {
      return { ok: false, error: 'taxRate 数值格式不正确' };
    }
  }
  if (dto.coverTotalMinor !== undefined && dto.coverTotalMinor !== null) {
    if (typeof dto.coverTotalMinor !== 'string') {
      return { ok: false, error: 'coverTotalMinor 必须为文本格式整数' };
    }
    const trimmedCover = dto.coverTotalMinor.trim();
    if (trimmedCover && tryParseMinorBigInt(trimmedCover) === null) {
      return { ok: false, error: 'coverTotalMinor 金额格式不正确' };
    }
  }
  const optionalTopStrings = [
    'publishMode',
    'triggerType',
    'recordChangeReason',
    'recordChangeNote',
    'supplierDocNo',
    'quoteDate',
    'validUntil',
    'deliveryTerms',
    'currency',
    'taxMode',
    'notes',
    'reviewDecision',
    'idempotencyKey',
  ];
  for (const key of optionalTopStrings) {
    if (dto[key] !== undefined && dto[key] !== null && typeof dto[key] !== 'string') {
      return { ok: false, error: `报价字段 ${key} 必须为文本` };
    }
  }
  if (dto.commercialTerms !== undefined && dto.commercialTerms !== null) {
    if (!isPlainRecord(dto.commercialTerms)) {
      return { ok: false, error: 'commercialTerms 必须为对象' };
    }
    for (const termKey of ['freight', 'installation', 'paymentTerms', 'warranty', 'remarks']) {
      const val = dto.commercialTerms[termKey];
      if (val !== undefined && val !== null && typeof val !== 'string') {
        return { ok: false, error: `商务条款 ${termKey} 必须为文本` };
      }
    }
  }
  const clarIdsRes = parseUuidArray(dto.answeredClarificationIds, 'answeredClarificationIds');
  if (!clarIdsRes.ok) return { ok: false, error: clarIdsRes.error };

  // 先收集本批明细全部合法的行 ID（兼容前端占位行号与真实 UUID），并严格对齐 0003_v2_98_foundation.sql 的 Pass 1 / Pass 2 入库顺序：
  // - pass1SupplyHostIds：可承接必配费用与已含子项的有效供货承价主机（offered 且为 single_item / bundle_total / free_of_charge，严禁指向费用行、说明行或已含子项）
  const payloadLineIds = new Set<string>();
  const pass1SupplyHostIds = new Set<string>();
  const MANDATORY_FEE_HOST_ROLES = new Set(['single_item', 'bundle_total', 'free_of_charge']);
  for (const ln of dto.lines) {
    if (!isPlainRecord(ln)) {
      return { ok: false, error: '报价明细行必须为对象' };
    }
    if (ln.id !== undefined && ln.id !== null) {
      if (typeof ln.id !== 'string') {
        return { ok: false, error: '报价明细行 id 必须为文本' };
      }
      const trimmedId = ln.id.trim();
      if (ln.id.length > 0 && !trimmedId) {
        return { ok: false, error: '报价明细行 id 不可为空白字符串' };
      }
      if (trimmedId) {
        if (payloadLineIds.has(trimmedId)) {
          return { ok: false, error: `报价明细行 id 存在重复：${trimmedId}` };
        }
        payloadLineIds.add(trimmedId);
        const role = typeof ln.pricingRole === 'string' ? ln.pricingRole.trim() : '';
        const resp = typeof ln.responseType === 'string' ? ln.responseType.trim() : '';
        if (resp === 'offered' && MANDATORY_FEE_HOST_ROLES.has(role)) {
          pass1SupplyHostIds.add(trimmedId);
        }
      }
    }
  }
  let normalizedCommercialConditions: CommercialConditionRule[] = [];
  if (dto.commercialConditions !== undefined) {
    const condRes = validateCommercialConditionsInput(
      dto.commercialConditions,
      'commercialConditions',
      { allowedLineIds: payloadLineIds },
    );
    if (!condRes.ok) return { ok: false, error: condRes.error };
    normalizedCommercialConditions = condRes.value;
  }

  const optionalLineStrings = [
    'supplierSpecText',
    'quantityRaw',
    'quantityNum',
    'unit',
    'confirmedUnit',
    'unitPriceDecimal',
    'supplierLineTotalMinor',
    'sourcePageRef',
    'techNote',
    'deviationNote',
    'conditionNote',
    'accessoryParentCode',
    'partKind',
    'costMode',
    'bundleBreakable',
    'deviationLevel',
    'feeBindingMode',
  ];
  for (const ln of dto.lines) {
    if (!isPlainRecord(ln)) {
      return { ok: false, error: '报价明细行必须为对象' };
    }
    if (typeof ln.lineNo !== 'number' || !Number.isSafeInteger(ln.lineNo) || ln.lineNo <= 0) {
      return { ok: false, error: '报价明细行 lineNo 必须为正整数' };
    }
    if (typeof ln.responseType !== 'string' || !isQuoteResponseType(ln.responseType.trim())) {
      return { ok: false, error: '报价明细行 responseType 不合法' };
    }
    if (typeof ln.pricingRole !== 'string' || !isQuotePricingRole(ln.pricingRole.trim())) {
      return { ok: false, error: '报价明细行 pricingRole 不合法' };
    }
    if (ln.feeBindingMode !== undefined && ln.feeBindingMode !== null) {
      if (typeof ln.feeBindingMode !== 'string' || !isFeeBindingMode(ln.feeBindingMode.trim())) {
        return { ok: false, error: '报价明细行 feeBindingMode 不合法' };
      }
    }
    if (ln.deviationLevel !== undefined && ln.deviationLevel !== null) {
      if (typeof ln.deviationLevel !== 'string' || !isDeviationLevel(ln.deviationLevel.trim())) {
        return { ok: false, error: '报价明细行 deviationLevel 不合法' };
      }
    }
    if (typeof ln.supplierItemName !== 'string') {
      return { ok: false, error: '报价明细行名称 supplierItemName 必须为文本' };
    }
    if (ln.parentLineNo !== undefined && ln.parentLineNo !== null) {
      if (typeof ln.parentLineNo !== 'number' || !Number.isSafeInteger(ln.parentLineNo) || ln.parentLineNo <= 0) {
        return { ok: false, error: '报价明细行 parentLineNo 必须为正整数' };
      }
    }
    const lineGroupCheck = validateGroupIdentityPair({
      label: '报价明细行',
      groupCodes: ln.groupCodes,
      groupItemIds: ln.groupItemIds,
      partKind: ln.partKind,
      itemLinksLength: Array.isArray(ln.itemLinks) ? ln.itemLinks.length : 0,
    });
    if (!lineGroupCheck.ok) {
      return { ok: false, error: lineGroupCheck.error };
    }
    const srcDocRes = parseOptionalUuid(ln.sourceDocumentId, 'lines[].sourceDocumentId', {
      rejectEmptyString: true,
    });
    if (!srcDocRes.ok) return { ok: false, error: srcDocRes.error };

    const ownLineId = typeof ln.id === 'string' ? ln.id.trim() : '';
    const linePricingRole = ln.pricingRole.trim();

    if (ln.requiredWithQuoteLineId !== undefined && ln.requiredWithQuoteLineId !== null) {
      if (typeof ln.requiredWithQuoteLineId !== 'string') {
        return { ok: false, error: '报价明细行 requiredWithQuoteLineId 必须为文本' };
      }
      const trimmedRef = ln.requiredWithQuoteLineId.trim();
      if (ln.requiredWithQuoteLineId.length > 0 && !trimmedRef) {
        return { ok: false, error: '报价明细行 requiredWithQuoteLineId 不可为空白字符串' };
      }
      if (trimmedRef) {
        if (linePricingRole === 'included_in_line') {
          return {
            ok: false,
            error: '报价明细行 requiredWithQuoteLineId 不可用于已含子项（included_in_line）',
          };
        }
        // 严格对齐 0003_v2_98_foundation.sql:480（Pass 1B 通过自身 id 在 v_id_map 中定位新生成的行 ID）：
        // 若发起绑定的费用行自身缺少非空 id，0003 会静默跳过 UPDATE 导致绑定丢失！
        if (!ownLineId) {
          return {
            ok: false,
            error: '设置 requiredWithQuoteLineId 的报价明细行必须提供非空自身 id，否则绑定关系无法入库',
          };
        }
        // 严格对齐 0003 Pass 1B + 0026 + 比价关系图：
        // 必配/配套费用必须绑定至本版有效的供货承价主机（single_item / bundle_total / free_of_charge），
        // 严禁指向另一笔费用（费用链）、已含子项、说明行、不供行、自身或不存在的行！
        if (trimmedRef === ownLineId || !pass1SupplyHostIds.has(trimmedRef)) {
          return {
            ok: false,
            error:
              '报价明细行 requiredWithQuoteLineId 必须引用本版有效供货承价主机行（single_item/bundle_total/free_of_charge），不可指向费用行、已含子项、自身或不存在的行',
          };
        }
      }
    }

    if (ln.includedInQuoteLineId !== undefined && ln.includedInQuoteLineId !== null) {
      if (typeof ln.includedInQuoteLineId !== 'string') {
        return { ok: false, error: '报价明细行 includedInQuoteLineId 必须为文本' };
      }
      const trimmedRef = ln.includedInQuoteLineId.trim();
      if (ln.includedInQuoteLineId.length > 0 && !trimmedRef) {
        return { ok: false, error: '报价明细行 includedInQuoteLineId 不可为空白字符串' };
      }
      if (trimmedRef && (trimmedRef === ownLineId || !pass1SupplyHostIds.has(trimmedRef))) {
        return {
          ok: false,
          error: '报价明细行 includedInQuoteLineId 必须引用本版有效供货承价主机行（single_item/bundle_total/free_of_charge）',
        };
      }
    }
    if (linePricingRole === 'included_in_line') {
      const parentRef =
        typeof ln.includedInQuoteLineId === 'string' ? ln.includedInQuoteLineId.trim() : '';
      if (!parentRef || parentRef === ownLineId || !pass1SupplyHostIds.has(parentRef)) {
        return {
          ok: false,
          error: '已含子项（included_in_line）必须指定本版有效供货承价主机行 includedInQuoteLineId',
        };
      }
    }

    for (const field of optionalLineStrings) {
      if (ln[field] !== undefined && ln[field] !== null && typeof ln[field] !== 'string') {
        return { ok: false, error: `报价明细行字段 ${field} 必须为文本` };
      }
    }
    if (typeof ln.quantityNum === 'string') {
      const trimmedQty = ln.quantityNum.trim();
      if (trimmedQty && !DECIMAL_STR_RE.test(trimmedQty)) {
        return { ok: false, error: '报价明细行数量 quantityNum 数值格式不正确' };
      }
    }
    if (typeof ln.unitPriceDecimal === 'string') {
      const trimmedPrice = ln.unitPriceDecimal.trim();
      if (trimmedPrice && !DECIMAL_STR_RE.test(trimmedPrice)) {
        return { ok: false, error: '报价明细行单价 unitPriceDecimal 数值格式不正确' };
      }
    }
    if (typeof ln.supplierLineTotalMinor === 'string') {
      const trimmedTotal = ln.supplierLineTotalMinor.trim();
      if (trimmedTotal && tryParseMinorBigInt(trimmedTotal) === null) {
        return { ok: false, error: '报价明细行合价 supplierLineTotalMinor 金额格式不正确' };
      }
    }
    if (ln.itemLinks !== undefined) {
      if (!Array.isArray(ln.itemLinks)) {
        return { ok: false, error: '报价明细行 itemLinks 必须为数组' };
      }
      const supplyItemIds = new Set<string>();
      for (const lk of ln.itemLinks) {
        if (!isPlainRecord(lk)) {
          return { ok: false, error: '报价明细行 itemLinks 元素必须为对象' };
        }
        const itemIdRes = parseRequiredUuid(lk.projectItemId, 'itemLinks[].projectItemId');
        if (!itemIdRes.ok) return { ok: false, error: itemIdRes.error };
        if (lk.coverageRole !== undefined && lk.coverageRole !== null) {
          if (typeof lk.coverageRole !== 'string' || !isCoverageRole(lk.coverageRole.trim())) {
            return { ok: false, error: '报价行覆盖字段 coverageRole 不合法' };
          }
        }
        const covRole = typeof lk.coverageRole === 'string' ? lk.coverageRole.trim() : '';
        if (!covRole || covRole === 'supply_primary' || covRole === 'supply_included') {
          supplyItemIds.add(itemIdRes.value);
        }
        for (const f of ['offeredQtyRaw', 'offeredQtyNum', 'offeredUnit']) {
          if (lk[f] !== undefined && lk[f] !== null && typeof lk[f] !== 'string') {
            return { ok: false, error: `报价行覆盖字段 ${f} 必须为文本` };
          }
        }
        if (typeof lk.offeredQtyNum === 'string') {
          const trimmedOfferedQty = lk.offeredQtyNum.trim();
          if (trimmedOfferedQty && !DECIMAL_STR_RE.test(trimmedOfferedQty)) {
            return { ok: false, error: '报价行覆盖数量 offeredQtyNum 数值格式不正确' };
          }
        }
      }
      // 严格对齐 0026_review_unit.sql:296-298：single_item 关联多台供货设备会导致正式锁定按设备重复入账，必须改为 bundle_total 或拆行
      if (linePricingRole === 'single_item' && supplyItemIds.size > 1) {
        return {
          ok: false,
          error: '单设备报价行（single_item）不可同时供货关联多台设备，请改为整套报价（bundle_total）或拆分为独立明细行',
        };
      }
    }

    // 防止标记为 mandatory 的独立费用完全失去归属（无显式主机、无父行、无设备关联、无合报编号），导致组合与锁定静默漏算
    const lineFeeMode = typeof ln.feeBindingMode === 'string' ? ln.feeBindingMode.trim() : '';
    const lineRespType = typeof ln.responseType === 'string' ? ln.responseType.trim() : '';
    const reqHostTrimmed =
      typeof ln.requiredWithQuoteLineId === 'string' ? ln.requiredWithQuoteLineId.trim() : '';
    const hasItemLinks = Array.isArray(ln.itemLinks) && ln.itemLinks.length > 0;
    const hasGroupCodes = Array.isArray(ln.groupCodes) && ln.groupCodes.length > 0;
    if (
      lineRespType === 'offered' &&
      linePricingRole === 'separate_fee' &&
      lineFeeMode === 'mandatory' &&
      !reqHostTrimmed &&
      (ln.parentLineNo === undefined || ln.parentLineNo === null) &&
      !hasItemLinks &&
      !hasGroupCodes
    ) {
      return {
        ok: false,
        error: '必配费用（mandatory）必须指定归属主机 requiredWithQuoteLineId、上级行 parentLineNo 或关联设备 itemLinks，不可无归属悬空',
      };
    }
  }
  // 校验 receipt.origins[] 与对应 lines[] 的合报身份（groupCodes/groupItemIds）成对且逐项一致
  if (isPlainRecord(dto.receipt) && Array.isArray(dto.receipt.origins)) {
    const lineByNo = new Map<number, Record<string, unknown>>();
    for (const rawLine of dto.lines) {
      if (isPlainRecord(rawLine) && typeof rawLine.lineNo === 'number') {
        lineByNo.set(rawLine.lineNo, rawLine);
      }
    }
    for (const rawOrigin of dto.receipt.origins) {
      if (!isPlainRecord(rawOrigin)) continue;
      const lineNo = typeof rawOrigin.lineNo === 'number' ? rawOrigin.lineNo : undefined;
      const lineRec = lineNo !== undefined ? lineByNo.get(lineNo) : undefined;
      const pairRes = validateOriginAndLineGroupIdentity({
        label: lineNo !== undefined ? `第 ${lineNo} 行` : '',
        originKind: typeof rawOrigin.kind === 'string' ? rawOrigin.kind : '',
        originPartKind: rawOrigin.partKind,
        originGroupCodes: rawOrigin.groupCodes,
        originGroupItemIds: rawOrigin.groupItemIds,
        linePartKind: lineRec?.partKind,
        lineItemLinksLength: Array.isArray(lineRec?.itemLinks) ? lineRec.itemLinks.length : 0,
        lineGroupCodes: lineRec?.groupCodes,
        lineGroupItemIds: lineRec?.groupItemIds,
      });
      if (!pairRes.ok) {
        return { ok: false, error: pairRes.error };
      }
    }
  }
  return {
    ok: true,
    value: {
      documentLinks: docLinksRes.value,
      expectedLockVersion: lockRes.value ?? null,
      baseVersionId: baseVersionRes.value,
      basedOnScopeCorrespondenceId: scopeCorrRes.value,
      primaryCorrespondenceId: primaryCorrRes.value,
      requestId: requestIdRes.value,
      ...(dto.expectedPreviousVersionId !== undefined ? { expectedPreviousVersionId: previous.value } : {}),
      ...(invitationLock.value !== undefined ? { expectedInvitationLockVersion: invitationLock.value } : {}),
      clearDraft: clearDraftRes.value,
      commercialConditions: normalizedCommercialConditions,
    },
  };
};

export function validateUpdateIdentity(dto: unknown): ValidationResult<{
  targetProposalId: string | null;
  basedOnScopeId: string | null;
  expectedLockVersion?: number;
}> {
  if (!isPlainRecord(dto)) return { ok: false, error: '往来记录格式不正确' };
  const root = dto.eventType === 'supplier_update';
  const supplement = dto.eventType === 'inbound_files' && dto.supplementTo != null && dto.requestId == null;
  const update = root || supplement;
  const lock = parsePositiveSafeInt(dto.expectedLockVersion, 'expectedLockVersion', { required: update });
  if (!lock.ok) return { ok: false, error: lock.error };
  const target = parseOptionalUuid(dto.targetProposalId, 'targetProposalId', { rejectEmptyString: true });
  if (!target.ok) return { ok: false, error: target.error };
  const basis = parseOptionalUuid(dto.basedOnScopeId, 'basedOnScopeId', { rejectEmptyString: true });
  if (!basis.ok) return { ok: false, error: basis.error };
  if (!update && (target.value || basis.value)) return { ok: false, error: '仅主动更新可指定目标方案和范围' };
  if (root && (!target.value || !basis.value || dto.supplementTo != null)) {
    return { ok: false, error: '主动更新须指定目标方案和范围，不能挂为补件' };
  }
  if (update) {
    if (dto.direction !== 'inbound' || (dto.deliveryStatus !== undefined && dto.deliveryStatus !== 'received') ||
        dto.requestId != null || (dto.answeredClarificationIds !== undefined &&
        (!Array.isArray(dto.answeredClarificationIds) || dto.answeredClarificationIds.length))) {
      return { ok: false, error: '主动更新仅限厂家来件，不关联我方要求或核销澄清' };
    }
    if (!parseRequiredString(dto.summary, '摘要').ok || !parseRequiredString(dto.idempotencyKey, '幂等键').ok ||
        !Array.isArray(dto.documentLinks) || !dto.documentLinks.length) {
      return { ok: false, error: '主动更新须有摘要、幂等键和原件' };
    }
  }
  return { ok: true, value: { targetProposalId: target.value, basedOnScopeId: basis.value, expectedLockVersion: lock.value } };
}

export interface ValidatedAwardDecidePayload {
  idempotencyKey: string;
  changes: Record<string, unknown>[];
  lockLineIds: string[];
  lockVersionIds: string[];
}

const AWARD_ACTIONS = new Set(['lock', 'replace', 'release', 'commit']);

/**
 * 严格校验并规范化 Awards 锁定/替换/撤回/登记请求：
 * - 拒绝非标准 UUID（含无连字符、带花括号等 PostgreSQL 可隐式接受但绕过预查的格式），确保服务端防线与正式 SQL 消费完全一致的规范化数据
 */
export const validateAwardDecideInput = (
  dto: unknown,
): ValidationResult<ValidatedAwardDecidePayload> => {
  if (!isPlainRecord(dto)) {
    return { ok: false, error: '请求体必须为对象' };
  }
  const idemRes = parseRequiredString(dto.idempotencyKey, 'idempotencyKey');
  if (!idemRes.ok) return { ok: false, error: idemRes.error };
  if (!Array.isArray(dto.changes) || dto.changes.length === 0) {
    return { ok: false, error: 'changes 必须为非空数组' };
  }
  const normalizedChanges: Record<string, unknown>[] = [];
  const lockLineIdSet = new Set<string>();
  const lockVersionIdSet = new Set<string>();

  for (const rawChange of dto.changes) {
    if (!isPlainRecord(rawChange)) {
      return { ok: false, error: 'changes 元素必须为对象' };
    }
    const action = typeof rawChange.action === 'string' ? rawChange.action.trim() : '';
    if (!AWARD_ACTIONS.has(action)) {
      return { ok: false, error: 'changes[].action 不合法' };
    }
    const nextChange: Record<string, unknown> = { ...rawChange, action };

    if (action === 'lock' || action === 'replace') {
      const verRes = parseRequiredUuid(rawChange.versionId, 'changes[].versionId');
      if (!verRes.ok) return { ok: false, error: verRes.error };
      nextChange.versionId = verRes.value;
      lockVersionIdSet.add(verRes.value);

      if (action === 'replace') {
        const prevRes = parseRequiredUuid(rawChange.previousId, 'changes[].previousId');
        if (!prevRes.ok) return { ok: false, error: prevRes.error };
        nextChange.previousId = prevRes.value;
      } else if (rawChange.previousId !== undefined && rawChange.previousId !== null) {
        const prevRes = parseOptionalUuid(rawChange.previousId, 'changes[].previousId', {
          rejectEmptyString: true,
        });
        if (!prevRes.ok) return { ok: false, error: prevRes.error };
        nextChange.previousId = prevRes.value;
      }

      if (!Array.isArray(rawChange.entries) || rawChange.entries.length === 0) {
        return { ok: false, error: '锁定或替换操作必须提供非空 entries 明细' };
      }
      const normalizedEntries: Record<string, unknown>[] = [];
      for (const rawEntry of rawChange.entries) {
        if (!isPlainRecord(rawEntry)) {
          return { ok: false, error: 'entries 元素必须为对象' };
        }
        const itemRes = parseRequiredUuid(rawEntry.itemId, 'entries[].itemId');
        if (!itemRes.ok) return { ok: false, error: itemRes.error };
        const lineRes = parseRequiredUuid(rawEntry.lineId, 'entries[].lineId');
        if (!lineRes.ok) return { ok: false, error: lineRes.error };
        const revRes = parseRequiredUuid(rawEntry.revisionId, 'entries[].revisionId');
        if (!revRes.ok) return { ok: false, error: revRes.error };
        if (typeof rawEntry.qty !== 'string' || !rawEntry.qty.trim()) {
          return { ok: false, error: 'entries[].qty 必须为非空文本' };
        }
        lockLineIdSet.add(lineRes.value);
        normalizedEntries.push({
          ...rawEntry,
          itemId: itemRes.value,
          lineId: lineRes.value,
          revisionId: revRes.value,
          qty: rawEntry.qty.trim(),
        });
      }
      nextChange.entries = normalizedEntries;
    } else {
      const prevRes = parseRequiredUuid(rawChange.previousId, 'changes[].previousId');
      if (!prevRes.ok) return { ok: false, error: prevRes.error };
      nextChange.previousId = prevRes.value;
    }

    normalizedChanges.push(nextChange);
  }

  return {
    ok: true,
    value: {
      idempotencyKey: idemRes.value,
      changes: normalizedChanges,
      lockLineIds: Array.from(lockLineIdSet),
      lockVersionIds: Array.from(lockVersionIdSet),
    },
  };
};

/** 提取 Awards 锁定/替换请求中所有合法 UUID 格式的 quote_line_id，供服务端入库前做双倍入账防线核查 */
export const extractAwardLockLineIds = (changes: unknown): string[] => {
  if (!Array.isArray(changes)) return [];
  const ids = new Set<string>();
  for (const ch of changes) {
    if (!isPlainRecord(ch)) continue;
    if (ch.action !== 'lock' && ch.action !== 'replace') continue;
    if (!Array.isArray(ch.entries)) continue;
    for (const entry of ch.entries) {
      if (!isPlainRecord(entry) || typeof entry.lineId !== 'string') continue;
      const trimmed = entry.lineId.trim().toLowerCase();
      if (isUuid(trimmed)) ids.add(trimmed);
    }
  }
  return Array.from(ids);
};

/**
 * 历史商务条件读侧安全规整器（fail-closed）：
 * 将畸形顶层非数组、null 元素、非字符串 targetLineId、含脏元素的 requiredLineIds 或未知 ruleType
 * 统一转为显式阻断的 `{ ruleType: 'unclear', note: ... }`，既杜绝前后端 TypeError，又绝不静默放行。
 */
export const readCommercialConditionsSafely = (raw: unknown): CommercialConditionRule[] => {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    return [{ ruleType: 'unclear', note: '历史商务条件格式异常，请核实' }];
  }
  const out: CommercialConditionRule[] = [];
  for (const entry of raw) {
    if (!isPlainRecord(entry)) {
      out.push({ ruleType: 'unclear', note: '历史商务条件记录异常，请核实' });
      continue;
    }
    if (typeof entry.ruleType !== 'string' || !isCommercialConditionRuleType(entry.ruleType)) {
      out.push({ ruleType: 'unclear', note: '历史商务条件类型无法识别，请核实' });
      continue;
    }
    if (
      entry.targetLineId !== undefined &&
      entry.targetLineId !== null &&
      typeof entry.targetLineId !== 'string'
    ) {
      out.push({ ruleType: 'unclear', note: '历史商务条件目标行异常，请核实' });
      continue;
    }
    const targetLineId =
      typeof entry.targetLineId === 'string'
        ? entry.targetLineId.trim() || null
        : entry.targetLineId === null
          ? null
          : undefined;
    if (entry.ruleType === 'requires_lines') {
      if (
        !Array.isArray(entry.requiredLineIds) ||
        entry.requiredLineIds.length === 0 ||
        entry.requiredLineIds.some((rid) => typeof rid !== 'string' || !rid.trim())
      ) {
        out.push({
          ruleType: 'unclear',
          note: '历史关联行采购条件记录异常，请核实',
        });
        continue;
      }
      out.push({
        ruleType: 'requires_lines',
        ...(targetLineId !== undefined ? { targetLineId } : {}),
        requiredLineIds: entry.requiredLineIds.map((rid) => (rid as string).trim()),
        ...(typeof entry.note === 'string' ? { note: entry.note } : {}),
      });
      continue;
    }
    out.push({
      ruleType: entry.ruleType,
      ...(targetLineId !== undefined ? { targetLineId } : {}),
      ...(typeof entry.note === 'string' ? { note: entry.note } : {}),
    });
  }
  return out;
};
