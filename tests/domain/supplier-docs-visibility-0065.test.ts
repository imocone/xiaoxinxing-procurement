import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { validateRegisterDocumentInput } from '@server/domain/document-purposes';
import { handleDocumentUploadControlled } from '@server/mcp/handlers/writes.handler';
import type { McpContext } from '@lark-apaas/fullstack-nestjs-core';

const PID = '11111111-1111-4111-8111-111111111111';
const SID = '22222222-2222-4222-8222-222222222222';
const DID = '33333333-3333-4333-8333-333333333333';

const EDITOR_CTX: McpContext = {
  user: { userId: 'ou_editor_1', userName: '采编员', env: 'preview' },
};

const mig0065 = fs.readFileSync(
  path.resolve(process.cwd(), 'database/migrations/0065_supplier_docs_price_restricted.sql'),
  'utf8',
);

test('0065 迁移符合平台 SQL 约束并收紧所有供应商文件隔离（触发器 + 写命令 + RLS + 脱敏函数）', () => {
  const mig0065NoComments = mig0065.replace(/--.*$/gm, '');
  assert.doesNotMatch(mig0065NoComments, /\bDO\s+\$\$/i, '严禁使用 DO 匿名块');
  assert.doesNotMatch(mig0065NoComments, /\b(GRANT|REVOKE)\b/i, '严禁手写 GRANT/REVOKE');

  // Backfill existing supplier documents
  assert.match(
    mig0065,
    /UPDATE documents[\s\S]*?SET contains_price = true[\s\S]*?supplier_id IS NOT NULL OR doc_scope = 'supplier_qualification'/,
  );

  // Trigger covers BOTH INSERT and UPDATE and forces contains_price = true
  assert.match(mig0065, /BEFORE INSERT OR UPDATE ON documents/);
  assert.match(
    mig0065,
    /IF NEW\.supplier_id IS NOT NULL OR NEW\.doc_scope = 'supplier_qualification' THEN\s+NEW\.contains_price := true;/,
  );

  // All SECURITY DEFINER helpers lock search_path with pg_temp last
  const definerBlocks = mig0065NoComments.split('SECURITY DEFINER').slice(1);
  assert.ok(definerBlocks.length >= 5, '0065 至少应有 5 处 SECURITY DEFINER 函数');
  for (const blk of definerBlocks) {
    assert.match(
      blk.slice(0, 120),
      /SET search_path = workspace_your_app_schema, pg_catalog, pg_temp/,
    );
  }

  // RLS policies isolate both project-level supplier docs and enterprise supplier_qualification docs
  assert.match(mig0065, /CREATE OR REPLACE FUNCTION v2_rls_can_view_any_price\(\)/);
  assert.match(
    mig0065,
    /CREATE POLICY rls_auth_select ON documents[\s\S]*?NOT contains_price AND supplier_id IS NULL[\s\S]*?doc_scope = 'supplier_qualification'\s+AND v2_rls_can_view_any_price\(\)/,
  );
  assert.match(
    mig0065,
    /CREATE POLICY rls_auth_insert ON documents[\s\S]*?doc_scope = 'supplier_qualification'\s+AND v2_rls_is_supplier_maintainer\(\)/,
  );
});

