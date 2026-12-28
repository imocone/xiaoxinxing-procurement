---
name: equipment-list-standardization
description: >-
  设备清单标准化技能（采购上游核心）：将设计院或技术部门发来的任意格式、任意行业原始设备清单，无损、精准地梳理为结构化标准设备需求清单（含组/主项/单机专属配套/组内共用配套、PT 通用配套码、对外 9 列纯明细 Excel + 隐藏「系统导入契约 v1」+ M 样式审阅 PDF），并通过三道严格标准化审计门禁与妙搭 V2 解析器 0 错 0 警验收；需要正式发询时用同一份标准源按需派生 2 页商务询价函与分包。不审设计院参数对错，不审供应商报价，不直接写妙搭系统。
---

# 设备清单标准化技能

把任意原始设备表洗成 **结构清楚、原值无损、厂家一看就会报、妙搭一键无损直导** 的标准化设备清单。

- **明确边界**：
  - ✅ 只做设备清单结构梳理、无损标准化、三道标准化审计门禁与成品生成（按需用同一份标准源派生询价函/分包）。
  - ❌ **绝不越界替设计院审图挑参数对错**（不验算容积/功率是否算错，不私改任何设计原值）；仅在内部交付备注里客观记录卡住结构落位的硬事实（如原表写“略”或未标配套套数）。
  - ❌ **不审厂家报价与技术协议**（交 `procurement-review`），**不直接写妙搭系统**（做完交 `miaoda-procurement` 操作 MCP 入库）。
- **唯一工具入口**：
  - 标准清单与门禁验收：`python procurement-skills/tools/lib/inquiry/generate_tech_list.py --config <standard_list.json> --outdir <dir> --verify --check-miaoda --render-dir <png_dir>`
  - 按需出 2 页商务询价函/分包：`python procurement-skills/tools/lib/inquiry/generate_package.py --config <pkg.json> --outdir <dir> --verify`（直接引用同一份 `standard_list.json`，零数据分裂）

## 参考资料（按需加载）

- **通用结构识别法（核心必读）**：[references/structure_recognition.md](./references/structure_recognition.md)（从任意行业技术表识别机组/系统/总成、主项、单机配套、共用配套与随车描述 + 陌生设备上网查证规程）
- **妙搭对齐契约与三道门禁（核心必读）**：[references/miaoda_alignment_contract.md](./references/miaoda_alignment_contract.md)（对外 9 列 + 隐藏「系统导入契约 v1」、`PT` 编码、正数计量、功率格式、防双算口径与三道审计细则）
- **选矿行业参考示范（涉及选矿时加载，非白名单）**：[references/domain_examples_mining.md](./references/domain_examples_mining.md)（GB/T 7679 标准名、4 段码与 `PT` 码、设备大类字典）
- **商务询价函与分包指南（需要出询价函时才读）**：[references/inquiry_letter_guide.md](./references/inquiry_letter_guide.md)
- **标准源样例**：[references/standard_list_example.json](./references/standard_list_example.json) ｜ 询价包样例：[references/package_example.json](./references/package_example.json)

## 制作 3 步 + 三道严格标准化审计门禁

### 第 1 步｜原件留底与全量无损提取
1. 原始资料原样留底至 `<项目目录>/01_设计院原始表/`；换版时旧版隔离归档，锁定唯一现行版本。
2. 按格式提取全部条目及页/行出处（绝不靠肉眼扫读漏行）：Excel 同步读值、公式与合并格；Word（`.doc/.docx`）先转结构文本/分页 PDF；扫描 PDF 逐页转图核读；有配套工艺流程/计算书时自动对照补齐台数与工况原文。

