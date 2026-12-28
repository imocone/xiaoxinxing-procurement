---
name: m-doc-style
description: >-
  纯灰度 M 样式纯文档排版规范技能：统一正式 Word、Excel 与 PDF 的极简中性灰度排版，保证 macOS 三端苹方字体零回退（与妙搭系统内置函件导出保持同源视觉）。用于起草、美化正式函件、方案、报告或核对 M 样式排版，不含具体采购业务规则。
---

# 纯灰度 M 样式通用文档排版技能

统一 Word（`.docx`）、Excel（`.xlsx`）与导出 PDF 的极简商务风格（纯中性灰度，零蓝偏，macOS 三端字体零偏移）。

- **明确边界**：纯排版样式与视觉验收层，**不掺杂任何具体采购项目、清单字段或业务审批规则**。
- **排版引擎（唯一代码入口）**：仓库内 `procurement-skills/tools/lib/style/m_style.py`（通过当前 Python 解释器或 `-m lib.style.m_style` 调用）。
- **视觉令牌与版面规范**：[references/style_spec.md](./references/style_spec.md)。
- **妙搭内置 Word 对齐**：妙搭系统内置函件导出（`server/domain/letter-export.ts`）已同步采用同一套 `苹方-简 + Helvetica Neue`、纯中性灰度与无竖线极简表风格。

## 核心铁律

1. **短函不起封面，长文才加封面**：2–4 页函件/方案直接 `m_add_top_title()` 顶部起文；≥5 页正式报告才用 `m_add_cover()`（首页空白无页码）。
2. **三端字体精准命中（严禁混写）**：
   - **Word / LibreOffice Writer**：中文写 **`苹方-简`** + 英数 **`Helvetica Neue`**；保存后必调 `patch_docx_no_simsun()` 清理 `宋体`/`eastAsiaTheme` 回退。
   - **全部 Excel**：单元格与页脚字体统一写 **`PingFang SC`**，并清理默认 `Calibri`（严禁写 `苹方-简`，否则 macOS Excel 汉字回退 `SimSun`/`MS-Mincho`）。
3. **易读优先与极简灰度表格**：正文 `10.5 pt`（行距 `1.24–1.30`），长条款用标题+段落，严禁硬塞进小字密挤表格；Word 表格无外框无竖线，仅表头底色 `#F2F2F2` + 底部 `1 pt` `#4A4A4A` 线 + 偶数行 `#F8F8F8`；Excel 关闭网格线（`showGridLines=False`）。
4. **纯 A4 输出与分页底线**：公司仅配 A4 打印机，正式出口严禁默认出 A3；能合一页绝不拆两页，消除空白废页与孤儿残页（落款与日期防孤行）。

## 标准生成与双验收流程

1. 导入 `lib.style.m_style` 构建 Word（`m_new_doc` → `m_add_top_title`/`m_add_cover` → `m_add_h1`/`m_add_body`/`m_add_table` → `m_add_signature`），保存后执行 `patch_docx_no_simsun()`。
2. 用 `soffice_to_pdf()` 转 PDF（独立临时配置目录防并发锁死），拼附件用 `merge_pdfs()`。
3. **必跑双验收**：
   - 自动校验：`verify_docx_pdf_parity()` / `verify_pdf_fonts()`，确保零 `宋体`/`SimSun`/`Calibri`/`Carlito`/`Liberation` 回退且 Word↔PDF 字符 100% 一致；
   - 肉眼抽检：用 PyMuPDF（`fitz`）把 PDF 逐页转 PNG 查看，确认无孤行、无断表、无文字截断。
