# Procurement Workbench V2 · DESIGN.md

> **定位**：本项目前端视觉与交互唯一设计契约（与 [AGENTS.md](./AGENTS.md) 工程红线并列；详尽业务展示细节见 [docs/UI-COLORS.md](./docs/UI-COLORS.md)）。新增或调整任何前端页面前必读。

## 1. Overview
- **产品类型与主体系**：高密度工业/选矿厂设备采购比价工作台（React 19 + Tailwind v4 + shadcn/ui），主参考 **IBM Carbon 表格密度与行下展开 + 4px 间距刻度 + Microsoft List-Details + SAP Fiori 桌面/触控密度切换**。
- **核心使用者**：熟悉 Excel 的采购员与项目负责人，在电脑（`1272×787` / `1440×900`）与平板（`820×1024`）高频核对多厂报价、原件与澄清待办。
- **视觉基调（Ramp Warm Stone · 暖石精工）**：以温润暖石米灰画布（`#F4F2F0`）托起纯净纸白卡片与表格（`#FFFFFF`），暖炭墨黑（`#1E201E`）承担主锚点、核心操作与比价表压阵表头，柔冰蓝（`#365DA6` / `#E6EBF5`）承担交互与页码出处（默认无底框细下划线），全站**零黄色点缀**——常态待办/澄清/权限退隐为暖灰无描边微胶囊，真正缺件/待核/偏高采用柔蜜桃赤陶（`#B5501C` / `#F4E5DA`），最低价用柔鼠尾草绿（`#2C7A4B` / `#E6F1E6`），重大偏差/阻断用暖砖红（`#B82E2E` / `#FBECEC`）；主比价表与全景矩阵采用暖炭黑冻结压阵表头（`#1E201E` 配半透低饱和语义胶囊），打印态保持财务双底线。

## 2. Colors
所有自有界面彩色值严格来自 [client/src/index.css](./client/src/index.css) 的 35 个 `--m-*` 令牌及 [client/src/tailwind-theme.css](./client/src/tailwind-theme.css) `@theme inline` 暴露的 `m-*` 业务色阶（彻底隔离 `@lark-apaas/client-toolkit` 对 Tailwind 原生 `amber` / `blue` / `red` 的覆写；由 [tests/domain/ui-colors.test.ts](./tests/domain/ui-colors.test.ts) 强约束，禁止裸用 `amber-*` / `yellow-*` / `blue-*` / `emerald-*` / `red-*` / `rose-*`）。自有工作台与弹层内 `slate-*` / `zinc-*` 中性灰阶统一映射至暖石阶梯。

| 语义角色 | CSS 变量 | 色值 | 唯一用途 |
| --- | --- | --- | --- |
| 页面画布 / 卡片表面 | `--m-canvas` / `--m-surface` | `#F4F2F0` / `#FFFFFF` | 暖石米灰页面底色 / 纯白卡片与表格表面 |
| 轻表头与悬停 / 选中微底 | `--m-subheader` / `--m-selected` | `#F9F8F6` / `#F2F5FA` | 轻盈表头、悬停态 / 激活行与卡片 |
| 细边线 / 结构引导线 | `--m-border` / `--m-rule` | `#E8E5E0` / `#D6D2CB` | 柔和暖石细框 / 设备树线与左栏双级树线 |
| 主文字 / 正文 / 辅助 | `--m-ink` / `--m-body` / `--m-muted` | `#1C1B19` / `#2F2E2B` / `#706D67` | 标题与核心金额 / 表格正文 / 元数据与出处前缀 |
| 主锚点 / 柔冰蓝交互 | `--m-graphite-dark` / `--m-accent` | `#1E201E` / `#365DA6` | 暖炭主按钮与当前版本实底 / 链接与原件页码出处 |
| 比价表压阵深色表头 | `bg-m-primary` | `#1E201E` | 主比价表与全景矩阵冻结压阵表头（暖炭黑底 + 半透零黄状态胶囊） |
| 最低价 / 待核赤陶 / 重大偏差 | `--m-positive` / `--m-pending` / `--m-danger` | `#2C7A4B` / `#B5501C` / `#B82E2E` | 柔鼠尾草最低价 / 无黄柔蜜桃赤陶缺件待核 / 重大偏差与阻断 |
| 厂家分解 / 厂家配套来源专色 | `--m-origin-split` / `--m-origin-accessory` | `#365DA6` / `#5E5476` | 仅标示明细来源，禁止挪作状态色 |

## 3. Typography
- **字体族**：系统无衬线中英混排（`PingFang SC` / `Helvetica Neue` / `-apple-system`，与文档侧 `m-doc-style` 视觉同源）；所有价格、数量、编号与计数强制 `tabular-nums`。
- **严格字号阶梯**（全站常规界面 **0 处 `< 12px` 小字、0 处半像素**，由单测强锁定；仅经采购负责人批准的**比价全景高密度预算矩阵 `.cmp-panorama-budget`** 桌面端特许采用 `11px` 紧凑数据档，触控设备自动回升至 `12px`）：
  - `11px`：仅限桌面端比价全景预算矩阵表内数据与单行厂头（高密度总览专档，触控端自动升至 `12px`）
  - `12px`：常规表头、元数据、标签、原件出处、时间与状态徽章
  - `13px`：表格正文、工具栏按钮、输入框、分区标题（`600`）
  - `14px`：卡片/厂家列头标题、正文强调
  - `16px`：弹窗标题、单厂原单汇总总价
  - `20px` / `24px`：页面主标题、概览 KPI 核心数字

