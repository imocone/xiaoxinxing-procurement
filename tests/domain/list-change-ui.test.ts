import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  analyzeListImpact,
  buildListChangeRequoteQuestion,
} from '@shared/list-change-diff';
import type { ListChangeImpactItemDto } from '@shared/contracts/sourcing';
import { reviewCommandSchema } from '../../server/domain/sourcing-validation';
import { buildRoundRailEntries } from '../../client/src/pages/workbench/rail-state';
import type { WorkbenchRoundNodeDto } from '@shared/api.interface';

test('analyzeListImpact 准确区分已取消、硬指标变更（规格/数量/功率）与纯工况文字更新', () => {
  const cancelled: ListChangeImpactItemDto = {
    projectItemId: 'item-x4',
    itemCode: 'QY-CX-CXJ-X4',
    name: '磁选机\n浓缩磁选',
    oldName: '磁选机\n浓缩磁选',
    newName: null,
    changeType: 'deactivated',
    quotedRevisionId: 'rev-1',
    quotedRevisionNo: 1,
    currentRevisionId: 'rev-1',
    currentRevisionNo: 1,
    oldModelSpec: '由厂家根据工况选型',
    newModelSpec: null,
    oldQuantity: '1 台',
    newQuantity: null,
    oldOperatingConditions: '浓缩磁选 41.67 t/h',
    newOperatingConditions: null,
    oldSpecs: [{ name: '技术要求及选型数据', value: '磁场强度 2500 Gs' }],
    newSpecs: [],
    changeSummary: '新版清单已取消/停用此项',
  };
  const aCancelled = analyzeListImpact(cancelled);
  assert.equal(aCancelled.isDeactivated, true);
  assert.equal(aCancelled.isCoreChange, true);
  assert.equal(aCancelled.oldModel, '由厂家根据工况选型');
  assert.equal(aCancelled.changedSpecRows.length, 1);

  const coreModified: ListChangeImpactItemDto = {
    projectItemId: 'item-w3',
    itemCode: 'QY-WKCL-NMJ-W3',
    name: '液压中心传动浓缩机\n尾矿浓缩',
    oldName: '深锥浓缩机\n细粒浓缩',
    newName: '液压中心传动浓缩机\n尾矿浓缩',
    changeType: 'modified',
    quotedRevisionId: 'rev-1',
    quotedRevisionNo: 1,
    currentRevisionId: 'rev-2',
    currentRevisionNo: 2,
    oldModelSpec: '直径≥18 m',
    newModelSpec: 'NZY-21',
    oldQuantity: '1 台',
    newQuantity: '1 台',
    oldOperatingConditions: '深锥高浓度底流 58%',
    newOperatingConditions: '底流浓度 38%',
    oldSpecs: [
      { name: '功率说明', value: '厂家核算' },
      { name: '技术要求及选型数据', value: '直径 18 m' },
    ],
    newSpecs: [
      { name: '单机功率', value: '7.5', unit: 'kW' },
      { name: '技术要求及选型数据', value: '槽体内径 21000 mm' },
    ],
    changeSummary: '规格型号变更',
  };
  const aCore = analyzeListImpact(coreModified);
  assert.equal(aCore.isDeactivated, false);
  assert.equal(aCore.isCoreChange, true);
  assert.equal(aCore.nameChanged, true);
  assert.equal(aCore.modelChanged, true);
  assert.equal(aCore.qtyChanged, false);
  assert.equal(aCore.powerChanged, true);
  assert.equal(aCore.oldPower, '厂家核算');
  assert.equal(aCore.newPower, '7.5 kW');
  assert.equal(aCore.conditionsChanged, true);
  assert.equal(aCore.changedSpecRows.length, 1);

  const textOnlyModified: ListChangeImpactItemDto = {
    projectItemId: 'item-m1',
    itemCode: 'QY-MKFJ-ZSJ-M1',
    name: '立式双辊制砂机\n超细碎',
    oldName: '超细对辊机\n开路超细碎',
    newName: '立式双辊制砂机\n超细碎',
    changeType: 'modified',
    quotedRevisionId: 'rev-1',
    quotedRevisionNo: 1,
    currentRevisionId: 'rev-2',
    currentRevisionNo: 2,
    oldModelSpec: 'DR132',
    newModelSpec: 'DR132',
    oldQuantity: '1 台',
    newQuantity: '1 台',
    oldOperatingConditions: '旧工况文字',
    newOperatingConditions: '新工况文字',
    oldSpecs: [{ name: '单机功率', value: '220', unit: 'kW' }],
    newSpecs: [{ name: '单机功率', value: '220', unit: 'kW' }],
    changeSummary: '名称与工况更新',
  };
  const aTextOnly = analyzeListImpact(textOnlyModified);
  assert.equal(aTextOnly.isDeactivated, false);
  assert.equal(aTextOnly.isCoreChange, false);
  assert.equal(aTextOnly.nameChanged, true);
  assert.equal(aTextOnly.conditionsChanged, true);

  const qText = buildListChangeRequoteQuestion([cancelled, coreModified], 2);
  assert.match(qText, /设备清单升级至 V2 要求重报/);
  assert.match(qText, /QY-CX-CXJ-X4.*已取消停用/);
  assert.match(qText, /QY-WKCL-NMJ-W3.*规格型号 直径≥18 m → NZY-21/);
});

