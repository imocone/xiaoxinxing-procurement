#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
M 样式《单一供应商设备增补简报》（1 页极简找厂清单）一键生成器。

面向小星星采购过程管理平台跨项目寻源缺口盘点：输入仅有 1 家供应商报价/对口的设备类别清单，
一键生成纯中性灰度 1 页整 DOCX + PDF，可直接转发安排他人增补寻源，并自动拦截内部系统词与底价泄露。
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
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
        FORBIDDEN_SOURCING_BRIEF_PHRASES,
        apply_letter_margins,
        check_pdf_forbidden_phrases,
        set_cell_borders_custom,
        set_table_repeat_header_and_cant_split,
    )
    from lib.style.m_style import (  # noqa: E402
        m_add_body,
        m_add_table,
        m_add_top_title,
        m_new_doc,
        patch_docx_no_simsun,
        soffice_to_pdf,
        verify_docx_pdf_parity,
        verify_pdf_fonts,
    )
else:
    from .inquiry_terms import (  # noqa: E402
        FORBIDDEN_SOURCING_BRIEF_PHRASES,
        apply_letter_margins,
        check_pdf_forbidden_phrases,
        set_cell_borders_custom,
        set_table_repeat_header_and_cant_split,
    )
    from ..style.m_style import (  # noqa: E402
        m_add_body,
        m_add_table,
        m_add_top_title,
        m_new_doc,
        patch_docx_no_simsun,
        soffice_to_pdf,
        verify_docx_pdf_parity,
        verify_pdf_fonts,
    )


def _safe_stem(text: str) -> str:
    return re.sub(r'[\\/:*?"<>|\s]+', "_", (text or "").strip()).strip("_") or "单一供应商设备增补简报"


def _default_date_cn() -> str:
    today = date.today()
    return f"{today.year} 年 {today.month} 月 {today.day} 日"


def build_sourcing_brief_docx(config: dict[str, Any], out_docx: str | Path) -> None:
    """生成纯中性灰度 M 样式 1 页极简找厂简报 DOCX。"""
    title = str(config.get("title") or "选厂项目 — 需增补厂家的单一供应商设备清单").strip()
    purchaser = str(config.get("purchaser") or "星源矿业科技有限公司").strip()
    date_str = str(config.get("date_str") or _default_date_cn()).strip()
    sub_line = str(config.get("sub_line") or f"{purchaser}  ·  {date_str}").strip()
    items = list(config.get("items") or [])
    if not items:
        raise ValueError("寻源简报 items 不能为空")

    intro = str(config.get("intro") or "").strip() or (
        f"以下 {len(items)} 类设备目前均只有 1 家供应商，需每类再找 1～2 家源头生产厂家参与报价："
    )
    bold_substr = config.get("bold_substr") or f"以下 {len(items)} 类设备目前均只有 1 家供应商"

    doc = m_new_doc(has_cover=False)
    apply_letter_margins(doc, top=1.80, bottom=1.70, lr=1.70)  # 版心 17.6 cm，避免同行参考厂名折字

    m_add_top_title(doc, main_title=title, sub_line=sub_line)
    m_add_body(
        doc,
        intro,
        after_pt=6.0,
        line_mult=1.28,
        size_pt=10.0,
        bold_substr=bold_substr,
    )

    rows_data = []
    for idx, item in enumerate(items, start=1):
        rows_data.append(
            [
                str(item.get("seq") or idx),
                str(item.get("category") or item.get("name") or "").strip(),
                str(item.get("spec_summary") or "").strip(),
                str(item.get("existing_supplier") or "").strip(),
                str(item.get("need_count") or "再找 1～2 家").strip(),
                str(item.get("reference_peers") or "").strip(),
            ]
        )

    tbl = m_add_table(
        doc,
        headers=["序号", "设备名称", "项目需求及主要规格", "目前已有的 1 家", "需新找数量", "同行厂家参考"],
        rows_data=rows_data,
        widths_cm=[1.0, 3.2, 4.6, 2.6, 2.4, 3.8],  # sum = 17.6 cm
        col_aligns=[
            WD_ALIGN_PARAGRAPH.CENTER,
            WD_ALIGN_PARAGRAPH.LEFT,
            WD_ALIGN_PARAGRAPH.LEFT,
            WD_ALIGN_PARAGRAPH.LEFT,
            WD_ALIGN_PARAGRAPH.CENTER,
            WD_ALIGN_PARAGRAPH.LEFT,
        ],
        font_pt=9.0,
        hdr_pt=9.0,
        pad_v=36,
    )
    set_table_repeat_header_and_cant_split(tbl)
    for cell in tbl.rows[0].cells:
        set_cell_borders_custom(cell, bottom=("7A7A7A", "6"))
    for row in tbl.rows[1:]:
        for c_idx in (1, 4):
            for p in row.cells[c_idx].paragraphs:
                for run in p.runs:
                    run.bold = True

    out_path = Path(out_docx)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    doc.save(str(out_path))
    patch_docx_no_simsun(str(out_path))