## 4. Layout & Spacing
- **官方非色彩令牌底座**（见 [tailwind-theme.css](./client/src/tailwind-theme.css) `--ui-space-*` / `--ui-radius-*` / `--ui-z-*`，吸收 IBM Carbon 2/4/8 间距阶梯、Atlassian 小/中/大三段间距用途、Fluent 2 `4px` 基准与 `2/6/10px` 图标微调、Ant Design 偶数原则与动态区定义、M3 List-Detail + Supporting Pane 断点）：
  - 间距刻度：`2 / 4 / 6 / 8 / 12 / 16 / 20 / 24 / 32px`（优先偶数，用留白与接近性分组，少用多余线条与外框）。
- **顶栏极简、全站不动如山与图标/文字分层铁律（Apple HIG Toolbars + Material 3 Icon Buttons）**：
  - **全站 0px 跳动硬约束**：全站所有页面（首页、概览、清单、询价、比价、供应商库）统一固定顶栏高度 `--app-header-height: 44px`、统一全宽铺满（`max-w-none`）与一致左右留白（`px-3 sm:px-4`），并配置 `html { scrollbar-gutter: stable }` 防止滚动条显隐拽动顶栏；所有固定面板、粘性侧栏与待办停靠抽屉统一引用 `var(--app-header-height)`，严禁按路由切两套顶栏尺寸或写死魔术像素；
  - **顶栏减负**：进项目后顶栏去掉系统全称与「切换项目」废字——左区为 `[Logo]` + `[QY01] 项目名 ⇄` 快捷切换入口；中区为极简 2 字纯文字主导航（`概览 · 清单 · 询价 · 比价`，去冗余装饰图标）；右区为纯图标全局工具组（`[💬 N]` 待办角标 + `[👥]` 人员权限 + `[🏢]` 供应商库），全线同高 `32px`；概览页等子页面禁止重复叠放项目全称大标题或重复「项目成员」按钮；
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
| 顶栏导航与全站待办入口 | [Layout.tsx](./client/src/components/Layout.tsx) + [ProjectTaskDeskContext.tsx](./client/src/pages/workbench/ProjectTaskDeskContext.tsx) | 全站固定 `44px` 全宽三区顶栏（0px 跨页跳动；项目切换 / 2 字纯文字主导航 / 右侧纯图标 `[💬 N]`、`[👥]` 与 `[🏢]`，统一 `32px` 高），禁止恢复右下角遮挡表格的浮动胶囊 |
| 待办抽屉与三通道澄清 | [ReviewDesk.tsx](./client/src/pages/workbench/ReviewDesk.tsx) + [review-desk.css](./client/src/pages/workbench/review-desk.css) | 快速记待办默认收成单行；停靠态底部保留 `>=74px` 净空避让平台角标 |
| 四端统一设备树与连线 | `EquipmentTreeRow` / `EquipmentBranchList` / `EquipmentBranch` + [equipment-tree.css](./client/src/pages/items/equipment-tree.css) | 禁止其他 CSS 覆写树行 `row-gap`、`padding-block` 或 `td.eq-information` 锚点 |
| 偏差原位展开与出处胶囊 | [ReviewCards.tsx](./client/src/pages/workbench/ReviewCards.tsx) + [review-cards.css](./client/src/pages/workbench/review-cards.css) + [review-citation.css](./client/src/pages/workbench/review-citation.css) | 默认无框变色折叠，展开为开放式 `2px` 语义结构竖线；出处胶囊皮肤唯一归口 |
| 主比价表与技术摘录 | [UnifiedComparisonTable.tsx](./client/src/pages/workbench/UnifiedComparisonTable.tsx) + [ComparisonExtract.tsx](./client/src/pages/workbench/ComparisonExtract.tsx) | 单行技术摘录保持自然流式排版，内联可点击高亮用 `<span role="button">` 避免 `<button>` 刀切半字 |
| 超长说明与原位放大 | [OneLine.tsx](./client/src/components/OneLine.tsx) + [PaneControls.tsx](./client/src/components/PaneControls.tsx) | 仅溢出显示「展开」，全屏放大支持 Esc 层级回退与打印复位 |

## 8. Do's and Don'ts
- **Do**：每次改 UI 前先读本文件与 `docs/UI-COLORS.md`；保持同一工具栏控件高度/边框统一；常态状态与权限全部退隐为暖石中性灰，把柔蜜桃赤陶与砖红留给真正的缺件、待核、逾期与重大偏差；改完必跑 `npm run lint && npm test` 并真机复核 `1272×787` 与 `820×1024`。
- **Don't**：禁止引入裸 `amber-* / yellow-* / blue-* / emerald-* / red-* / rose-*`（防妙搭套件覆写导致荧光黄复发）；禁止任何 `< 12px` 字号（含 CSS）；禁止恢复遮挡表格的右下角浮球；禁止在单行截断容器里直接用 `<button>` 导致字符被刀切；禁止改表列数后忘记同步窄屏 `nth-child` 网格规则；禁止动 `client/src/components/business-ui/**`。
- **自动化防回归护栏**：[ui-colors.test.ts](./tests/domain/ui-colors.test.ts)（色彩与出处归口）+ [ui-design-tokens.test.ts](./tests/domain/ui-design-tokens.test.ts)（零 `<12px` 小字 + 非色彩令牌棘轮上限 + `DESIGN.md` 完整性）。
