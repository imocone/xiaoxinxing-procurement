# 小星星采购过程管理平台（Xiaoxinxing Procurement Workbench）— Agent Operating Rules

> **Scope**: Project-level engineering guardrails auto-loaded by AI coding agents.
> **Maintenance Budget**: Keep this file **≤ 120 lines**. Only record non-obvious invariants, platform traps, and measurable acceptance gates.

## 1. Project Context & Stage
- **Domain**: Industrial / concentrator plant equipment procurement process management & bid-leveling workbench (Miaoda Fullstack: NestJS 10 + Drizzle ORM + PostgreSQL 17.5 + React 19 + Vite 8 + Tailwind v4 + shadcn/ui).
- **App ID**: Set your own Miaoda `app_id` in `.spark/meta.json` (copy from `.spark/meta.example.json`).
- **Current Stage**: Production-ready release with 4-role RBAC (`admin` / `operator` / `viewer_with_price` / `viewer_no_price`), unified user-access management, 32 native App MCP tools, and 4 local business skills (`procurement-skills/`).
- **Environment Boundary（严格执行：线下开发、线上生产）**：
  - **线上生产（Online / `runtime`）**：`https://your-tenant.feishuapp.com/app/app_your_miaoda_app_id` + 线上库（`--environment online`）+ MCP `miaoda-procurement`（大文件脚本默认 `--env online`）。**唯一正式生产环境**，日常真实采购业务、团队协作与数据录入全部在线上完成；严禁把开发试验、临时测试数据写入线上，代码与表结构变更必须走完本地验证、`git push`、`+db-env-diff`/`+db-env-migrate` 与 `+release-create` 正式发版流程。
  - **线下开发（Dev / Local）**：本机 `npm run dev:local`（`http://localhost:8080/app/app_your_miaoda_app_id/`）+ 开发库（`--environment dev`）+ MCP `miaoda-procurement-dev`（脚本显式加 `--env dev`）。**仅用于功能开发、改版调试与自动化测试**，不再承载正式采购生产数据；所有数据库迁移与破坏性测试一律先在 `dev` 验证通过后再推线上。

## 产品原则与开发顺序
- 做通用采购管理工具。普通 Excel 用户能直接上手，重点是设备需求、供应商、询价全过程和跟进效率。
- 每次设计都问采购负责人提出的三个问题。它能不能让你少填一次资料？它能不能让你少找一次东西？它能不能让你少记一件事情？
- 先问这件事能否用现有操作完成。单条与批量、手工与 AI、不同入口办理同一件事时共用规则。默认界面只留常用动作，需要时再出现相关操作。精简不能让查看变成修改，也不能让保存草稿等同于对外已发。
- 五条交互原则
  1. 能直接在表格完成的操作，尽量不弹窗。
  2. 已经输入过的信息，后面不再重复输入。
  3. 系统能够计算出来的信息，不让人手动维护。
  4. 简单的事情直接做，复杂的信息需要时再展开。
  5. 允许资料不完整，提供多少就记录多少。未知保留为空，不猜技术数据。
- 设备项是需求与报价的关联单位。日常跟进围绕同一项目内某家供应商的某次询价展开。分包可选，待办从原记录汇总，设备和供应商视图共用事实。
- 先有项目设备，再录设备报价。保留原函，跟进以最新一版实际报价为准。未报不自动生成催办。电脑与平板共用界面，关键操作可触摸，无需悬停或组合键。
- 界面先让人看明白「现在看什么、能做什么、点完会怎样」。数字可以直接定位明细，缩放与返回保留位置。手势有可见的替代操作，关键动作不藏在手势里。以普通采购员无讲解能否办完为验收依据。
- 接收正式标准化清单。保留已有采购编号，缺号支持自动生成。原始清单标准化另行规划，不在录入时增加技术评审或审批步骤。
- **反过度设计守则（四步极简主干）**：系统只围绕四件事服务——① 标准清单发询 → ② Skill 读报价书与技术协议，提炼数据并列出偏差与待澄清 → ③ 过程记录与微信/电话/正式函三渠道澄清 → ④ 唯一主比价表比价、导出 Excel 与定标。已永久拆除人工「技术审查/技术结论」、第二比价快照页（`ComparisonPanel`）及网页函件模板编辑器（`LetterStudio`）；严禁未经用户明确要求新增审批门禁、平行重复视图，或在界面直接暴露晦涩内部机制术语（如「评审依据」「原表核验」「录入更正 #N」「锁版本」等）。
- 产品与交互按 [工作台施工图](docs/WORKBENCH.md) 开发。先读对应场景和验收例，再动代码。需求或交互改变时先修图，注明哪些已确定、哪些仍是建议。不要把建议当作已授权的功能。
- 实现时保留已有数据与历史。用施工图中的具体操作验证，记录实际结果、未验证项与偏差。完成后同步项目进度，涉及技术契约再更新架构和测试文档。

