---
name: miaoda-procurement
description: 小星星采购过程管理平台唯一系统操作驱动（全生命周期 MCP 读写：项目/供应商档案、标准设备清单导入、分包、首轮与多轮发询、大文件受控上传、强类型报价预览-确认-入库、写后核验与人工审核后的三通道澄清登记）。由设备清单标准化技能与审标技能按需调用，或直接执行日常系统操作；绝不替代网页人工比价与定标。
---

# 小星星采购过程管理平台操作驱动（Miaoda Procurement）

本技能是面向小星星采购过程管理平台的**唯一操作层**：上游技能 1（标准设备清单入库）与技能 2（审定后的报价、参数与问题入库、澄清外发与回函更新）均通过本技能落库；采购负责人平常查项目、管供应商、开新轮询价、登记澄清或核对回执时也可直接调用。

> **唯一边界**：比价分析与正式定标必须在网页工作台由采购负责人人工完成，严禁在本地新建或维护 Excel 比价总表，也严禁在未核对原件时替厂家录报价。
>
> **双环境隔离（线上为主、本地调试按需）**：四套采购技能与 MCP 插件实体唯一存放在妙搭项目（业务资料目录不留任何 `.agents/` 副本或配置）。MCP 通道按环境严格隔离——线上生产通道为 **`miaoda-procurement`**（唯一正式业务环境），本地开发调试通道为 **`miaoda-procurement-dev`**（仅在用户明确说明“本地调试/开发库测试”时使用）。调用 `mcp_call.py` 时，脚本自动识别妙搭项目中的插件配置，正式业务直接用 `--env online`（无需手拼 `--mcp-url`），本地调试显式加 `--env dev`，严禁混写。

## 四条铁律

1. **先查身份与生命周期顺序**
   - 任何写入前先调 `project_search` 拿到 `projectId`、当前权限与 `lockVersion`（`viewer` 严禁写入）。
   - 严格按顺序推进：`project_save` / `supplier_save` → `item_import_batch`（`preview`→人工确认→`commit`）→ `package_manage` → `inquiry_invite`（第 1 轮）或 `inquiry_next_round`（第 2/N 轮，正式外发须 `channel="letter"` + 实发函件附件）→ `document_upload_controlled` → `correspondence_record` → `proposal_create`（仅首报建 `S1`）→ `quote_publish_verified` → `quote_verify`。
   - **整版向前、不拆多方案**：同一厂家同一轮默认永远只走唯一主方案 `S1` 往前升版（`v1 → v2 → v3`）——厂家本次交什么就录什么，不自建 `S2` 拆品类，也不替厂家拼补旧单。发布新版本后，当前待办与澄清只认当前激活版本（最新版），旧版偏差与待澄清留存历史只读回看。
   - 厂家主动改价、换协议或补参数，必须诚实登记 `correspondence_record(eventType="supplier_update", requestId=null)`，严禁虚构澄清；误登且未引用时用 `action="undo"` 撤销。

2. **大文件上传与 Word 预览走本地安全辅助脚本**
   - 文件 `<= 10 MiB` 可直接调 `document_upload_controlled(kind="original")`；大于 `10 MiB`（至 `100 MiB`）或本地批量/大包上传，统一调用本地辅助脚本 `tools/lib/miaoda/mcp_call.py` 完成自动分片暂存与服务端合并算真实 SHA-256。
   - Word 原件上传后，如系统需分页对照，可直接用 `tools/lib/miaoda/mcp_call.py upload-word` 一键转分页 PDF 并续传 `kind="review_preview"`（若 `inspect_quote_doc.py --out-dir` 已生成 PDF，加 `--reuse-pdf <pdf>` 直接复用避免重复转换）。
   - **供应商文件统一受看价权限保护**：凡挂到供应商名下的文件（报价单、技术协议、图纸、企业证照、单厂来往函件）一律默认受看价权限保护，上传时绝不传 `containsPrice=false`；仅我方项目级通用文件（设备清单、技术规格书等未绑定单厂的文件）对无看价权限成员可见。

3. **强类型报价入库：预演 → 原样展示确认 → 提交 → 核验**
   - 报价入库先组装精简强类型 `quote`（商务 6 项只填表头、不重复抄进 `fields`；单机仅提关键规格/材质/品牌/配套边界；待办严控为底牌空缺/矛盾/硬伤），直接调 `quote_publish_verified(mode="preview", quote=...)` 运行零写库预演。
   - **硬门禁与人话汇报**：给采购负责人展示预演或落库结果时，先用 **3–5 句采购大白话** 讲清“报了哪几台、含税总价多少万、最要紧的 2–3 个真坑”，严禁堆砌 `hasCoverDiff`、`verified_with_open_issues`、`S1 v1.r2`、`mathRole`、`containsPrice` 等研发术语；随后把服务端返回的 `previewSummaryMarkdown` **原样完整附在下方**，得到明确确认后再原样携带 `previewToken`、`idempotencyKey` 与同一份 `quote` 执行 `mode="commit"`。
   - 正式提交后立即调用 `quote_verify` 检查原件哈希、原表算术、表头税率/日期预警与回执完整性；遇到网络超时，**先调 `operation_status` 核实真实落库状态**，严禁盲目换 `idempotencyKey` 重试。

4. **澄清外发必须等人工审过、全量翻页拉取**
   - 报价发布完成即止，绝不提前生成澄清函。
   - 待采购负责人在网页工作台取消非问题并明确要求沟通/发函后，调 `review_tasks(invitationId=..., scopeKind="supplier", status="open")` **循环翻页拉全**，按指示整理电话提纲、微信清单或交由本地 M 样式导出 DOCX+PDF 澄清函。
   - 采购负责人确认已实际发出后，再调 `document_upload_controlled`（函件必填）+ `clarification_action(action="send")` 登记外发；收到纯文字解释走 `reply` + `verify`，收到修正报价/协议则关联该澄清 `requestId` 走完整入库换版流程，并保护已取消/已接受的人工结论不被误复活。

## 常用直查与寻源盘点入口

- 全局总览与待办盘点：`project_overview`、`inquiry_workspace`、`scope_get`（查看本轮发函清单、历史参数规格与只读已有参数标签参考）、`follow_list`、`review_tasks`。
- 详情与回执追溯：`quote_get`、`quote_verify`、`document_list`、`operation_status`。
- 清单升版同轮变更发函：纯清单变更重报优先用 `document_upload_controlled` + `inquiry_manage(action="confirm_scope", channel="letter")` 在原轮次登记范围修正并关联实发函件（传 `expectedPrevScopeId`，外发函件/清单 `documentLinks` 省略 `purposes`）；厂家回函改报时用 `correspondence_record(direction="inbound", eventType="inbound_files", requestId=<scope_change 往来ID>)` 挂接后走标准入库换版；合并技术澄清时走 `clarification_action(action="send", channel="letter")`，仅对实际随函更新的本厂已询设备传 `scopeUpdates: [{projectItemId, itemRequirementRevisionId}]`，省略 `inquiryQuantity` 沿用原询价量。普通澄清和厂家主动更新不改变范围。
- 单一供应商缺口简报：盘点跨项目仅 1 家有效报价/对口厂家的设备缺口后，调用 `tools/lib/inquiry/generate_sourcing_brief.py --config <brief.json> --outdir <dir> --verify` 一键输出 1 页纯灰度 M 样式找厂简报（绝不泄露任何已有报价金额或内部系统信息）。
