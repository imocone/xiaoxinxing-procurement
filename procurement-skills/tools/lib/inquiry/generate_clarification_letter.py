#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""M 样式技术与商务澄清函一键生成器（复用 m_style.py，严禁泄露内部审标建议）。"""

from __future__ import annotations

import argparse
import json
import re
import sys
from datetime import date
from pathlib import Path
from typing import Any

import fitz

if not __package__:
    sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
    __package__ = "lib.inquiry"

from .inquiry_terms import FORBIDDEN_EXTERNAL_PHRASES, check_pdf_forbidden_phrases
from ..style.m_style import (
    M_BLACK,
    M_BODY,
    M_NOTE,
    m_add_body,
    m_add_h2,
    m_add_note,
    m_add_signature,
    m_add_table,
    m_add_top_title,
    m_new_doc,
    patch_docx_no_simsun,
    soffice_to_pdf,
    verify_pdf_fonts,
)


def _safe_filename_part(text: str) -> str:
    return re.sub(r'[\\/:*?"<>|\s]+', "_", text.strip()).strip("_") or "未命名"


def _check_text_forbidden_phrases(text: str, label: str = "技术与商务澄清函") -> None:
    hits = [w for w in FORBIDDEN_EXTERNAL_PHRASES if w in text]
    if hits:
        raise AssertionError(f"[{label}] 检测到禁止出现的字样：{hits}")


def normalize_letter_items(
    raw_items: list[dict[str, Any]],
    active_version_id: str | None = None,
) -> list[dict[str, str]]:
    """支持直接传入结构化澄清条目，或直接传入 MCP review_tasks 原始数组（自动滤除内部/已关闭/旧版本事项，剥离内部 guidance/impact）。"""
    out: list[dict[str, str]] = []
    target_ver = str(active_version_id).strip() if active_version_id else ""
    for idx, raw in enumerate(raw_items, 1):
        # 若为 MCP review_tasks 结构，强制只保留 scopeKind == supplier 且 status == open
        if "scopeKind" in raw or "status" in raw:
            if raw.get("scopeKind", "supplier") != "supplier":
                continue
            if raw.get("status", "open") != "open":
                continue
            ctx = raw.get("context") or raw.get("reviewContext") or {}
            if target_ver:
                ctx_ver = str(ctx.get("versionId") or "").strip()
                if ctx_ver and ctx_ver != target_ver:
                    continue
                if not ctx_ver:
                    raised_vers = [
                        str(ref.get("proposalVersionId") or "").strip()
                        for ref in (raw.get("refs") or [])
                        if isinstance(ref, dict)
                        and ref.get("refRole") == "raised_on_version"
                        and ref.get("proposalVersionId")
                    ]
                    if raised_vers and target_ver not in raised_vers:
                        continue
            codes = ctx.get("itemCodes") or raw.get("itemCodes") or []
            scope_prefix = "、".join(str(c).strip() for c in codes if str(c).strip())
            base_title = str(ctx.get("title") or raw.get("title") or f"澄清事项 {idx}").strip()
            title = f"{scope_prefix} · {base_title}" if scope_prefix and scope_prefix not in base_title else base_title
            basis = str(ctx.get("requirement") or raw.get("requirement") or "").strip()
            fact = str(ctx.get("response") or raw.get("response") or "").strip()
            request = str(raw.get("question") or "").strip()
        else:
            title = str(raw.get("title") or f"澄清事项 {idx}").strip()
            basis = str(raw.get("basis") or raw.get("requirement") or "").strip()
            fact = str(raw.get("fact") or raw.get("response") or "").strip()
            request = str(raw.get("request") or raw.get("question") or "").strip()

        if not (title or basis or fact or request):
            continue
        out.append(
            {
                "title": title,
                "basis": basis,
                "fact": fact,
                "request": request,
            }
        )
    return out


