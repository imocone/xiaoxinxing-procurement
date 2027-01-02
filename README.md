# 小星星采购过程管理平台（Xiaoxinxing Procurement Workbench）

> **跟一两个供应商买东西叫做采购；面对十几家供应商买几十上百台成套设备，本质上是过程管理，而不是采购。**
>
> 一个专为工业 / 选矿 / 工程成套设备采购打造的 **「全流程协同工作台 + 32 个原生 App MCP 工具 + 4 套专业业务 Skill + 本地原件保底」** 人机协同管理系统。

<details>
<summary><b>English Overview (Click to expand)</b></summary>

**Xiaoxinxing Procurement Workbench** is a production-grade, AI-assisted industrial & engineering equipment procurement management platform built on the Feishu Miaoda fullstack runtime (**NestJS 10 + Drizzle ORM + PostgreSQL 17.5 + React 19 + Vite 8 + Tailwind v4**).

Instead of treating complex plant equipment sourcing as a simple price spreadsheet or a bloated approval workflow, it organizes multi-vendor, multi-round, multi-version industrial procurement around a strict human-AI boundary:

- **Web Workbench (Human Judgment & Collaboration)**: Standard equipment list with 3-level assembly groups (`Group → Main & Shared Accessories → Unit Sub-items`), dual-trunk inquiry timeline per vendor, in-place technical/commercial deviation tracking linked to original PDF pages, unified side-by-side comparison matrix (`v2.5` BigInt arithmetic), and 4-role RBAC with strict price masking.
- **Native App MCP (32 Tools — 13 Read / 19 Write)**: Gives AI agents safe, audited, optimistic-locked, preview-before-commit access to routine data ingestion and clarification workflows — while **strictly excluding comparison ranking and final award tools**, keeping final business decisions 100% human-owned.
- **4 Orthogonal Local Business Skills (`procurement-skills/`)**: Standalone Python & Markdown toolkit for standardizing arbitrary design-institute spreadsheets, inspecting hidden Excel array formulas (`SUMIFS`) and scanned PDFs, double-entry arithmetic verification, 4-way cross-audit (standard list × original list × quote × technical agreement), and pure-grayscale formal letter generation (DOCX/PDF).

> **Runtime Note**: The fullstack web app targets the Feishu Miaoda fullstack platform (`@lark-apaas/*` runtime + managed PostgreSQL). The shared BigInt comparison & panorama budget engines (`shared/`), 68 PostgreSQL RLS & PL/pgSQL atomic migrations (`database/migrations/`), native MCP architecture (`server/mcp/`), and the standalone `procurement-skills/` Python toolkit + sanitized demo dataset (`examples/demo-project/`) can be studied, tested, or reused independently.

</details>

---

## 为什么做这个项目

在真实的工业建厂与工程设备采购现场，最折磨人的从来不是“找不到低价”，而是**多线程过程失控**：

- **设备表千奇百怪**：设计院发来的原始设备表有成套机组、有主项、有组内共用配套、有单机专属附件，一拆就漏项，一合就重复算账。
- **厂家报价不按套路来**：报价单里藏着 `SUMIFS` 数组公式、扫描件、把 4 个工位合并成一行、主机已含子项、甚至夹带清单外设备；报价单和技术协议经常前后打架。
- **沟通渠道天然割裂**：发正式函、打电话、微信截图、厂家主动补资料改价、设计院半路改工艺升版，几十件事并行推进，三周后根本记不清“这条偏差当时为什么要问、现在卡在谁手里、最新版到底是哪份文件”。
- **软件要么太粗糙，要么太官僚**：用 Excel 拼比价表越维护越乱；上传统 ERP/SRM 又堆满审批流和黑话，一线采购员和工程师根本不愿用。

**小星星采购过程管理平台**不做繁文缛节的审批系统，只围绕工业采购最本质的四件事做透：

1. **标准清单发询**：任意原始表无损洗成「机组 → 主项 & 共用配套 → 单机子项」标准清单，一键导入、按需分包、冻结每厂实际发函范围。
2. **AI 读原件、算准账、挑真问题**：由专业 Skill 归档查重、透视隐藏公式/扫描页、双读核账、交叉核对报价书与技术协议，通过原生 MCP 预演确认后落库即止。
3. **人审裁决 + 三通道务实澄清**：采购负责人只在网页上把「不是问题」的项点掉，再按实际场景走电话、微信或正式澄清函闭环；收到改报自动升版，保护既有人工结论不被静默复活。
4. **唯一主比价表定标**：一厂一列并排比价、成套机组默认折叠比整组总价/一键展开看逐项明细、保留原单总额绝不篡改、同口径导出 Excel 并人工锁标。

