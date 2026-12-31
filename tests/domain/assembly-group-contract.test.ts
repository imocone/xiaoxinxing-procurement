import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import ExcelJS from 'exceljs';
import { z } from 'zod';
import { parseStandardExcelBuffer } from '@server/domain/excel-import';
import { handleItemImportBatch, ItemImportBatchOutput } from '@server/mcp/handlers/crud.handler';
import { renderComparisonWorkbook } from '@server/modules/reporting/excel-export.util';
import { evaluateComparisonMatrix } from '@shared/comparison-engine';
import { changes, makeWorkbook, mergeImport, rowOf } from '../../client/src/pages/items/sheet';
import type {
  CommitImportItemsRequest,
  CommitImportItemsResponse,
  ComparisonColumnView,
  ProjectItemDto,
  QuoteLineDto,
} from '@shared/api.interface';

const require = createRequire(import.meta.url);
function loadCompiledService<T>(relPath: string, exportName: string): T | null {
  const full = resolve('dist', relPath);
  if (!existsSync(full)) return null;
  const mod = require(full) as Record<string, unknown>;
  return (mod[exportName] as T) ?? null;
}

const HEADERS_9 = [
  '采购编号',
  '层级',
  '工段',
  '设备名称及作业',
  '初选规格及功率',
  '数量',
  '物料、处理量及现场工况',
  '技术要求及选型数据',
  '供货范围、配套及报价说明',
];

async function buildContractWorkbook(options?: {
  roleConflict?: boolean;
  nestedSub?: boolean;
  parentIsGroup?: boolean;
}): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('设备清单及技术参数');
  ws.addRow(['测试项目设备清单']);
  ws.addRow(['说明']);
  ws.addRow(HEADERS_9);

  // 0. 一级「机组」行（G:I 合并展示所含主项与共用配套，妙搭导入应识别为 itemKind='group'）
  ws.addRow([
    'YL-FUXK-FXJ-407',
    '机组',
    '浮选',
    '浮选机组\n锂辉石浮选（1粗3扫）',
    'XCF-16 × 5 台\nKYF16 × 9 台',
    '1 组',
    '含主项：XCF-16 浮选机 5 台、KYF16 浮选机 9 台；共用配套：给矿箱 1 台。按下方明细逐项分列报价，本行不单独计价。',
    '',
    '',
  ]);
  ws.mergeCells('G4:I4');

  // 1. 成组：407 锂辉石浮选（2 主项 + 1 组内共用配套 + 1 组内单机专属配套）
  ws.addRow([
    'YL-FUXK-FXJ-407A',
    '主项',
    '浮选',
    '浮选机\n锂辉石浮选（1粗3扫）',
    'XCF-16\n单机 37 kW\n合计 185 kW',
    '5 台',
    '矿浆处理量 80 t/h',
    '有效容积 16 m³',
    '吸浆槽，与 407B 共用组内配套',
  ]);
  ws.addRow([
    'YL-FUXK-FXJ-407B',
    '主项',
    '浮选',
    '浮选机\n锂辉石浮选（1粗3扫）',
    'KYF16\n单机 30 kW\n合计 270 kW',
    '9 台',
    '矿浆处理量 80 t/h',
    '有效容积 16 m³',
    '直流槽，与 407A 共用组内配套',
  ]);
  ws.addRow([
    'YL-FUXK-PT-407.01',
    options?.roleConflict ? '主项' : '共用配套',
    '浮选',
    '给矿箱',
    '',
    '1 台',
    '适配 407A/407B 16m³ 槽体',
    '内衬聚氨酯',
    '407A/407B 共用，仅计一次',
  ]);
  ws.addRow([
    'YL-FUXK-PT-407.02',
    '子项',
    '浮选',
    '407B 专属液位监测模块',
    '',
    '1 套',
    '仅用于 407B',
    '超声波液位计',
    '仅配 407B',
  ]);
  // 2. 单机：410 萤石浮选（主项 + 专属子项）
  ws.addRow([
    'YL-FUXK-FXJ-410',
    '主项',
    '浮选',
    '浮选机\n萤石精扫',
    'XCF-16\n单机 37 kW\n合计 74 kW',
    '2 台',
    '矿浆处理量 30 t/h',
    '有效容积 16 m³',
    '单机成套',
  ]);
  ws.addRow([
    'YL-FUXK-PT-410.01',
    '子项',
    '浮选',
    '刮板部件',
    '功率请厂家核算',
    '1 项',
    '适配 410 槽体',
    '按槽体布置完整配置',
    '独立计价不得重复计入主机',
  ]);

  const contract = wb.addWorksheet('系统导入契约', { state: 'veryHidden' });
  contract.addRow(['系统导入契约 v1', '所属机组', '角色', '单机上级编号', '设备大类', '原表出处']);
  contract.addRow(['YL-FUXK-FXJ-407', '407 锂辉石浮选（1粗3扫）', 'group', '', '浮选设备', '原表第4页 序号407']);
  contract.addRow([
    'YL-FUXK-FXJ-407A',
    '407 锂辉石浮选（1粗3扫）',
    'main',
    options?.parentIsGroup ? 'YL-FUXK-FXJ-407' : '',
    '浮选设备',
    '原表第4页 序号407',
  ]);
  contract.addRow(['YL-FUXK-FXJ-407B', '407 锂辉石浮选（1粗3扫）', 'main', '', '浮选设备', '原表第4页 序号407']);
  contract.addRow(['YL-FUXK-PT-407.01', '407 锂辉石浮选（1粗3扫）', 'accessory', '', '浮选设备', '原表第4页 序号407']);
  contract.addRow([
    'YL-FUXK-PT-407.02',
    '407 锂辉石浮选（1粗3扫）',
    'accessory',
    options?.nestedSub ? 'YL-FUXK-PT-407.01' : 'YL-FUXK-FXJ-407B',
    '浮选设备',
    '原表第4页 序号407',
  ]);
  contract.addRow(['YL-FUXK-FXJ-410', '', 'main', '', '浮选设备', '原表第5页 序号410']);
  contract.addRow(['YL-FUXK-PT-410.01', '', 'accessory', 'YL-FUXK-FXJ-410', '浮选设备', '原表第5页 序号410']);

  return Buffer.from(await wb.xlsx.writeBuffer());
}