def generate_sourcing_brief(
    config: dict[str, Any],
    outdir: str | Path,
    *,
    verify: bool = True,
    render_dir: str | Path | None = None,
    soffice_bin: str | None = None,
) -> dict[str, Any]:
    out_path = Path(outdir)
    out_path.mkdir(parents=True, exist_ok=True)
    stem = _safe_stem(str(config.get("output_stem") or "选厂单一供应商设备增补简报"))
    docx_path = out_path / f"{stem}.docx"
    pdf_path = out_path / f"{stem}.pdf"

    build_sourcing_brief_docx(config, docx_path)
    soffice_to_pdf(str(docx_path), str(out_path), soffice_bin=soffice_bin)

    with fitz.open(str(pdf_path)) as doc:
        pages = len(doc)

    if verify:
        verify_docx_pdf_parity(str(docx_path), str(pdf_path), pages)
        verify_pdf_fonts(str(pdf_path), range(pages))
        extra_forbidden = tuple(str(x) for x in (config.get("forbidden_phrases") or []) if str(x).strip())
        check_pdf_forbidden_phrases(
            pdf_path,
            range(pages),
            FORBIDDEN_SOURCING_BRIEF_PHRASES + extra_forbidden,
            stem,
        )

    rendered_pngs: list[str] = []
    if render_dir:
        rdir = Path(render_dir)
        rdir.mkdir(parents=True, exist_ok=True)
        with fitz.open(str(pdf_path)) as doc:
            for p_idx in range(pages):
                png_p = rdir / f"{stem}_p{p_idx + 1}.png"
                doc[p_idx].get_pixmap(dpi=150).save(str(png_p))
                rendered_pngs.append(str(png_p))

    return {
        "docx_path": str(docx_path),
        "pdf_path": str(pdf_path),
        "pages": pages,
        "item_count": len(config.get("items") or []),
        "rendered_pngs": rendered_pngs,
    }


def main() -> None:
    parser = argparse.ArgumentParser(description="生成 M 样式 1 页《单一供应商设备增补简报》DOCX + PDF")
    parser.add_argument("--config", required=True, help="寻源简报配置 JSON 路径")
    parser.add_argument("--outdir", required=True, help="输出目录")
    parser.add_argument("--verify", action="store_true", help="运行字体零回退与禁词验收")
    parser.add_argument("--render-dir", default=None, help="可选：输出 PNG 审片图")
    parser.add_argument("--soffice", default=None, help="可选：LibreOffice 可执行文件路径")
    args = parser.parse_args()

    cfg = json.loads(Path(args.config).read_text(encoding="utf-8"))
    result = generate_sourcing_brief(
        cfg,
        args.outdir,
        verify=args.verify,
        render_dir=args.render_dir,
        soffice_bin=args.soffice,
    )
    print(json.dumps(result, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
