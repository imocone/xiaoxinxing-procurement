import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { QueryClient, QueryObserver, hashKey } from '@tanstack/react-query';
import { validateClarificationActionInput } from '@server/domain/sourcing-validation';
import { evaluateComparisonMatrix, type ColumnScopeMeta, type TargetItemEvalInput } from '@server/domain';
import type { ComparisonColumnView } from '@shared/api.interface';

const INV_ID = '11111111-1111-4111-8111-111111111111';
const ITEM_ID = '22222222-2222-4222-8222-222222222222';
const REV1_ID = '33333333-3333-4333-8333-333333333333';
const REV2_ID = '44444444-4444-4444-8444-444444444444';
const VER_ID = '55555555-5555-4555-8555-555555555555';
const LINE_ID = '66666666-6666-4666-8666-666666666666';

test('澄清外发只使用明确指定的设备修订，不从问题类型或开关扩围', () => {
  const out = validateClarificationActionInput({
    action: 'send',
    invitationId: INV_ID,
    expectedLockVersion: 2,
    idempotencyKey: 'clar-sync-1',
    channel: 'wechat',
    summary: '请按新版清单 V2 重新报价',
    issues: [{ id: ITEM_ID, lockVersion: 1 }],
    scopeUpdates: [{ projectItemId: ITEM_ID, itemRequirementRevisionId: REV2_ID, inquiryQuantity: '3' }],
  });
  assert.deepEqual(out.scopeUpdates, [{ projectItemId: ITEM_ID, itemRequirementRevisionId: REV2_ID, inquiryQuantity: '3' }]);
  assert.throws(() => validateClarificationActionInput({ ...out, action: 'reply' }));
  assert.throws(() => validateClarificationActionInput({ ...out, scopeUpdates: [...out.scopeUpdates!, ...out.scopeUpdates!] }));
  assert.throws(() => validateClarificationActionInput({ ...out, scopeUpdates: [{ projectItemId: ITEM_ID, itemRequirementRevisionId: '' }] }));
  const legacy = { ...out, scopeUpdates: undefined, syncActiveListScope: true };
  assert.equal('syncActiveListScope' in validateClarificationActionInput(legacy), false);

  const withoutFlag = validateClarificationActionInput({
    action: 'send',
    invitationId: INV_ID,
    expectedLockVersion: 2,
    idempotencyKey: 'clar-sync-2',
    channel: 'phone',
    summary: '普通电话澄清',
    issues: [{ id: ITEM_ID, lockVersion: 1 }],
  });
  assert.equal(withoutFlag.scopeUpdates, undefined);
});