test('validateRegisterDocumentInput: 任何挂供应商或企业资质的文件一律强制 containsPrice=true，仅我方通用项目文件允许 false', () => {
  // 1. 供应商技术协议（即使传入 containsPrice: false）-> 强制 true
  const supTech = validateRegisterDocumentInput({
    projectId: PID,
    supplierId: SID,
    fileName: '浮选机技术协议.pdf',
    containsPrice: false,
    link: { purposes: ['tech_agreement'] },
  });
  assert.equal(supTech.ok, true);
  if (supTech.ok) assert.equal(supTech.value.containsPrice, true);

  // 2. 供应商单厂外发询价函（即使传入 containsPrice: false）-> 强制 true
  const supRfq = validateRegisterDocumentInput({
    projectId: PID,
    supplierId: SID,
    fileName: '中能矿机_询价函.pdf',
    containsPrice: false,
  });
  assert.equal(supRfq.ok, true);
  if (supRfq.ok) assert.equal(supRfq.value.containsPrice, true);

  // 3. 企业资质证照（即使传入 containsPrice: false 或省略）-> 强制 true
  const qualFalse = validateRegisterDocumentInput({
    docScope: 'supplier_qualification',
    supplierId: SID,
    fileName: '营业执照.pdf',
    containsPrice: false,
  });
  assert.equal(qualFalse.ok, true);
  if (qualFalse.ok) assert.equal(qualFalse.value.containsPrice, true);

  const qualOmitted = validateRegisterDocumentInput({
    docScope: 'supplier_qualification',
    supplierId: SID,
    fileName: 'ISO9001.pdf',
  });
  assert.equal(qualOmitted.ok, true);
  if (qualOmitted.ok) assert.equal(qualOmitted.value.containsPrice, true);

  // 4. 我方项目通用技术规格书（无 supplierId、非报价用途）-> 允许保持 false
  const ownSpec = validateRegisterDocumentInput({
    projectId: PID,
    fileName: '设计院设备清单及规格书.pdf',
    containsPrice: false,
    link: { purposes: ['requirement_spec'] },
  });
  assert.equal(ownSpec.ok, true);
  if (ownSpec.ok) assert.equal(ownSpec.value.containsPrice, false);
});

test('MCP document_upload_controlled: 传 supplierId 时即使用户误传 containsPrice=false 也强制透传 true', async () => {
  let receivedContainsPrice: boolean | undefined;
  await handleDocumentUploadControlled(
    {
      uploadAndRegisterDocument: async (dto) => {
        receivedContainsPrice = dto.containsPrice;
        return {
          id: DID,
          projectId: PID,
          supplierId: SID,
          fileName: dto.fileName,
          fileExt: 'pdf',
          fileSize: 64,
          storageType: 'dataloom',
          bucketId: 'b1',
          storagePath: `procurement/${PID}/abc.pdf`,
          fileUrl: `/api/documents/${DID}/content`,
          containsPrice: true,
          contentSha256: 'a'.repeat(64),
          uploadedBy: 'u_editor',
          uploadedByName: '采编员',
          notes: null,
          createdAt: '2026-12-31T00:00:00.000Z',
        };
      },
      upsertReviewPreview: async () => {
        throw new Error('unused');
      },
    },
    {
      kind: 'original',
      projectId: PID,
      supplierId: SID,
      fileName: '厂家技术协议.pdf',
      containsPrice: false,
      contentBase64: Buffer.from('%PDF-1.4\n').toString('base64'),
    },
    EDITOR_CTX,
  );
  assert.equal(receivedContainsPrice, true);
});

test('前后端关键入口不再向供应商文件传 containsPrice: false', () => {
  const uploader = fs.readFileSync(
    path.resolve(process.cwd(), 'client/src/features/documents/DocumentUploaderAndViewer.tsx'),
    'utf8',
  );
  assert.match(uploader, /containsPrice:\s*Boolean\(supplierId\)\s*\|\|\s*finalPurposes\.includes\('quote'\)/);

  const suppliersPage = fs.readFileSync(
    path.resolve(process.cwd(), 'client/src/pages/suppliers/index.tsx'),
    'utf8',
  );
  assert.doesNotMatch(suppliersPage, /containsPrice:\s*false/);
  assert.match(suppliersPage, /canViewSupplierDocs/);

  const workbenchIdx = fs.readFileSync(
    path.resolve(process.cwd(), 'client/src/pages/workbench/index.tsx'),
    'utf8',
  );
  assert.doesNotMatch(workbenchIdx, /containsPrice:\s*false/);

  const quoteWs = fs.readFileSync(
    path.resolve(process.cwd(), 'client/src/pages/workbench/QuoteSheetWorkspace.tsx'),
    'utf8',
  );
  assert.doesNotMatch(quoteWs, /containsPrice:\s*false/);

  const mcpCallPy = fs.readFileSync(
    path.resolve(process.cwd(), 'procurement-skills/tools/lib/miaoda/mcp_call.py'),
    'utf8',
  );
  assert.match(mcpCallPy, /contains_price = True if args\.supplier else \(args\.contains_price == "true"\)/);
});
