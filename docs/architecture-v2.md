# 小星星采购过程管理平台 V2 架构与数据契约（算账口径 v2.5 · 原生 App MCP）

## 0059~0066 单厂范围、选定后换版、逐项认可、补协议不升版与无价权限收口

- 编译报价、登记来件不写范围。澄清实发可带 `scopeUpdates: [{projectItemId, itemRequirementRevisionId, inquiryQuantity?}]`，仅接收原单厂已询设备及当前修订。省略数量沿用前次约定。合并发函产生一条带澄清引用的实发 `scope_change`。未锁定、仍为最新且无后续引用时可撤回，范围回到前一封。
- `POST /api/sourcing/projects/:projectId/invitations/:invitationId/accept-list-change` 与同目录 `revoke-list-change` 共用看价写权限、幂等键、`proposalVersionId` 及非空 `items: [{ projectItemId, expectedRevisionId? }]`，兼容非空 `itemIds`，两种输入互斥。认可比当前需求，停用用 `inactive_acknowledged`；撤销比已认可值，活跃定标已引用该版本该项该修订时拒绝。
- 激活版本待办隔离（`0060`）、存储路径与无价 RLS 堵漏（`0061`）、后补技术协议直接补进本版不升版与版本独立只读历史（`0062`）、整表导入单事务原子化 `v2_cmd_commit_import_items`（`0063`）、所有挂供应商名下文件统一按看价权隔离（`0065`）及 `v2_qry_version_evidence` 无价快照商业条款过滤加固（`0066`）。

## 0042 报价来源及前版（含 0043，dev 已迁移）

- `POST /api/sourcing/projects/:projectId/invitations/:invitationId/correspondence` 接收 `supplier_update`，基于当前邀请锁、目标方案和已发范围登记，并要求摘要、幂等键和受保护原件。追加同批资料传 `inbound_files` 和 `supplementTo`，继承主件方案与范围。两者均不传 `requestId`。撤销向同一路径追加 `/:correspondenceId/undo`，提交 `expectedLockVersion`、`idempotencyKey`、`undoReason`。仅原登记人或项目负责人可办理，均需写入和看价权限。
- 发布先锁邀请再锁方案。变更说明按实际分配的外部号和录入修订强制校验。可选 `expectedPreviousVersionId` 比较当前方案最新记录，显式 null 表示期望首报，省略时保留旧请求散列。更正以 `baseVersionId` 定位同一外部号的最新录入。历史版本的未知前版保持 null，不按时间推算。
- `requestId` 只指向发出的要求，`previousVersionId` 只指向当时直接继承的记录。更正继承原外部版本的两条关系。新交原件关联主件或其直属补件，沿用原件逐一核对同方案前版正式挂接与用途。同 SHA 和用途重复上传无法充当修正件。
- 原表键保持 `proposalId:sha256`。预演返回 `originalStatus`（`registered` 可复用、`unregistered` 需登记）。同键异稿拒绝。正式版按版本 ID 写入 `quote_verified`，固化前版、触发方式、变更说明、文件来源和当时已映射到报价行的参数。后续办理修改的摘录不回写快照。仅有看价权的成员可见主动更新与其补件，工作区单列 `cancelledCorrespondences` 供追溯。

- 单厂工作区在同一条 SQL 内复用工作区权限，只有看价成员水合 `quote_verified.snapshotFields`。空数组是有效发布基线。`shared/version-diff.ts` 按两侧快照是否存在返回 `snapshotFields`、`mixed` 或 `agreement`，逐侧回退到工作摘录。仅按 `previousVersionId` 比同项目、同邀请、同方案的前版。采购项、合报集合、已对齐父项内的唯一子项按层匹配，行号仅解析单内父项。
- 实时比价列复用现有版本的 `triggerType` 和 `recordChangeNote`，保存冻结场景时去掉这两项。冻结下钻独立渲染。差异不进入比价计算，不补载全项目历史。筛选计数按变化行去重，另计删减行、整单字段、移除文件及未归行的新件。仅总价发生变化时记一项。

## 0037 历史基线