test('0056 迁移与前后端防回归：保持现报支持停用项且重报澄清贯通 listChangeRequote', () => {
  const sql0056 = readFileSync(
    'database/migrations/0056_fix_list_change_accept_and_requote_flag.sql',
    'utf8',
  );
  assert.match(sql0056, /inactive_acknowledged/);
  assert.match(sql0056, /listChangeRequote/);
  assert.match(sql0056, /scope_gap/);

  const useAgreementSrc = readFileSync(
    'client/src/pages/workbench/useAgreement.tsx',
    'utf8',
  );
  const reviewDeskSrc = readFileSync(
    'client/src/pages/workbench/ReviewDesk.tsx',
    'utf8',
  );
  const quoteReadSrc = readFileSync(
    'client/src/pages/workbench/QuoteRead.tsx',
    'utf8',
  );
  assert.match(useAgreementSrc, /listChangeRequote:\s*true/);
  assert.match(reviewDeskSrc, /listChangeRequote:\s*true/);
  assert.match(quoteReadSrc, /ListChangeDiffCard/);
  assert.match(quoteReadSrc, /ListImpactInlineBadge/);
});

test('reviewCommandSchema 完整保留 context.listChangeRequote 标记', () => {
  const parsed = reviewCommandSchema.parse({
    action: 'task',
    invitationId: '11111111-1111-4111-8111-111111111111',
    versionId: '22222222-2222-4222-8222-222222222222',
    lineId: '',
    expectedLockVersion: 3,
    idempotencyKey: 'requote-test-1',
    scopeKind: 'supplier',
    question: '设备清单升版要求重报',
    context: {
      lineId: '',
      versionId: '22222222-2222-4222-8222-222222222222',
      kind: 'clarify',
      wholeOffer: true,
      listChangeRequote: true,
      blocking: true,
      pins: [],
    },
  });
  assert.equal(parsed.action, 'task');
  if (parsed.action === 'task') {
    assert.equal(parsed.context.listChangeRequote, true);
  }
});

test('buildRoundRailEntries 对随澄清自动同步的范围快照不产生重复待回，且回新版后归零', () => {
  const baseRound = {
    invitation: {
      id: 'inv-1',
      eventKey: 'evt-1',
      roundNo: 1,
      supplierId: 'sup-1',
      status: 'responded',
      currentScopeCorrespondenceId: 'corr-sync',
    },
    versions: [
      {
        versionId: 'ver-1',
        proposalId: 'prop-1',
        proposalCode: 'S1',
        supplierVersionNo: 1,
        entryRevision: 1,
        isLatest: true,
        receiptId: 'corr-in-1',
        requestId: 'corr-init',
        createdAt: '2026-12-16T08:00:00Z',
        integrityHold: false,
      },
    ],
    events: [
      {
        id: 'corr-init',
        direction: 'outbound',
        channel: 'wechat',
        eventType: 'initial_rfq',
        deliveryStatus: 'notified',
        occurredAt: '2026-12-14T08:00:00Z',
        createdAt: '2026-12-14T08:00:00Z',
        summary: '发出首轮询价函',
      },
      {
        id: 'corr-in-1',
        direction: 'inbound',
        channel: 'wechat',
        eventType: 'inbound_files',
        deliveryStatus: 'received',
        requestId: 'corr-init',
        occurredAt: '2026-12-16T08:00:00Z',
        createdAt: '2026-12-16T08:00:00Z',
        summary: '收到首轮报价',
      },
      {
        id: 'corr-sync',
        direction: 'outbound',
        channel: 'wechat',
        eventType: 'scope_change',
        deliveryStatus: 'notified',
        occurredAt: '2026-12-27T09:59:59Z',
        createdAt: '2026-12-27T09:59:59Z',
        summary: '系统自动同步至当前激活设备清单 V2',
      },
      {
        id: 'corr-clar-out',
        direction: 'outbound',
        channel: 'letter',
        eventType: 'clarification_out',
        deliveryStatus: 'notified',
        occurredAt: '2026-12-27T10:00:00Z',
        createdAt: '2026-12-27T10:00:00Z',
        summary: '发出变更及重新报价函',
      },
    ],
    openClarificationCount: 1,
    hasDraft: false,
    eventStage: 'active',
  } as unknown as WorkbenchRoundNodeDto;

  const entriesBeforeReply = buildRoundRailEntries({
    round: baseRound,
    effectiveKeys: new Set(['ver-1']),
    isActiveSentRound: true,
    showPrice: true,
  });
  const pendingBefore = entriesBeforeReply.filter((e) => e.kind === 'pending');
  assert.equal(pendingBefore.length, 1);
  assert.equal(pendingBefore[0]?.label, '澄清');

  // 厂家回传新版 v2 绑定到 corr-clar-out 后，待回条目归零
  const roundAfterReply = {
    ...baseRound,
    versions: [
      { ...baseRound.versions[0], isLatest: false },
      {
        versionId: 'ver-2',
        proposalId: 'prop-1',
        proposalCode: 'S1',
        supplierVersionNo: 2,
        entryRevision: 1,
        isLatest: true,
        receiptId: 'corr-in-2',
        requestId: 'corr-clar-out',
        triggerType: 'clarification_revision',
        createdAt: '2026-12-28T08:00:00Z',
        integrityHold: false,
      },
    ],
    events: [
      ...(baseRound.events ?? []),
      {
        id: 'corr-in-2',
        direction: 'inbound',
        channel: 'letter',
        eventType: 'clarification_in',
        deliveryStatus: 'received',
        requestId: 'corr-clar-out',
        occurredAt: '2026-12-28T08:00:00Z',
        createdAt: '2026-12-28T08:00:00Z',
        summary: '收到重报新版报价',
      },
    ],
    openClarificationCount: 0,
  } as unknown as WorkbenchRoundNodeDto;

  const entriesAfterReply = buildRoundRailEntries({
    round: roundAfterReply,
    effectiveKeys: new Set(['ver-2']),
    isActiveSentRound: true,
    showPrice: true,
  });
  assert.equal(entriesAfterReply.filter((e) => e.kind === 'pending').length, 0);
});