describe('标准化清单隐藏契约 v1、机组与主配角色全链路对齐', () => {
  it('parseStandardExcelBuffer 精准解析一级机组行（G:I 合并）与隐藏契约：组内共用配套不盲挂上级，主配与机组计数 100% 准确', async () => {
    const buf = await buildContractWorkbook();
    const res = await parseStandardExcelBuffer('云岭标准清单.xlsx', buf, []);

    assert.equal(res.errorCount, 0);
    assert.equal(res.warningCount, 0);
    assert.equal(res.contractVersion, 'v1');
    assert.equal(res.assemblyGroupCount, 1);
    assert.equal(res.groupCount, 1);
    assert.equal(res.totalRows, 7);
    assert.equal(res.mainCount, 3);
    assert.equal(res.subCount, 3);

    const byCode = new Map(res.rows.map((r) => [r.itemCode, r]));
    // 一级「机组」行：itemKind='group'，绝不计入 mainCount/subCount，G:I 合并说明归入供货范围
    assert.equal(byCode.get('YL-FUXK-FXJ-407')?.itemKind, 'group');
    assert.equal(byCode.get('YL-FUXK-FXJ-407')?.assemblyGroup, '407 锂辉石浮选（1粗3扫）');
    assert.equal(byCode.get('YL-FUXK-FXJ-407')?.parentCode, null);
    assert.equal(byCode.get('YL-FUXK-FXJ-407')?.operatingConditions, null);
    assert.ok(
      byCode
        .get('YL-FUXK-FXJ-407')
        ?.specs.some((s) => s.section === '供货' && s.value.includes('含主项：')),
    );
    // 组内主项
    assert.equal(byCode.get('YL-FUXK-FXJ-407A')?.itemKind, 'demand');
    assert.equal(byCode.get('YL-FUXK-FXJ-407A')?.itemRole, 'main');
    assert.equal(byCode.get('YL-FUXK-FXJ-407A')?.assemblyGroup, '407 锂辉石浮选（1粗3扫）');
    assert.equal(byCode.get('YL-FUXK-FXJ-407A')?.parentCode, null);
    assert.equal(byCode.get('YL-FUXK-FXJ-407A')?.equipmentClass, '浮选设备');
    assert.ok(byCode.get('YL-FUXK-FXJ-407A')?.sourceNote?.includes('原表出处：原表第4页 序号407'));

    // 组内共用配套：parentCode 严格为 null，绝不盲挂到 407B！
    assert.equal(byCode.get('YL-FUXK-PT-407.01')?.itemKind, 'demand');
    assert.equal(byCode.get('YL-FUXK-PT-407.01')?.itemRole, 'accessory');
    assert.equal(byCode.get('YL-FUXK-PT-407.01')?.parentCode, null);
    assert.equal(byCode.get('YL-FUXK-PT-407.01')?.assemblyGroup, '407 锂辉石浮选（1粗3扫）');

    // 组内单机专属子项：既保留所属机组，又准确挂到 407B
    assert.equal(byCode.get('YL-FUXK-PT-407.02')?.itemKind, 'demand');
    assert.equal(byCode.get('YL-FUXK-PT-407.02')?.itemRole, 'accessory');
    assert.equal(byCode.get('YL-FUXK-PT-407.02')?.parentCode, 'YL-FUXK-FXJ-407B');
    assert.equal(byCode.get('YL-FUXK-PT-407.02')?.assemblyGroup, '407 锂辉石浮选（1粗3扫）');

    // 单机专属子项：无所属机组，准确挂到 410
    assert.equal(byCode.get('YL-FUXK-PT-410.01')?.itemRole, 'accessory');
    assert.equal(byCode.get('YL-FUXK-PT-410.01')?.parentCode, 'YL-FUXK-FXJ-410');
    assert.equal(byCode.get('YL-FUXK-PT-410.01')?.assemblyGroup, null);
  });

  it('主表层级与契约角色冲突、配套挂在配套下、或将上级直接指向机组行均显式报 error 拦截', async () => {
    const conflictRes = await parseStandardExcelBuffer(
      'conflict.xlsx',
      await buildContractWorkbook({ roleConflict: true }),
      [],
    );
    assert.equal(conflictRes.errorCount, 1);
    assert.match(conflictRes.rows[3].errors[0], /与系统导入契约角色/);

    const nestedRes = await parseStandardExcelBuffer(
      'nested.xlsx',
      await buildContractWorkbook({ nestedSub: true }),
      [],
    );
    assert.equal(nestedRes.errorCount, 1);
    assert.match(nestedRes.rows[4].errors[0], /自身为配套项/);

    const parentGroupRes = await parseStandardExcelBuffer(
      'parent-group.xlsx',
      await buildContractWorkbook({ parentIsGroup: true }),
      [],
    );
    assert.equal(parentGroupRes.errorCount, 1);
    assert.match(parentGroupRes.rows[1].errors[0], /为成套机组行/);
  });

  it('前端 sheet.ts 导入合并 → 变更序列化 → 导出 Excel → 再解析全链路无损往返', async () => {
    const buf = await buildContractWorkbook();
    const preview = await parseStandardExcelBuffer('云岭标准清单.xlsx', buf, []);
    const mergedRows = preview.rows.map((r) => mergeImport(r, []));
    const outChanges = changes(mergedRows, []);
    assert.equal(outChanges.length, 7);

    const groupChange = outChanges.find((c) => c.itemCode === 'YL-FUXK-FXJ-407');
    assert.equal(groupChange?.itemKind, 'group');
    assert.equal(groupChange?.assemblyGroup, '407 锂辉石浮选（1粗3扫）');

    const sharedChange = outChanges.find((c) => c.itemCode === 'YL-FUXK-PT-407.01');
    assert.equal(sharedChange?.assemblyGroup, '407 锂辉石浮选（1粗3扫）');
    assert.equal(sharedChange?.itemRole, 'accessory');
    assert.equal(sharedChange?.parentCode, null);

    // 模拟已入库 DTO 导出 Excel 再回读
    const dtos: ProjectItemDto[] = outChanges.map((c, idx) => ({
      id: `item-${idx + 1}`,
      projectId: 'proj-1',
      parentId: c.parentCode
        ? `item-${outChanges.findIndex((x) => x.itemCode === c.parentCode) + 1}`
        : null,
      itemCode: c.itemCode,
      itemKind: c.itemKind ?? 'demand',
      itemRole: c.itemRole ?? 'main',
      assemblyGroup: c.assemblyGroup ?? null,
      categoryPath: c.categoryPath ?? null,
      tags: c.tags ?? [],
      sortOrder: idx + 1,
      status: 'active',
      currentRevisionId: `rev-${idx + 1}`,
      lockVersion: 1,
      currentRevision: {
        id: `rev-${idx + 1}`,
        projectId: 'proj-1',
        projectItemId: `item-${idx + 1}`,
        revisionNo: 1,
        name: c.name,
        modelSpec: c.modelSpec ?? null,
        quantityRaw: c.quantityRaw ?? null,
        quantityNum: null,
        unit: c.unit ?? null,
        specs: c.specs ?? [],
        operatingConditions: c.operatingConditions ?? null,
        sourceNote: c.sourceNote ?? null,
        changeReason: null,
        createdAt: '2026-12-25T00:00:00Z',
        documentIds: [],
      },
      createdAt: '2026-12-25T00:00:00Z',
      updatedAt: '2026-12-25T00:00:00Z',
    }));
    assert.equal(rowOf(dtos[3], dtos).assemblyGroup, '407 锂辉石浮选（1粗3扫）');
    assert.equal(rowOf(dtos[3], dtos).itemRole, 'accessory');

    const exportedWb = await makeWorkbook(dtos, dtos, false);
    const reParsed = await parseStandardExcelBuffer(
      'roundtrip.xlsx',
      Buffer.from(await exportedWb.xlsx.writeBuffer()),
      [],
    );
    assert.equal(reParsed.errorCount, 0);
    assert.equal(reParsed.groupCount, 1);
    assert.equal(reParsed.mainCount, 3);
    assert.equal(reParsed.subCount, 3);
    assert.equal(reParsed.rows.find((r) => r.itemCode === 'YL-FUXK-FXJ-407')?.itemKind, 'group');
    assert.equal(
      reParsed.rows.find((r) => r.itemCode === 'YL-FUXK-PT-407.01')?.assemblyGroup,
      '407 锂辉石浮选（1粗3扫）',
    );
    assert.equal(reParsed.rows.find((r) => r.itemCode === 'YL-FUXK-PT-407.01')?.itemRole, 'accessory');
    assert.equal(reParsed.rows.find((r) => r.itemCode === 'YL-FUXK-PT-407.01')?.parentCode, null);
  });

  it('MCP item_import_batch 直传 Excel 完整透传 assemblyGroup/itemRole/equipmentClass，且 ItemsService.commitImportItems 超过 8 层深度不再静默漏行', async () => {
    const buf = await buildContractWorkbook();
    let capturedCommit: CommitImportItemsRequest | null = null;
    await handleItemImportBatch(
      {
        previewStandardExcel: async (_pid, fn, b64) =>
          parseStandardExcelBuffer(fn, Buffer.from(b64, 'base64'), []),
        commitImportItems: async (_pid, dto) => {
          capturedCommit = dto;
          return {
            createdCount: dto.rows.length,
            skippedCount: 0,
            itemIds: dto.rows.map((_, i) => `id-${i + 1}`),
          };
        },
      },
      {
        projectId: '11111111-1111-4111-8111-111111111111',
        mode: 'commit',
        fileName: '云岭标准清单.xlsx',
        base64Content: buf.toString('base64'),
        idempotencyKey: 'imp-test-1',
      },
      { user: { userId: 'ou_admin_1', userName: '采购负责人', env: 'preview' } } as never,
    );
    assert.ok(capturedCommit);
    const committedRows = (capturedCommit as CommitImportItemsRequest).rows;
    assert.equal(committedRows.length, 7);
    assert.equal(committedRows.find((r) => r.itemCode === 'YL-FUXK-FXJ-407')?.itemKind, 'group');
    const shared = committedRows.find((r) => r.itemCode === 'YL-FUXK-PT-407.01');
    assert.equal(shared?.assemblyGroup, '407 锂辉石浮选（1粗3扫）');
    assert.equal(shared?.itemRole, 'accessory');
    assert.equal(shared?.parentCode, null);
    assert.equal(shared?.equipmentClass, '浮选设备');

    const ItemsServiceCtor = loadCompiledService<
      new (db: unknown, guard: unknown) => {
        listProjectItems: (pid: string, actor: unknown) => Promise<unknown[]>;
        saveItemRevision: (
          pid: string,
          dto: Record<string, unknown>,
          actor: unknown,
          access?: unknown,
        ) => Promise<{ itemId: string; revisionId: string; revisionNo: number; replayed: boolean }>;
        commitImportItems: (
          pid: string,
          dto: CommitImportItemsRequest,
          actor: { userId: string; userName: string },
        ) => Promise<CommitImportItemsResponse>;
      }
    >('server/modules/project-requirements/items.service.js', 'ItemsService');
    if (ItemsServiceCtor) {
      let capturedSqlPayload: Record<string, unknown> | null = null;
      const fakeDb = {
        select: () => ({
          from: () => ({
            where: () => Object.assign(Promise.resolve([]), { limit: async () => [] }),
          }),
        }),
        insert: () => ({
          values: () => Object.assign(Promise.resolve([]), { onConflictDoNothing: async () => [] }),
        }),
        update: () => ({
          set: () => ({
            where: async () => [],
          }),
        }),
        execute: async (query: { queryChunks?: unknown[] }) => {
          const extractStr = (c: unknown): string | null => {
            if (typeof c === 'string') return c;
            if (c && typeof c === 'object' && 'value' in c && typeof (c as { value?: unknown }).value === 'string') {
              return (c as { value: string }).value;
            }
            return null;
          };
          const rawJson = (query?.queryChunks ?? [])
            .map(extractStr)
            .find((s): s is string => typeof s === 'string' && s.trim().startsWith('{'));
          if (rawJson) {
            capturedSqlPayload = JSON.parse(rawJson) as Record<string, unknown>;
          }
          const ops = (capturedSqlPayload?.operations as Array<Record<string, unknown>> | undefined) ?? [];
          return [
            {
              result: {
                ok: true,
                replayed: false,
                createdCount: ops.filter((o) => o.op === 'create').length,
                modifiedCount: 0,
                deactivatedCount: 0,
                unchangedCount: 0,
                skippedCount: 0,
                listVersionNo: 1,
                itemIds: ops.map((_, i) => `id-${i + 1}`),
              },
            },
          ];
        },
      };
      const fakeAccessGuard = {
        assertProjectAccess: async () => ({
          projectId: 'p1',
          role: 'owner',
          canWrite: true,
          canViewPrice: true,
        }),
      };
      const svc = new ItemsServiceCtor(fakeDb, fakeAccessGuard);
      svc.listProjectItems = async () => [];

      const rows = Array.from({ length: 10 }, (_, i) => ({
        itemCode: `CHAIN-${i + 1}`,
        name: `节点 ${i + 1}`,
        parentCode: i === 0 ? null : `CHAIN-${i}`,
        itemRole: (i === 0 ? 'main' : 'accessory') as 'main' | 'accessory',
        assemblyGroup: '测试十层链',
        equipmentClass: '浮选设备',
        sortOrder: (i + 1) * 10,
      }));

      const out = await svc.commitImportItems(
        'p1',
        { rows },
        { userId: 'u1', userName: 'tester' },
      );
      assert.equal(out.createdCount, 10);
      assert.equal(out.skippedCount, 0);
      assert.equal(out.itemIds.length, 10);
      const ops = (capturedSqlPayload?.operations ?? []) as Array<{
        op: string;
        itemCode: string;
        parentCode: string | null;
        savePayload: Record<string, unknown>;
      }>;
      assert.equal(ops.length, 10);
      assert.equal(ops[0].savePayload.assemblyGroup, '测试十层链');
      assert.equal(ops[0].savePayload.itemRole, 'main');
      assert.deepEqual(ops[0].savePayload.tags, ['分类：浮选设备']);
      assert.equal(ops[9].savePayload.itemRole, 'accessory');
      assert.equal(ops[9].parentCode, 'CHAIN-9');
    }
  });

  it('MCP item_import_batch(preview) 透出 groupCount/assemblyGroupCount 且满足严格输出契约，统一机组各组合形态零错零警解析', async () => {
    const buf = await buildContractWorkbook();
    const previewRes = await handleItemImportBatch(
      {
        previewStandardExcel: async (_pid, fn, b64) =>
          parseStandardExcelBuffer(fn, Buffer.from(b64, 'base64'), []),
        commitImportItems: async () => {
          throw new Error('unused');
        },
      },
      {
        projectId: '11111111-1111-4111-8111-111111111111',
        mode: 'preview',
        fileName: '云岭标准清单.xlsx',
        base64Content: buf.toString('base64'),
      },
      { user: { userId: 'ou_admin_1', userName: '采购负责人', env: 'preview' } } as never,
    );
    const parsedPreview = z.object(ItemImportBatchOutput).strict().parse(previewRes.structuredContent);
    assert.equal(parsedPreview.groupCount, 1);
    assert.equal(parsedPreview.assemblyGroupCount, 1);
    assert.equal(parsedPreview.mainCount, 3);
    assert.equal(parsedPreview.subCount, 3);

    // 验证统一机组三种形态：单主项+共用配套（如410/C4）、多主项+无共用配套、单主项+无共用配套
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('设备清单及技术参数');
    ws.addRow(['统一机组形态测试']);
    ws.addRow(['说明']);
    ws.addRow(HEADERS_9);
    ws.addRow(['G-SINGLE-ACC', '机组', '浮选', '单主项带共用机组', 'XCF-4 × 2 台', '1 组', '含主项：XCF-4 浮选机 2 台；共用配套：给矿箱 1 台。\n本行不单独计价，请按下方明细逐项分列报价，明细项目如下：', '', '']);
    ws.mergeCells('G4:I4');
    ws.addRow(['G-SINGLE-ACC-A', '主项', '浮选', '浮选机', 'XCF-4\n单机 11 kW', '2 台', '工况', '参数', '配电机']);
    ws.addRow(['G-SINGLE-ACC-PT1', '共用配套', '浮选', '给矿箱', '', '1 台', '工况', '参数', '单列报价']);

    ws.addRow(['G-MULTI-NOACC', '机组', '脱水', '多主项无共用机组', '板框 × 2 台', '1 组', '含主项：主机A 1 台、主机B 1 台。\n本行不单独计价，请按下方明细逐项分列报价，明细项目如下：', '', '']);
    ws.mergeCells('G7:I7');
    ws.addRow(['G-MULTI-NOACC-A', '主项', '脱水', '压滤主机A', 'XMZ100\n单机 15 kW', '1 台', '工况', '参数', '主机A']);
    ws.addRow(['G-MULTI-NOACC-B', '主项', '脱水', '压滤主机B', 'XMZ200\n单机 22 kW', '1 台', '工况', '参数', '主机B']);

    ws.addRow(['G-SINGLE-NOACC', '机组', '过滤', '单主项无共用机组', '陶瓷过滤机 × 2 台', '1 组', '含主项：陶瓷过滤机 2 台。\n本行不单独计价，请按下方明细逐项分列报价，明细项目如下：', '', '']);
    ws.mergeCells('G10:I10');
    ws.addRow(['G-SINGLE-NOACC-A', '主项', '过滤', '陶瓷过滤机', 'TT-60\n单机 18.5 kW', '2 台', '工况', '参数', '整机成套']);

    const ct = wb.addWorksheet('系统导入契约', { state: 'veryHidden' });
    ct.addRow(['系统导入契约 v1', '所属机组', '角色', '单机上级编号', '设备大类', '原表出处']);
    ct.addRow(['G-SINGLE-ACC', '单主项带共用机组', 'group', '', '浮选设备', '测试1']);
    ct.addRow(['G-SINGLE-ACC-A', '单主项带共用机组', 'main', '', '浮选设备', '测试1']);
    ct.addRow(['G-SINGLE-ACC-PT1', '单主项带共用机组', 'accessory', '', '浮选设备', '测试1']);
    ct.addRow(['G-MULTI-NOACC', '多主项无共用机组', 'group', '', '脱水设备', '测试2']);
    ct.addRow(['G-MULTI-NOACC-A', '多主项无共用机组', 'main', '', '脱水设备', '测试2']);
    ct.addRow(['G-MULTI-NOACC-B', '多主项无共用机组', 'main', '', '脱水设备', '测试2']);
    ct.addRow(['G-SINGLE-NOACC', '单主项无共用机组', 'group', '', '脱水设备', '测试3']);
    ct.addRow(['G-SINGLE-NOACC-A', '单主项无共用机组', 'main', '', '脱水设备', '测试3']);

    const variantRes = await parseStandardExcelBuffer(
      'variants.xlsx',
      Buffer.from(await wb.xlsx.writeBuffer()),
      [],
    );
    assert.equal(variantRes.errorCount, 0);
    assert.equal(variantRes.warningCount, 0);
    assert.equal(variantRes.groupCount, 3);
    assert.equal(variantRes.assemblyGroupCount, 3);
    assert.equal(variantRes.mainCount, 4);
    assert.equal(variantRes.subCount, 1);
  });

  it('Excel 并排比价表导出支持成套机组汇总行：分项报与整组打包同台比价、标[整组最低]、三级大纲缩进且抑制组内误导[最低]', async () => {
    const items = [
      {
        projectItemId: 'grp-407',
        parentId: null,
        itemCode: 'YL-407',
        itemKind: 'group' as const,
        itemRole: 'main' as const,
        assemblyGroup: '407 浮选机组',
        name: '浮选机组',
        quantityRaw: '1 组',
        quantityNum: '1',
        unit: '组',
        categoryPath: '浮选',
        packageName: '浮选包',
        currentRevisionId: 'rev-grp',
        currentRevisionNo: 1,
      },
      {
        projectItemId: 'item-407a',
        parentId: null,
        itemCode: 'YL-407A',
        itemKind: 'demand' as const,
        itemRole: 'main' as const,
        assemblyGroup: '407 浮选机组',
        name: '吸浆浮选机',
        modelSpec: 'XCF-16',
        quantityRaw: '2 台',
        quantityNum: '2',
        unit: '台',
        categoryPath: '浮选',
        packageName: '浮选包',
        currentRevisionId: 'rev-407a',
        currentRevisionNo: 1,
      },
      {
        projectItemId: 'item-407b',
        parentId: null,
        itemCode: 'YL-407B',
        itemKind: 'demand' as const,
        itemRole: 'main' as const,
        assemblyGroup: '407 浮选机组',
        name: '直流浮选机',
        modelSpec: 'KYF-16',
        quantityRaw: '3 台',
        quantityNum: '3',
        unit: '台',
        categoryPath: '浮选',
        packageName: '浮选包',
        currentRevisionId: 'rev-407b',
        currentRevisionNo: 1,
      },
      {
        projectItemId: 'item-407pt',
        parentId: null,
        itemCode: 'YL-PT-407.01',
        itemKind: 'demand' as const,
        itemRole: 'accessory' as const,
        assemblyGroup: '407 浮选机组',
        name: '共用给矿箱',
        quantityRaw: '1 台',
        quantityNum: '1',
        unit: '台',
        categoryPath: '浮选',
        packageName: '浮选包',
        currentRevisionId: 'rev-407pt',
        currentRevisionNo: 1,
      },
    ];

    const mkLine = (
      id: string,
      verId: string,
      lineNo: number,
      name: string,
      minor: string,
      pricingRole: QuoteLineDto['pricingRole'],
      links: Array<{ itemId: string; code: string; qty: string }>,
    ): QuoteLineDto => ({
      id,
      proposalVersionId: verId,
      lineNo,
      responseType: 'offered',
      pricingRole,
      bundleBreakable: 'unknown',
      includedInQuoteLineId: null,
      supplierItemName: name,
      supplierSpecText: null,
      quantityRaw: links[0]?.qty ?? '1',
      quantityNum: links[0]?.qty ?? '1',
      unit: '台',
      unitPriceDecimal: null,
      supplierLineTotalMinor: minor,
      computedLineTotalMinor: minor,
      hasLineCalcDiff: false,
      sourceDocumentId: null,
      sourcePageRef: null,
      techNote: null,
      deviationNote: null,
      conditionNote: null,
      itemLinks: links.map((l, idx) => ({
        id: `${id}-lk-${idx}`,
        quoteLineId: id,
        projectItemId: l.itemId,
        itemCode: l.code,
        coverageRole: 'supply_primary',
        offeredQtyRaw: l.qty,
        offeredQtyNum: l.qty,
        offeredUnit: '台',
      })),
    });

    const mkCol = (
      verId: string,
      supplierId: string,
      supplierName: string,
      coverMinor: string,
      lines: QuoteLineDto[],
    ): ComparisonColumnView => ({
      invitationId: `inv-${supplierId}`,
      supplierId,
      supplierName,
      proposalId: `prop-${supplierId}`,
      proposalCode: 'S1',
      proposalTitle: '标准方案',
      proposalVersionId: verId,
      supplierVersionNo: 1,
      entryRevision: 1,
      hasInternalCorrection: false,
      latestAvailableVersionId: verId,
      hasNewerVersion: false,
      basedOnScopeCorrespondenceId: 'scope-1',
      currency: 'CNY',
      minorUnit: 2,
      taxMode: 'tax_included',
      taxRate: '0.13',
      quoteDate: '2026-12-25',
      validUntil: null,
      isExpired: false,
      coverTotalMinor: coverMinor,
      completeness: {
        hasQuoteDoc: true,
        hasTechAgreementDoc: true,
        missingPurposes: [],
        label: '齐套',
        isComplete: true,
      },
      latestTechVerdict: null,
      lines,
      scopeItemIdsAtQuoteTime: ['item-407a', 'item-407b', 'item-407pt'],
      currentScopeItemIds: ['item-407a', 'item-407b', 'item-407pt'],
      appendedItemIds: [],
    });

    // 甲厂分项报全：2000 + 3000 + 500 = 5500 元（550000 分）
    const colA = mkCol('ver-a', 'sup-a', '分项齐套厂', '550000', [
      mkLine('la1', 'ver-a', 1, 'XCF-16', '200000', 'single_item', [{ itemId: 'item-407a', code: 'YL-407A', qty: '2' }]),
      mkLine('la2', 'ver-a', 2, 'KYF-16', '300000', 'single_item', [{ itemId: 'item-407b', code: 'YL-407B', qty: '3' }]),
      mkLine('la3', 'ver-a', 3, '给矿箱', '50000', 'single_item', [{ itemId: 'item-407pt', code: 'YL-PT-407.01', qty: '1' }]),
    ]);
    // 乙厂整组打包报：5200 元（520000 分，应拿到 [整组最低]）
    const colB = mkCol('ver-b', 'sup-b', '整组打包厂', '520000', [
      mkLine('lb1', 'ver-b', 1, '407 成套浮选机组', '520000', 'bundle_total', [
        { itemId: 'item-407a', code: 'YL-407A', qty: '2' },
        { itemId: 'item-407b', code: 'YL-407B', qty: '3' },
        { itemId: 'item-407pt', code: 'YL-PT-407.01', qty: '1' },
      ]),
    ]);
    // 丙厂漏报共用配套：1800 + 2800 = 4600 元（460000 分，覆盖 2/3，不得拿整组最低）
    const colC = mkCol('ver-c', 'sup-c', '缺配套厂', '460000', [
      mkLine('lc1', 'ver-c', 1, 'XCF-16', '180000', 'single_item', [{ itemId: 'item-407a', code: 'YL-407A', qty: '2' }]),
      mkLine('lc2', 'ver-c', 2, 'KYF-16', '280000', 'single_item', [{ itemId: 'item-407b', code: 'YL-407B', qty: '3' }]),
    ]);

    const baseColMeta = {
      scopeRevisionByItemId: { 'item-407a': 'rev-407a', 'item-407b': 'rev-407b', 'item-407pt': 'rev-407pt' },
      currentScopeItemIds: ['item-407a', 'item-407b', 'item-407pt'],
      appendedItemIds: [],
      commercialConditions: [],
      commercialTerms: { freight: '含', installation: '含' },
    };
    const snapshot = evaluateComparisonMatrix({
      scopeMode: 'custom_items',
      targetItems: items,
      columns: [colA, colB, colC],
      columnMetaByVersionId: {
        'ver-a': baseColMeta,
        'ver-b': baseColMeta,
        'ver-c': baseColMeta,
      },
      selectedLines: [],
      comparisonCurrency: 'CNY',
      minorUnit: 2,
      exchangeRates: [],
    });

    const outBuf = await renderComparisonWorkbook('成套机组比价测试', snapshot, { isLive: true });
    const outWb = new ExcelJS.Workbook();
    await outWb.xlsx.load(outBuf as unknown as ArrayBuffer);
    const sheet = outWb.getWorksheet('并排比价表');
    assert.ok(sheet);

    // 定位机组汇总行与共用配套行
    let grpRowIdx = -1;
    let sharedAccRowIdx = -1;
    let host407aRowIdx = -1;
    for (let r = 5; r <= sheet.rowCount; r += 1) {
      const text = String(sheet.getCell(r, 1).value ?? '');
      if (text.includes('[机组]') && text.includes('YL-407')) grpRowIdx = r;
      if (text.includes('[共用配套]') && text.includes('YL-PT-407.01')) sharedAccRowIdx = r;
      if (text.includes('YL-407A')) host407aRowIdx = r;
    }
    assert.ok(grpRowIdx > 0, '应输出一级机组汇总行');
    assert.ok(host407aRowIdx > grpRowIdx, '机组主项应排在机组汇总行下方');
    assert.ok(sharedAccRowIdx > host407aRowIdx, '共用配套应排在机组汇总行下方并标[共用配套]');

    // 机组汇总行：甲厂 5500（整组齐套不含最低），乙厂 5200（整组齐套 [整组最低]），丙厂 4600 且标缺 1 项 (2/3)（不得拿最低）
    assert.equal(sheet.getCell(grpRowIdx, 6).value, 5500);
    assert.equal(String(sheet.getCell(grpRowIdx, 3).value), '整组齐套 (3/3)');
    assert.equal(sheet.getCell(grpRowIdx, 11).value, 5200);
    assert.equal(String(sheet.getCell(grpRowIdx, 8).value), '整组齐套 (3/3) [整组最低]');
    assert.equal(sheet.getCell(grpRowIdx, 16).value, 4600);
    assert.equal(String(sheet.getCell(grpRowIdx, 13).value), '缺 1 项 (2/3)');

    // 成员行带有 Excel 大纲缩进且抑制组内单行 [最低]
    assert.equal(sheet.getRow(host407aRowIdx).outlineLevel, 1);
    assert.equal(sheet.getRow(sharedAccRowIdx).outlineLevel, 1);
    assert.ok(!String(sheet.getCell(host407aRowIdx, 13).value ?? '').includes('[最低]'));
  });
});