> **0037 规模速览**：37 个数据库迁移（`0001`–`0037_phase1d_documents_and_operation_receipts.sql`）、**30 张** `pgTable` 窄表（全表启用逐动作 RLS，116 条 `authenticated` 策略，0 条 `USING (true)` 遗留）、**37 个** `v2_cmd_*` 原子写函数、**14 个** `v2_qry_*` 聚合读函数、8 个业务 Controller（+ `view.controller.ts`）、**22 个原生 App MCP 工具（13 读 + 9 写）与 5 个内置 MCP Skill**（`server/mcp/`）。算账引擎唯一实现为 [shared/comparison-engine.ts](../shared/comparison-engine.ts)（`CURRENT_CALC_RULE_VERSION = 'v2.5'`，`v2.3`/`v2.4` 历史快照由白名单严格隔离）。

## 原生 App MCP、v2.5 全量直排、30 表 RLS 与受控上传（0034 至 0037）

- **v2.5 三层解耦与缺技术协议直通（`0034`）**：价格排名（`rank` / `rankAmountMinor` / `lowestVersionIds`）、醒目风险牌（`riskFlags`）、组合阻断（`combinationBlockers`）与定标门禁（`awardBlockers`）彻底独立；单厂缺外币汇率仅退出该厂排名；打通缺技术协议 5 关与 `0018` 改报链；`scope_items` 冻结 `snapshot_item_code`/`snapshot_parent_id`/`snapshot_sort_order`；`issues[]` 支持正交 `scopeKind`。
- **极简两档权限与全 30 表逐动作 RLS（`0035` + `0036`）**：操作权收敛为 `viewer` vs `editor`/`owner`（删项目/管成员仅 `owner`）+ `canViewPrice` 看价开关；封堵 `viewer` 建项目，落实首位 `owner` 原子初始化与最后一位负责人保护；为无看价 `editor` 提供已锁数量保护、锁定询价识别、修订附件保留与概览完整度最小授权防失明辅助函数。
- **受控原件 SHA-256、`review_previews` 写入与预演确认闭环（`0037`）**：新增 `POST /api/documents/upload` 与 `POST /api/documents/projects/:projectId/:documentId/review-preview`；触发器禁止含价降级与摘要篡改；新增服务端 `operation_preview` 回执（`v2_cmd_create_operation_preview` / `v2_cmd_verify_operation_preview` / `v2_cmd_mark_operation_preview_committed`）绑定载荷 SHA-256 并支持断线超时安全恢复。
- **原生 App MCP 层（`server/mcp/`）**：通过 `PlatformModule.forRoot({ mcp: { serverName: 'procurement-workbench', ... } })` 与 `ProcurementMcpModule` 提供 13 个只读工具与 9 个受控写工具（含 `quote_publish_verified`、`award_decide` 两阶段预演确认），以及 5 个内置 Skill（`server/mcp/skills/`）；全量复接既有 NestJS Service、权限守卫、乐观锁与幂等机制，供桌面 AI 与飞书内置 AI 共用。

## 完整性核验、算账引擎 v2.4、三渠道澄清与单轨契约（0029 至 0033）

- **三渠道澄清与复核守卫（`0032` + `0033`）**：澄清发送与登记回复支持 `letter`（正式函件，必附附件）、`wechat`（微信沟通，纪要或附件至少填一项）、`phone`（电话沟通，必填纪要、附件可选）；`reply` 动作未填或留空 `decision` 时统一默认 `pending`（进入待核实态 `replied_pending_verify`），拒绝非法决定值。

- **原表核验双步提交（`0029` + `0031`）**：
  1. 先调用 `POST /api/responses/projects/:projectId/proposals/:proposalId/original` 将独立转录的完整原表写入 `command_receipts`（`command_type = 'quote_original'`，校验 `documents.content_sha256` 与 `contains_price = true`）；
  2. 再调用发布接口，由 `v2_cmd_verified_publish(p, proof, preview)` 在 `rfq_invitations` 行锁内统筹：预演时完整跑通写入并回滚；正式提交时在同一事务调用 `v2_cmd_publish_receipt`（带 `receipt`）或 `v2_cmd_publish_with_specs`，并写入 `command_receipts`（`command_type = 'quote_verified'`）。若存在仅关联旧报价行且无稳定 `itemIds` 的未结阻塞限制且新版未重新关联，`0031` 直接拒绝发布。