### 第 2 步｜通用结构识别 + 联网查证 + 唯一标准源建模
按 [structure_recognition.md](./references/structure_recognition.md) 与 [miaoda_alignment_contract.md](./references/miaoda_alignment_contract.md) 梳理并落成 **1 份唯一标准源 `standard_list.json`（`assembly_groups` + `items`）**：
1. **三级/两级/一级统一归位（0 重复计价虚拟报价行，只要是成套机组一律统一按机组排列）**：
   - **成套机组（无论 1 种主机还是多机型、无论有无共用配套，只要工程上属于成套/联合作业机组且需展开多项明细，一律立一级 `机组` 行）**：顶层声明 1 行正式 9 列 **`机组`** 归组行（`assembly_groups`，纯白底、`10.5pt` 粗体、`G:I` 合并两行自动列出所含主项与共用配套，明注「本行不单独计价，请按下方明细逐项分列报价，明细项目如下：」，导入妙搭落 `item_kind='group'` 不参与重复算账）；第 2 级缩进并列放实体 **`主项`**（浅灰底）与整组 **`共用配套`**（浅灰底、`parent_code=null`）；第 3 级再缩进放某台主机的专属 **`子项`**（微深半阶灰底、`parent_code=<主机编码>`）。
   - **独立单机（不套空壳机组行）**：单台或同型多台独立单机（含行业一口价整买不拆子行的成品总成如水力旋流器组）保持顶级 **`主项`**（纯白底、`assembly_group=null`）；仅在确为普通单机+个别独立必盯附件且不属于机组时用 2 级 `主项 → 子项`。
2. **陌生设备或拿不准的成套/配套**：必须上网查阅对应国标术语、行业公开招标清单与主流厂家报价习惯后再定结构。
3. **编码、计量与系统字段**：主项与一级 `机组` 行均用 4 段码，配套/子项优先统一用 **`PT` 码**（`<项目>-<工段>-PT-<作业或段号>.<01..99>`）；**在途/已发询项目换版时严禁无结构必要性修改既有主项编号**，因结构调整必须变号时须随交付产出《旧→新编号迁移对照表》。数量必为 ASCII 正数 + 规范单位（原表未标套数的完整配套范围写 **`1 项`**）；每项标清 `equipment_class` 与 `source_origin`（后者仅落隐藏契约，绝不泄露到对外可见表）。

### 第 3 步｜一键生成成品
运行 `generate_tech_list.py` 从同一份 `standard_list.json` 生成对外 9 列标准清单 Excel（统一深度视觉阶梯 + `veryHidden` 的「系统导入契约 v1」Sheet）与横版 A4 审阅 PDF（留存 `<项目目录>/02_甲方发包与管理文件/供应商询价文件/`）；需要发询时同步派生 2 页商务询价函。

### 🔥 严格三道标准化审计门禁（必须全过才算交付，只审标准化质量，不审设计对错）
1. **门禁 1｜原表逐项无损对账关**：拿成品反向逐行核对原始设备表——原表每个序号、每台主机、每句提到的配套 100% 有落位（0 漏项、0 重项、0 臆造）；型号/数量/功率/工况/材质原文保真（0 私改、0 丢条件）；对外表 0 越界审图评语、0 内部溯源标签泄漏。
2. **门禁 2｜行业结构合理性联网 + 独立盲审关**：带陌生设备与复杂总成联网对照真实行业招标清单，并拉独立复核视角（只读子代理或第二模型）重点盲审结构切分本身——0 可重复计价的虚拟“机组”行（机组行必为 `item_kind='group'` 非计价归组行）、0 多机共用件硬塞单机、0 未建配套却要分项价、0 乱拆常规随车小件。
3. **门禁 3｜妙搭系统对齐 + 格式排版硬验收关**：强制通过 `--verify --check-miaoda`（全 XML 零字体回退、PDF 纯苹方、A 列含机组与明细 100% 精确编码覆盖、0 机组行孤立挂页底、**0 机组行首孤标点**、主配同页、0 孤句号、0 列间粘连、妙搭真实 `parseStandardExcelBuffer` **0 错 0 警且 `group/main/accessory` 字段逐行一致**），并肉眼抽检渲染 PNG（首页、机组重点页、单机页、末页）。

## 交付汇报
向用户简明汇报：① 标准化成品统计（主项数、配套数、机组数、文件链接）；② 三道门禁逐关结论；③ 仅客观列出真正卡住结构化落位的原表信息缺口（如“略”或未标配套套数）；确认后移交 `miaoda-procurement` 建项导入妙搭。
