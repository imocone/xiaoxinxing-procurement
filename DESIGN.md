# Procurement Workbench V2 · DESIGN.md

> **定位**：本项目前端视觉与交互唯一设计契约（与 [AGENTS.md](./AGENTS.md) 工程红线并列；详尽业务展示细节见 [docs/UI-COLORS.md](./docs/UI-COLORS.md)）。新增或调整任何前端页面前必读。

## 1. Overview
- **产品类型与主体系**：高密度工业/选矿厂设备采购比价工作台（React 19 + Tailwind v4 + shadcn/ui），主参考 **IBM Carbon 表格密度与行下展开 + 4px 间距刻度 + Microsoft List-Details + SAP Fiori 桌面/触控密度切换**。
- **核心使用者**：熟悉 Excel 的采购员与项目负责人，在电脑（`1272×787` / `1440×900`）与平板（`820×1024`）高频核对多厂报价、原件与澄清待办。
- **视觉基调（Precision Atelier · 精工深钢蓝）**：白底冷灰画布承担层次，单一深钢蓝（`#1E3A5F`）与交互蓝（`#1D4ED8`）承担主锚点与可点击链接，采用**风险优先语义色**；主比价表保留深石板压阵表头（`bg-slate-800`）配通透微描边徽章，打印态保持财务双底线。

## 2. Colors
所有自有界面色值严格来自 [client/src/index.css](./client/src/index.css) 的 35 个 `--m-*` 令牌及受控 `slate` / `zinc` / `blue` / `emerald` / `amber` / `red` 色阶（由 [tests/domain/ui-colors.test.ts](./tests/domain/ui-colors.test.ts) 强约束，禁止杂色与 `rose-*`）。

| 语义角色 | CSS 变量 | 色值 | 唯一用途 |
| --- | --- | --- | --- |
| 页面画布 / 卡片表面 | `--m-canvas` / `--m-surface` | `#F8FAFC` / `#FFFFFF` | 页面底色 / 卡片与表格表面 |
| 次表头与悬停 / 选中微底 | `--m-subheader` / `--m-selected` | `#F1F5F9` / `#EFF6FF` | 表头、悬停态 / 激活行与卡片 |
| 细边线 / 结构引导线 | `--m-border` / `--m-rule` | `#E2E8F0` / `#CBD5E1` | 卡片细框 / 设备树线与左栏双级树线 |
| 主文字 / 正文 / 辅助 | `--m-ink` / `--m-body` / `--m-muted` | `#0F172A` / `#1E293B` / `#64748B` | 标题 / 表格正文 / 元数据与出处前缀 |
| 品牌主色 / 交互蓝 | `--m-graphite-dark` / `--m-accent` | `#1E3A5F` / `#1D4ED8` | 主按钮、当前选中态 / 链接与原件页码出处 |
| 比价表压阵深色表头 | `bg-slate-800` | `#1E293B` | 主比价表冻结表头（配通透微描边语义徽章） |
| 正向 / 待澄清 / 重大偏差 | `--m-positive` / `--m-pending` / `--m-danger` | `#047857` / `#B45309` / `#B91C1C` | 最低价或资料齐 / 待澄清 / 重大偏差与阻断 |
| 厂家分解 / 厂家配套来源专色 | `--m-origin-split` / `--m-origin-accessory` | `#1E40AF` / `#6B21A8` | 仅标示明细来源，禁止挪作状态色 |

## 3. Typography
- **字体族**：系统无衬线中英混排（`PingFang SC` / `Helvetica Neue` / `-apple-system`，与文档侧 `m-doc-style` 视觉同源）；所有价格、数量、编号与计数强制 `tabular-nums`。
- **严格字号阶梯**（全站 CSS 与 TSX **0 处 `< 12px` 小字、0 处半像素如 `12.5px` / `13.5px`**，由单测强锁定）：
  - `12px`：表头、元数据、标签、原件出处、时间与状态徽章
  - `13px`：表格正文、工具栏按钮、输入框、分区标题（`600`）
  - `14px`：卡片/厂家列头标题、正文强调
  - `16px`：弹窗标题、单厂原单汇总总价
  - `20px` / `24px`：页面主标题、概览 KPI 核心数字

## 4. Layout & Spacing
- **官方非色彩令牌底座**（见 [tailwind-theme.css](./client/src/tailwind-theme.css) `--ui-space-*` / `--ui-radius-*` / `--ui-z-*`，吸收 IBM Carbon 2/4/8 间距阶梯、Atlassian 小/中/大三段间距用途、Fluent 2 `4px` 基准与 `2/6/10px` 图标微调、Ant Design 偶数原则与动态区定义、M3 List-Detail + Supporting Pane 断点）：
  - 间距刻度：`2 / 4 / 6 / 8 / 12 / 16 / 20 / 24 / 32px`（优先偶数，用留白与接近性分组，少用多余线条与外框）。
- **顶栏极简与图标/文字分层铁律（Apple HIG Toolbars + Material 3 Icon Buttons）**：
  - **顶栏减负**：进项目后顶栏去掉系统全称与「切换项目」废字——左区为 `[Logo]` + `[QY01] 项目名 ⇄` 快捷切换入口；中区为极简 2 字纯文字主导航（`概览 · 清单 · 询价 · 比价`，去冗余装饰图标）；右区为纯图标全局工具组（`[💬 225]` 待办角标 + `[🏢]` 供应商库），全线同高 `32px`；
  - **高共识动作纯图标化 + 严禁混排**：搜索、筛选、全屏、更多、关闭、编辑、归档、删除、浮窗/停靠切换均用纯图标按钮（配 `title` 与 `aria-label`），并与文字按钮分组隔离、绝不交叉紧贴混排；
  - **核心业务词保留极简短字**：如 `概览 / 清单 / 询价 / 比价`、`加入比价`、`对照原件`、`办理`，保障平板无悬停时普通采购员一眼看懂。