- **锁定前完整性闸门（`0030` + `0031`）**：`v2_cmd_verified_awards` 在持有项目锁的同一事务内检查 `quote_verified` 凭据、商务条件、必配依赖、拆量与重复选用；未通过原表核验或带 `integrityHold` 的版本禁止参与最低价排名、组合试算与锁定。
- **待办治理与只读任务（`0031`）**：新增 `v2_cmd_delete_unissued_task`（仅允许删除 `status='open'`、未发未办、无回件/附件/评审决定且非 `issueKey` 的手工误记待办）；更新 `v2_qry_review_tasks` 与 `v2_cmd_resolve_clarification`（禁止绕过工作台直接办结带 `issueKey` 的 Skill 评审问题）。
- **第七期共享核心模块（`v2.4`）**：实时比价、历史冻结快照只读重演、Excel 双表导出与前端比价表统一收口至 `shared/comparison-engine.ts`（`evaluateComparisonMatrix` + `CURRENT_CALC_RULE_VERSION = 'v2.4'`）、`shared/quote-graph.ts`（`VersionLineGraph`）、`shared/quote-coverage.ts`、`shared/money.ts`（BigInt Half-away-from-zero 唯一真源）、`shared/date.ts`（上海时区）与 `server/domain/dto-validation.ts`；写入口全量校验 `minorUnit`（`0–4`）与参数合法性。
- **UUID 管道边界**：6 个主业务 Controller 的 81 处 UUID 路径参数统一使用 `ParseUuidNotFoundPipe`（404）；`letters.controller.ts` 使用 `isUuidString`（400）；`review.controller.ts` 仍使用 `ParseUUIDPipe`（400）。

## 合报与原件证据

Skill 的 share.groupCodes 与原行一同进入 receipt.origins。仅供厂家明确写出多个工位且已核实发函全号的合报。服务端同一条 SQL 先核所有编号均在项目与当轮快照内，再调用原发布函数。一个原行可有多个阅读位置，树上保留一份原价，其余位置引用。询价范围可以看到厂家答复。比价及资金分配仍要求实际 itemLinks。问题引用绝不自动转供货。

Skill 正式提交前用独立原表逐项核对行数、原序、编号、数量、单价和合价。任何一项归属不明，或原报与提交内容不符，整份停止。对有问题的报价先报告并取得采购员的处理意见。禁止过滤原行后清空 coverTotalMinor、重算小计再发布。

历史 evidenceCode 仅指明空号增列在原件的哪一段，不能作为新收件参数。无对应依据的旧原行附在技术审查中。新收件拦截未挂接原报，旧数据可读。原件与采购编号核对、金额构成及页码共用一个说明区。

## 性能与需求导向评审（0025 至 0028）

业务定义及字段见[响应评审与办理](RESPONSE_REVIEW.md)。0021、0022、0024 为早期基础函数/接口（现 `0024` 的 `v2_cmd_publish_receipt` 已统一由 `0029/0031` 的 `v2_cmd_verified_publish` 包装调用）。0025 在发布报价的同一事务写入问题、关联和回执。0026 按问题实时重算限制并校验逐项单位等价。0027 保存项目 evaluationBasis，新发询或变更通知确认时保存快照，旧函的空值表示没有历史快照。禁止按旧行状态推断偏差。

**设备问题的栏目。** 新收件由外置 Skill 在设备级 `issues[].group` 提交 `line | params | aux | supply`，整单不填。栏目沿用字段分组，保存在 `clarifications.review_context`。前端优先读取关联字段的栏目，再读问题栏目。兼容无栏目旧记录，技术类暂放参数，其余暂放供货。引用同一问题的多行共享同一 ID。

历史数据用 `POST /api/sourcing/projects/:id/review/issue-group` 仅补一次缺失栏目。要求项目写入及价格权限，匹配项目、询价、报价版本、待办、并发版本，限未锁询价中未办理且未归类的 Skill 问题，整单只补 quoteSection，设备只补 group。原子更新栏目、重放标记并递增并发版本。同一请求重试返回原 ID，冲突时不覆盖。无需迁移表结构。

0028 调整 `v2_cmd_agreement_review` 的字段归属校验，不改表结构。工况 group=line 允许实际报价行 ID 或共用空 ID。整单摘录存空 ID 和 quoteSection，整单待办以 wholeOffer 及相同的 quoteSection 归类。commercial 和 technical 分别在商务条款和技术审查呈现。未归类历史整单待办保留整单入口。报价与比价均在 reviewContents 中剔除整单摘录，防止重复落到设备。

