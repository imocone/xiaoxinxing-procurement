#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""报价单与技术协议原件前置透视工具（Excel 公式/数组公式/隐藏行列/合并单元格、PDF 扫描页检出、Word 转分页 PDF）。"""

from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path
from typing import Any

if not __package__:
    sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
    __package__ = "lib.review"

AGG_FORMULA_RE = re.compile(r"\b(?:SUM|SUMIF|SUMIFS|SUBTOTAL|AGGREGATE)\s*\(", re.IGNORECASE)
CROSS_SHEET_RE = re.compile(r"(?:'[^']+'|[A-Za-z0-9_\u4e00-\u9fff]+)!")
LOW_TEXT_THRESHOLD = 55


def _extract_formula_text(value: Any) -> tuple[str | None, bool]:
    """同时支持普通字符串公式、openpyxl ArrayFormula 与 DataTableFormula。"""
    if isinstance(value, str) and value.startswith("="):
        return value, False
    text = getattr(value, "text", None)
    if isinstance(text, str) and text.startswith("="):
        return text, True
    return None, False


def _json_scalar(value: Any) -> Any:
    if value is None or isinstance(value, (str, int, float, bool)):
        return value
    return str(value)


def inspect_excel(path: Path) -> dict[str, Any]:
    import openpyxl

    wb_formula = openpyxl.load_workbook(path, data_only=False)
    wb_values = openpyxl.load_workbook(path, data_only=True)
    sheets_out: list[dict[str, Any]] = []
    warnings: list[str] = []

    try:
        for name in wb_formula.sheetnames:
            ws_f = wb_formula[name]
            ws_v = wb_values[name]

            hidden_rows = sorted(
                int(idx)
                for idx, dim in ws_f.row_dimensions.items()
                if dim.hidden
            )
            hidden_cols = sorted(
                str(col)
                for col, dim in ws_f.column_dimensions.items()
                if dim.hidden
            )
            merged_ranges = [str(rng) for rng in ws_f.merged_cells.ranges]

            formulas: list[dict[str, Any]] = []
            cross_sheet_refs: list[dict[str, Any]] = []
            aggregate_rows: set[int] = set()
            array_formula_count = 0

            for row in ws_f.iter_rows():
                for cell in row:
                    formula_text, is_array = _extract_formula_text(cell.value)
                    if not formula_text:
                        continue
                    cached = ws_v[cell.coordinate].value
                    agg = bool(AGG_FORMULA_RE.search(formula_text))
                    cross = bool(CROSS_SHEET_RE.search(formula_text))
                    if is_array:
                        array_formula_count += 1
                    if agg:
                        aggregate_rows.add(cell.row)
                    entry = {
                        "coord": cell.coordinate,
                        "row": cell.row,
                        "col": cell.column_letter,
                        "formula": formula_text,
                        "cached_value": _json_scalar(cached),
                        "is_array_formula": is_array,
                        "aggregates_rows": agg,
                        "cross_sheet": cross,
                    }
                    formulas.append(entry)
                    if cross:
                        cross_sheet_refs.append(
                            {
                                "coord": cell.coordinate,
                                "row": cell.row,
                                "formula": formula_text,
                                "cached_value": _json_scalar(cached),
                            }
                        )

            sheet_info = {
                "name": name,
                "sheet_state": ws_f.sheet_state,
                "max_row": ws_f.max_row,
                "max_col": ws_f.max_column,
                "hidden_rows": hidden_rows,
                "hidden_cols": hidden_cols,
                "merged_ranges": merged_ranges,
                "formula_count": len(formulas),
                "array_formula_count": array_formula_count,
                "aggregate_rows": sorted(aggregate_rows),
                "cross_sheet_refs": cross_sheet_refs,
                "formulas": formulas,
            }
            sheets_out.append(sheet_info)

            if ws_f.sheet_state != "visible":
                warnings.append(f"工作表「{name}」处于隐藏状态（{ws_f.sheet_state}）")
            if hidden_rows:
                warnings.append(f"工作表「{name}」存在 {len(hidden_rows)} 个隐藏行：{hidden_rows[:12]}")
            if hidden_cols:
                warnings.append(f"工作表「{name}」存在 {len(hidden_cols)} 个隐藏列：{hidden_cols[:12]}")
            if array_formula_count:
                warnings.append(f"工作表「{name}」含 {array_formula_count} 个数组公式（ArrayFormula），请核查是否暗含主子行汇总")
            if aggregate_rows:
                warnings.append(
                    f"工作表「{name}」第 {sorted(aggregate_rows)[:15]} 行含 SUM/SUMIF/SUMIFS/SUBTOTAL 公式，须核清 mathRole（add / included / subtotal）防重复计价"
                )
            if cross_sheet_refs:
                warnings.append(f"工作表「{name}」含 {len(cross_sheet_refs)} 处跨表公式引用（!）")
    finally:
        wb_formula.close()
        wb_values.close()

    return {
        "file": str(path),
        "kind": "excel",
        "sheet_count": len(sheets_out),
        "sheets": sheets_out,
        "warnings": warnings,
    }