def generate_clarification_letter(
    config: dict[str, Any],
    outdir: Path,
    render_pdf: bool = True,
    verify_fonts: bool = True,
) -> dict[str, Any]:
    project = str(config.get("project") or "选厂设备采购项目").strip()
    supplier = str(config.get("supplier") or "供应商").strip()
    round_no = config.get("round_no", config.get("roundNo", 1))
    reference = str(config.get("reference") or f"第 {round_no} 轮报价澄清").strip()
    letter_date = str(config.get("date") or date.today().isoformat()).strip()
    issuer = str(config.get("issuer") or "项目采购组").strip()
    title = str(config.get("title") or "技术与商务澄清函").strip()
    active_version_id = config.get("active_version_id") or config.get("activeVersionId")

    items = normalize_letter_items(list(config.get("items") or []), active_version_id=active_version_id)
    if not items:
        raise ValueError("无可用的对外供应商待澄清事项（已自动排除内部核实项、非待办项及历史版本项）")

    intro = str(
        config.get("intro")
        or f"贵司就「{project}」提交的第 {round_no} 轮报价及技术资料已收到。经核查，现有以下 {len(items)} 项事宜请贵司书面澄清或确认："
    ).strip()
    closing = str(
        config.get("closing")
        or "请贵司逐项书面回复并加盖公章（如涉及价格、供货范围或技术参数调整，请一并提供更新后的完整报价单或技术协议）。感谢支持！"
    ).strip()

    doc = m_new_doc(has_cover=False)
    m_add_top_title(doc, title, issuer)
    m_add_table(
        doc,
        headers=["函件要素", "内容"],
        rows_data=[
            ["致送单位", supplier],
            ["项目名称", project],
            ["参考范围", reference],
            ["发函日期", letter_date],
        ],
        widths_cm=[3.6, 12.5],
    )
    m_add_body(doc, intro, after_pt=6)

    for idx, it in enumerate(items, 1):
        m_add_h2(doc, f"{idx}.", it["title"])
        if it["basis"]:
            m_add_note(doc, f"核查依据：{it['basis']}", after_pt=2)
        if it["fact"]:
            m_add_body(doc, it["fact"], lead_label="来件情况：", after_pt=2)
        if it["request"]:
            m_add_body(doc, it["request"], lead_label="请贵司确认或提供：", after_pt=5, bold_substr=it["request"])

    m_add_body(doc, closing, after_pt=6)
    m_add_signature(doc, issuer, letter_date)

    docx_full_text = "\n".join(p.text for p in doc.paragraphs) + "\n" + "\n".join(
        c.text for t in doc.tables for r in t.rows for c in r.cells
    )
    _check_text_forbidden_phrases(docx_full_text, "技术与商务澄清函")

    outdir.mkdir(parents=True, exist_ok=True)
    stem = f"{_safe_filename_part(project)}_{_safe_filename_part(supplier)}_第{round_no}轮技术与商务澄清函_{_safe_filename_part(letter_date)}"
    docx_path = outdir / f"{stem}.docx"
    doc.save(str(docx_path))
    patch_docx_no_simsun(str(docx_path))

    pdf_path: Path | None = None
    font_check: dict[str, Any] | None = None
    if render_pdf:
        pdf_str = soffice_to_pdf(str(docx_path), str(outdir))
        pdf_path = Path(pdf_str)
        with fitz.open(str(pdf_path)) as pdf_doc:
            page_count = len(pdf_doc)
        check_pdf_forbidden_phrases(
            pdf_path,
            range(page_count),
            FORBIDDEN_EXTERNAL_PHRASES,
            "技术与商务澄清函",
        )
        if verify_fonts:
            verify_pdf_fonts(str(pdf_path), range(page_count))
            font_check = {"ok": True, "pages": page_count, "bad_fonts": []}

    return {
        "docx_path": str(docx_path),
        "pdf_path": str(pdf_path) if pdf_path else None,
        "item_count": len(items),
        "font_check": font_check,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="生成 M 样式技术与商务澄清函（DOCX + PDF）")
    parser.add_argument("config", type=Path, help="澄清函输入 JSON（支持自定义 items 或 review_tasks 原始数组）")
    parser.add_argument("--outdir", type=Path, required=True, help="输出目录（建议为 <项目目录>/04_技术与商务澄清函）")
    parser.add_argument("--no-pdf", action="store_true", help="仅生成 Word，不调 LibreOffice 渲染 PDF")
    parser.add_argument("--no-verify-fonts", action="store_true", help="跳过 PDF 字体检查")
    args = parser.parse_args(argv)
    cfg = json.loads(args.config.read_text(encoding="utf-8"))
    res = generate_clarification_letter(
        cfg,
        args.outdir,
        render_pdf=not args.no_pdf,
        verify_fonts=not args.no_verify_fonts,
    )
    print(json.dumps(res, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