1. 项目留评审依据，随发函保留快照。外置 Skill 生成结构化问题，系统校验关系与权限。扩展 shared/review.ts、server/domain/receipt.ts 和发布命令。保留原有单行建议，增加可关联多条证据行、多个目标编号和整单问题的 issues。行号解析为本版真实 ID，无号也可明确受影响对象。关联目标不等于分配金额。
2. 发布与建待办同一事务。复用 clarifications 和引用，返回稳定问题键到待办 ID 的映射，预演只返回拟执行结果。校验项目、询价、版本、原件、价格权限、幂等和并发。重试、换页和合并不产生重复。更正只更新可变摘录，保护已经引用的原值和人工处理，不用删除待办来解开更正限制。
3. 统一供应商工作台、任务查询和收件写入。允许 sent → replied_pending_verify → 核实后办结或继续跟进。实际回复、复核结果与是否可采用分别留痕。撤销恢复对应上一状态。允许同一澄清先收文字、后收改报，防止同一改报多次升版。未完问题按原关系跨版可查，新版重新判适用性。
4. 统一比较、组合、锁定命令及结果导出的判定依据。用有效要求、覆盖量、经确认的单位换算、价格组成、未决影响和处理结论判定。recordedLevel 留存原录入状态，deviationLevel 为有效限制。一项整单条件可影响多行，统计偏差须按待办 ID 去重。原状态、归属状态、建议数或办结标记均不能独立放行或否决。锁定时在事务内重查，旧客户端不能绕过。保留旧接口兼容和独立的金额、权限、锁定检查。

## 一、采购范围与技术边界

1. **核心领域主轴**：以**标准化项目需求条目（`project_items` + `item_requirement_revisions`）**为采购需求的稳定锚点，解耦**多套候选分包视图**、**单供应商独立实际询价范围**、**方案 × 完整版本报价（含 M:N 覆盖与不可拆整套价）**、以及**只读采购组合快照**。
   - 运费、整单折扣、往来函件、整体商业条件等不强迫挂在虚假条目上。
2. **标杆借鉴边界**：
   - **生命周期与术语**：参考 Oracle Fusion Cloud Sourcing（区分同轮多方案、同轮修订、需求修订、开启下一轮）；**供应商独立实际范围与单厂追加**按本公司真实业务独立建模（不照搬 Oracle 广播式 Amendment）。
   - **条目修订与组合视角**：参考 LightSource（条目/修订/报价/组合概念）与 Keelvar（价格与折扣带成立条件，一期不用求解器）。
   - **界面与过程总控**：参考 ProcurePro（项目采购进度总控表，拆开四项进度并标明“当前等谁”）与 BuildingConnected Pro（一厂一列并排比价、现场打开原件对照）。
3. **技术底座**：妙搭 Fullstack（NestJS 10 + Drizzle ORM + PostgreSQL 17.5 + React 19 + Vite 8 + Tailwind v4 + shadcn/ui + ExcelJS + Dataloom）。
   - 妙搭公网代理禁止客户端 `db.transaction()` 且拦截客户端 `WITH ...` CTE，但实测 **100% 原生放行 PostgreSQL 服务端 PL/pgSQL 原子函数**。跨表核心业务命令全部收口至数据库级原子函数执行（现计 **32 个** `v2_cmd_*` 与 **14 个** `v2_qry_*`，带乐观锁、幂等键+内容摘要、跨表一致性校验、异常整句自动回滚）。

## 二、五大表组（现计 30 张窄表，`server/database/schema.ts`）

1. **主数据与需求锚点**：`projects`、`project_members`、`suppliers`、`supplier_maintainers`、`project_suppliers`、`project_items`（含 `item_kind: demand | group`）、`item_requirement_revisions`（需求原文/数值/单位/参数/工况唯一真源）。
2. **多套分包视图**：`package_plans`、`packages`、`package_items`（同方案内 `UNIQUE(plan_id, project_item_id)`，不同方案自由重叠）。
3. **询价、往来与累计范围**：`rfq_rounds`、`rfq_invitations`、`rfq_event_suppliers`、`correspondence`、`scope_items`、`letter_templates`。
4. **方案、双号整版与报价覆盖**：`supplier_proposals`、`proposal_versions`（不可变整版 + `entry_revision`）、`quote_lines`、`quote_line_items`（M:N 覆盖）。
5. **原件、澄清、评审、定标与回执快照**：`documents`、`document_links`、`clarifications`、`clarification_refs`、`review_records`、`agreement_reviews`、`review_previews`、`purchase_awards`、`comparison_scenarios`（只读冻结快照）、`command_receipts`（幂等与 `quote_original` / `quote_verified` 凭据）。

