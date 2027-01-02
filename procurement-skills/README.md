# 小星星采购过程管理平台 · 配套技能与工具包（唯一真源）

本目录独立存放为**小星星采购过程管理平台**配套的 **4 个本地专业业务 Skill**、**需求驱动的专业知识库（`knowledge/`）** 与 **精简 Python 工具包**，随主代码仓库共同进行 Git 版本管理。

> **资产保底原则**：妙搭系统负责在线流转、比价与澄清跟进；**本地「一项目五目录」永远是独立于在线系统的永久原件资产库**（设计院原表、发出的标准清单与询价函、厂家回函原件与澄清留底永远保在本地）。

## 端到端协作主线（本地原件保底 + 妙搭单一真源）

```text
设计院原始表（本地 01_设计院原始表 永久留底）
  → [1. equipment-list-standardization] 无损标准化设备清单（含组/主项/配套、隐藏导入契约与三道门禁，按需出询价函）
  → [3. miaoda-procurement]             预览确认后导入妙搭需求清单、分包与发询

厂家回函原件（本地 03_供应商回函原件 永久留底）
  → [2. procurement-review]             本地归档查重 → 原件透视（Word 缓存 PDF）→ 一步原表算账（double_entry direct）→ ERP「两张表」底牌提取与真硬伤审标
  → [3. miaoda-procurement]             强类型报价直入妙搭服务端编译器（preview 原样确认 → commit → quote_verify）→ 到此即止
  → （采购负责人网页工作台审阅，仅取消非问题）
  → [2. procurement-review + 3. miaoda-procurement] 拉取剩余对外待办 → 电话/微信清单或 M 样式澄清函 → 实发登记 → 收到回复/改报后复审换版（保护人工已取消/已接受结论）

正式函件与报表排版
  → [4. m-doc-style]             统一 M 样式（与妙搭内置 Word/PDF 导出同源）
```

## 目录结构

```text
procurement-skills/
├── README.md        # 本说明
├── skills/          # 4 个正交业务 Skill（由项目级 `.agents/skills.json` 直接指向加载）
│   ├── equipment-list-standardization/ # Skill 1：任意设备原始表标准化、隐藏导入契约与按需询价制包
│   ├── procurement-review/            # Skill 2：原件归档、公式透视、双读算价、报价/协议互证、参数提取、深度审计与人审后三通道澄清闭环
│   ├── miaoda-procurement/            # Skill 3：一页精简系统操作驱动（原生 App MCP 全生命周期读写）
│   └── m-doc-style/            # Skill 4：纯 M 样式 Word/Excel/PDF 排版规范（零业务耦合）
├── knowledge/       # 需求驱动、按需联网调研沉淀的分层专业知识库（含四级证据边界）
│   ├── README.md                      # 知识库总索引、四级证据边界与 4 步调研建卡规程
│   ├── commercial_and_aftersales.md   # 跨行业通用：ERP 商务底牌提取、缺项核查与真暗雷指南
│   └── mining/                        # 选矿行业品类深审知识卡（13 大类总览/破碎筛分/磨矿分级/浮选加温/浓缩压滤干燥/XRT）
└── tools/           # 精简无环 Python 工具包（服务端单一真源后彻底移除本地冗余编译器）
    ├── lib/
    │   ├── style/m_style.py            # M 样式 Word/PDF 引擎
    │   ├── files/source_files.py              # SHA-256 归档与 Word 分页预览渲染
    │   ├── inquiry/                           # 标准清单、共享函件条款、首次询价函、变更重报函、澄清函与单一供应商寻源简报
    │   ├── review/                            # inspect_quote_doc.py + double_entry.py(direct/双件) + quote_allocation.py
    │   └── miaoda/mcp_call.py                 # 大文件受控分片上传与 Word 预览一键续传（支持 --reuse-pdf）
    └── tests/                                 # 全套单元测试与链接/循环引用/路径完整性自检
```

## 双工作区零副本加载机制

- **唯一真源**：全部 4 个本地重文件/专业业务 Skill 维护在 `procurement-skills/skills/`；面向桌面 AI 与飞书内置 AI 的 2 个应用内置 MCP Skill（`procurement-workbench`、`quotation-lifecycle`）维护在 `server/mcp/skills/`。
- **跨工作区零副本加载**：所有采购 Skill 与 MCP 插件实体均唯一存放在本仓库（`.agents/skills.json` 与 `.agents/plugins/`），业务资料目录不留任何 `.agents/` 配置或副本，通过 Antigravity 项目同时挂载本仓库即可自动加载。

## 日常自检命令

```bash
python3 -m unittest discover -s procurement-skills/tools/tests -v
```
