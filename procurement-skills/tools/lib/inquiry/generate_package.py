#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
选矿厂设备采购全套文件一键生成器（复用 m-doc-style 排版引擎）

支持两种模式（由配置 JSON 是否含 `packages` 自动切换，100% 向后兼容）：
A. 整厂发包模式（无 `packages`）：
   1. <project_short>设备采购清单.xlsx（统一 9 列、纯 PingFang SC、配套 1.5 级缩进）
   2. <project_short>设备采购询价文件.docx + 合并版 .pdf（竖版正文 + 横版清单）
   3. [可选 --include-plan] 选矿设备采购管理方案.docx + 合并版 .pdf

B. 工段分包发包模式（配置含 `packages` 数组）：
   1. 甲方留底标准清单与配置（位于 `--outdir` 根目录）：
      - <project_short>全厂设备采购总清单.xlsx（9 列全厂完整基准）
      - [可选 --include-plan] 内部采购管理方案 .docx + .pdf
   2. 各工段独立发包目录（位于 `--outdir/分包发包文件/<包号>_<分包名>/`）：
      - <project_short>_<包号>_<分包名>_设备采购清单.xlsx（仅含本包设备、纯 PingFang SC）
      - <project_short>_<包号>_<分包名>_设备采购询价文件.docx + 合并版 .pdf（竖版分包询价正文 + 仅含本包设备的横版清单）
   3. [可选 --verify] 全自动字体（零 Calibri/Carlito/宋体/SimSun）、字符、表结构、防漏项、防串包与红线禁词验收