def inspect_pdf(
    path: Path,
    render_pages: list[int] | None = None,
    out_dir: Path | None = None,
    dpi: int = 200,
) -> dict[str, Any]:
    import fitz

    doc = fitz.open(str(path))
    pages_out: list[dict[str, Any]] = []
    needs_vision_pages: list[int] = []
    rendered_files: list[dict[str, Any]] = []
    render_set = set(render_pages or [])

    try:
        for idx, page in enumerate(doc, 1):
            raw_text = page.get_text("text") or ""
            compact_chars = len(re.sub(r"\s+", "", raw_text))
            image_count = len(page.get_images(full=False))
            needs_vision = compact_chars < LOW_TEXT_THRESHOLD
            if needs_vision:
                needs_vision_pages.append(idx)
            pages_out.append(
                {
                    "page": idx,
                    "char_count": compact_chars,
                    "image_count": image_count,
                    "needs_vision": needs_vision,
                }
            )
            if out_dir and idx in render_set:
                out_dir.mkdir(parents=True, exist_ok=True)
                img_path = out_dir / f"{path.stem}_p{idx:03d}.png"
                pix = page.get_pixmap(dpi=dpi)
                pix.save(str(img_path))
                rendered_files.append({"page": idx, "path": str(img_path)})
    finally:
        doc.close()

    warnings: list[str] = []
    if needs_vision_pages:
        warnings.append(
            f"共 {len(needs_vision_pages)} 页有效字符少于 {LOW_TEXT_THRESHOLD} 字，属扫描件或图片页，必须看图核对：{needs_vision_pages}"
        )

    return {
        "file": str(path),
        "kind": "pdf",
        "page_count": len(pages_out),
        "needs_vision_pages": needs_vision_pages,
        "pages": pages_out,
        "rendered_files": rendered_files,
        "warnings": warnings,
    }


def inspect_doc(
    path: Path,
    render_pages: list[int] | None = None,
    out_dir: Path | None = None,
    dpi: int = 200,
) -> dict[str, Any]:
    ext = path.suffix.lower()
    if ext in (".xlsx", ".xlsm"):
        return inspect_excel(path)
    if ext == ".pdf":
        return inspect_pdf(path, render_pages=render_pages, out_dir=out_dir, dpi=dpi)
    if ext in (".doc", ".docx"):
        from ..files.source_files import render_word_preview_pdf

        if out_dir is None:
            import tempfile

            with tempfile.TemporaryDirectory(prefix="inspect_word_") as tmp:
                rendered = render_word_preview_pdf(path, Path(tmp))
                pdf_info = inspect_pdf(Path(rendered["pdfPath"]), dpi=dpi)
                pdf_info["file"] = str(path)
                pdf_info["kind"] = "word"
                pdf_info["converted_pdf"] = None
                return pdf_info
        rendered = render_word_preview_pdf(path, out_dir)
        pdf_path = Path(rendered["pdfPath"])
        pdf_info = inspect_pdf(pdf_path, render_pages=render_pages, out_dir=out_dir, dpi=dpi)
        pdf_info["file"] = str(path)
        pdf_info["kind"] = "word"
        pdf_info["converted_pdf"] = str(pdf_path)
        return pdf_info
    raise ValueError(f"暂不支持的文件类型：{ext or '无后缀'}（支持 .xlsx/.xlsm/.pdf/.doc/.docx）")


def _parse_pages(raw: str | None) -> list[int]:
    if not raw:
        return []
    pages: list[int] = []
    for part in raw.split(","):
        part = part.strip()
        if not part:
            continue
        if "-" in part:
            lo, hi = part.split("-", 1)
            pages.extend(range(int(lo), int(hi) + 1))
        else:
            pages.append(int(part))
    return sorted(set(p for p in pages if p > 0))


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="透视报价单/技术协议原件的公式陷阱、隐藏行列与低文本扫描页")
    parser.add_argument("source", type=Path, help="待检查原件路径（.xlsx / .xlsm / .pdf / .doc / .docx）")
    parser.add_argument("--render-pages", default="", help="可选：导出 PDF 指定页为 PNG（如 1,2,5-7）")
    parser.add_argument("--out-dir", type=Path, default=None, help="可选：输出渲染 PNG 或 Word 分页 PDF 的目录")
    parser.add_argument("--dpi", type=int, default=200, help="PDF 渲染 PNG 分辨率，默认 200")
    args = parser.parse_args(argv)
    if not args.source.is_file():
        print(f"文件不存在：{args.source}", file=sys.stderr)
        return 2
    report = inspect_doc(
        args.source,
        render_pages=_parse_pages(args.render_pages),
        out_dir=args.out_dir,
        dpi=args.dpi,
    )
    print(json.dumps(report, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