---

## 核心界面一览（脱敏示范项目 `DEMO01` 实景）

> 下方全部截图均来自本仓库自带的完全脱敏示范项目 **「清源 1500t/d 多金属选矿厂（`DEMO01`）」**（保留真实工业设备复杂度，项目名、供应商名称与价格均为全新独立虚构编制的透明数据）。

### 1. 项目概览总控：谁报了、缺什么、现在等谁，一眼看清
![项目概览总控](docs/screenshots/01-overview.png)

### 2. 三级成套机组设备清单：机组 → 主项 & 共用配套 → 单机专属子项
![三级成套机组设备清单](docs/screenshots/02-equipment-list.png)

### 3. 询价工作台：左栏两行分工状态卡 + 双干树过程回合 + 安静默认阅读态
![询价工作台与左栏状态卡](docs/screenshots/03-inquiry-workbench.png)

### 4. 精工报价版本对比：一键切换「设备 / 条款 / 文件」三视图与行内三列对照表
![精工报价版本对比](docs/screenshots/06-version-diff.png)

### 5. 唯一主比价表：一键「找同报」并排细比 + 一体化滑块自由缩放
![唯一主比价表](docs/screenshots/04-comparison-matrix.png)

### 6. 全景预算大盘：同一缩放滑块拉到最左，一屏看清全厂最低 / 中位 / 最高总预算与未报缺口
![全景预算大盘](docs/screenshots/07-panorama-budget.png)

### 7. 精简四身份人员权限：管理员 / 操作员 / 仅查看（可看价） / 仅查看（不看价）
![四身份权限管理](docs/screenshots/05-permissions.png)

---

## 系统架构与人机分工

平台刻意不把大模型硬塞进网页后端，而是采用清晰解耦的四层架构，做到**系统管秩序、AI 干重活、人做最终判断、本地留原件**：

```mermaid
flowchart LR
  subgraph Local["本地永久原件资产库（一项目五目录）"]
    L1["01 设计院原始表"]
    L2["02 标准清单与询价函"]
    L3["03 供应商回函原件"]
    L4["04 技术与商务澄清函"]
  end

  subgraph Skills["4 套正交本地专业 Skill + 分层知识库 (procurement-skills/)"]
    S1["Skill 1: equipment-list-standardization<br/>原始表无损标准化 + 隐藏导入契约 + 三道门禁"]
    S2["Skill 2: procurement-review<br/>公式/扫描透视 + 双读核账 + 四方互证 + 深度审标 + 澄清函"]
    S3["Skill 3: miaoda-procurement<br/>唯一系统操作驱动（预演 → 人工确认 → 提交 → 核验）"]
    S4["Skill 4: m-doc-style<br/>纯灰度极简 M 样式 Word / Excel / PDF 排版"]
  end

  subgraph MCP["原生 App MCP（32 个工具：13 读 + 19 写）"]
    M1["建项 / 供应商 / 导清单 / 分包 / 发询 / 升轮"]
    M2["受控大文件上传 (SHA-256) / 强类型报价预演提交 / 三通道澄清"]
    M3["严格边界：0 比价工具 · 0 定标工具 · 0 改权限工具"]
  end

  subgraph Web["小星星采购工作台（飞书妙搭全栈 · PostgreSQL 17.5）"]
    W1["项目概览与进度总控"]
    W2["三级机组清单与多套分包"]
    W3["询价过程双干树与原位偏差核实"]
    W4["唯一主比价表 (v2.5 BigInt) · Excel 导出 · 人工定标"]
  end

  L1 --> S1 --> L2
  S1 --> S3
  L3 --> S2 --> S3
  S4 -.排版引擎.-> S1
  S4 -.排版引擎.-> S2
  S3 <-->|OAuth 2.1 / 乐观锁 / 幂等| MCP
  MCP <--> Web
  Web -->|人审取消非问题后驱动| S2
  S2 --> L4
```

### 核心工程亮点

