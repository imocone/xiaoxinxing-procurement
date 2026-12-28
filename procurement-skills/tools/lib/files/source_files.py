#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""纯本地文件工具：原件摘要、文本分页索引、厂家抽屉整理体检、Word 同源分页 PDF 副本生成。

本模块完全不依赖 Excel 业务台账，也不连接或理解妙搭系统接口。
"""

import argparse
import hashlib
import json
import re
import subprocess
import sys
from collections import defaultdict
from pathlib import Path

if not __package__:
    sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
    __package__ = "lib.files"


def demand(valid, message):
    if not valid:
        raise ValueError(message)


def sha(path):
    with Path(path).open("rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


def extract(path):
    """按原件自然页/行提取检索内容；扫描低文本页显式保留供看图核对。"""
    path = Path(path)
    suffix = path.suffix.lower()
    if suffix == ".pdf":
        import fitz

        with fitz.open(path) as doc:
            for page in doc:
                text = page.get_text(sort=True)
                yield f"第{page.number + 1}页", text
    elif suffix in (".doc", ".docx"):
        text = subprocess.check_output(
            ["textutil", "-convert", "txt", "-stdout", str(path)]
        ).decode()
        for j, line in enumerate(text.splitlines(), 1):
            if line.strip():
                yield f"文本行{j}", line
    elif suffix in (".xlsx", ".xlsm"):
        import openpyxl

        w = openpyxl.load_workbook(path, read_only=True, data_only=True)
        try:
            for sheet in w:
                for i, row in enumerate(sheet.values, 1):
                    if any(x is not None for x in row):
                        yield f"{sheet.title}!{i}", " | ".join(
                            "" if v is None else str(v) for v in row
                        )
        finally:
            w.close()
    else:
        raise ValueError(f"需另行转录并保留原件 {path.name}")


def index_files(paths):
    """按 SHA-256 去重并建立本地原件页/行索引（自动跳过目录与隐藏文件）。"""
    result = {}
    for path in map(Path, paths):
        if not path.is_file() or path.name.startswith("."):
            continue
        h = sha(path)
        if h in result:
            result[h]["duplicates"].append(path.name)
            continue
        parts = list(extract(path))
        result[h] = dict(
            name=path.name,
            duplicates=[],
            sections=dict(parts),
            inspect=[k for k, t in parts if len(re.sub(r"\s+", "", t)) < 55]
            if path.suffix.lower() == ".pdf"
            else [],
            empty=not any(t.strip() for _, t in parts),
        )
    return result


def audit_supplier_drawer(ret_dir):
    """检查「03_供应商回函原件」是否按「一厂家一抽屉」整洁归档（只读，绝不移动文件）。"""
    root = Path(ret_dir)
    issues = []
    if not root.is_dir():
        return {"exists": False, "vendors": [], "issues": issues}

    loose = sorted(
        f.name for f in root.iterdir() if f.is_file() and not f.name.startswith(".")
    )
    if loose:
        issues.append(
            {
                "kind": "loose_top_level",
                "target": root.name,
                "detail": f"顶层存在 {len(loose)} 个未归入厂家抽屉的散放文件：{loose[:5]}",
            }
        )
    if (root / "_已拆分标准件").exists():
        issues.append(
            {
                "kind": "legacy_split_dir",
                "target": "_已拆分标准件",
                "detail": "存在旧层级目录「_已拆分标准件」，建议直接按厂家简称归档至 03_供应商回函原件/<厂家简称>/",
            }
        )

    vendors = []
    for sub in sorted(root.iterdir()):
        if not sub.is_dir() or sub.name.startswith(".") or sub.name == "_已拆分标准件":
            continue
        vendors.append(sub.name)
        by_hash = defaultdict(list)
        for item in sorted(sub.iterdir()):
            if item.name.startswith(".") or item.name == "00_来件原始整包":
                continue
            if item.is_file():
                if item.suffix.lower() in (".zip", ".rar", ".7z"):
                    issues.append(
                        {
                            "kind": "archive_outside_raw_box",
                            "target": f"{sub.name}/{item.name}",
                            "detail": "压缩整包应收入该厂家的 00_来件原始整包/ 目录",
                        }
                    )
                else:
                    by_hash[sha(item)].append(item.name)
        for digest, names in by_hash.items():
            if len(names) > 1:
                issues.append(
                    {
                        "kind": "duplicate_file",
                        "target": sub.name,
                        "sha256": digest,
                        "detail": f"同厂家抽屉内存在内容完全相同的重复文件：{names}",
                    }
                )
    return {"exists": True, "vendors": vendors, "issues": issues}


def render_word_preview_pdf(doc_path, out_dir, soffice_bin=None):
    """将 Word 原件 (.doc/.docx) 转为本地同源分页 PDF 副本并核对指纹与页数。

    注意：仅生成本地核对用 PDF 副本，绝不写入任何数据库或替代妙搭 review_previews 登记。
    """
    import fitz

    from ..style.m_style import soffice_to_pdf

    src = Path(doc_path).resolve()
    demand(src.is_file() and src.suffix.lower() in (".doc", ".docx"), f"仅支持 Word 文件：{src}")
    out_root = Path(out_dir).resolve()
    out_root.mkdir(parents=True, exist_ok=True)
    pdf_path = Path(soffice_to_pdf(str(src), str(out_root), soffice_bin=soffice_bin))
    with fitz.open(str(pdf_path)) as doc:
        page_count = len(doc)
    demand(page_count > 0, "生成的分页 PDF 页数为 0")
    return {
        "sourcePath": str(src),
        "sourceSha256": sha(src),
        "pdfPath": str(pdf_path),
        "pdfSha256": sha(pdf_path),
        "pageCount": page_count,
    }


if __name__ == "__main__":
    p = argparse.ArgumentParser(description="本地原件文件索引、抽屉整理检查与 Word 分页预览生成")
    sub = p.add_subparsers(dest="cmd", required=True)

    p_idx = sub.add_parser("index", help="按 SHA-256 去重并建立原件分页/行索引")
    p_idx.add_argument("files", type=Path, nargs="+")

    p_aud = sub.add_parser("audit-dir", help="只读检查「03_供应商回函原件」抽屉整洁度与同厂重复件")
    p_aud.add_argument("directory", type=Path)

    p_pdf = sub.add_parser("word-pdf", help="将 Word 原件转为本地同源分页 PDF 副本并输出指纹与页数")
    p_pdf.add_argument("doc", type=Path)
    p_pdf.add_argument("outdir", type=Path)

    args = p.parse_args()
    if args.cmd == "index":
        print(json.dumps(index_files(args.files), ensure_ascii=False))
    elif args.cmd == "audit-dir":
        print(json.dumps(audit_supplier_drawer(args.directory), ensure_ascii=False, indent=2))
    elif args.cmd == "word-pdf":
        print(json.dumps(render_word_preview_pdf(args.doc, args.outdir), ensure_ascii=False, indent=2))
