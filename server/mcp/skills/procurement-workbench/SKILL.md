---
name: procurement-workbench
description: 维护采购项目、供应商库、标准化设备清单与分包方案，发起首轮及多轮询价，并查询项目进度、发函范围与操作回执。
---
# 采购工作台基础档案与发询维护

- **权限与先手检查**：所有查询与写操作均按当前登录飞书用户的项目角色（`owner` / `editor` / `viewer`）与看价权（`canViewPrice`）隔离。操作前先调用 `project_search` 获取 `projectId`、权限与 `lockVersion`；`viewer` 调用写工具会被服务端直接拒绝。
- **项目与供应商档案**：`project_save` 新建或更新项目（更新传 `expectedLockVersion`）；`project_delete` 仅限项目 `owner` 经人工明确确认后调用；`supplier_search` / `supplier_save` / `supplier_delete` 维护供应商档案（已引用供应商安全归档）。
- **设备清单与分包方案**：
  - `item_search` 查设备、修订号、规格与分组角色；`item_save_revision` 单条新增或修订（`metadataOnly=true` 仅调整位号/分组/启停而不涨修订号）；`item_import_batch` 先 `mode="preview"` 预检对外 9 列标准清单，人工确认后再 `mode="commit"` 入库。
  - `package_list` / `package_manage` 维护分包方案（`itemIds` 仅接受具体需求项，严禁绑定非计价 `group` 机组标题行）。
- **首轮与多轮发询**：
  - `inquiry_invite` 发起第 1 轮询价（支持 `includeAllActiveItems=true`、`sourcePackageId` 或显式 `initialItems` 与 `inquiryQuantity`）。
  - `inquiry_next_round` 发起第 2/N 轮询价（保留 `inquiryQuantity` 并自动结转上轮未决阻断待办；正式发出 `notifyImmediately=true` 及草稿转正须传 `channel="letter"` 并附实发询价函原件）。
  - `inquiry_manage` 维护邀请元信息与发函范围（清单升版同轮变更重报用 `action="confirm_scope", channel="letter"`，传 `expectedPrevScopeId` 防并发且外发函件/清单的 `documentLinks` 省略 `purposes`）；`inquiry_workspace` / `scope_get`（含 `snapshotSpecs` 与只读标签参考 `existingFieldLabels`）/ `follow_list` / `document_list` / `project_overview` 用于只读核对。
- **往来与超时核实**：`correspondence_record` 登记往来并返回最新 `invitationLockVersion`（主动改报须诚实登记 `eventType="supplier_update"`，误登且未引用可用 `action="undo"` 撤销）；网络超时先查 `operation_status`，切勿盲目更换 `idempotencyKey` 重试。
- **人工边界**：比价分析与正式定标仅限采购负责人在网页工作台人工完成，MCP 不提供比价或定标工具。
