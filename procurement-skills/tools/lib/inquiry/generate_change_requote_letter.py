#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
M 样式《设备采购询价变更及重新报价函》一键生成器（一厂一函，大小厂自适应版面）。

特点：
1. 纯中性灰度极简 M 样式（无彩色块、无粗框线、无多余小计行），取消项自动灰字加删除线；
2. 自动扫描附后标准设备清单 PDF，精确反填并强校验「→ 附件第 X 页」（多页组合自动写「第 X～Y 页」）；
3. 大小厂自适应分页：专精小厂（1～7 行）自然落在 2 页正文内；多工段/整包大厂支持按工段或成套机组
   聚合相同性质细项并自然跨页（表头自动重复、行不腰斩、字号不缩水）；
4. 第 2 页（或正文末页）100% 复用 inquiry_terms.py 共享的 3+6 条款与落款，与首次询价函同源零分裂。
"""

from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import sys
import tempfile
from datetime import date
from pathlib import Path
from typing import Any

import fitz
from docx.enum.text import WD_ALIGN_PARAGRAPH

if not __package__:
    _TOOLS_ROOT = os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", ".."))
    if _TOOLS_ROOT not in sys.path:
        sys.path.insert(0, _TOOLS_ROOT)
    from lib.inquiry.inquiry_terms import (  # noqa: E402
        FORBIDDEN_EXTERNAL_PHRASES,
        M_DEL_GRAY,
        add_callout_box,
        add_unified_requirements_section,
        apply_letter_margins,
        check_pdf_forbidden_phrases,
        clean_contact_value,
        clean_list_doc_title,
        extract_list_code_page_map,
        resolve_codes_page_ref,
        rewrite_cell_runs,
        set_cell_borders_custom,
        set_cell_shd_replace,
        set_table_repeat_header_and_cant_split,
    )
    from lib.style.m_style import (  # noqa: E402
        M_BLACK,
        M_BODY,
        M_LINE_LIGHT,
        M_NOTE,
        m_add_body,
        m_add_h1,
        m_add_table,
        m_add_top_title,
        m_new_doc,
        m_set_para,
        merge_pdfs,
        patch_docx_no_simsun,
        soffice_to_pdf,
        verify_docx_pdf_parity,
        verify_pdf_fonts,
    )
else:
    from .inquiry_terms import (  # noqa: E402
        FORBIDDEN_EXTERNAL_PHRASES,
        M_DEL_GRAY,
        add_callout_box,
        add_unified_requirements_section,
        apply_letter_margins,
        check_pdf_forbidden_phrases,
        clean_contact_value,
        clean_list_doc_title,
        extract_list_code_page_map,
        resolve_codes_page_ref,
        rewrite_cell_runs,
        set_cell_borders_custom,
        set_cell_shd_replace,
        set_table_repeat_header_and_cant_split,
    )
    from ..style.m_style import (  # noqa: E402
        M_BLACK,
        M_BODY,
        M_LINE_LIGHT,
        M_NOTE,
        m_add_body,
        m_add_h1,
        m_add_table,
        m_add_top_title,
        m_new_doc,
        m_set_para,
        merge_pdfs,
        patch_docx_no_simsun,
        soffice_to_pdf,
        verify_docx_pdf_parity,
        verify_pdf_fonts,
    )


_KIND_ORDER = {"adj": 0, "del": 1, "add": 2}
_KIND_LABELS = {"adj": "调整", "del": "取消", "add": "新增"}


def _safe_stem(text: str) -> str:
    return re.sub(r'[\\/:*?"<>|\s]+', "_", (text or "").strip()).strip("_") or "未命名"


def _default_date_cn() -> str:
    today = date.today()
    return f"{today.year} 年 {today.month} 月 {today.day} 日"


def _normalize_row(raw: dict[str, Any], code_to_page: dict[str, int]) -> dict[str, Any]:
    kind_raw = str(raw.get("kind") or "adj").strip().lower()
    if kind_raw in ("adjust", "modified", "modify", "调整"):
        kind = "adj"
    elif kind_raw in ("cancel", "cancelled", "deactivated", "delete", "取消"):
        kind = "del"
    elif kind_raw in ("add", "added", "new", "新增"):
        kind = "add"
    else:
        kind = kind_raw
    if kind not in _KIND_LABELS:
        raise ValueError(f"无效的变更行状态 kind={raw.get('kind')!r}，仅支持 adj / del / add")

    status_label = str(raw.get("status_label") or _KIND_LABELS[kind]).strip()
    orig_title = str(raw.get("orig_title") or "").strip()
    if not orig_title:
        raise ValueError("变更行缺少 orig_title（设备名称或分组标题）")
    orig_price = str(raw.get("orig_price") or "").strip()
    orig_detail = str(raw.get("orig_detail") or "").strip()
    change_headline = str(raw.get("change_headline") or "").strip()
    if not change_headline:
        raise ValueError(f"变更行 {orig_title!r} 缺少 change_headline（核心变化一句话摘要）")
    change_detail = str(raw.get("change_detail") or "").strip()

    if kind == "del":
        old_code = str(raw.get("old_code") or "").strip()
        ref_line1 = str(raw.get("ref_line1") or "已取消，不报").strip()
        ref_line2 = str(raw.get("ref_line2") or (f"原 {old_code}" if old_code and not old_code.startswith("原") else old_code)).strip()
        verify_codes: list[str] = []
        pages: list[int] = []
    else:
        raw_codes = raw.get("target_codes")
        if raw_codes is None and raw.get("target_code"):
            raw_codes = [raw["target_code"]]
        if isinstance(raw_codes, str):
            target_codes = [raw_codes.strip()]
        elif isinstance(raw_codes, list):
            target_codes = [str(c).strip() for c in raw_codes if str(c).strip()]
        else:
            target_codes = []

        pages, auto_page_ref = resolve_codes_page_ref(target_codes, code_to_page)
        if raw.get("display_code"):
            display_code = str(raw["display_code"]).strip()
            default_line2 = auto_page_ref
        elif len(target_codes) == 1:
            display_code = target_codes[0]
            default_line2 = auto_page_ref
        else:
            display_code = target_codes[0]
            short_page = auto_page_ref.lstrip("→ ").strip()
            default_line2 = f"等 {len(target_codes)} 项 · {short_page}"
        ref_line1 = str(raw.get("ref_line1") or display_code).strip()
        ref_line2 = str(raw.get("ref_line2") or default_line2).strip()
        verify_codes = target_codes

    return {
        "kind": kind,
        "status_label": status_label,
        "orig_title": orig_title,
        "orig_price": orig_price,
        "orig_detail": orig_detail,
        "change_headline": change_headline,
        "change_detail": change_detail,
        "ref_line1": ref_line1,
        "ref_line2": ref_line2,
        "verify_codes": verify_codes,
        "pages": pages,
    }


def build_change_requote_docx(
    config: dict[str, Any],
    out_docx: str | Path,
    *,
    list_pages: int,
    code_to_page: dict[str, int],
) -> list[dict[str, Any]]:
    """根据配置 JSON 生成纯中性灰度 M 样式《设备采购询价变更及重新报价函》正文 DOCX。"""
    project_title = str(config.get("project_title") or config.get("project_short") or "选厂项目").strip()
    purchaser = str(config.get("purchaser") or "星源矿业科技有限公司").strip()
    contact = clean_contact_value(str(config.get("contact") or "张明 13800000001"))
    date_str = str(config.get("date_str") or _default_date_cn()).strip()
    reply_days = int(config.get("reply_days") or 3)
    location_short = str(config.get("location_short") or f"{project_title}项目现场").strip()
    sub_line = str(config.get("sub_line") or f"{purchaser}").strip()
    main_title = str(config.get("main_title") or f"{project_title}设备采购询价变更及重新报价函").strip()

    supplier_full = str(config.get("supplier_full_name") or config.get("supplier") or "").strip()
    if not supplier_full:
        raise ValueError("配置缺少 supplier_full_name（供应商全称）")

    list_doc_title = clean_list_doc_title(
        str(config.get("list_doc_title") or f"{project_title}设备清单及技术参数")
    )

    raw_rows = list(config.get("rows") or [])
    if not raw_rows:
        raise ValueError("变更对照表 rows 不能为空")

    norm_rows = [_normalize_row(r, code_to_page) for r in raw_rows]
    if config.get("auto_sort_rows", True):
        norm_rows.sort(key=lambda item: _KIND_ORDER.get(item["kind"], 99))

    doc = m_new_doc(has_cover=False)
    apply_letter_margins(doc, top=1.40, bottom=1.35, lr=1.65)

    m_add_top_title(doc, main_title=main_title, sub_line=sub_line)

    intro_text = str(config.get("intro_text") or "").strip()
    bold_intro_substr = config.get("bold_intro_substr")
    if not intro_text:
        adj_n = sum(1 for r in norm_rows if r["kind"] == "adj")
        del_n = sum(1 for r in norm_rows if r["kind"] == "del")
        add_n = sum(1 for r in norm_rows if r["kind"] == "add")
        parts = []
        if adj_n:
            parts.append(f"{adj_n} 项调整")
        if del_n:
            parts.append(f"{del_n} 项取消")
        summary_phrase = "、".join(parts)
        if add_n:
            summary_phrase = f"{summary_phrase}，另新增 {add_n} 项" if summary_phrase else f"新增 {add_n} 项"
        prev_desc = str(config.get("prev_quote_summary") or "设备报价及技术协议").strip()
        intro_text = (
            f"贵司前轮提交的{prev_desc}已收到。因选矿工艺及设备清单调整，贵司原报及对口范围涉及 {summary_phrase}。"
            "下表为变更摘要，详细参数与工况见本函后附《设备清单及技术参数》，请核对后重新报价并更新技术协议："
        )
        bold_intro_substr = bold_intro_substr or summary_phrase

    m_add_body(
        doc,
        intro_text,
        lead_label=f"{supplier_full}：",
        after_pt=3.8,
        line_mult=1.19,
        size_pt=9.4,
        bold_substr=bold_intro_substr,
    )

    # 第 1 节：纯中性灰度 M 样式 4 列对照表（无彩色、无粗线、无小计行、跨页自动重复表头）
    m_add_h1(doc, "1", "原报设备与最新清单变更对照", before_pt=1.5)

    col2_header = str(config.get("orig_col_header") or "贵司原报设备及含税价").strip()
    widths = [1.2, 4.9, 8.1, 3.5]  # sum = 17.7 cm
    aligns = [
        WD_ALIGN_PARAGRAPH.CENTER,
        WD_ALIGN_PARAGRAPH.LEFT,
        WD_ALIGN_PARAGRAPH.LEFT,
        WD_ALIGN_PARAGRAPH.LEFT,
    ]
    tbl_diff = m_add_table(
        doc,
        headers=["状态", col2_header, "主要变更内容（原 → 现）", "后附清单核对位置"],
        rows_data=[[""] * 4 for _ in range(len(norm_rows))],
        widths_cm=widths,
        col_aligns=aligns,
        font_pt=8.3,
        hdr_pt=8.45,
        pad_v=18,
    )
    set_table_repeat_header_and_cant_split(tbl_diff)
    for cell in tbl_diff.rows[0].cells:
        set_cell_borders_custom(cell, bottom=("7A7A7A", "6"))

    sz = 8.3
    sz_sub = 7.8
    for r_idx, item in enumerate(norm_rows, start=1):
        kind = item["kind"]
        if kind == "del":
            col0 = [[(item["status_label"], sz, True, M_NOTE)]]
            col1 = [[(item["orig_title"], sz, False, M_DEL_GRAY, True)]]
            price_line = f"{item['orig_price']}{item['orig_detail']}".strip()
            if price_line:
                col1.append([(price_line, sz_sub, False, M_DEL_GRAY, True)])
            col2 = [[(item["change_headline"], sz, True, M_BODY)]]
            if item["change_detail"]:
                col2.append([(item["change_detail"], sz_sub, False, M_NOTE)])
            col3 = [[(item["ref_line1"], sz, True, M_NOTE)]]
            if item["ref_line2"]:
                col3.append([(item["ref_line2"], sz_sub, False, M_DEL_GRAY)])
        else:
            col0 = [[(item["status_label"], sz, True, M_BLACK)]]
            col1 = [[(item["orig_title"], sz, True, M_BLACK)]]
            line2_runs = []
            if item["orig_price"]:
                line2_runs.append((item["orig_price"], sz_sub, True, M_BODY))
            if item["orig_detail"]:
                line2_runs.append((item["orig_detail"], sz_sub, False, M_NOTE))
            if line2_runs:
                col1.append(line2_runs)
            col2 = [[(item["change_headline"], sz, True, M_BLACK)]]
            if item["change_detail"]:
                col2.append([(item["change_detail"], sz_sub, False, M_NOTE)])
            col3 = [[(item["ref_line1"], sz, True, M_BLACK)]]
            if item["ref_line2"]:
                col3.append([(item["ref_line2"], sz_sub, False, M_BODY)])

        row = tbl_diff.rows[r_idx]
        bg = "FFFFFF" if r_idx % 2 == 1 else "F8F8F8"
        for c_idx, segs in enumerate((col0, col1, col2, col3)):
            cell = row.cells[c_idx]
            set_cell_shd_replace(cell, bg)
            set_cell_borders_custom(cell, bottom=(M_LINE_LIGHT, "4"))
            rewrite_cell_runs(cell, segs, align=aligns[c_idx], line_mult=1.15)

    # 表格正下方浅灰核对指引条
    p_sp = doc.add_paragraph()
    m_set_para(p_sp, before_pt=0, after_pt=3.0, line_mult=0.5)

    extra_note = str(config.get("extra_callout_note") or "").strip()
    extra_clause = f"（{extra_note}）" if extra_note else ""
    callout_text = str(config.get("callout_text") or "").strip() or (
        f"各设备完整参数、工况与供货范围见本函后附《设备清单及技术参数》（附件共 {list_pages} 页，另附 Excel 表），"
        f"请按上表最右栏编号和页码逐项核对后重新报价。原报价已含的供货及服务范围如有减少须逐项说明{extra_clause}；"
        "清单内其他贵司自产设备亦可一并选报，新增选报项请另行汇总，不混总。"
    )
    add_callout_box(
        doc,
        lead_label="核对指引：",
        text=callout_text,
        bold_substr=f"本函后附《设备清单及技术参数》（附件共 {list_pages} 页，另附 Excel 表）",
        width_cm=17.7,
    )

    # 第 2 节：回函要求（4 行简洁闭环）
    m_add_h1(doc, "2", "回函要求", before_pt=5.0)
    reply_deadline = str(config.get("reply_deadline_text") or f"收到本函后 {reply_days} 日内").strip()
    m_add_body(
        doc,
        f"请于{reply_deadline}提交加盖公章的新报价书和更新后的技术协议（附 Excel / Word 电子版）；采购单位、项目名称及交货地点须与本函一致。",
        lead_label="1. 回函时间与文件：",
        after_pt=2.0,
        line_mult=1.18,
        size_pt=9.15,
        bold_substr=reply_deadline,
    )

    multi_project_clause = str(
        config.get("multi_project_note")
        if config.get("multi_project_note") is not None
        else "若同时参与我司多个项目，请分别出具报价书与技术协议，分别汇总，不合并报价。"
    ).strip()
    qual_text = "已提交且在有效期内的营业执照及资质无需重交；法定代表人授权委托书须覆盖本项目。"
    if multi_project_clause:
        qual_text += multi_project_clause
    m_add_body(
        doc,
        qual_text,
        lead_label="2. 资质与多项目说明：",
        after_pt=2.0,
        line_mult=1.18,
        size_pt=9.15,
    )

    price_basis = str(
        config.get("price_basis")
        or f"人民币运抵{location_short}车板交货含税价，含包装、运费及运输险（开具 13% 增值税专用发票）。"
    ).strip()
    m_add_body(
        doc,
        price_basis,
        lead_label="3. 报价口径：",
        after_pt=2.0,
        line_mult=1.18,
        size_pt=9.15,
    )
    m_add_body(
        doc,
        f"{purchaser}  ｜  采购负责人：{contact}。",
        lead_label="4. 采购单位：",
        after_pt=1.5,
        line_mult=1.18,
        size_pt=9.15,
        bold_substr=f"采购负责人：{contact}",
    )

    # 正文末页：与首次发函 100% 共享的第 3 节《报价书与技术协议编制要求》+ 附件 + 落款
    add_unified_requirements_section(
        doc,
        sec_no=3,
        attachment_text=f"附件：《{list_doc_title}》（附后共 {list_pages} 页，另附 Excel 电子表）",
        purchaser=purchaser,
        date_str=date_str,
        page_break_before=True,
    )

    out_path = Path(out_docx)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    doc.save(str(out_path))
    patch_docx_no_simsun(str(out_path))
    return norm_rows


def generate_change_requote_letter(
    config: dict[str, Any],
    outdir: str | Path,
    *,
    verify: bool = True,
    render_dir: str | Path | None = None,
    soffice_bin: str | None = None,
) -> dict[str, Any]:
    """一键生成《设备采购询价变更及重新报价函》DOCX + 合并清单 PDF（+ 可选复制 Excel 清单）。"""
    out_path = Path(outdir)
    out_path.mkdir(parents=True, exist_ok=True)

    list_pdf_path = Path(config["list_pdf_path"])
    list_pages, code_to_page = extract_list_code_page_map(list_pdf_path)

    project_stem = _safe_stem(str(config.get("project_short") or config.get("project_title") or "项目"))
    supplier_stem = _safe_stem(str(config.get("supplier_short_name") or config.get("supplier_full_name") or "供应商"))
    file_stem = str(config.get("output_stem") or f"{project_stem}_设备采购询价变更及重新报价函_{supplier_stem}").strip()

    docx_path = out_path / f"{file_stem}.docx"
    merged_pdf_path = out_path / f"{file_stem}.pdf"

    norm_rows = build_change_requote_docx(
        config,
        docx_path,
        list_pages=list_pages,
        code_to_page=code_to_page,
    )

    with tempfile.TemporaryDirectory(prefix="change_requote_pdf_") as tmp_dir:
        body_pdf = Path(soffice_to_pdf(str(docx_path), tmp_dir, soffice_bin=soffice_bin))
        with fitz.open(str(body_pdf)) as d_body:
            body_pages = len(d_body)
            body_page_texts = [d_body[i].get_text("text") for i in range(body_pages)]
            body_text = "\n".join(body_page_texts)

        if verify:
            verify_docx_pdf_parity(str(docx_path), str(body_pdf), body_pages)
            for p_idx, p_txt in enumerate(body_page_texts):
                stripped = re.sub(r"-\s*\d+\s*/\s*\d+\s*-", "", p_txt)
                stripped = re.sub(r"\s+", "", stripped)
                assert len(stripped) >= 40, (
                    f"正文第 {p_idx + 1}/{body_pages} 页为空白页或极短残页（仅 {len(stripped)} 字），"
                    "请精简表格/行文消除空白溢出页"
                )
            check_pdf_forbidden_phrases(body_pdf, range(body_pages), FORBIDDEN_EXTERNAL_PHRASES, file_stem)
            compact_body = re.sub(r"\s+", "", body_text)
            for r in norm_rows:
                if r["kind"] != "del":
                    assert re.sub(r"\s+", "", r["ref_line1"]) in compact_body, f"正文缺少编号 {r['ref_line1']!r}"
                    assert re.sub(r"\s+", "", r["ref_line2"]) in compact_body, f"正文缺少页码指引 {r['ref_line2']!r}"
            assert "采购负责人" in body_text, "正文缺少「采购负责人」署名"

        merge_pdfs([str(body_pdf), str(list_pdf_path)], str(merged_pdf_path))

    with fitz.open(str(merged_pdf_path)) as d_merged:
        merged_pages = len(d_merged)

    if verify:
        verify_pdf_fonts(str(merged_pdf_path), range(merged_pages))

    xlsx_copy_path: Path | None = None
    if config.get("list_xlsx_path"):
        src_xlsx = Path(config["list_xlsx_path"])
        if not src_xlsx.is_file():
            raise FileNotFoundError(f"找不到随函 Excel 清单：{src_xlsx}")
        if config.get("copy_list_xlsx", True):
            xlsx_copy_path = out_path / src_xlsx.name
            if src_xlsx.resolve() != xlsx_copy_path.resolve():
                shutil.copy2(str(src_xlsx), str(xlsx_copy_path))

    rendered_pngs: list[str] = []
    if render_dir:
        rdir = Path(render_dir)
        rdir.mkdir(parents=True, exist_ok=True)
        with fitz.open(str(merged_pdf_path)) as d_merged:
            # 渲染全部正文页 + 附表第 1 页供目视审片
            for p_idx in range(min(merged_pages, body_pages + 1)):
                png_p = rdir / f"{_safe_stem(supplier_stem)}_p{p_idx + 1}.png"
                d_merged[p_idx].get_pixmap(dpi=150).save(str(png_p))
                rendered_pngs.append(str(png_p))

    return {
        "docx_path": str(docx_path),
        "pdf_path": str(merged_pdf_path),
        "xlsx_path": str(xlsx_copy_path) if xlsx_copy_path else None,
        "body_pages": body_pages,
        "list_pages": list_pages,
        "merged_pages": merged_pages,
        "row_count": len(norm_rows),
        "rendered_pngs": rendered_pngs,
    }


def main() -> None:
    parser = argparse.ArgumentParser(
        description="生成 M 样式《设备采购询价变更及重新报价函》（一厂一函，自动核验附表页码与纯苹方字体）"
    )
    parser.add_argument("--config", required=True, help="单厂变更重报函配置 JSON 路径")
    parser.add_argument("--outdir", required=True, help="输出目录")
    parser.add_argument("--verify", action="store_true", help="运行字体、禁词与附表页码全自动验收")
    parser.add_argument("--render-dir", default=None, help="可选：输出正文及附表首页 PNG 审片图")
    parser.add_argument("--soffice", default=None, help="可选：LibreOffice 可执行文件路径")
    args = parser.parse_args()

    cfg_path = Path(args.config).resolve()
    cfg = json.loads(cfg_path.read_text(encoding="utf-8"))
    for key in ("list_pdf_path", "list_xlsx_path"):
        if cfg.get(key) and not os.path.isabs(str(cfg[key])):
            cfg[key] = str((cfg_path.parent / str(cfg[key])).resolve())

    result = generate_change_requote_letter(
        cfg,
        args.outdir,
        verify=args.verify,
        render_dir=args.render_dir,
        soffice_bin=args.soffice,
    )
    print(json.dumps(result, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