| 维度 | 设计与实现 |
| --- | --- |
| **算账精度与比价/全景双视图** | 跨端唯一算账引擎 [shared/comparison-engine.ts](shared/comparison-engine.ts)（`v2.5`）+ [shared/budget-summary.ts](shared/budget-summary.ts) + [shared/money.ts](shared/money.ts) BigInt 半舍五入，零 JS 浮点误差；同一条缩放滑块无缝切换「1～5 列并排细比」与「无框线高密度全景预算大盘」（支持未报项内部预估价占位、单行重大偏差剔除口径、双工作表预算 Excel 同源导出）；严格保留厂家原单总额，不擅拆合报、不把选配/清单外多报项混算。 |
| **三级成套机组建模** | 统一 `机组 (group) → 主项 (main) & 组内共用配套 (accessory) → 单机专属子项` 结构，支持主机已含子项（`included_in_line`）防双算、整组打包与分项拆报同台可比，Excel 隐藏工作表「系统导入契约 v1」无损直导。 |
| **过程与版本可追溯** | 区分「外部版本 `v1 / v2 / v3`（首报 / 澄清改报 / 厂家主动补件）」与「补技术协议不升版 / 内部录入更正」，保留直接前版链与发函冻结范围快照；左栏供应商主卡两行分工（第一行厂名+当前询价状态短标+金额，第二行待办数+轮次/版本）一眼看清卡在谁手里；支持「本版变化」三类精工对照（设备/条款/文件）与 ≥3 版历史基准切换（如 `v3` 对比 `v1` 首报），每条参数与偏差一键跳回原件 PDF 页码。 |
| **数据库一致性与性能** | PostgreSQL 17.5 + 32 张窄表全表逐动作 RLS + 68 份 SQL 迁移（含 `0067` 全景预算预估价与 `0068` 结构化待办编辑）；跨表写命令与整表导入收口至 `v2_cmd_*` PL/pgSQL 原子函数（乐观锁 + 幂等回执），核心页读模型收口至单次 `v2_qry_*` 聚合查询，搭配 TanStack Query 预热实现切厂 0ms 响应。 |
| **精简四身份与无价脱敏** | `管理员 / 操作员 / 仅查看（可看价）/ 仅查看（不看价）` 四档权限；所有挂供应商名下的文件（报价单、技术协议、图纸、企业证照、单厂来往函件）统一按看价权隔离，无价视角下保留我方项目设备清单、技术参数与横向技术对比，数据库 RLS 与读模型双层彻底剥离一切价格、排名与商务条款快照。 |
| **原生 MCP + ERP 极简审标 Skill** | 32 个受控 MCP 工具（13 读 + 19 写，强制“零写预演 → 原样展示确认 → 提交 → 回执核验”），叠加 4 套本地 Python 专业技能（`inspect_quote_doc.py` 暴露隐藏 `ArrayFormula`/`SUMIFS` 与 `<55` 字扫描页、`double_entry.py` 双读核账、ERP 式极简审标——将“写明的报价条件”与“漏写/前后矛盾/硬伤真问题”彻底切开，杜绝无效噪声待办、纯苹方 M 样式公文生成）。 |

---

## 项目规模与目录结构

- **技术栈**：NestJS 10 · Drizzle ORM · PostgreSQL 17.5 · React 19 · Vite 8 · Tailwind CSS v4 · shadcn/ui · ExcelJS · Python 3.11（openpyxl / python-docx / PyMuPDF）
- **自动化验证**：354 项 TypeScript 领域/接口/权限/全景预算单测 + 55 项 Python 技能与解析器单测（独立离线通过 54 项 + `npm install` 后开启跨语言 TS 解析器联调共 55 项）+ oxlint / tsc / stylelint 零报错

```text
xiaoxinxing-procurement/
├── README.md                  # 项目说明（本文件）
├── docs/
│   ├── USER_GUIDE.md          # 完整使用说明（普通采购员路径 + AI Skill/MCP 协同路径 + 部署指南）
│   ├── PHILOSOPHY_AND_DESIGN.md  # 工作理念、管理模式提炼与 28 天从 0 到 1 真实演进复盘
│   ├── WORKBENCH.md           # 工作台产品与交互施工图
│   ├── architecture-v2.md     # V2 数据库范式、PL/pgSQL 原子命令与架构契约
│   ├── RESPONSE_REVIEW.md     # 报价评审、偏差定性与三通道澄清规范
│   ├── UI-COLORS.md           # 全站中性灰度精工视觉与交互规范
│   ├── testing-playbook.md    # 联调与回归测试手册
│   └── screenshots/           # 脱敏示范项目实景高清截图
├── client/                    # React 19 + Vite 8 + Tailwind v4 前端工作台
├── server/                    # NestJS 10 后端业务模块 + 32 工具原生 App MCP (server/mcp/)
├── shared/                    # 前后端共享领域引擎（v2.5 比价引擎、BigInt 金额、版本差异、清单变更）
├── database/migrations/       # 68 份 PostgreSQL DDL、RLS 策略与 PL/pgSQL 原子函数迁移
├── procurement-skills/        # 4 套独立正交业务 Skill + 分层行业知识库 + Python 工具包与单测
├── examples/demo-project/     # 完整脱敏示范项目：74 项设备（含 4 组成套机组共 78 行）标准清单、询价/澄清函范本、6 厂模拟报价与一键灌库脚本
├── scripts/                   # 开发构建脚本与管理员本地 CLI 运维工具箱（admin-ops.mjs）
└── tests/                     # 354 项 TypeScript 单元测试与真实库 E2E 回归套件
```