"""

import argparse
import json
import math
import os
import re
import sys
import tempfile

import fitz
import openpyxl
from openpyxl.styles import Alignment, Border, Font, PatternFill, Side
from openpyxl.utils import get_column_letter

# 统一从采购工具包导入 M 样式排版引擎（支持模块导入与脚本直接运行）
if not __package__:
    _TOOLS_ROOT = os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..'))
    if _TOOLS_ROOT not in sys.path:
        sys.path.insert(0, _TOOLS_ROOT)
    from lib.inquiry.inquiry_terms import (  # noqa: E402
        FORBIDDEN_EXTERNAL_PHRASES,
        add_unified_requirements_section,
        apply_letter_margins,
        clean_contact_value,
        clean_list_doc_title,
        set_cell_borders_custom,
        set_table_repeat_header_and_cant_split,
    )
    from lib.style.m_style import (  # noqa: E402

        EXCEL_FONT,
        M_BLACK_HEX,
        M_BODY_HEX,
        M_LINE_LIGHT,
        M_NOTE_HEX,
        M_SLATE_HEX,
        M_SUBTITLE_HEX,
        M_TH_BG_HEX,
        M_ZEBRA_HEX,
        m_add_body,
        m_add_h1,
        m_add_h2,
        m_add_note,
        m_add_signature,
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
        add_unified_requirements_section,
        apply_letter_margins,
        clean_contact_value,
        clean_list_doc_title,
        set_cell_borders_custom,
        set_table_repeat_header_and_cant_split,
    )
    from ..style.m_style import (  # noqa: E402

        EXCEL_FONT,
        M_BLACK_HEX,
        M_BODY_HEX,
        M_LINE_LIGHT,
        M_NOTE_HEX,
        M_SLATE_HEX,
        M_SUBTITLE_HEX,
        M_TH_BG_HEX,
        M_ZEBRA_HEX,
        m_add_body,
        m_add_h1,
        m_add_h2,
        m_add_note,
        m_add_signature,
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

FORBIDDEN_PHRASES = FORBIDDEN_EXTERNAL_PHRASES


# ==============================================================================
# 0. 工具函数、配置校验与工段分包切分
# ==============================================================================
def _vis_len(val):
    """估算中英混排字符串在 Excel 列宽单位中的显示宽度（中文约 2 单位，ASCII 约 1 单位）。"""
    if val is None:
        return 0
    return sum(2 if ord(ch) > 127 else 1 for ch in str(val))


def _calc_row_lines(val, col_width, is_sub=False, indent_extra=0):
    """计算单元格是否需要多行显示，保证正常短文本恒为 1 行，超宽文本自动撑高防截断。"""
    if val is None:
        return 1
    s = str(val)
    cap = max(8.0, (col_width - indent_extra) * (1.12 if is_sub else 1.0))
    total_lines = 0
    for seg in s.split("\n"):
        vl = _vis_len(seg)
        total_lines += max(1, math.ceil(vl / cap)) if vl > cap else 1
    return max(1, total_lines)


def _set_wb_default_font(wb):
    """彻底清除 openpyxl 默认 Calibri 字体（含 _fonts[0] 与 Normal 样式），统一设为 PingFang SC。"""
    base_font = Font(name=EXCEL_FONT, size=11, color=M_BODY_HEX)
    try:
        wb._named_styles["Normal"].font = base_font
    except Exception:
        pass
    try:
        if getattr(wb, "_fonts", None):
            wb._fonts[0] = base_font
    except Exception:
        pass


def _safe_filename(text):
    """清理文件名中的非法路径字符，保持中文直观清晰。"""
    for ch in ("/", "\\", ":", "*", "?", '"', "<", ">", "|"):
        text = text.replace(ch, "_")
    return text.strip()


def _matches_code_rule(code, rule):
    """支持精确编号匹配或前缀匹配（规则以 `-` 结尾或带 `*` 视为前缀）。"""
    if not rule:
        return False
    r = str(rule).strip()
    if r.endswith("*"):
        return code.startswith(r[:-1])
    if r.endswith("-"):
        return code.startswith(r)
    return code == r


def _compute_meta(rows, system_codes, sample_main_code=None, sample_sub_code=None, group_count=0):
    main_rows = [r for r in rows if not r[1]]
    sub_rows = [r for r in rows if r[1]]
    if not main_rows:
        raise ValueError("equipment_rows must contain at least one main item")
    used_procs = {r[2] for r in rows}
    scoped_sys = [[sc, sn] for sc, sn in system_codes if sn in used_procs]
    if not scoped_sys:
        scoped_sys = list(system_codes)
    return {
        "sys_count": len(scoped_sys),
        "scoped_system_codes": scoped_sys,
        "main_count": len(main_rows),
        "sub_count": len(sub_rows),
        "group_count": group_count,
        "total_count": len(rows),
        "sample_main_code": sample_main_code or main_rows[0][0],
        "sample_sub_code": sample_sub_code or (sub_rows[0][0] if sub_rows else None),
    }


def _project_standard_items_to_rows(items):
    """将统一标准源 items 投影为询价整包 9 列 equipment_rows，彻底消除双源数据分裂。"""
    projected = []
    for it in items:
        code = it["item_code"]
        is_sub = it["item_role"] == "accessory"
        proc = it["section"]
        name = str(it["name"]).replace("\n", " / ").strip()
        spec_lines = [s.strip() for s in str(it.get("spec_power") or "").split("\n") if s.strip()]
        model_parts = []
        unit_kw = ""
        total_kw = ""
        for ln in spec_lines:
            m1 = re.match(r"^单机\s+(.+?)\s+kW$", ln, re.IGNORECASE)
            m2 = re.match(r"^合计\s+(.+?)\s+kW$", ln, re.IGNORECASE)
            if m1:
                unit_kw = m1.group(1)
            elif m2:
                total_kw = m2.group(1)
            else:
                model_parts.append(ln)
        model_spec = "；".join(model_parts)
        qty = str(it.get("quantity") or "").strip()
        note_parts = [
            f"所属机组：{it['assembly_group']}" if it.get("assembly_group") else "",
            it.get("conditions") or "",
            it.get("tech_requirements") or "",
            it.get("supply_scope") or "",
        ]
        remark = "；".join(p.strip() for p in note_parts if p and p.strip())
        projected.append([code, is_sub, proc, name, model_spec, qty, unit_kw, total_kw, remark])
    return projected


def load_and_validate_config(config_path):
    with open(config_path, "r", encoding="utf-8") as f:
        cfg = json.load(f)

    # 支持直接引用唯一标准源 JSON（standard_list_path 或内嵌 items），消灭两套数据源分裂
    if not cfg.get("equipment_rows"):
        if cfg.get("standard_list_path"):
            ref_path = cfg["standard_list_path"]
            if not os.path.isabs(ref_path):
                ref_path = os.path.join(os.path.dirname(os.path.abspath(config_path)), ref_path)
            if __package__:
                from .generate_tech_list import load_tech_list_config
            else:
                from lib.inquiry.generate_tech_list import load_tech_list_config
            std_cfg, std_meta = load_tech_list_config(ref_path)
            cfg["_standard_cfg"] = std_cfg
            cfg["_standard_items"] = std_meta["items"]
            cfg["_standard_assembly_groups"] = std_meta.get("assembly_group_defs") or []
            cfg["equipment_rows"] = _project_standard_items_to_rows(std_meta["items"])
        elif cfg.get("items"):
            if __package__:
                from .generate_tech_list import validate_tech_list_config
            else:
                from lib.inquiry.generate_tech_list import validate_tech_list_config
            std_meta = validate_tech_list_config(
                {
                    "title": cfg.get("project_full", "设备清单"),
                    "purchaser": cfg.get("purchaser", "采购方"),
                    "items": cfg["items"],
                    **(
                        {"assembly_groups": cfg["assembly_groups"]}
                        if cfg.get("assembly_groups") is not None
                        else {}
                    ),
                }
            )
            cfg["_standard_cfg"] = cfg
            cfg["_standard_items"] = std_meta["items"]
            cfg["_standard_assembly_groups"] = std_meta.get("assembly_group_defs") or []
            cfg["equipment_rows"] = _project_standard_items_to_rows(std_meta["items"])

    required = [
        "project_short",
        "project_full",
        "purchaser",
        "contact",
        "date_str",
        "source_desc",
        "code_rule_desc",
        "system_codes",
        "equipment_rows",
    ]
    missing = [k for k in required if not cfg.get(k)]
    if missing:
        raise ValueError(f"Missing required config keys: {missing}")

    sys_names = {sn for _, sn in cfg["system_codes"]}
    rows = cfg["equipment_rows"]
    seen_codes = set()
    cur_main_code = None
    cur_main_proc = None

    for idx, row in enumerate(rows, 1):
        if len(row) != 9:
            raise ValueError(f"Row {idx} must have exactly 9 fields, got {len(row)}: {row}")
        code, is_sub, proc, name = row[0], row[1], row[2], row[3]
        if not isinstance(code, str) or not code.strip():
            raise ValueError(f"Row {idx} has empty code")
        if code != code.strip():
            raise ValueError(f"Row {idx} code has leading/trailing spaces: {code!r}")
        if code in seen_codes:
            raise ValueError(f"Duplicate procurement code: {code}")
        seen_codes.add(code)
        if not isinstance(is_sub, bool):
            raise ValueError(f"Row {idx} is_sub must be bool, got {is_sub!r}")
        if not proc or not name:
            raise ValueError(f"Row {idx} missing process or name: {row}")
        if proc not in sys_names:
            raise ValueError(f"Row {idx} process {proc!r} not in system_codes: {sorted(sys_names)}")
        if isinstance(name, str) and name != name.strip():
            raise ValueError(f"Row {idx} name has leading/trailing spaces: {name!r}")

        if not is_sub:
            cur_main_code = code
            cur_main_proc = proc
        else:
            if cur_main_code is None:
                raise ValueError(f"Row {idx} sub-item {code} appears before any main item")
            if not (code.startswith(cur_main_code + "-") or "-PT-" in code):
                raise ValueError(f"Row {idx} sub-item {code} does not match parent main code {cur_main_code} or -PT- format")
            if proc != cur_main_proc:
                raise ValueError(
                    f"Row {idx} sub-item {code} process {proc!r} differs from parent {cur_main_proc!r}"
                )

    meta = _compute_meta(
        rows,
        cfg["system_codes"],
        sample_main_code=cfg.get("sample_main_code"),
        sample_sub_code=cfg.get("sample_sub_code"),
        group_count=len(cfg.get("_standard_assembly_groups") or []),
    )
    return cfg, meta


def resolve_packages(cfg):
    """
    将全厂 equipment_rows 按 cfg['packages'] 切分为若干独立工段分包。
    规则：
    - 按主项归属切分，命中某主项时其全部下属配套子项自动跟随；
    - 支持 `processes`（按归属流程）、`include_codes`（按编号或前缀纳入）、`exclude_codes`（排除）；
    - 强制校验：无空包、无遗漏主项（除非 allow_unassigned=True）、无意外重叠主项（除非显式 allow_overlap_codes）。
    返回: (resolved_packages, code_to_pkg_labels)
    """
    raw_pkgs = cfg.get("packages") or []
    if not raw_pkgs:
        return [], {}

    std_items = cfg.get("_standard_items")
    # 将全厂清单按原子切分单元分组：
    # - 标准源模式（_standard_items）：同一 assembly_group（所有主项+专属配套+共用配套）为一个原子组；非成组单机按 [主项+专属配套] 为一组，绝不拆裂共用配套！
    # - 兼容旧模式：按 [主项 + 下属全部配套] 分组
    groups = []
    if std_items:
        row_by_code = {r[0]: r for r in cfg["equipment_rows"]}
        ag_groups = {}
        standalone_by_main = {}
        for it in std_items:
            row = row_by_code[it["item_code"]]
            ag = it.get("assembly_group")
            if ag:
                if ag not in ag_groups:
                    g = {"rows": [], "std_items": [], "main_codes": [], "procs": set()}
                    ag_groups[ag] = g
                    groups.append(g)
                g = ag_groups[ag]
                g["rows"].append(row)
                g["std_items"].append(it)
                g["procs"].add(it["section"])
                if it["item_role"] == "main":
                    g["main_codes"].append(it["item_code"])
            elif it["item_role"] == "main":
                g = {"rows": [row], "std_items": [it], "main_codes": [it["item_code"]], "procs": {it["section"]}}
                standalone_by_main[it["item_code"]] = g
                groups.append(g)
            else:
                g = standalone_by_main[it["parent_code"]]
                g["rows"].append(row)
                g["std_items"].append(it)
        all_main_codes = [it["item_code"] for it in std_items if it["item_role"] == "main"]
    else:
        for row in cfg["equipment_rows"]:
            if not row[1]:
                groups.append({"rows": [row], "std_items": None, "main_codes": [row[0]], "procs": {row[2]}})
            else:
                groups[-1]["rows"].append(row)
        all_main_codes = [g["main_codes"][0] for g in groups]

    sys_names = {sn for _, sn in cfg["system_codes"]}
    seen_pkg_codes = set()
    assigned_map = {}  # main_code -> list[pkg_label]
    allow_overlap_all = set(cfg.get("allow_overlap_codes") or [])
    resolved = []

    for idx, pdef in enumerate(raw_pkgs, 1):
        p_code = str(pdef.get("code") or f"{idx:02d}").strip()
        p_name = str(pdef.get("name") or "").strip()
        if not p_name:
            raise ValueError(f"Package #{idx} missing 'name'")
        if p_code in seen_pkg_codes:
            raise ValueError(f"Duplicate package code: {p_code}")
        seen_pkg_codes.add(p_code)

        procs = list(pdef.get("processes") or [])
        unknown_procs = [p for p in procs if p not in sys_names]
        if unknown_procs:
            raise ValueError(f"Package {p_code} {p_name} references unknown processes: {unknown_procs}")
        inc_rules = list(pdef.get("include_codes") or [])
        exc_rules = list(pdef.get("exclude_codes") or [])
        allow_overlap = allow_overlap_all | set(pdef.get("allow_overlap_codes") or [])
        pkg_label = f"{p_code} {p_name}"

        pkg_rows = []
        pkg_std_items = [] if std_items else None
        pkg_main_codes = []
        for g in groups:
            hit_proc = any(p in procs for p in g["procs"])
            hit_inc = any(_matches_code_rule(mc, r) for mc in g["main_codes"] for r in inc_rules)
            hit_exc = any(_matches_code_rule(mc, r) for mc in g["main_codes"] for r in exc_rules)
            if (hit_proc or hit_inc) and not hit_exc:
                pkg_rows.extend(g["rows"])
                if pkg_std_items is not None and g["std_items"] is not None:
                    pkg_std_items.extend(g["std_items"])
                for mc in g["main_codes"]:
                    pkg_main_codes.append(mc)
                    assigned_map.setdefault(mc, []).append(pkg_label)

        if not pkg_main_codes:
            raise ValueError(f"Package {pkg_label} matched 0 main equipment items! Check processes/include_codes.")

        pkg_group_count = len({it.get("assembly_group") for it in (pkg_std_items or []) if it.get("assembly_group")})
        pkg_meta = _compute_meta(pkg_rows, cfg["system_codes"], group_count=pkg_group_count)
        pkg_cfg = dict(cfg)
        pkg_cfg["equipment_rows"] = pkg_rows
        if pkg_std_items is not None:
            pkg_cfg["_standard_items"] = pkg_std_items
        pkg_cfg["system_codes"] = pkg_meta["scoped_system_codes"]
        resolved.append({
            "code": p_code,
            "name": p_name,
            "label": pkg_label,
            "folder_name": _safe_filename(f"{p_code}_{p_name}"),
            "file_prefix": _safe_filename(f"{cfg['project_short']}_{p_code}_{p_name}"),
            "allow_partial": pdef.get("allow_partial", True),
            "scope_note": (pdef.get("scope_note") or "").strip(),
            "operating_conditions": (pdef.get("operating_conditions") or "").strip(),
            "target_vendors": list(pdef.get("target_vendors") or []),
            "main_codes": pkg_main_codes,
            "all_codes": [r[0] for r in pkg_rows],
            "cfg": pkg_cfg,
            "meta": pkg_meta,
            "allow_overlap": allow_overlap,
        })

    # 校验覆盖完整性与无意外重叠
    missing_mains = [mc for mc in all_main_codes if mc not in assigned_map]
    if missing_mains and not cfg.get("allow_unassigned"):
        raise ValueError(
            f"Unassigned main equipment items not in any package ({len(missing_mains)}): {missing_mains[:8]}"
        )

    overlaps = []
    for mc, lbls in assigned_map.items():
        if len(lbls) > 1:
            if not any(_matches_code_rule(mc, r) for r in allow_overlap_all):
                # 检查是否每个涉及包都允许该编号重叠
                in_pkgs = [p for p in resolved if mc in p["main_codes"]]
                if not all(any(_matches_code_rule(mc, r) for r in p["allow_overlap"]) for p in in_pkgs):
                    overlaps.append((mc, lbls))
    if overlaps:
        raise ValueError(f"Unexpected overlapping main items across packages: {overlaps[:5]}")

    # 展开到全厂每一行（配套继承所属主项/机组的分包标签）
    code_to_pkg = {}
    for g in groups:
        lbls = []
        for mc in g["main_codes"]:
            for l in assigned_map.get(mc, []):
                if l not in lbls:
                    lbls.append(l)
        lbl = " / ".join(lbls) if lbls else "未分包"
        for r in g["rows"]:
            code_to_pkg[r[0]] = lbl

    return resolved, code_to_pkg


def _summary_phrase(meta):
    base = f"共 {meta['sys_count']} 个工段、{meta['main_count']} 项主设备"
    if meta["sub_count"] > 0:
        base = f"{base}及 {meta['sub_count']} 项配套明细"
    if meta.get("group_count", 0) > 0:
        base = f"{base}（含 {meta['group_count']} 套成套机组）"
    return base


def _clean_external_remark(note):
    """对外清单自动隐藏内部溯源行号标签（如 [V6汇总表第4行 · 原号101]），保留内部配置 JSON 完整记录。"""
    if not note:
        return None
    s = str(note)
    s = re.sub(r"[；;，,\s]*\[[^\[\]]*(?:第\s*\d+\s*行|原号|汇总表)[^\[\]]*\]", "", s)
    s = re.sub(r"；{2,}", "；", s).strip("；; \t\n")
    return s or None


# ==============================================================================
# 1. 对外标准化采购清单（Excel，支持整厂与单工段分包）
# ==============================================================================
def build_equipment_list_xlsx(cfg, meta, out_path, package_info=None, is_master=False):
    # 当由唯一标准源（standard_list_path / items）驱动时，直接委托新版 9 列 + 隐藏「系统导入契约 v1」生成器，彻底消除双轨分裂！
    if cfg.get("_standard_items"):
        if __package__:
            from .generate_tech_list import build_tech_list_xlsx
        else:
            from lib.inquiry.generate_tech_list import build_tech_list_xlsx
        short = cfg["project_short"]
        std_cfg = cfg.get("_standard_cfg") or {}
        if package_info:
            doc_title = f"{short}设备清单及技术参数（{package_info['label']}）"
        elif is_master:
            doc_title = f"{short}全厂设备清单及技术参数"
        else:
            doc_title = std_cfg.get("title") or f"{short}设备清单及技术参数"
        used_groups = {it.get("assembly_group") for it in cfg["_standard_items"] if it.get("assembly_group")}
        scoped_groups = [
            g for g in (cfg.get("_standard_assembly_groups") or []) if g.get("name") in used_groups
        ]
        build_cfg = {
            "title": doc_title,
            "purchaser": cfg["purchaser"],
            "items": cfg["_standard_items"],
        }
        if scoped_groups:
            build_cfg["assembly_groups"] = scoped_groups
        if std_cfg.get("col_widths"):
            build_cfg["col_widths"] = std_cfg["col_widths"]
        if std_cfg.get("allow_split_large_groups") is not None:
            build_cfg["allow_split_large_groups"] = std_cfg["allow_split_large_groups"]
        if std_cfg.get("page_break_before_codes"):
            scoped_codes = {it["item_code"] for it in cfg["_standard_items"]}
            pb_codes = [c for c in std_cfg["page_break_before_codes"] if c in scoped_codes]
            if pb_codes:
                build_cfg["page_break_before_codes"] = pb_codes
        build_tech_list_xlsx(build_cfg, out_path)
        print("Built (standard v1 contract):", out_path)
        return

    rows = cfg["equipment_rows"]
    wb = openpyxl.Workbook()
    _set_wb_default_font(wb)
    ws = wb.active

    if package_info:
        sheet_title = f"{package_info['code']}_{package_info['name']}"[:31]
        doc_title = f"{cfg['project_full']}设备采购清单（{package_info['label']}）"
        footer_title = f"{cfg['project_short']} · {package_info['label']}设备采购清单"
    elif is_master:
        sheet_title = f"{cfg['project_short']}全厂总清单"[:31]
        doc_title = f"{cfg['project_full']}全厂设备采购总清单"
        footer_title = f"{cfg['project_short']}全厂设备采购总清单"
    else:
        sheet_title = f"{cfg['project_short']}采购清单"[:31]
        doc_title = f"{cfg['project_full']}设备采购清单"
        footer_title = f"{cfg['project_short']}设备采购清单"

    ws.title = sheet_title
    ws.views.sheetView[0].showGridLines = False

    f_title = Font(name=EXCEL_FONT, size=14, bold=True, color=M_BLACK_HEX)
    f_sub = Font(name=EXCEL_FONT, size=8.5, color=M_NOTE_HEX)
    f_hdr = Font(name=EXCEL_FONT, size=9, bold=True, color=M_SLATE_HEX)
    f_main = Font(name=EXCEL_FONT, size=9, color=M_BODY_HEX)
    f_main_code = Font(name=EXCEL_FONT, size=9, bold=True, color=M_SLATE_HEX)
    f_main_lvl = Font(name=EXCEL_FONT, size=9, bold=True, color=M_SLATE_HEX)
    f_subitem = Font(name=EXCEL_FONT, size=8, color=M_SUBTITLE_HEX)
    f_note_title = Font(name=EXCEL_FONT, size=9, bold=True, color=M_SLATE_HEX)
    f_note_lbl = Font(name=EXCEL_FONT, size=8.5, bold=True, color=M_SLATE_HEX)
    f_note_txt = Font(name=EXCEL_FONT, size=8.5, color=M_SUBTITLE_HEX)

    fill_hdr = PatternFill("solid", fgColor=M_TH_BG_HEX)
    fill_sub = PatternFill("solid", fgColor=M_ZEBRA_HEX)
    fill_white = PatternFill("solid", fgColor="FFFFFF")

    thin_light = Side(style="thin", color=M_LINE_LIGHT)
    thin_slate = Side(style="thin", color=M_SLATE_HEX)
    med_slate = Side(style="medium", color=M_SLATE_HEX)

    border_hdr = Border(top=thin_slate, bottom=med_slate)
    border_row = Border(bottom=thin_light)
    border_last = Border(bottom=med_slate)

    # 统一黄金固定列宽（总宽 136.8 字符，横版 A4 单页宽导出实测字号 >= 7.3pt，兼顾18位子编号零折行、长型号与长备注）
    col_widths = {
        "A": 18.6,
        "B": 5.0,
        "C": 14.0,
        "D": 13.6,
        "E": 18.6,
        "F": 5.8,
        "G": 11.6,
        "H": 7.6,
        "I": 42.0,
    }
    col_w_list = [col_widths[c] for c in "ABCDEFGHI"]

    # Row 1: 主标题
    ws.merge_cells("A1:I1")
    ws["A1"] = doc_title
    for ci in range(1, 10):
        ws.cell(1, ci).font = f_title
    ws["A1"].alignment = Alignment(horizontal="left", vertical="center")
    ws.row_dimensions[1].height = 26

    # Row 2: 副标题
    ws.merge_cells("A2:I2")
    ws["A2"] = f"采购主体：{cfg['purchaser']}  ·  编制依据：{cfg['source_desc']}  ·  {_summary_phrase(meta)}"
    for ci in range(1, 10):
        ws.cell(2, ci).font = f_sub
    ws["A2"].alignment = Alignment(horizontal="left", vertical="center")
    ws.row_dimensions[2].height = 16

    # Row 3: 统一 9 列表头
    headers = ["采购编号", "层级", "归属流程", "设备名称", "规格型号", "数量", "单机功率\n(kW)", "总功率\n(kW)", "备注"]
    ws.row_dimensions[3].height = 25
    for ci, h in enumerate(headers, 1):
        cell = ws.cell(3, ci, h)
        cell.font = f_hdr
        cell.fill = fill_hdr
        cell.border = border_hdr
        cell.alignment = Alignment(horizontal="center" if ci in (2, 6, 7, 8) else "left", vertical="center", wrap_text=True)

    # Row 4..N: 设备数据行
    start_row = 4
    for idx, row in enumerate(rows):
        r = start_row + idx
        code, is_sub, proc, name, model, qty, sp, tp, note = row
        disp_note = note if is_master else _clean_external_remark(note)
        level = "配套" if is_sub else "主项"
        vals = [code, level, proc, name, model, qty, sp, tp, disp_note]
        bdr = border_last if (idx == len(rows) - 1) else border_row
        row_fill = fill_sub if is_sub else fill_white

        max_lines = 1
        for ci, val in enumerate(vals, 1):
            extra = 3 if (is_sub and ci in (1, 4)) else 0
            lines_needed = _calc_row_lines(val, col_w_list[ci - 1], is_sub=is_sub, indent_extra=extra)
            if lines_needed > max_lines:
                max_lines = lines_needed

            c = ws.cell(r, ci, val)
            c.border = bdr
            c.fill = row_fill
            if is_sub:
                c.font = f_subitem
            elif ci == 1:
                c.font = f_main_code
            elif ci == 2:
                c.font = f_main_lvl
            else:
                c.font = f_main

            need_wrap = lines_needed > 1
            if ci in (2, 6, 7, 8):
                c.alignment = Alignment(horizontal="center", vertical="center", wrap_text=need_wrap)
            elif ci in (1, 4) and is_sub:
                c.alignment = Alignment(horizontal="left", vertical="center", indent=1, wrap_text=need_wrap)
                c.number_format = '"  "@'
            else:
                c.alignment = Alignment(horizontal="left", vertical="center", wrap_text=need_wrap)

        base_h = 18.0 if is_sub else 20.5
        line_h = 12.2 if is_sub else 13.0
        ws.row_dimensions[r].height = base_h if max_lines == 1 else max(base_h, max_lines * line_h + 5.0)

    # 底部精炼 3 行清单说明
    r_gap = start_row + len(rows)
    ws.row_dimensions[r_gap].height = 7
    r_leg = r_gap + 1
    ws.merge_cells(start_row=r_leg, start_column=1, end_row=r_leg, end_column=9)
    ws.cell(r_leg, 1, "清单说明").alignment = Alignment(horizontal="left", vertical="center")
    for ci in range(1, 10):
        ws.cell(r_leg, ci).font = f_note_title
        ws.cell(r_leg, ci).fill = fill_hdr
        ws.cell(r_leg, ci).border = Border(top=thin_slate, bottom=thin_slate)
    ws.row_dimensions[r_leg].height = 18

    rule_desc = str(cfg["code_rule_desc"]).rstrip("。；;")
    if meta["sample_sub_code"]:
        if "配套" in rule_desc or "PT" in rule_desc:
            code_legend = f"{rule_desc}（如 {meta['sample_sub_code']}）；报价书及技术协议均须引用本表编号。"
        else:
            code_legend = f"{rule_desc}，配套加两位子序号（如 {meta['sample_sub_code']}）；报价书及技术协议均须引用本表编号。"
        quote_legend = "主项与配套子项分别列明报价；独立计价的配套不得重复计入主机价格；已含入主机或其他项目的请注明对应采购编号及含价范围；共用件仅计一次。"
    else:
        code_legend = f"{rule_desc}；报价书及技术协议均须引用本表编号。"
        quote_legend = "功率单位为 kW，空白表示未列或不适用；总功率按装机台数核算（特殊口径见备注）。请按编号分项列明单价并汇总总价。"

    sys_legend = "；".join(f"{sc} {sn}" for sc, sn in meta["scoped_system_codes"]) + "。"
    legends = [
        ("编号说明", code_legend),
        ("流程代码", sys_legend),
        ("报价口径", quote_legend),
    ]
    merged_leg_width = sum(col_w_list[1:])
    for offset, (lbl, txt) in enumerate(legends, 1):
        rr = r_leg + offset
        leg_lines = _calc_row_lines(txt, merged_leg_width, is_sub=True)
        ws.row_dimensions[rr].height = 15.5 if leg_lines == 1 else max(15.5, leg_lines * 13.0 + 4.0)
        ws.cell(rr, 1, lbl).font = f_note_lbl
        ws.cell(rr, 1).alignment = Alignment(horizontal="left", vertical="center")
        ws.merge_cells(start_row=rr, start_column=2, end_row=rr, end_column=9)
        ws.cell(rr, 2, txt).alignment = Alignment(horizontal="left", vertical="center", wrap_text=(leg_lines > 1))
        b = Border(bottom=med_slate) if offset == len(legends) else Border(bottom=thin_light)
        for ci in range(1, 10):
            ws.cell(rr, ci).border = b
            ws.cell(rr, ci).fill = fill_white
            if ci >= 2:
                ws.cell(rr, ci).font = f_note_txt

    for col, w in col_widths.items():
        ws.column_dimensions[col].width = w

    ws.freeze_panes = "A4"
    ws.page_setup.orientation = ws.ORIENTATION_LANDSCAPE
    ws.page_setup.paperSize = ws.PAPERSIZE_A4
    ws.sheet_properties.pageSetUpPr.fitToPage = True
    ws.page_setup.fitToWidth = 1
    ws.page_setup.fitToHeight = 0
    ws.print_title_rows = "1:3"
    ws.page_margins.left = 0.25
    ws.page_margins.right = 0.25
    ws.page_margins.top = 0.30
    ws.page_margins.bottom = 0.30
    ws.page_margins.header = 0.14
    ws.page_margins.footer = 0.14
    ws.oddFooter.right.text = "第 &P 页 / 共 &N 页"
    ws.oddFooter.right.font = EXCEL_FONT
    ws.oddFooter.right.size = 8
    ws.oddFooter.left.text = f"{cfg['purchaser']} · {footer_title}"
    ws.oddFooter.left.font = EXCEL_FONT
    ws.oddFooter.left.size = 8

    wb.save(out_path)
    if __package__:
        from .generate_tech_list import scrub_xlsx_theme_fonts
    else:
        from lib.inquiry.generate_tech_list import scrub_xlsx_theme_fonts
    scrub_xlsx_theme_fonts(out_path)
    print("Built:", out_path)


# ==============================================================================
# 3. 对外询价文件（Word，M 样式 + 零宋体；2 页零水分统一固定模板，支持整厂与分包）
# ==============================================================================
def build_inquiry_docx(
    cfg,
    meta,
    out_path,
    package_info=None,
    recipient_full=None,
    document_no=None,
    list_pages=None,
):
    doc = m_new_doc(has_cover=False)
    apply_letter_margins(doc, top=1.40, bottom=1.35, lr=1.65)  # 统一版心 17.7 cm

    short = cfg["project_short"]
    full = cfg["project_full"]
    op_cond = ((package_info or {}).get("operating_conditions") or cfg.get("operating_conditions") or "").strip()
    proj_loc = (cfg.get("project_location") or "").strip()
    doc_suffix = f"  ·  {document_no}" if document_no else ""
    salutation = f"{recipient_full}：" if recipient_full else "各受邀供应商："
    contact_clean = clean_contact_value(cfg["contact"])
    reply_days = int(cfg.get("reply_days") or 3)
    reply_deadline_txt = (
        str(cfg.get("reply_deadline_text") or "").strip()
        or f"请于收到本函后 {reply_days} 日内提交报价书及技术协议"
    )
    price_basis = (
        str(cfg.get("price_basis") or "").strip()
        or "人民币运抵项目现场车板交货含税价，含包装、运费及运输险，开具 13% 增值税专用发票"
    )

    proj_name_val = f"{full}设备采购（地点：{proj_loc}）" if proj_loc else f"{full}设备采购"
    is_std = bool(cfg.get("_standard_items"))
    base_list_name = clean_list_doc_title(
        cfg.get("list_doc_name") or (f"{short}设备清单及技术参数" if is_std else f"{short}设备采购清单")
    )

    page_desc = f"附件共 {list_pages} 页，另附 Excel 表" if list_pages else "附后，另附 Excel 表"
    page_desc_p2 = f"附后共 {list_pages} 页，另附 Excel 电子表" if list_pages else "附后，另附 Excel 电子表"

    group_count = meta.get("group_count", 0)
    sub_count = meta.get("sub_count", 0)
    sys_count = meta.get("sys_count", 0)
    main_count = meta.get("main_count", 0)

    def _concise_scope_phrase():
        parts = []
        if sys_count:
            parts.append(f"{sys_count} 个工段")
        if sub_count:
            parts.append(f"{main_count} 项主设备及 {sub_count} 项配套明细")
        else:
            parts.append(f"{main_count} 项主设备")
        phrase = "共 " + "、".join(parts)
        if group_count:
            phrase += f"（含 {group_count} 个机组）"
        return phrase

    if package_info:
        pkg_label = package_info["label"]
        list_doc_name = f"{base_list_name}（{pkg_label}）"
        sub_line = f"{pkg_label}  ·  {cfg['purchaser']}{doc_suffix}"
        invite_txt = (
            f"本公司现开展{full}（{pkg_label}）设备采购询价，随函附上《设备清单及技术参数》（{page_desc}）。"
            "请贵司按自身制造与成套优势响应对应设备报价，并同步提交技术协议。"
        )
        mode_desc = (
            f"{pkg_label}{_concise_scope_phrase()}，可择项或成套报价"
            if package_info.get("allow_partial", True)
            else f"{pkg_label}{_concise_scope_phrase()}，按成套整体报价"
        )
    else:
        list_doc_name = base_list_name
        sub_line = f"{cfg['purchaser']}{doc_suffix}"
        batch_label = str(cfg.get("batch_label") or "第一批设备").strip()
        invite_txt = (
            f"本公司现开展{full}{batch_label}采购询价，随函附上《设备清单及技术参数》（{page_desc}）。"
            "请贵司按自身制造与成套优势选择对应设备报价，并同步提交技术协议。"
        )
        mode_desc = str(cfg.get("scope_summary") or "").strip() or f"{batch_label}{_concise_scope_phrase()}，可跨工段择项报价"

    m_add_top_title(
        doc,
        main_title=f"{full}设备采购询价函",
        sub_line=sub_line,
    )

    m_add_body(
        doc,
        invite_txt,
        lead_label=salutation,
        after_pt=4.0,
        line_mult=1.20,
        size_pt=9.45,
    )

    # 第 1 节：询价说明（7 行纯中性灰度基准表）
    m_add_h1(doc, "1", "询价说明", before_pt=1.5)
    tbl_info = m_add_table(
        doc,
        headers=["项目", "说明"],
        rows_data=[
            ["采购单位", cfg["purchaser"]],
            ["项目名称", proj_name_val],
            ["询价范围", mode_desc],
            ["报价口径", price_basis],
            ["回函时间", reply_deadline_txt],
            ["采购负责人", contact_clean],
            ["随函附件", f"《{list_doc_name}》（{page_desc}）"],
        ],
        widths_cm=[3.0, 14.7],  # sum = 17.7 cm
        font_pt=9.0,
        hdr_pt=9.0,
        pad_v=21,
    )
    set_table_repeat_header_and_cant_split(tbl_info)
    for cell in tbl_info.rows[0].cells:
        set_cell_borders_custom(cell, bottom=("7A7A7A", "6"))
    # 加粗回函时间与采购负责人行值
    for r_i in (5, 6):
        for p in tbl_info.rows[r_i].cells[1].paragraphs:
            for run in p.runs:
                run.bold = True

    # 可选节（仅配置填写了已确认工况时显示）：本包工况与工艺要求
    sec_no = 2
    if op_cond:
        m_add_h1(doc, str(sec_no), "本包工况与工艺要求", before_pt=5.0)
        cond_lines = [ln.strip() for ln in op_cond.splitlines() if ln.strip()]
        for idx_ln, ln in enumerate(cond_lines):
            m_add_body(
                doc,
                ln,
                after_pt=3.0 if idx_ln == len(cond_lines) - 1 else 1.8,
                line_mult=1.18,
                size_pt=9.2,
            )
        sec_no += 1

    # 动态计算第 3 节（无工况时为 3，有工况时为 4）的编号，杜绝章节引用错位
    req_sec = sec_no + 1

    # 提交文件与说明
    m_add_h1(doc, str(sec_no), "提交文件与说明", before_pt=6.0)
    if package_info and not package_info.get("allow_partial", True):
        submit_intro = (
            f"本标段按成套整体询价；报价书与技术协议须准确填写本函采购单位、项目名称及交货地点，"
            f"并逐项标注甲方采购编号（如 {meta['sample_main_code']}）。"
        )
    else:
        submit_intro = (
            f"优先报本厂自产及核心成套设备（不要求整单全报）；报价书与技术协议须准确填写本函采购单位、项目名称及交货地点，"
            f"并逐项标注甲方采购编号（如 {meta['sample_main_code']}）。"
        )
    if package_info and package_info.get("scope_note"):
        submit_intro += f" {package_info['scope_note']}"

    m_add_body(
        doc,
        submit_intro,
        after_pt=4.0,
        line_mult=1.20,
        size_pt=9.3,
    )

    tbl_files = m_add_table(
        doc,
        headers=["提交文件", "具体要求"],
        rows_data=[
            ["报价书", f"加盖公章的分项报价书（请附 Excel / Word 电子版），按第 {req_sec}.1 节编制。"],
            ["技术协议", f"与报价书编号、型号、数量及供货范围一致的技术协议（Word 或 PDF 版），按第 {req_sec}.2 节编制。"],
            ["营业执照与资质", "有效营业执照、所报设备依法适用的特种设备或行业生产许可证书（质量管理体系认证如有请附）。"],
            ["法定代表人授权委托书", "法定代表人授权委托书及被授权人联系方式（法定代表人直签附身份证明）；非原厂直投须附原制造商针对本项目的有效供货及售后授权。"],
        ],
        widths_cm=[3.8, 13.9],  # sum = 17.7 cm
        font_pt=8.9,
        hdr_pt=8.9,
        pad_v=22,
    )
    set_table_repeat_header_and_cant_split(tbl_files)
    for cell in tbl_files.rows[0].cells:
        set_cell_borders_custom(cell, bottom=("7A7A7A", "6"))

    multi_project_note = (
        str(cfg.get("multi_project_note")).strip()
        if cfg.get("multi_project_note") is not None
        else "若同时参与本公司多个项目，请分别出具报价书与技术协议，分别汇总，不合并报价。"
    )
    note_txt = "已向本公司其他选厂项目提交过且在有效期内的营业执照及资质无需重复提交，法定代表人授权委托书须覆盖本项目。"
    if multi_project_note:
        note_txt += multi_project_note
    p_fnote = m_add_body(
        doc,
        note_txt,
        lead_label="注：",
        after_pt=1.0,
        line_mult=1.20,
        size_pt=8.95,
    )
    m_set_para(p_fnote, before_pt=4.5, after_pt=1.0, line_mult=1.20)

    # 第 2 页（或末页）：与变更重报函 100% 共享的统一版 3+6 编制要求 + 附件 + 落款
    add_unified_requirements_section(
        doc,
        sec_no=req_sec,
        attachment_text=f"附件：《{list_doc_name}》（{page_desc_p2}）",
        purchaser=cfg["purchaser"],
        date_str=cfg["date_str"],
        page_break_before=not op_cond,
    )

    doc.save(out_path)
    patch_docx_no_simsun(out_path)
    print("Built & patched:", out_path)


# ==============================================================================
# 4. 甲方内部选矿设备采购管理方案（可选 --include-plan）
# ==============================================================================
def build_plan_docx(cfg, meta, out_path, resolved_packages=None):
    doc = m_new_doc(has_cover=False)
    short = cfg["project_short"]
    full = cfg["project_full"]
    plan = cfg.get("plan") or {}
    has_pkgs = bool(resolved_packages)

    title = plan.get("title") or f"{short}选矿设备采购管理方案"
    sub_line = plan.get("sub_line") or f"适用项目：{full}（现行定版）"
    scope_intro = plan.get("scope_intro") or (
        f"为规范推进{short}项目选矿设备采购工作，解决选厂设备种类多、专业分工细、跨厂核对困难等管理痛点，"
        + (
            f"特建立“全厂清单标准化编码 → 按 {len(resolved_packages)} 个工段分包定向发包 → 按编号比价澄清 → 本地原件留底与妙搭 V2 工作台唯一主库闭环”的采购管理方法。"
            if has_pkgs
            else "特建立“清单标准化编码 → 统一发出自主选报 → 按编号比价澄清 → 本地原件留底与妙搭 V2 工作台唯一主库闭环”的采购管理方法。"
        )
        + "通过唯一采购编号贯通清单、报价、技术协议、合同与系统档案，让管理人员清晰掌握每项设备的报价覆盖、定标归属与签约进度。"
    )

    default_code_fmt = cfg["code_rule_desc"] + ("\n配套加两位子序号" if meta["sample_sub_code"] else "")
    default_code_ex = f"主项：{meta['sample_main_code']}" + (f"\n配套：{meta['sample_sub_code']}" if meta["sample_sub_code"] else "")
    coding_rows = plan.get("coding_table_rows") or [
        [f"{short}\n（现行定版）", default_code_fmt, default_code_ex, f"以{cfg['source_desc']}为准。"]
    ]
    list_ver_tag = plan.get("list_version_tag") or "最新定版"
    extra_atts = plan.get("extra_attachments") or []
    plan_date = plan.get("date_str") or f"{cfg['date_str']}编制"

    m_add_top_title(doc, main_title=title, sub_line=sub_line)

    m_add_h1(doc, "1", "方案目的与管理思路", before_pt=2)
    m_add_body(doc, scope_intro, after_pt=4, line_mult=1.24, size_pt=10.0)

    m_add_h1(doc, "2", "采购标的标准化与编码规则", before_pt=8)
    m_add_h2(doc, "2.1", "设备名称标准化原则与依据", before_pt=3)
    m_add_body(
        doc,
        "将“节能型”“高效”“提升”及括号工况说明移至备注列，设备名称仅保留核心标准名；同一设备全表统一简称，不混用多个别名。",
        lead_label="去属性化与统一术语：",
        after_pt=2.5,
        line_mult=1.24,
        size_pt=10.0,
    )
    m_add_body(
        doc,
        "主要参照 GB/T 7679.5–2025（破碎粉磨）、GB/T 7679.6–2025（矿用筛分）、GB/T 7679.7–2025（洗选设备）、GB/T 7679.8–2025（焙烧烘干）；辅助参考 GB/T 25706–2010（产品型号编制）、JB/T 10347–2015（浮选机）、JB/T 5506–2015（旋流器）。",
        lead_label="国标与行标依据：",
        after_pt=3,
        line_mult=1.24,
        size_pt=10.0,
    )

    m_add_h2(doc, "2.2", "采购编号规则与表头结构", before_pt=4)
    m_add_table(
        doc,
        headers=["项目名称", "编号格式", "编号示例", "数据依据与口径说明"],
        rows_data=coding_rows,
        widths_cm=[2.6, 3.5, 4.3, 5.7],
        font_pt=9.2,
        hdr_pt=9.0,
        pad_v=46,
    )

    if has_pkgs:
        m_add_h2(doc, "2.3", "工段分包划分方案", before_pt=4)
        pkg_tbl_rows = []
        for p in resolved_packages:
            procs_txt = "、".join(sn for _, sn in p["meta"]["scoped_system_codes"])
            cnt_txt = f"主项 {p['meta']['main_count']} 项" + (f" / 配套 {p['meta']['sub_count']} 项" if p["meta"]["sub_count"] else "")
            mode_txt = "成套或择项" if p["allow_partial"] else "整包成套"
            pkg_tbl_rows.append([p["label"], procs_txt, cnt_txt, mode_txt])
        m_add_table(
            doc,
            headers=["分包标段", "涵盖流程", "设备规模", "报价方式"],
            rows_data=pkg_tbl_rows,
            widths_cm=[3.8, 5.5, 3.8, 3.0],
            font_pt=9.2,
            hdr_pt=9.0,
            pad_v=42,
        )

    m_add_h1(doc, "3", "采购询价与系统闭环管理", before_pt=8)
    m_add_h2(doc, "3.1", "五步闭环操作流程", before_pt=3)
    step1 = (
        f"按上述 {len(resolved_packages)} 个工段分包，向各专业领域供应商定向发送对应标段的《设备采购询价文件》与 Excel 清单，实现精准发包与商业隔离。"
        if has_pkgs
        else f"向全部意向供应商统一发送同一份《设备采购询价文件》及完整《{short}设备采购清单》（Excel 版），由各家依据自身能力自主择项、跨系统组合报价。"
    )
    m_add_body(doc, step1, lead_label="第一步 · 精准发包：" if has_pkgs else "第一步 · 统一发包：", after_pt=2.5, line_mult=1.24, size_pt=10.0)
    m_add_body(doc, "在本地「一项目五目录」永久归档各家回函原件并上传登记至妙搭 V2 工作台，首先核对四类必备材料（授权书、资质证书、报价书、技术协议）是否齐全、资质是否覆盖所报设备、是否已标注甲方采购编号。", lead_label="第二步 · 收件初核：", after_pt=2.5, line_mult=1.24, size_pt=10.0)
    m_add_body(doc, "按甲方采购编号在妙搭 V2 工作台横向对比各家报价与供货范围，标明参与报价方与漏报项；对关键疑问和实际偏差按编号合并发问，逐项核实。", lead_label="第三步 · 按号比价与澄清：", after_pt=2.5, line_mult=1.24, size_pt=10.0)
    m_add_body(doc, "确定供货方后，合同所附设备清单沿用同一甲方采购编号，确保询价、澄清与合同编号一贯到底。", lead_label="第四步 · 定标签约：", after_pt=2.5, line_mult=1.24, size_pt=10.0)
    m_add_body(doc, "在妙搭 V2 工作台登记定标结果，并将设计院原表、发询文件、厂家回函、书面澄清与合同永久归档在本地五目录备查。", lead_label="第五步 · 归档与系统闭环：", after_pt=4, line_mult=1.24, size_pt=10.0)

    m_add_h2(doc, "3.2", "甲方发出与乙方提交文件对照", before_pt=5)
    list_desc_cell = (
        f"统一 9 列结构（编号/层级/归属流程/设备名称/规格型号/数量/单机功率/总功率/备注），"
        f"全厂含 {meta['main_count']} 项主设备"
        + (f"及 {meta['sub_count']} 项配套，主项含所列配套、建议分项列价并汇总。" if meta["sub_count"] else "，建议按编号分项列价并汇总。")
    )
    m_add_table(
        doc,
        headers=["文件归属", "文件名称", "核心内容与管理要求"],
        rows_data=[
            ["甲方发出", "设备采购询价文件\n（PDF，后附清单）", "含询价说明、提交文件与说明、3 条报价书要求及 6 条技术协议编制要求。"],
            ["甲方发出", f"{short}设备采购清单\n（Excel 电子版）", list_desc_cell],
            ["乙方提交", "1  授权书", "企业法定代表人授权委托书（或法定代表人身份证明）；代理供货须附制造商有效供货授权。"],
            ["乙方提交", "2  资质证书", "有效营业执照及所报设备适用的生产许可或资质证书。"],
            ["乙方提交", "3  报价书", "加盖公章的分项报价，须标注甲方采购编号，列明型号、数量、单价、税率、总价及费用范围。"],
            ["乙方提交", "4  技术协议", "按所报设备编制，在供货范围表中列明甲方采购编号，并与报价书完全一致。"],
        ],
        widths_cm=[2.2, 3.8, 10.1],
        font_pt=9.2,
        hdr_pt=9.0,
        pad_v=46,
    )

    m_add_h2(doc, "3.3", "配套附件与日常维护", before_pt=4)
    m_add_body(doc, f"《{short}全厂设备采购总清单》（{list_ver_tag}，附后，与各分包清单及妙搭导入清单 100% 一致）。" if has_pkgs else f"《{short}设备采购清单》（{list_ver_tag}，附后，与对外询价文件附件及妙搭导入清单 100% 一致）。", lead_label="附件 1：", after_pt=2, line_mult=1.22, size_pt=10.0)
    for lbl, txt in extra_atts:
        m_add_body(doc, txt, lead_label=lbl, after_pt=2, line_mult=1.22, size_pt=10.0)
    m_add_body(doc, "本地按「一项目五目录」永久保存设计院原表、发询文件、厂家回函与澄清留底；妙搭 V2 工作台作为唯一业务主库统一管理需求清单、报价对比、澄清待办与定标记录（新项目不再新建本地 Excel 采购总表）。", lead_label="单轨管理：", after_pt=3, line_mult=1.22, size_pt=10.0)
    m_add_note(doc, "日常更新要求：目录内仅保留最新版正式发件并留存历史原件不覆盖；每次更新须同步核对 Word 与 PDF 正文一致、各对外清单与妙搭导入清单一致，并执行本地原件归档查重核验。", after_pt=5)

    m_add_signature(doc, cfg["purchaser"], plan_date, before_pt=4)

    doc.save(out_path)
    patch_docx_no_simsun(out_path)
    print("Built & patched:", out_path)


# ==============================================================================
# 5. 全自动验收（含纯 PingFang SC、防漏项、防串包、零红线禁词）
# ==============================================================================
def _verify_xlsx_pure_pingfang(xlsx_path, label):
    wb = openpyxl.load_workbook(xlsx_path)
    used_fonts = set()
    for sn in wb.sheetnames:
        ws = wb[sn]
        if ws.sheet_state == "visible":
            assert ws.views.sheetView[0].showGridLines is False, f"{label}:{sn} showGridLines must be False"
        for row in ws.iter_rows():
            for c in row:
                if c.font and c.font.name:
                    used_fonts.add(c.font.name)
                if isinstance(c.value, str):
                    for fp in FORBIDDEN_PHRASES:
                        assert fp not in c.value, f"Forbidden phrase {fp!r} in {label}:{sn}: {c.value}"
    bad_xlsx_fonts = {fn for fn in used_fonts if fn != EXCEL_FONT}
    assert not bad_xlsx_fonts, f"Non-{EXCEL_FONT} fonts found in {label} ({xlsx_path}): {bad_xlsx_fonts}"
    return wb


def _verify_inquiry_bundle(rows, list_xlsx, inquiry_docx, inquiry_pdf, body_pages, list_pages, label, forbidden_codes=None, enforce_two_pages=True):
    wb_list = _verify_xlsx_pure_pingfang(list_xlsx, f"{label}:list")
    ws_list = wb_list.active
    is_standard_v1 = "系统导入契约" in wb_list.sheetnames
    if is_standard_v1:
        col_a_codes = {
            str(ws_list.cell(r, 1).value).strip()
            for r in range(4, ws_list.max_row + 1)
            if ws_list.cell(r, 1).value is not None and str(ws_list.cell(r, 1).value).strip()
        }
        missing_xlsx = [row[0] for row in rows if row[0] not in col_a_codes]
        assert not missing_xlsx, f"{label} standard v1 xlsx missing codes: {missing_xlsx[:5]}"
    else:
        for idx, row in enumerate(rows):
            is_sub = row[1]
            rl = 4 + idx
            vals = [ws_list.cell(rl, ci).value for ci in range(1, 10)]
            assert vals[0] == row[0], f"{label} R{rl} code mismatch: {vals[0]} != {row[0]}"
            if is_sub:
                for ci in (1, 4):
                    c = ws_list.cell(rl, ci)
                    assert c.alignment.indent == 1, f"{label} R{rl}C{ci} indent != 1"
                    assert c.number_format == '"  "@', f"{label} R{rl}C{ci} number_format != '\"  \"@'"
                    assert c.value == str(c.value).strip(), f"{label} R{rl}C{ci} polluted with spaces: {c.value!r}"

    if enforce_two_pages:
        assert body_pages == 2, f"{label} inquiry letter body must be exactly 2 pages, got {body_pages}"

    verify_docx_pdf_parity(inquiry_docx, inquiry_pdf, body_pages)
    verify_pdf_fonts(inquiry_pdf, range(body_pages, body_pages + list_pages))

    pdf_inq = fitz.open(inquiry_pdf)
    try:
        p1_text = pdf_inq[0].get_text()
        for must_p1 in ("询价说明", "采购负责人", "提交文件", "报价书", "技术协议", "营业执照与资质", "法定代表人授权委托书"):
            assert must_p1 in p1_text, f"{label} Inquiry P1 split or missing {must_p1!r}"

        full_text = "\n".join(p.get_text() for p in pdf_inq)
        for fp in FORBIDDEN_PHRASES:
            assert fp not in full_text, f"Forbidden phrase {fp!r} found in {label} inquiry PDF"

        missing_codes = [r[0] for r in rows if r[0] not in full_text]
        assert not missing_codes, f"{label} codes missing from inquiry PDF: {missing_codes[:5]}"

        if forbidden_codes:
            leaked = [c for c in forbidden_codes if c in full_text]
            assert not leaked, f"{label} leaked codes from other packages: {leaked[:5]}"
    finally:
        pdf_inq.close()


def run_verification(cfg, meta, paths, body_pages_map, resolved_packages=None):
    rows = cfg["equipment_rows"]
    has_pkgs = bool(resolved_packages)

    wb_list = _verify_xlsx_pure_pingfang(paths["list_xlsx"], "master_list")
    ws_list = wb_list.active
    is_standard_v1 = "系统导入契约" in wb_list.sheetnames

    # 1) 清单编码 / 缩进验收（标准 v1 契约表校验隐藏契约与全编码覆盖，旧版校验 1.5 级缩进）
    if is_standard_v1:
        col_a_codes = {
            str(ws_list.cell(r, 1).value).strip()
            for r in range(4, ws_list.max_row + 1)
            if ws_list.cell(r, 1).value is not None and str(ws_list.cell(r, 1).value).strip()
        }
        missing_master = [row[0] for row in rows if row[0] not in col_a_codes]
        assert not missing_master, f"master_list standard v1 missing codes: {missing_master[:5]}"
    else:
        for idx, row in enumerate(rows):
            is_sub = row[1]
            rl = 4 + idx
            if is_sub:
                for ci in (1, 4):
                    c = ws_list.cell(rl, ci)
                    assert c.alignment.indent == 1, f"list R{rl}C{ci} indent != 1"
                    assert c.number_format == '"  "@', f"list R{rl}C{ci} number_format != '\"  \"@'"
                    assert c.value == str(c.value).strip(), f"list R{rl}C{ci} polluted with spaces: {c.value!r}"

    # 3) 整厂或全部分包逐一验收
    if has_pkgs:
        all_codes = {r[0] for r in rows}
        for p in resolved_packages:
            p_paths = paths["packages"][p["code"]]
            p_pages = body_pages_map["packages"][p["code"]]
            other_codes = sorted(all_codes - set(p["all_codes"]))
            has_op_cond = bool((p.get("operating_conditions") or cfg.get("operating_conditions") or "").strip())
            _verify_inquiry_bundle(
                p["cfg"]["equipment_rows"],
                p_paths["list_xlsx"],
                p_paths["inquiry_docx"],
                p_paths["inquiry_pdf"],
                p_pages["inquiry"],
                p_pages["list"],
                label=f"pkg:{p['label']}",
                forbidden_codes=other_codes,
                enforce_two_pages=not has_op_cond,
            )
    else:
        has_op_cond = bool((cfg.get("operating_conditions") or "").strip())
        _verify_inquiry_bundle(
            rows,
            paths["list_xlsx"],
            paths["inquiry_docx"],
            paths["inquiry_pdf"],
            body_pages_map["inquiry"],
            body_pages_map["list"],
            label=cfg["project_short"],
            enforce_two_pages=not has_op_cond,
        )

    if "plan_docx" in paths:
        verify_docx_pdf_parity(paths["plan_docx"], paths["plan_pdf"], body_pages_map["plan"])
        verify_pdf_fonts(
            paths["plan_pdf"],
            range(body_pages_map["plan"], body_pages_map["plan"] + body_pages_map["list"]),
        )
        pdf_plan = fitz.open(paths["plan_pdf"])
        try:
            plan_new_text = "\n".join(pdf_plan[i].get_text() for i in range(body_pages_map["plan"] + body_pages_map["list"]))
            for fp in FORBIDDEN_PHRASES:
                assert fp not in plan_new_text, f"Forbidden phrase {fp!r} found in plan PDF"
        finally:
            pdf_plan.close()

    if has_pkgs:
        pkg_desc = ", ".join(
            f"{p['code']}:{p['meta']['main_count']}m/{p['meta']['sub_count']}s"
            f"({body_pages_map['packages'][p['code']]['inquiry']}+{body_pages_map['packages'][p['code']]['list']}p)"
            for p in resolved_packages
        )
        print(
            f"VERIFY PASS (PACKAGED): {cfg['project_short']} "
            f"({meta['sys_count']} systems, {meta['main_count']} main, {meta['sub_count']} sub, "
            f"{len(resolved_packages)} packages: [{pkg_desc}], 100% pure PingFang SC)"
        )
    else:
        print(
            f"VERIFY PASS: {cfg['project_short']} "
            f"({meta['sys_count']} systems, {meta['main_count']} main, {meta['sub_count']} sub, "
            f"inquiry={body_pages_map['inquiry']}p body + {body_pages_map['list']}p list"
            + (
                f", plan={body_pages_map['plan']}p body + {body_pages_map['plan_total'] - body_pages_map['plan']}p attachments"
                if "plan_pdf" in paths
                else ""
            )
            + ", 100% pure PingFang SC)"
        )


# ==============================================================================
# 6. CLI 入口
# ==============================================================================
def main():
    parser = argparse.ArgumentParser(description="生成标准化选矿厂设备采购全套文件（M 样式，支持整厂与工段分包）")
    parser.add_argument("--config", required=True, help="项目配置 JSON 路径")
    parser.add_argument("--outdir", required=True, help="成品输出目录")
    parser.add_argument("--include-plan", action="store_true", help="同时生成甲方内部《选矿设备采购管理方案》")
    parser.add_argument("--plan-name", default=None, help="可选：自定义内部方案文件名前缀（默认：选矿设备采购管理方案）")
    parser.add_argument("--append-pdf", action="append", default=[], help="追加到管理方案 PDF 末尾的历史附件 PDF（可多次传入）")
    parser.add_argument("--recipient", default=None, help="可选：指定单一受邀供应商全称（默认：各受邀供应商）")
    parser.add_argument("--list-pdf", default=None, help="可选：直接复用的已验收标准设备清单 PDF（跳过由 Excel 重渲清单 PDF）")
    parser.add_argument("--verify", action="store_true", help="运行全自动字体、字符、表格、防串包与红线验收")
    parser.add_argument("--render-dir", default=None, help="可选：将生成的 PDF 页面渲染为 PNG 预览图")
    parser.add_argument("--soffice", default=None, help="可选：LibreOffice 可执行文件路径（默认自动探测）")
    args = parser.parse_args()

    cfg, meta = load_and_validate_config(args.config)
    resolved_packages, code_to_pkg = resolve_packages(cfg)
    has_pkgs = bool(resolved_packages)

    os.makedirs(args.outdir, exist_ok=True)
    short = cfg["project_short"]

    list_stem = cfg.get("list_stem") or (f"{short}全厂设备采购总清单" if has_pkgs else f"{short}设备采购清单")
    inquiry_stem = cfg.get("inquiry_stem") or f"{short}设备采购询价文件"
    paths = {
        "list_xlsx": os.path.join(args.outdir, f"{list_stem}.xlsx"),
    }
    if not has_pkgs:
        paths["inquiry_docx"] = os.path.join(args.outdir, f"{inquiry_stem}.docx")
        paths["inquiry_pdf"] = os.path.join(args.outdir, f"{inquiry_stem}.pdf")
    else:
        paths["packages"] = {}
        pkg_root = os.path.join(args.outdir, "分包发包文件")
        for p in resolved_packages:
            pdir = os.path.join(pkg_root, p["folder_name"])
            os.makedirs(pdir, exist_ok=True)
            paths["packages"][p["code"]] = {
                "dir": pdir,
                "list_xlsx": os.path.join(pdir, f"{p['file_prefix']}_设备采购清单.xlsx"),
                "inquiry_docx": os.path.join(pdir, f"{p['file_prefix']}_设备采购询价文件.docx"),
                "inquiry_pdf": os.path.join(pdir, f"{p['file_prefix']}_设备采购询价文件.pdf"),
            }

    if args.include_plan:
        plan_stem = args.plan_name or "选矿设备采购管理方案"
        paths["plan_docx"] = os.path.join(args.outdir, f"{plan_stem}.docx")
        paths["plan_pdf"] = os.path.join(args.outdir, f"{plan_stem}.pdf")

    # 1. 生成全厂标准 9 列清单（仅作本地归档留底与导入妙搭 V2，不再新建本地 Excel 采购总表）
    build_equipment_list_xlsx(cfg, meta, paths["list_xlsx"], is_master=has_pkgs)

    if args.include_plan:
        build_plan_docx(cfg, meta, paths["plan_docx"], resolved_packages=resolved_packages)

    body_pages_map = {}
    with tempfile.TemporaryDirectory(prefix="proc_pkg_") as tmpdir:
        if args.list_pdf:
            master_list_pdf = os.path.abspath(args.list_pdf)
            if not os.path.isfile(master_list_pdf):
                raise FileNotFoundError(f"指定的标准清单 PDF 不存在：{master_list_pdf}")
        else:
            master_list_pdf = soffice_to_pdf(paths["list_xlsx"], tmpdir, soffice_bin=args.soffice)
        with fitz.open(master_list_pdf) as d:
            body_pages_map["list"] = len(d)

        render_targets = []

        if has_pkgs:
            body_pages_map["packages"] = {}
            for p in resolved_packages:
                p_paths = paths["packages"][p["code"]]
                build_equipment_list_xlsx(p["cfg"], p["meta"], p_paths["list_xlsx"], package_info=p)

                p_tmp = os.path.join(tmpdir, f"pkg_{p['code']}")
                os.makedirs(p_tmp, exist_ok=True)
                p_list_pdf = soffice_to_pdf(p_paths["list_xlsx"], p_tmp, soffice_bin=args.soffice)
                with fitz.open(p_list_pdf) as d:
                    lp = len(d)

                build_inquiry_docx(
                    p["cfg"],
                    p["meta"],
                    p_paths["inquiry_docx"],
                    package_info=p,
                    recipient_full=args.recipient,
                    list_pages=lp,
                )
                p_inq_pdf = soffice_to_pdf(p_paths["inquiry_docx"], p_tmp, soffice_bin=args.soffice)
                with fitz.open(p_inq_pdf) as d:
                    ip = len(d)
                body_pages_map["packages"][p["code"]] = {"list": lp, "inquiry": ip}

                merge_pdfs([p_inq_pdf, p_list_pdf], p_paths["inquiry_pdf"])
                print("Merged Package PDF:", p_paths["inquiry_pdf"])
                render_targets.append((f"pkg{p['code']}_inquiry", p_paths["inquiry_pdf"]))
        else:
            build_inquiry_docx(
                cfg,
                meta,
                paths["inquiry_docx"],
                recipient_full=args.recipient,
                list_pages=body_pages_map["list"],
            )
            inq_body_pdf = soffice_to_pdf(paths["inquiry_docx"], tmpdir, soffice_bin=args.soffice)
            with fitz.open(inq_body_pdf) as d:
                body_pages_map["inquiry"] = len(d)
            merge_pdfs([inq_body_pdf, master_list_pdf], paths["inquiry_pdf"])
            print("Merged PDF:", paths["inquiry_pdf"])
            render_targets.extend([("inquiry", paths["inquiry_pdf"]), ("list", master_list_pdf)])

        if args.include_plan:
            plan_body_pdf = soffice_to_pdf(paths["plan_docx"], tmpdir, soffice_bin=args.soffice)
            with fitz.open(plan_body_pdf) as d:
                body_pages_map["plan"] = len(d)
            plan_parts = [plan_body_pdf, master_list_pdf] + list(args.append_pdf)
            merge_pdfs(plan_parts, paths["plan_pdf"])
            with fitz.open(paths["plan_pdf"]) as d:
                body_pages_map["plan_total"] = len(d)
            print("Merged PDF:", paths["plan_pdf"])
            render_targets.append(("plan", paths["plan_pdf"]))

        if args.render_dir:
            os.makedirs(args.render_dir, exist_ok=True)
            for label, pdf_p in render_targets:
                with fitz.open(pdf_p) as doc:
                    for i in range(len(doc)):
                        out_png = os.path.join(args.render_dir, f"{label}_p{i+1}.png")
                        doc[i].get_pixmap(dpi=150).save(out_png)
            print("Rendered preview PNGs to:", args.render_dir)

    if args.verify:
        run_verification(cfg, meta, paths, body_pages_map, resolved_packages=resolved_packages)


if __name__ == "__main__":
    main()
