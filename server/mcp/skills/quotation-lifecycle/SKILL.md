---
name: quotation-lifecycle
description: 受控上传供应商原件、以强类型结构化报价走 preview-confirm-commit 发布与核验报价，并管理人工审核后的三通道澄清与换版闭环。
---
# 报价入库、核验与三通道澄清闭环

- **受控上传原件**：`document_upload_controlled(kind="original")` 上传新交报价单与技术协议原件（`<=10 MiB` 内联直传，`>10 MiB` 至 `100 MiB` 用 `kind="stage_chunk"` 分片暂存后再服务端合并算真实 SHA-256；Word 原件可续传 `kind="review_preview"` 分页 PDF）；凡挂到供应商名下的文件均自动受看价权限保护，无需也不得手动降级；误传且未引用原件用 `document_delete` 清理。
- **标准入库流程（首报 `v1`、澄清改报与多轮换版通用）**：
  1. `document_upload_controlled` 上传新交原件；`correspondence_record` 登记来件（首报用 `inbound_files` 挂发函 `requestId`，清单变更重报回函用 `inbound_files` 挂 `scope_change` 的 `requestId`，澄清改报挂澄清 `requestId`，厂家主动改报用 `supplier_update` 且 `requestId=null`）。
  2. 首报尚无报价方案时，先调用一次 `proposal_create` 建立主方案 `S1`；后续换版一律沿 `S1` 整版向前演进（`v1 → v2 → v3`），厂家本次交什么就录什么，不再自建 `S2` 分品类或 A/B 平行方案（可省略 `proposalId` 自动沿用 `S1`）。
  3. 发布新版本后，当前待办、阻断与澄清拉取仅认当前激活版本（最新版），历史旧版本的偏差与待澄清保留在历史只读回看中，不再作为当前待办。
  4. 优先以精简强类型 `quote` 调用 `quote_publish_verified(mode="preview")`：服务端自动按 `itemCode` 解析设备 UUID 与修订号、校验 `inquiry_quantity`、检查清单外项与非计价机组行，并在事务回滚前返回 `previewToken` 与 `previewSummaryMarkdown`。
  5. 将 `previewSummaryMarkdown` 原样展示给人工确认；获确认后原样携带 `previewToken`、`idempotencyKey` 与同一份 `quote` 执行 `mode="commit"`。
  6. 写后调用 `quote_verify` 核对原件哈希、原表加总、表头缺失预警与回执完整性；断线超时先查 `operation_status`。
- **ERP 精简提炼与防重算规则**：
  - 6 项商务底牌（税率/发票、运费/交货地、付款方式、交货期、质保期、安装指导费）与落款日期 `quoteDate` 统一只填 `header`（不填 `validUntil`，不在 `fields` 重复抄写）；已写明的条件直接供横向比价，仅底牌空缺、自家前后打架/明显写错、高价必配件含不含不明或硬工况物理不达标才建待办（常规每家 2～6 条，禁用过度纠结）。
  - 原单内被主机打包包含的明细行标 `mathRole="included"`（报价行标 `included_in_line` 并指明 `includedInLineNo`），小计/汇总行标 `mathRole="subtotal"`，纯费用/运费行标 `separate_fee`（不计入设备覆盖）；单机仅提关键规格/材质/品牌档次/供货边界，多机打包可在差异项标明 `itemCode` 归属。
- **缺技术协议先入库 & 后补协议不升版**：
  - 厂家先交新报价单、技术协议尚未到时，可如实挂接新报价单先发布正式版（`v1/v2`），并绑定整单技术待办 `issueType="missing_technical_agreement"`（不得错误沿用旧协议；未补协议前定标仍受系统拦截）。
  - 后续收到技术协议且价格/清单未变时，先登记来件（若回应缺协议澄清则挂该澄清 `requestId`，若厂家主动补交则用 `eventType="supplier_update"` + `targetProposalId` + `basedOnScopeId`），再用 `publishMode="internal_revision"`、`recordChangeReason="doc_supplement"`、`primaryCorrespondenceId=<新收技术协议来件ID>`、`original={carryFromPreviousVersion: true}` 直接补进当前版本（例如 `v2` 仍是 `v2`，不强迫升成 `v3`）；系统校验价格与商务条款未变，并自动结案本版 `missing_technical_agreement` 待办。
  - 清单外另报项标 `partKind="outside"` 并强制挂面向厂家的待澄清事项；如服务端残留暂存草稿卡住发布，可先调用 `inquiry_manage(action="clear_quote_draft")` 清除。
- **人工审核后的三通道澄清与换版先读旧结论**：
  - 报价入库即止，**严禁在人工审阅前草拟或外发澄清函**。人工在网页端仅取消误报/可接受偏差后，再拉取 `review_tasks(invitationId=..., scopeKind="supplier", status="open")`（须翻页拉全）整理电话提纲、微信清单或正式澄清函。
  - 人工确认已发出后，通过 `clarification_action(action="send")` 登记外发（`letter` 必附实发函件、`wechat` 摘要或附件至少其一、`phone` 通话要点必填）；回复按 `reply`（默认 `pending` 待复核）+ `verify` 结案；设计院/内部待办用 `clarification_resolve`。
  - **版本独立与审前先读旧结论**：每版问题均独立落库、互不改写（旧版历史永久只读锁定）。换版重审 `v2/v3` 前，必须先调用 `review_tasks(invitationId=..., includeHistorical=true)` 读出旧版已被人工标记「不是问题（`mistake`）」或「接受偏差（`accepted_deviation`）」的结论；若新版未恶化则不重提，确有实质恶化才在新版提出并写明变化依据。