---

## 快速开始与示范数据体验

### 方式一：仅体验 / 复用离线专业采购工具包与 Skill（无需飞书环境）

`procurement-skills/` 与 `examples/demo-project/` **完全独立于飞书环境**，任意 Python 3.11+ 环境安装基础依赖（`pip install openpyxl python-docx pymupdf`，如需转 PDF 需本机安装 LibreOffice）后即可直接运行：

```bash
# 1. 运行 Python 工具与技能离线自检（独立离线通过，装完 npm 依赖后自动开启跨语言 TS 解析器联调）
python3 -m unittest discover -s procurement-skills/tools/tests -v

# 2. 用仓库自带示范配置生成 74 项设备（含 4 组成套机组共 78 行）标准设备清单（Excel + M 样式横版 A4 PDF）
python3 procurement-skills/tools/lib/inquiry/generate_tech_list.py \
  --config examples/demo-project/01_标准设备清单/清源选厂_标准化设备清单源_示范版.json \
  --outdir /tmp/demo_out --verify

# 3. 查看已生成的脱敏示范成品
ls -la examples/demo-project/01_标准设备清单/
ls -la examples/demo-project/02_询价与澄清函范本/
```

### 方式二：在飞书妙搭全栈环境运行完整 Web 工作台 + 灌入示范项目

> 本全栈应用基于 **飞书妙搭（Feishu Miaoda）全栈底座** 构建（依赖 `@lark-apaas/*` 与托管 PostgreSQL）。飞书平台自带的 `.agents/skills/` 开发提示文件会在执行 `npm run dev:local` 时自动同步拉取，本开源仓库未提交平台内部文件，仅保留指向本项目 4 套技能的 `.agents/skills.json`。

1. 在飞书妙搭创建一个新的全栈应用（NestJS + React），获取你的 `app_id`。
2. 复制配置模板并填入你自己的 `app_id`：
   ```bash
   cp .spark/meta.example.json .spark/meta.json
   # 将 .spark/meta.json 中的 app_your_miaoda_app_id 替换为你自己的飞书妙搭 app_id
   ```
3. 安装依赖并按顺序应用 `database/migrations/` 下的 68 份 SQL 迁移至开发库（迁移 SQL 中的 schema 占位符 `workspace_your_app_schema` 请先全局替换为你自己妙搭应用数据库的实际 schema 名称，详细步骤见 [使用说明](docs/USER_GUIDE.md)）。
4. 启动本地开发服务（默认连接你自己的开发库 `dev`）：
   ```bash
   npm install
   npm run dev:local
   ```
5. **一键灌入脱敏示范项目（`DEMO01` 清源 1500t/d 多金属选矿厂，含 74 项设备/4 组成套机组共 78 行、6 家虚构厂家、8 个模拟报价版本、偏差待办与澄清闭环）**：
   ```bash
   python3 examples/demo-project/seed_demo.py
   ```
   打开浏览器访问 `http://localhost:8080/app/<你的app_id>/`，即可直接体验与上方截图一致的完整业务流。体验完毕后执行 `--cleanup` 即可无痕清理示范数据：
   ```bash
   python3 examples/demo-project/seed_demo.py --cleanup
   ```

---

## 深入阅读

- **[完整使用说明（USER_GUIDE.md）](docs/USER_GUIDE.md)**：给一线采购员看的网页全流程操作手册，以及搭配 AI Agent（4 Skill + 32 MCP）端到端协作指南。
- **[工作理念与设计思路（PHILOSOPHY_AND_DESIGN.md）](docs/PHILOSOPHY_AND_DESIGN.md)**：为什么说“多供应商买多设备是管理而不是采购”、六条实战原则、28 天推倒重做与反过度设计复盘，以及 AI 时代“懂业务又懂系统工程”实战派的深度思考。
- **[工作台产品施工图（WORKBENCH.md）](docs/WORKBENCH.md)** & **[V2 架构与数据契约（architecture-v2.md）](docs/architecture-v2.md)**：给开发者和架构师看的一手工程规范。
- **[配套技能包说明（procurement-skills/README.md）](procurement-skills/README.md)**：4 个正交业务 Skill、知识库建卡规范与 Python 工具包清单。

---

## 开源协议

本项目基于 [MIT License](LICENSE) 开源。示范项目中的所有公司名、矿山项目名、供应商名称、联系人电话与报价金额均为虚构脱敏数据，仅用于功能展示与技术交流。