## 三、前后端六域四入口骨架

- **跨端共享计算域 (`shared/`)**：`comparison-engine.ts`（`v2.4` 唯一比价引擎）、`quote-graph.ts`（版本行关系图）、`quote-coverage.ts`（覆盖与组价汇总）、`money.ts`（BigInt 精度唯一真源）、`award-math.ts`、`equipment-tree.ts`、`date.ts`、`review.ts`、`requirements-grid.ts`、`supplier-requirements.ts` 及 `contracts/*.ts`。
- **后端纯领域与校验域 (`server/domain/`，13 文件)**：`quantity.ts`、`money.ts`（委托 `shared/money.ts`）、`comparison.ts`（仅 2 行薄代理，转出 `@shared/comparison-engine`）、`dto-validation.ts`、`document-purposes.ts`、`uuid-validation.ts`、`equipment-hydration.ts`、`excel-import.ts`、`item-specs.ts`、`letter-export.ts`、`quote-integrity.ts`、`receipt.ts`、`index.ts`。
- **后端 6 大职责模块 (`server/modules/`)**：
  1. `project-requirements`（项目、供应商、条目与需求修订、标准 Excel 模板导入、多套分包）
  2. `sourcing`（询价轮次、往来收发、累计范围、函件模板、协议摘录及澄清办理）
  3. `responses`（供货方案、草稿续录、双号整版原子发布、内部记录修订）
  4. `evaluation`（澄清闭环、独立审查、统一组合校验、只读比价快照）
  5. `documents-auth`（Dataloom 原件元信息、同源预览、统一 `AccessGuardService` 授权闸门）
  6. `reporting`（防假进度总控表、Excel 并排比价导出）
- **前端 4 大工作入口 (`client/src/pages/`)**：
  1. `projects` / `overview`（公司项目入口 + 项目概览总控进度表）
  2. `items`（标准化清单树、模板导入与多套分包方案）
  3. `workbench`（询价记录与比价表共用报价工作区，支持原件对照、收件、录单、澄清、待办与采购组合）
  4. `suppliers`（公司级供应商库与跨项目往来）

## 2026-12-17 变更 · 当前实报和比价

- `0008_v2_follow_latest_quotes.sql` 更新开轮与比价读取函数。新轮按上一轮活跃方案的最新发布实报带入，前端传 `expectedQuoteVersionIds` 检查预览后的变动。未发草稿不使上一轮失效。原函范围、历史版本独立保留。
- `selected_union` 按明确所选版本的实报取并集。`custom_items` 未指定列或设备时可读取项目当前候选与在用清单。总表用 `currentResponse` 和过期检查确定当期回件。设备修订影响可比和锁定资格，不能消除实报行或改写金额。按厂家去重，报价家数和可比家数分别判断，不推断厂家能力。
- 原单项数与总价由 shared/quote-coverage.ts 按单份版本读取，历史快照同样不使用范围小计。实时自选设备导出按同一范围过滤第二张台账，保留无设备关联的公共费用。

## 2026-12-17 · 需求与决策事务

- 0009 的 `v2_cmd_requirement_sheet` 批量保存设备和修订，校验原版本，保留附件与来源。旧工况字段继续使用。新增条目在规格 JSON 中保留 section、format 和 cells，表格同时提供文本值。0014 项目字段别名仅作用于相同设备分类和技术栏，不改原数据。内部工作簿按编号记录结构，对外版去掉内部备注及映射表。
- 0011、0013、0015、0016 保留原函、分厂询价数量和联系记录。后续按实际发出且有效的轮次读取，项目需求数量与每厂询价数量分离。按厂登记分开提交，单厂新轮与新范围由 `v2_cmd_adjusted_round` 在一次事务内处理。
- 0012、0017 由 `v2_cmd_publish_checked` 串行检查报价发布和决定。内部纠错沿用原范围。厂家更改价格需新报价件，更改技术说明或规格需新技术件，范围修正需两类新件。文件用途由人登记，未解析文件正文。
- 0010 的 `purchase_awards` 保留原决定及撤回情况。有效行按同厂同事项限制唯一，按设备合计占用。锁定前事务核对需求版本、报价版本、原件、余量与承诺，改锁冲突整体回滚。试算存在浏览器会话内，仅显示分币种设备小计，不参与后台比价排名。