- **工具栏统一高度**：
  - 顶栏所有工具钮与项目切换铭牌统一 `32px`；
  - 高密度比价工具栏（`comparison-toolbar.css`）全线统一 `30px`（内嵌快捷钮 `24px`）；
  - 清单与常规页工具栏统一 `32px`；报价单总价与搜索/筛选/条款合并为单行 `28px` 紧凑工具带。
- **响应式与触控策略**：
  - `>= 1024px`：询价双栏默认展开左栏供应商树，比价支持 1–5 列磁吸缩放；
  - `768px–1023px`（`820×1024` 平板）：询价页默认收起左栏让报价表全宽舒展（左上角一键呼出）；概览表按现行 7 列切为工整两行网格（带「范围 / 负责 / 截止」前缀，日期不折行）；
  - `@media (pointer: coarse)`：所有核心按钮与行操作最小点击高度 `40px`，关键操作不藏在 `hover` 后。

## 5. Elevation and Depth
- **表面层次**：以 `1px` 细冷灰边框（`--m-border`）区分层次，避免卡片滥用重阴影；仅停靠抽屉、自由浮窗与弹窗使用克制阴影。
- **语义 `z-index`**：表内冻结列 `10` / 冻结表头 `30` / 停靠抽屉 `28`（全屏下 `45`） / 全局顶栏 `30` / 全屏放大容器 `40` / 自由浮窗 `48` / 模态弹窗与弹出层 `50`（新增层禁止乱写 `90` / `120` / `999`）。

## 6. Shapes
- **标准圆角 4 档 + 全圆**：行内微标签 `4px` · 按钮/输入框/分段外壳 `6px` · 常规卡片与工具条 `8px` · 弹窗/抽屉/报价壳 `12px` · 纯计数徽章 `999px`。全站已清零 `3px / 5px / 7px / 9px / 10px / 18px` 杂散圆角并由单测锁定。

## 7. Components（唯一复用白名单）
| 能力 | 唯一复用入口 | 关键约定 |
| --- | --- | --- |
| 顶栏导航与全站待办入口 | [Layout.tsx](./client/src/components/Layout.tsx) + [ProjectTaskDeskContext.tsx](./client/src/pages/workbench/ProjectTaskDeskContext.tsx) | 极简三区顶栏（项目切换 / 2 字纯文字主导航 / 右侧纯图标 `[💬 N]` 与 `[🏢]`，统一 `32px` 高），禁止恢复右下角遮挡表格的浮动胶囊 |
| 待办抽屉与三通道澄清 | [ReviewDesk.tsx](./client/src/pages/workbench/ReviewDesk.tsx) + [review-desk.css](./client/src/pages/workbench/review-desk.css) | 快速记待办默认收成单行；停靠态底部保留 `>=74px` 净空避让平台角标 |
| 四端统一设备树与连线 | `EquipmentTreeRow` / `EquipmentBranchList` / `EquipmentBranch` + [equipment-tree.css](./client/src/pages/items/equipment-tree.css) | 禁止其他 CSS 覆写树行 `row-gap`、`padding-block` 或 `td.eq-information` 锚点 |
| 偏差原位展开与出处胶囊 | [ReviewCards.tsx](./client/src/pages/workbench/ReviewCards.tsx) + [review-cards.css](./client/src/pages/workbench/review-cards.css) + [review-citation.css](./client/src/pages/workbench/review-citation.css) | 默认无框变色折叠，展开为开放式 `2px` 语义结构竖线；出处胶囊皮肤唯一归口 |
| 主比价表与技术摘录 | [UnifiedComparisonTable.tsx](./client/src/pages/workbench/UnifiedComparisonTable.tsx) + [ComparisonExtract.tsx](./client/src/pages/workbench/ComparisonExtract.tsx) | 单行技术摘录保持自然流式排版，内联可点击高亮用 `<span role="button">` 避免 `<button>` 刀切半字 |
| 超长说明与原位放大 | [OneLine.tsx](./client/src/components/OneLine.tsx) + [PaneControls.tsx](./client/src/components/PaneControls.tsx) | 仅溢出显示「展开」，全屏放大支持 Esc 层级回退与打印复位 |

## 8. Do's and Don'ts
- **Do**：每次改 UI 前先读本文件与 `docs/UI-COLORS.md`；保持同一工具栏控件高度/边框统一；常态状态用低饱和灰/微点，把红/琥珀留给逾期、阻断与重大偏差；改完必跑 `npm run lint && npm test` 并真机复核 `1272×787` 与 `820×1024`。
- **Don't**：禁止引入白名单外杂色或 `rose-*`；禁止任何 `< 12px` 字号（含 CSS）；禁止恢复遮挡表格的右下角浮球；禁止在单行截断容器里直接用 `<button>` 导致字符被刀切；禁止改表列数后忘记同步窄屏 `nth-child` 网格规则；禁止动 `client/src/components/business-ui/**`。
- **自动化防回归护栏**：[ui-colors.test.ts](./tests/domain/ui-colors.test.ts)（色彩与出处归口）+ [ui-design-tokens.test.ts](./tests/domain/ui-design-tokens.test.ts)（零 `<12px` 小字 + 非色彩令牌棘轮上限 + `DESIGN.md` 完整性）。
