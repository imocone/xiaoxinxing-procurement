#!/usr/bin/env node
/**
 * 小星星采购过程管理平台 · 管理员本地专属运维与测试工具箱（CLI）
 *
 * 定位与安全红线：
 * - 仅在管理员本机终端通过飞书官方 CLI（lark-cli apps +db-*）凭应用管理员授权执行；
 * - 绝不放进 MCP、绝不上云、绝不暴露给飞书聊天或普通同事；
 * - 默认锁定开发测试库（--env dev）；操作飞书线上正式库（--env online）强制要求显式双重确认，
 *   并在任何写/删操作前自动导出全量本地快照备份（backups/）。
 *
 * 常用命令：
 *   node scripts/admin-ops.mjs status [--env dev|online]
 *   node scripts/admin-ops.mjs backup [--env dev|online] [--out <dir>]
 *   node scripts/admin-ops.mjs wipe-project --project <code|uuid> [--env dev|online] [--confirm-online <code|uuid>] [--yes]
 *   node scripts/admin-ops.mjs wipe-all [--env dev|online] --confirm-wipe-all <dev|online> [--confirm-online-wipe-all] [--keep-suppliers] [--yes]
 *   node scripts/admin-ops.mjs sql --sql "<SQL>" [--env dev|online] [--write] [--confirm-online-write] [--yes]
 *   node scripts/admin-ops.mjs pitr-diff --target-time "<ISO时间>" [--env dev|online]
 *   node scripts/admin-ops.mjs pitr-apply --target-time "<ISO时间>" [--env dev|online] --confirm-online-pitr [--yes]
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

const ALL_TABLES = [
  'projects',
  'project_members',
  'suppliers',
  'supplier_maintainers',
  'project_items',
  'project_list_versions',
  'item_requirement_revisions',
  'package_plans',
  'packages',
  'package_items',
  'project_suppliers',
  'rfq_rounds',
  'rfq_event_suppliers',
  'rfq_invitations',
  'correspondence',
  'scope_items',
  'documents',
  'document_links',
  'review_previews',
  'supplier_proposals',
  'proposal_versions',
  'quote_lines',
  'quote_line_items',
  'review_records',
  'clarifications',
  'clarification_refs',
  'agreement_reviews',
  'comparison_scenarios',
  'purchase_awards',
  'letter_templates',
  'command_receipts',
];

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function readAppId() {
  const metaPath = path.join(REPO_ROOT, '.spark', 'meta.json');
  const raw = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
  if (!raw?.app_id) throw new Error('无法从 .spark/meta.json 读取 app_id');
  return String(raw.app_id);
}

function parseArgs(argv) {
  const cmd = argv[0] || 'help';
  const flags = {};
  for (let i = 1; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) continue;
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next && !next.startsWith('--')) {
      flags[key] = next;
      i += 1;
    } else {
      flags[key] = true;
    }
  }
  const env = String(flags.env || 'dev');
  if (env !== 'dev' && env !== 'online') {
    throw new Error(`--env 只能为 dev 或 online，收到：${env}`);
  }
  return { cmd, env, flags };
}

function runLark(args, { allowFail = false } = {}) {
  const res = spawnSync('lark-cli', args, {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  if (res.status !== 0 && !allowFail) {
    const detail = (res.stderr || res.stdout || '').trim();
    throw new Error(`lark-cli 执行失败（exit=${res.status}）：${detail}`);
  }
  return res;
}

function dbExecute(appId, env, sqlText) {
  const res = runLark([
    'apps',
    '+db-execute',
    '--app-id',
    appId,
    '--environment',
    env,
    '--as',
    'user',
    '--format',
    'json',
    '--sql',
    sqlText,
    '--yes',
  ]);
  const raw = (res.stdout || '').trim();
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

function extractRows(result) {
  if (Array.isArray(result)) return result;
  if (result && Array.isArray(result.data)) return result.data;
  if (result && result.data && Array.isArray(result.data.rows)) return result.data.rows;
  if (result && Array.isArray(result.rows)) return result.rows;
  return [];
}

function sqlLiteral(val) {
  return `'${String(val).replace(/'/g, "''")}'`;
}

function nowStamp() {
  return new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
}

function exportTableViaPaginatedSelect(appId, env, table) {
  const countRes = dbExecute(appId, env, `SELECT count(*)::int AS n FROM ${table}`);
  const total = Number(extractRows(countRes)[0]?.n ?? 0);
  const rows = [];
  // review_previews 单行可能含多页 PDF base64，按单行分页；其余大表按 50 行分页
  const pageSize = table === 'review_previews' ? 1 : 50;
  for (let offset = 0; offset < total; offset += pageSize) {
    const chunk = extractRows(
      dbExecute(
        appId,
        env,
        `SELECT * FROM ${table} ORDER BY id ASC LIMIT ${pageSize} OFFSET ${offset}`,
      ),
    );
    for (const r of chunk) rows.push(r);
  }
  return rows;
}

function runBackup(appId, env, customOutDir) {
  const outDir = customOutDir
    ? path.resolve(REPO_ROOT, customOutDir)
    : path.join(REPO_ROOT, 'backups', `db-${env}-${nowStamp()}`);
  const relDir = path.relative(REPO_ROOT, outDir);
  if (!relDir || relDir.startsWith('..') || path.isAbsolute(relDir)) {
    throw new Error(`备份目录必须位于项目仓库内（如 backups/db-${env}-...），收到：${outDir}`);
  }
  fs.mkdirSync(outDir, { recursive: true });
  const manifest = {
    appId,
    environment: env,
    createdAt: new Date().toISOString(),
    tables: [],
  };
  for (const table of ALL_TABLES) {
    const jsonPath = path.join(outDir, `${table}.json`);
    const expRes = runLark(
      [
        'apps',
        '+db-data-export',
        '--app-id',
        appId,
        '--environment',
        env,
        '--as',
        'user',
        '--table',
        table,
        '--limit',
        '5000',
        '--output',
        path.relative(REPO_ROOT, jsonPath),
      ],
      { allowFail: true },
    );
    let rowCount = 0;
    let method = 'db-data-export';
    if (expRes.status === 0 && fs.existsSync(jsonPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
        rowCount = Array.isArray(parsed)
          ? parsed.length
          : Array.isArray(parsed?.data)
            ? parsed.data.length
            : 0;
      } catch {
        rowCount = 0;
      }
    } else {
      const errText = `${expRes.stderr || ''}\n${expRes.stdout || ''}`;
      if (/1048576|exceeds/i.test(errText)) {
        method = 'paginated-db-execute';
        const rows = exportTableViaPaginatedSelect(appId, env, table);
        rowCount = rows.length;
        fs.writeFileSync(jsonPath, JSON.stringify(rows, null, 2), 'utf8');
      } else {
        throw new Error(`备份表 ${table} 失败：${errText.trim()}`);
      }
    }
    manifest.tables.push({ table, rowCount, method, json: `${table}.json` });
  }
  fs.writeFileSync(path.join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
  return { outDir, manifest };
}

function assertReadOnlySql(sqlText) {
  const stripped = sqlText.replace(/--[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '').trim();
  const upper = stripped.toUpperCase();
  if (!/^(SELECT|WITH|EXPLAIN|SHOW)\b/.test(upper)) {
    throw new Error('默认 sql 命令为只读模式，仅允许 SELECT/WITH/EXPLAIN/SHOW；如需修改底层数据请显式加 --write --yes');
  }
  if (/\b(INSERT|UPDATE|DELETE|TRUNCATE|DROP|ALTER|CREATE|GRANT|REVOKE)\b/.test(upper)) {
    throw new Error('检测到写入关键词；如需修改底层数据请显式加 --write --yes');
  }
}

function printHelp() {
  console.log(`小星星采购过程管理平台 · 管理员本地专属运维工具箱（基于官方 lark-cli，仅管理员本机可用）

用法：
  node scripts/admin-ops.mjs status [--env dev|online]
      查看目标环境（默认 dev）所有采购项目、供应商及核心表条数

  node scripts/admin-ops.mjs backup [--env dev|online] [--out backups/custom]
      通过官方 +db-data-export 全量导出全部 30 张表（.json + .sql + manifest.json）

  node scripts/admin-ops.mjs wipe-project --project <项目编号或UUID> [--env dev|online] [--delete-suppliers <编号1,编号2>] [--confirm-online <项目编号或UUID>] [--yes]
      从底层无痕删除单个项目及该项目下所有关联表（操作 online 强制双重确认并先全量备份）

  node scripts/admin-ops.mjs wipe-all [--env dev|online] --confirm-wipe-all <dev|online> [--confirm-online-wipe-all] [--keep-suppliers] [--include-maintainers] [--yes]
      底层彻底清空业务数据（默认保留 supplier_maintainers 权限表；操作 online 强制双重确认并先全量备份）

  node scripts/admin-ops.mjs sql --sql "<SQL>" [--env dev|online] [--write] [--confirm-online-write] [--yes]
      直连查询或紧急修复底层数据（默认只读；写入须加 --write --yes；写 online 强制自动先备份）

  node scripts/admin-ops.mjs pitr-diff --target-time "<YYYY-MM-DDTHH:MM:SSZ>" [--env dev|online]
  node scripts/admin-ops.mjs pitr-apply --target-time "<YYYY-MM-DDTHH:MM:SSZ>" [--env dev|online] --confirm-online-pitr [--yes]
      官方按时间点恢复（PITR）预览与回滚`);
}

function main() {
  const { cmd, env, flags } = parseArgs(process.argv.slice(2));
  if (cmd === 'help' || flags.help) {
    printHelp();
    return;
  }
  const appId = readAppId();

  if (cmd === 'status') {
    const projectsRes = dbExecute(
      appId,
      env,
      `SELECT id, code, name, status,
         (SELECT count(*)::int FROM project_items pi WHERE pi.project_id = projects.id) AS items,
         (SELECT count(*)::int FROM rfq_invitations ri WHERE ri.project_id = projects.id) AS invitations,
         (SELECT count(*)::int FROM proposal_versions pv WHERE pv.project_id = projects.id) AS quote_versions,
         (SELECT count(*)::int FROM clarifications c WHERE c.project_id = projects.id) AS todos,
         (SELECT count(*)::int FROM documents d WHERE d.project_id = projects.id) AS docs
       FROM projects ORDER BY _created_at DESC`,
    );
    const countsRes = dbExecute(
      appId,
      env,
      `SELECT
         (SELECT count(*)::int FROM projects) AS projects,
         (SELECT count(*)::int FROM suppliers) AS suppliers,
         (SELECT count(*)::int FROM project_items) AS project_items,
         (SELECT count(*)::int FROM proposal_versions) AS proposal_versions,
         (SELECT count(*)::int FROM clarifications) AS clarifications,
         (SELECT count(*)::int FROM documents) AS documents,
         (SELECT count(*)::int FROM command_receipts) AS command_receipts`,
    );
    console.log(
      JSON.stringify(
        {
          ok: true,
          appId,
          environment: env,
          totals: extractRows(countsRes)[0] ?? null,
          projects: extractRows(projectsRes),
        },
        null,
        2,
      ),
    );
    return;
  }

  if (cmd === 'backup') {
    const { outDir, manifest } = runBackup(appId, env, typeof flags.out === 'string' ? flags.out : undefined);
    const nonEmpty = manifest.tables.filter((t) => t.rowCount > 0);
    console.log(
      JSON.stringify(
        {
          ok: true,
          appId,
          environment: env,
          backupDir: outDir,
          tableCount: manifest.tables.length,
          nonEmptyTables: nonEmpty.map((t) => ({ table: t.table, rows: t.rowCount })),
        },
        null,
        2,
      ),
    );
    return;
  }

  if (cmd === 'wipe-project') {
    const target = typeof flags.project === 'string' ? flags.project.trim() : '';
    if (!target) throw new Error('wipe-project 必须提供 --project <项目编号或UUID>');
    if (!flags.yes) throw new Error('wipe-project 为高危删库操作，请核对目标后追加 --yes');
    if (env === 'online' && flags['confirm-online'] !== target) {
      throw new Error(`操作 online 生产库必须额外传 --confirm-online ${target}`);
    }
    const whereSql = UUID_RE.test(target)
      ? `id = ${sqlLiteral(target)}::uuid`
      : `code = ${sqlLiteral(target)}`;
    const found = extractRows(dbExecute(appId, env, `SELECT id, code, name FROM projects WHERE ${whereSql}`));
    if (found.length === 0) {
      throw new Error(`在 ${env} 环境中未找到项目：${target}`);
    }
    if (found.length > 1) {
      throw new Error(`匹配到多个项目，请改传精确 UUID`);
    }
    const proj = found[0];
    let backupDir = null;
    if (env === 'online') {
      backupDir = runBackup(appId, env).outDir;
    }
    dbExecute(appId, env, `SELECT v2_cmd_delete_project(${sqlLiteral(proj.id)}::uuid) AS deleted;`);
    // 清理该项目可能残留的 command_receipts
    dbExecute(appId, env, `DELETE FROM command_receipts WHERE project_id = ${sqlLiteral(proj.id)}::uuid;`);
    let deletedSuppliers = [];
    if (typeof flags['delete-suppliers'] === 'string' && flags['delete-suppliers'].trim()) {
      const codes = flags['delete-suppliers']
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      for (const code of codes) {
        const sRows = extractRows(
          dbExecute(appId, env, `DELETE FROM suppliers WHERE code = ${sqlLiteral(code)} RETURNING id, code`),
        );
        deletedSuppliers = deletedSuppliers.concat(sRows);
      }
    }
    console.log(
      JSON.stringify(
        {
          ok: true,
          environment: env,
          wipedProject: proj,
          deletedSuppliers,
          backupDir,
        },
        null,
        2,
      ),
    );
    return;
  }

  if (cmd === 'wipe-all') {
    if (!flags.yes) throw new Error('wipe-all 为极高危清库操作，请追加 --yes');
    if (flags['confirm-wipe-all'] !== env) {
      throw new Error(`必须传 --confirm-wipe-all ${env} 明确确认清空环境`);
    }
    if (env === 'online' && !flags['confirm-online-wipe-all']) {
      throw new Error('清空 online 正式库必须同时传入 --confirm-online-wipe-all');
    }
    let backupDir = null;
    if (env === 'online' || !flags['skip-backup']) {
      backupDir = runBackup(appId, env).outDir;
    }
    const exclude = new Set();
    if (!flags['include-maintainers']) exclude.add('supplier_maintainers');
    if (flags['keep-suppliers']) exclude.add('suppliers');
    const tablesToWipe = ALL_TABLES.filter((t) => !exclude.has(t));
    // 逐项目调 v2_cmd_delete_project 先解开所有触发器保护，再清剩余底层表
    const allProjs = extractRows(dbExecute(appId, env, 'SELECT id FROM projects'));
    for (const p of allProjs) {
      dbExecute(appId, env, `SELECT v2_cmd_delete_project(${sqlLiteral(p.id)}::uuid);`);
    }
    const truncateList = tablesToWipe.join(', ');
    dbExecute(appId, env, `TRUNCATE TABLE ${truncateList} CASCADE;`);
    console.log(
      JSON.stringify(
        {
          ok: true,
          environment: env,
          backupDir,
          wipedTableCount: tablesToWipe.length,
          preservedTables: [...exclude],
        },
        null,
        2,
      ),
    );
    return;
  }

  if (cmd === 'sql') {
    const sqlText = typeof flags.sql === 'string' ? flags.sql.trim() : '';
    if (!sqlText) throw new Error('sql 命令必须提供 --sql "<SQL>"');
    const isWrite = Boolean(flags.write);
    if (!isWrite) {
      assertReadOnlySql(sqlText);
      const out = dbExecute(appId, env, sqlText);
      console.log(JSON.stringify({ ok: true, environment: env, mode: 'read', result: out }, null, 2));
      return;
    }
    if (!flags.yes) throw new Error('执行写入 SQL 必须传 --yes');
    if (env === 'online' && !flags['confirm-online-write']) {
      throw new Error('对 online 正式库执行写入 SQL 必须额外传 --confirm-online-write');
    }
    let backupDir = null;
    if (env === 'online') {
      backupDir = runBackup(appId, env).outDir;
    }
    const out = dbExecute(appId, env, sqlText);
    console.log(JSON.stringify({ ok: true, environment: env, mode: 'write', backupDir, result: out }, null, 2));
    return;
  }

  if (cmd === 'pitr-diff' || cmd === 'pitr-apply') {
    const targetTime = typeof flags['target-time'] === 'string' ? flags['target-time'].trim() : '';
    if (!targetTime) throw new Error(`${cmd} 必须提供 --target-time "<ISO时间>"`);
    if (cmd === 'pitr-diff') {
      const res = runLark([
        'apps',
        '+db-recovery-diff',
        '--app-id',
        appId,
        '--environment',
        env,
        '--as',
        'user',
        '--target-time',
        targetTime,
      ]);
      process.stdout.write(res.stdout);
      return;
    }
    if (!flags.yes) throw new Error('pitr-apply 会覆盖数据库，必须传 --yes');
    if (env === 'online' && !flags['confirm-online-pitr']) {
      throw new Error('对 online 执行 PITR 恢复必须额外传 --confirm-online-pitr');
    }
    const res = runLark([
      'apps',
      '+db-recovery-apply',
      '--app-id',
      appId,
      '--environment',
      env,
      '--as',
      'user',
      '--target-time',
      targetTime,
      '--yes',
    ]);
    process.stdout.write(res.stdout);
    return;
  }

  throw new Error(`未知命令：${cmd}（运行 node scripts/admin-ops.mjs help 查看帮助）`);
}

try {
  main();
} catch (err) {
  console.error(`[admin-ops] 错误：${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