## 2026-12-18 · 设备进度与草稿归属

- `GET .../projects/:id/items` 仍一次 SQL。外层 SELECT 兼容平台读代理。主清单查询先解析项目权限，仅有看价权的成员获得可选 `progress`，不返回报价金额或文件。sent、quoted 为去重厂家数，pending、history、locked 分别指待发草稿、历史范围和有效锁定记录。无权限时省略整个对象。
- 进度由 `item-progress.ts` 按项目与逐项引用计算。报价须属当前有效轮次、方案最新版及本次发询范围版本，排除过期及需求修订不符，接受有效整套、已含、免费和带价供货行。该逻辑须与比价和跟进同步测试。主配分别计数，不分摊金额。
- 每行设备和三类技术资料共用一份 Row。清单本机草稿结构兼容。报价本机草稿在用户、项目、询价之下增加方案 ID，并存最后编辑键，旧版按询价的草稿在新副本写入后迁移。新增方案、切换方案不删除其他草稿。

## 发函和回复的关联（0018）

- 询价范围由 basedOnScopeCorrespondenceId 指定。requestId 指向本次已发要求，可能是发函、修正、澄清或我方电话要求。primaryCorrespondenceId 指向本次厂家主来件，supplementTo 指明补件归属。旧版仅按已有范围、来件关联展示，不以时间相近推断来源。
- 登记来件与发布正式版本分别由 v2_cmd_record_correspondence、v2_cmd_publish_checked 校验，版本插入触发器再校验同轮、时序与同方案重复使用。发函、内部备注、草稿、附件和更正分别处理。工作台树只补充事件索引，不传全文和报价行。历史范围在选中后按函查询。

### 厂家技术资料与发函设备
- 发函清单读取 scope_items 对应的 item_requirement_revision_id，工作区和历史接口均通过 parseSpecs 取得当时的 snapshotSpecs。单厂工作区仍为一次 SQL。
- 0019 增加 quote_lines.supplier_requirements，存放独立的工况原文和 ItemSpecParam 数组。v2_cmd_publish_with_specs 在同一事务调用 v2_cmd_publish_checked，再写本次新建的报价行，重放跳过写入。无看价权不返回厂家技术资料。读旧行时沿用 techNote 和 conditionNote，无批量回填。
- 同一份厂家结构化内容投影为纯文本参数、工况和供货说明，供既有技术变更检查、比价和导出使用。我方需求与厂家数据只共享编辑和展示控件。

## 供应商问题和报价偏差的数据来源

| 工作台信息 | 读取依据 | 对应动作 |
| --- | --- | --- |
| 设备核实建议 | `agreement_reviews.sheet` 中的建议，缺少建议时可回显报价行偏差说明 | 确认转待办时写入问题并保留来源。仅查看不写入 |
| 厂家列「待澄清」 | [比价表](../client/src/pages/workbench/UnifiedComparisonTable.tsx)按展示行检查 `deviationLevel === 'pending_clarify'` | 办结问题不改厂家原报价或原偏差 |
| 供应商待办 | `clarifications` 存问题，`clarification_refs` 关联往来。[浮窗查询](../database/migrations/0022_agreement_review.sql)限定项目和 `scope_kind='supplier'` | [澄清命令](../database/migrations/0021_clarification_actions.sql)按原问题更新。手动结束与收到答复都可办结，区分时查结束理由和回件关联 |

## 项目函件与澄清（2026-12-19，开发环境）