test('evaluateComparisonMatrix flags stale V1 quote with REQUIREMENT_CHANGED and clears it when owner accepts V2 revision', () => {
  const targetItem: TargetItemEvalInput = {
    projectItemId: ITEM_ID,
    parentId: null,
    depth: 0,
    itemCode: 'QY-PSYX-ESJ-P2',
    itemKind: 'demand',
    name: '颚式破碎机',
    quantityNum: '1',
    unit: '台',
    categoryPath: '碎矿分选',
    packageName: null,
    currentRevisionId: REV2_ID,
    currentRevisionNo: 2,
  };

  const column: ComparisonColumnView = {
    currentResponse: true,
    invitationId: INV_ID,
    eventKey: 'evt-1',
    roundId: '77777777-7777-4777-8777-777777777777',
    roundNo: 1,
    roundTitle: '第1轮',
    supplierId: '88888888-8888-4888-8888-888888888888',
    supplierName: '星河装备',
    proposalId: '99999999-9999-4999-8999-999999999999',
    proposalCode: 'S1',
    proposalTitle: '主方案',
    proposalVersionId: VER_ID,
    supplierVersionNo: 1,
    entryRevision: 1,
    triggerType: 'initial_quote',
    recordChangeNote: null,
    hasInternalCorrection: false,
    latestAvailableVersionId: VER_ID,
    hasNewerVersion: false,
    basedOnScopeCorrespondenceId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    currency: 'CNY',
    minorUnit: 2,
    taxMode: 'tax_included',
    taxRate: '13',
    quoteDate: '2026-12-16',
    validUntil: null,
    isExpired: false,
    deliveryTerms: null,
    commercialTerms: {},
    commercialConditions: [],
    coverTotalMinor: '60000000',
    computedLinesTotalMinor: '60000000',
    completeness: {
      hasQuoteDoc: true,
      hasTechAgreementDoc: true,
      missingPurposes: [],
      label: '齐套',
      isComplete: true,
    },
    latestTechVerdict: null,
    documentLinks: [],
    lines: [
      {
        id: LINE_ID,
        proposalVersionId: VER_ID,
        lineNo: 1,
        responseType: 'offered',
        pricingRole: 'single_item',
        bundleBreakable: 'breakable',
        includedInQuoteLineId: null,
        supplierItemName: '颚式破碎机',
        supplierSpecText: 'PE750×1060',
        quantityRaw: '1',
        quantityNum: '1',
        unit: '台',
        unitPriceDecimal: '600000',
        supplierLineTotalMinor: '60000000',
        computedLineTotalMinor: '60000000',
        hasLineCalcDiff: false,
        sourceDocumentId: null,
        sourcePageRef: null,
        techNote: null,
        deviationNote: null,
        deviationLevel: 'normal',
        feeBindingMode: 'independent',
        requiredWithQuoteLineId: null,
        conditionNote: null,
        itemLinks: [
          {
            id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
            quoteLineId: LINE_ID,
            projectItemId: ITEM_ID,
            itemCode: 'QY-PSYX-ESJ-P2',
            coverageRole: 'supply_primary',
            offeredQtyRaw: '1',
            offeredQtyNum: '1',
            offeredUnit: '台',
          },
        ],
      },
    ],
    scopeItemIdsAtQuoteTime: [ITEM_ID],
    currentScopeItemIds: [ITEM_ID],
    appendedItemIds: [],
  };

  // 1) Before owner clicks 保持现报: scopeRevisionByItemId points to REV1_ID != REV2_ID
  const staleMeta: Record<string, ColumnScopeMeta> = {
    [VER_ID]: {
      inactive: false,
      scopeRevisionByItemId: { [ITEM_ID]: REV1_ID },
      currentScopeItemIds: [ITEM_ID],
      appendedItemIds: [],
      commercialConditions: [],
      commercialTerms: {},
    },
  };
  const staleRes = evaluateComparisonMatrix({
    fullProject: true,
    scopeMode: 'custom_items',
    targetItems: [targetItem],
    allProjectItems: [targetItem],
    columns: [column],
    columnMetaByVersionId: staleMeta,
    selectedLines: [],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });
  const staleCell = staleRes.targetItems[0]?.cellsByVersionId[VER_ID];
  assert.ok(staleCell);
  assert.ok(
    (staleCell.riskFlags ?? []).some((f) => f.code === 'REQUIREMENT_CHANGED'),
    'Unacknowledged modified item must carry REQUIREMENT_CHANGED flag',
  );
  assert.ok(
    (staleCell.awardBlockers ?? []).includes('需求已修订'),
    'Unacknowledged modified item must be blocked from accidental award lock',
  );

  // 2) After owner clicks 保持现报: EvaluationService overlays accepted REV2_ID onto scopeRevisionByItemId
  const acceptedMeta: Record<string, ColumnScopeMeta> = {
    [VER_ID]: {
      inactive: false,
      scopeRevisionByItemId: { [ITEM_ID]: REV2_ID },
      currentScopeItemIds: [ITEM_ID],
      appendedItemIds: [],
      commercialConditions: [],
      commercialTerms: {},
    },
  };
  const acceptedRes = evaluateComparisonMatrix({
    fullProject: true,
    scopeMode: 'custom_items',
    targetItems: [targetItem],
    allProjectItems: [targetItem],
    columns: [column],
    columnMetaByVersionId: acceptedMeta,
    selectedLines: [],
    comparisonCurrency: 'CNY',
    minorUnit: 2,
    exchangeRates: [],
  });
  const acceptedCell = acceptedRes.targetItems[0]?.cellsByVersionId[VER_ID];
  assert.ok(acceptedCell);
  assert.equal(
    (acceptedCell.riskFlags ?? []).some((f) => f.code === 'REQUIREMENT_CHANGED'),
    false,
    'Owner-exempted item must clear REQUIREMENT_CHANGED flag',
  );
  assert.equal(
    (acceptedCell.awardBlockers ?? []).length,
    0,
    'Owner-exempted item must have zero award blockers',
  );
});

test('ProjectTaskDeskContext passive cache observation never clobbers workbench-tree queryFn on invalidateQueries', async () => {
  const deskCtxSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'client/src/pages/workbench/ProjectTaskDeskContext.tsx'),
    'utf8',
  );
  assert.equal(
    /queryFn\s*:\s*async\s*\(\)\s*=>\s*null/.test(deskCtxSrc),
    false,
    'ProjectTaskDeskContext must not register disabled useQuery observers with queryFn: async () => null',
  );

  const workbenchSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'client/src/pages/workbench/index.tsx'),
    'utf8',
  );
  assert.match(
    workbenchSrc,
    /Array\.isArray\(rawTreeNodes\)/,
    'ProjectWorkbench must normalize rawTreeNodes with Array.isArray to prevent iterable crashes',
  );

  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const queryKey = ['workbench-tree', 'proj-1'] as const;
  let fetchCount = 0;
  const observer = new QueryObserver<Array<{ id: string }>>(queryClient, {
    queryKey,
    queryFn: async () => {
      fetchCount += 1;
      return [{ id: `supplier-${fetchCount}` }];
    },
  });

  const unsubActive = observer.subscribe(() => {});
  const keyHash = hashKey(queryKey);
  const snapshots: Array<Array<{ id: string }> | undefined> = [];
  const unsubPassive = queryClient.getQueryCache().subscribe((event) => {
    if (event.query.queryHash === keyHash) {
      snapshots.push(
        queryClient.getQueryCache().get<Array<{ id: string }>, Error, Array<{ id: string }>>(
          keyHash,
        )?.state.data,
      );
    }
  });

  try {
    await observer.refetch();
    assert.equal(fetchCount, 1);
    assert.deepEqual(queryClient.getQueryData(queryKey), [{ id: 'supplier-1' }]);

    await queryClient.invalidateQueries({ queryKey });
    assert.equal(fetchCount, 2, 'invalidateQueries must re-run the real workbench-tree queryFn');
    const latest = queryClient.getQueryData(queryKey);
    assert.ok(Array.isArray(latest), 'workbench-tree cache must remain an array after invalidate');
    assert.deepEqual(latest, [{ id: 'supplier-2' }]);
    assert.ok(
      snapshots.some((s) => Array.isArray(s) && s[0]?.id === 'supplier-2'),
      'passive QueryCache subscriber must receive updated workbench-tree snapshot',
    );
  } finally {
    unsubPassive();
    unsubActive();
    queryClient.clear();
  }
});