## 2. Commands & Workflows
- **Start local dev**: `npm run dev:local` (runs Vite `:8080` + NestJS `:3000`; pulls Miaoda cloud DB creds into `.env.local`).
- **Apply DB migration (DDL / functions)**:
  ```bash
  lark-cli apps +db-execute --app-id app_your_miaoda_app_id --file ./database/migrations/<file>.sql --dry-run --as user --format json
  lark-cli apps +db-execute --app-id app_your_miaoda_app_id --file ./database/migrations/<file>.sql --yes --as user --format json
  npm run gen:db-schema
  ```
  Always re-read `server/database/schema.ts` after `gen:db-schema`.
- **Verify**: `npm test && npm run test:e2e && npm run lint`. Do **not** run `tsc -b` or manually emit into `dist/`.

## 3. Miaoda Platform Hard Constraints
- Local dev runs code locally against **remote Miaoda Beijing PostgreSQL** (`~60 ms` TCP RTT). `@lark-apaas/nestjs-datapaas` wraps every standalone Drizzle query in `BEGIN → SET LOCAL identity → SQL → COMMIT` (**~250 ms per SQL**, pool `max: 7`).
- **NEVER** use Drizzle `db.transaction()` in business code.
- **NEVER** use `DO $$ ... $$` anonymous blocks in SQL migrations.
- **NEVER** modify `server/main.ts`, `server/modules/view/`, or `client/src/components/business-ui/**`.
- Use `CREATE OR REPLACE FUNCTION ... LANGUAGE plpgsql` for multi-statement atomic writes (`v2_cmd_*`) and single-roundtrip read models (`v2_qry_*`, `STABLE SECURITY INVOKER`).

## 4. Domain Fidelity Red Lines (Never Regress)
1. **Lossless item revision**: Editing quantity/unit/name MUST preserve existing structured `specs` (especially `design_institute` source), `sourceNote`, and `documentLinks` unless the user explicitly edited them.
2. **Lossless quote editing**: Editor round-trips MUST preserve all `QuotePricingRole` values (`included_in_line`, `info_breakdown`, etc.), `commercialConditions`, and per-item `coverageRole`/quantities.
3. **Single money rounding source**: Both frontend and backend MUST use Half-away-from-zero BigInt rounding via `shared/money.ts` (`decimalToMinorString`) / `server/domain/money.ts` (`decimalToMinorBigInt`). Never use JS floats for money; never coerce blank/invalid numbers to `0`.
4. **Comparison authority**: Use the supplier’s original total and quote lines across views and exports. Never recalculate an offer from matched, shared or filtered items. Per-item ranking (`v2.5` full-participation ranking with risk flags), currency conversion (isolated per column), and independent combination/award blockers are computed authoritatively in `shared/comparison-engine.ts` (`CURRENT_CALC_RULE_VERSION = 'v2.5'`; `v2.3`/`v2.4` snapshots strictly isolated by whitelist; `server/domain/comparison.ts` is a 2-line re-export proxy); web UI and Excel export must stay 100% identical, while native App MCP (`server/mcp/`) focuses on routine CRUD/entry/clarifications and strictly excludes comparison and award tools.
5. **Write safety**: All mutations require optimistic locking (`expectedLockVersion`), stable `idempotencyKey` (exclude dynamic server timestamps from `payloadHash`), and `retry: false` on frontend mutations.

## 5. Mandatory Delivery Gate (Before Marking Any Feature Done)
1. `npm test` (unit) + `npm run test:e2e` (real PG) + `npm run lint` (oxlint + server/client typecheck + stylelint) all pass with **0 errors**.
2. **Performance budget** (verified via `logs/server.log` + real browser click-through on `http://localhost:8080/app/app_your_miaoda_app_id/`):
   - Core screen endpoints: **≤ 1–3 SQL queries per HTTP request** (target **1 SQL** via `v2_qry_*`).
   - Warm local-to-cloud API response: **≤ 1.0 s**; browser click-to-interactive: **≤ 1.5 s**; cached back-switch: **≤ 150 ms**.
   - Browser console errors = **0**, HTTP 4xx/5xx = **0**.
3. Keep `docs/USER_GUIDE.md`, `docs/WORKBENCH.md`, and `docs/architecture-v2.md` aligned with shipped behavior.

## 6. Sub-Rules & Living Docs
- Backend rules: `server/AGENTS.md` | Frontend rules: `client/AGENTS.md`
- Philosophy & user guide: `docs/PHILOSOPHY_AND_DESIGN.md`, `docs/USER_GUIDE.md`
- Architecture & test playbook: `docs/architecture-v2.md`, `docs/testing-playbook.md`