- 0020 在项目内保存模板。可看价成员读取与导出，有编辑权限才能新增或修改。保存命令只接受通用措辞、名称、类别、标题和签发单位。供方、编号、日期、逐项内容属于本次导出。同名模板与版本过期会提示冲突。
- Word 由服务端生成 OOXML，PDF 只转换系统生成的文档。转换需要 LibreOffice 和中文字体，可设置 LETTER_SOFFICE。每次使用独立临时目录并清理，转换不可用时仍可下载 Word。模板和导出文件都不代表已发。正式澄清归档实际发件。
- 0021 在供应商询价上锁定并校验版本。登记、收件、补证、手动结束和撤销经 v2_cmd_clarification_action 提交。每次答复只办结这次选中的原问题，保留未答项。补证归原澄清，不再新增一条独立要求。无后续引用的本流程误收件可撤销，业务列表恢复，同时保留系统内部的防重回执。
- 文件上传和资料登记早于业务命令，独立于数据库事务。关联附件、写往来和改待办在同一事务内。若业务保存失败，已登记的文件可能还在项目资料中。锁定按项目、询价事项、供应商判断，跨轮保护往来、问题、方案、版本、审查与相关附件关联的新增和更新。
- 后续合同可复用通用正文与文件导出。合同编号、签约双方、选定的采购范围和金额、签署定稿、变更与履约需独立管理，不随模板变更。

## 协议评审与原件定位（0022、0023）

- 报价的原始承诺与采购评审摘录分开存储。每个报价版本至多一份 agreement_reviews.sheet，按报价行和字段标识读取，整线字段的 lineId 为空。修订由数据库保存改前值、原出处、操作者及时间。供应商实质变更仍走报价版本流程。比价计算、Excel 和冻结快照只用原报。
- 实时比价按当前项目和所选版本批量读取工作摘录（POST review/comparison）。服务端校验项目成员与看价权限，单次查询返回本项目对应版本，不下发修订历史。报价与比价按同一规则合并整线和本行字段。比价格只读，修订回报价单办理，保存后刷新相关项目缓存。
- 核实建议必须经人确认。手工记事和建议转入都写 clarifications，review_context 保存版本、行、可选字段、记录当时的值和多处引用。点位是原件页内横纵百分比，页序从 1 开始。跨设备回件按原澄清关联，默认勾选仍在等回的事项。只办结实际选中项。调用原有澄清命令，保留电话要点、微信截图和书面附件规则。新命令锁定询价、校验版本与可见范围并复用操作回执。
- 从工作台单次查询读取当前轮摘录和待办。打开「全部」时才读取本项目供应商待办。PDF 和图片用同源原件，Office 使用 review_previews 中绑定 document_id 的不可变分页副本。建立副本需核验原件字节、SHA-256、页数和版式。换版须使用新文件标识，不能原地替换。接口仅向有价格权限的项目成员返回文件，缓存命中时仍检查访问权及副本标识。
- 暂未提供通用自动转换服务。没有分页副本的 Word 和 Excel 保留既有阅读方式，不能用文本段落号推算页码。对来源有误的修订件应在确认后更新摘录，已被摘录或待办引用的来件不允许按误收撤销。

## 报价原行与发函编号（0024；0029/0031 已收口至 `v2_cmd_verified_publish`）

报价发布接口携带 receipt 时必须明确 previewReceipt。服务校验原行、金额分配、引用和技术差异。现行路径先经 `POST .../proposals/:proposalId/original` 登记完整原表（`command_receipts` `quote_original`），再由 `v2_cmd_verified_publish`（`0029`/`0031`）在版本锁内调用 `v2_cmd_publish_receipt` 核对收发件、文件指纹、完整采购编号及发函修订，将 origins、fields、suggestions 按真实报价行 ID 一起存入 `agreement_reviews`，并写入 `quote_verified` 凭据。预演走完整路径后回滚，正式提交按幂等键重放。技术参考保留设备关联，不占供货价。无法唯一定位的原报价保留金额，不挂我方设备。原件实际文字、确认人的授权和技术含义仍须回查。

空号或错号经核对能唯一定位时，以 `reviewed` 保留原串、出处、核对理由和排除其他候选的依据，写入时核验发函与现行两版修订。状态固定为 `pending_clarify`，不参与最低价评选。完整有效编号和多号合报不得借此改挂。比价及导出用 `groupTotalMinor` 展示主机与分列费用合计，原单总额只加原行。

## 合报与厂家配套

同一原件行 order 可拆成多个报价行。原行在原表中只保留一次。拆出明细的 allocation.code 指向唯一发函编号，每行写入相同的 by 和 basis。对清单内项目用 allocated 并连接采购项。厂家补配用 extra 和 accessory，通过 accessoryParentCode 指向所属工位，不占主机数量。实际数量、单价和合价按原件核算。报价行上的原件金额仅用于核对，不做加总。
