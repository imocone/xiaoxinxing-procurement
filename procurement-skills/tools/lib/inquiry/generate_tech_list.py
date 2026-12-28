#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
标准化设备采购清单生成器与门禁校验引擎（复用 m-doc-style 排版引擎）

支持新版「唯一标准源 JSON (`items`)」并 100% 向后兼容旧版 9 元组 (`rows`)，生成与妙搭 V2 导入引擎严丝合缝的交付件：
1. <output_stem>.xlsx：
   - Sheet 1（设备清单及技术参数）：清爽对外 9 列纯明细表（0 空壳分组行、纯 PingFang SC、主题 XML 零 Calibri/SimSun、配套 1.5 级无空格缩进、同机组克制外框线分隔）
   - 隐藏 Sheet 2（系统导入契约，veryHidden）：「系统导入契约 v1」精准承载 所属机组 / 角色(main|accessory) / 单机上级编号 / 设备大类 / 原表出处
2. <output_stem>.pdf：横版 A4、重复表头、主配同页（及可选机组同页）
3. [可选 --verify] 全自动结构、PT 编码、数量/功率契约、防自相矛盾、禁词、字体零回退、PDF 编码覆盖与孤句号门禁验收
4. [可选 --check-miaoda] 直调妙搭真实 TypeScript 解析器（parseStandardExcelBuffer）做 0 错 0 警跨语言逐行一致性验收

用法：
  python3 procurement-skills/tools/lib/inquiry/generate_tech_list.py \
    --config <standard_list.json> \
    --outdir <target_dir> \
    --verify \
    --check-miaoda \
    --render-dir <optional_png_dir>
"""

from collections import OrderedDict
import argparse
import html
import json
import math
import os
import re
import subprocess
import sys
import zipfile
from pathlib import Path

import fitz
import openpyxl
from openpyxl.styles import Alignment, Border, Font, PatternFill, Side
from openpyxl.worksheet.pagebreak import Break

if not __package__:
    _TOOLS_ROOT = os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", ".."))
    if _TOOLS_ROOT not in sys.path:
        sys.path.insert(0, _TOOLS_ROOT)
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
        soffice_to_pdf,
        verify_pdf_fonts,
    )
else:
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
        soffice_to_pdf,
        verify_pdf_fonts,
    )

TECH_LIST_HEADERS = [
    "采购编号",
    "层级",
    "工段",
    "设备名称及作业",
    "初选规格及功率",
    "数量",
    "物料、处理量及现场工况",
    "技术要求及选型数据",
    "供货范围、配套及报价说明",
]

CONTRACT_SHEET_NAME = "系统导入契约"
CONTRACT_HEADERS = [
    "系统导入契约 v1",
    "所属机组",
    "角色",
    "单机上级编号",
    "设备大类",
    "原表出处",
]

DEFAULT_COL_WIDTHS = {
    "A": 25.0,
    "B": 11.4,
    "C": 15.6,
    "D": 21.6,
    "E": 17.4,
    "F": 6.8,
    "G": 32.0,
    "H": 27.6,
    "I": 34.6,
}

DEFAULT_FORBIDDEN_TERMS = (
    "无需单独报价",
    "矿用产品安全标志",
    "煤安标志",
    "防重复收费",
    "待设计院",
    "待与设计院",
    "提请设计院",
    "笔误",
    "尺寸与容积矛盾",
)

POS_ASCII_NUM = r"(?:[1-9][0-9]*(?:\.[0-9]+)?|0\.[0-9]*[1-9][0-9]*)"
QTY_RE = re.compile(rf"^{POS_ASCII_NUM}\s*(台套|台|套|组|项|批|根|条|个|米|m)$")
POWER_LINE_RE = re.compile(rf"^(单机|合计)\s+{POS_ASCII_NUM}(?:\s*[×xX+～]\s*{POS_ASCII_NUM})*\s+kW$")
POWER_LIKE_RE = re.compile(r"(?:^(?:单机|合计|装机|总功率)|(?:^|\s|[0-9])kW\b)", re.IGNORECASE)
TRACE_TAG_RE = re.compile(r"\[[^\]]*(?:汇总表|原表|第\s*\d+\s*行|溯源)[^\]]*\]")
PT_CODE_RE = re.compile(r"^[A-Za-z0-9]+-[A-Za-z0-9]+-PT-[A-Za-z0-9]+\.[0-9]{2}$")
CONTRADICT_SUBPRICE_RE = re.compile(r"请报分项价格|必须分列分项价格")
RENDER_PNG_RE = re.compile(r"^page_\d+\.png$")
SUBTITLE_DEFAULT_NOTE = (
    "主项与子项分别列明报价；独立计价的子项不得重复计入主机价格；"
    "已含入主机或其他项目的请注明对应采购编号及含价范围；共用件仅计一次。型号和功率为设计初选值。"
)
SUBTITLE_GROUPED_NOTE = (
    "成套机组按「机组（一级）→ 主项/共用配套（二级并列）→ 子项（三级）」逐级缩进，单机按「主项→子项」缩进；"
    "机组行不单独计价，下方明细逐项分列报价，共用件仅计一次。"
)


def _auto_group_spec_summary(group_items):
    mains = [x for x in group_items if x["item_role"] == "main"]
    by_model = OrderedDict()
    for m in mains:
        model = (m.get("spec_power") or "").splitlines()[0].strip() if m.get("spec_power") else m["name"].splitlines()[0].strip()
        qty_toks = str(m.get("quantity") or "").split()
        q_num = qty_toks[0] if qty_toks else "1"
        q_unit = qty_toks[1] if len(qty_toks) > 1 else "台"
        try:
            fv = float(q_num)
            key = (model, q_unit)
            by_model[key] = by_model.get(key, 0.0) + fv
        except Exception:
            by_model[(model, m.get("quantity") or "")] = None
    lines = []
    for (model, unit), val in by_model.items():
        if val is None:
            lines.append(f"{model} {unit}".strip())
        else:
            q_str = str(int(val)) if abs(val - int(val)) < 1e-6 else f"{val:g}"
            lines.append(f"{model} × {q_str} {unit}")
    if len(lines) <= 2:
        return "\n".join(lines)
    # 超过 2 种机型时每行 2 个紧凑排布
    compact = [f"{m}×{int(v) if abs(v - int(v)) < 1e-6 else v:g}" if v is not None else m for (m, _), v in by_model.items()]
    rows_out = []
    for i in range(0, len(compact), 2):
        rows_out.append(" / ".join(compact[i : i + 2]))
    return "\n".join(rows_out)


def _auto_group_supply_summary(group_items):
    """基于组内真实成员自动生成零漂移的机组构成清单（写入机组行 G:I 合并格）。"""
    mains = [x for x in group_items if x["item_role"] == "main"]
    shared = [x for x in group_items if x["item_role"] == "accessory" and not x.get("parent_code")]
    excl = [x for x in group_items if x["item_role"] == "accessory" and x.get("parent_code")]

    if len(mains) <= 4:
        main_parts = []
        for m in mains:
            model = (m.get("spec_power") or "").splitlines()[0].strip() if m.get("spec_power") else ""
            base_name = (m["name"] or "").splitlines()[0].strip()
            qty = str(m["quantity"]).strip()
            lbl = f"{model} {base_name} {qty}".strip() if model else f"{base_name} {qty}"
            main_parts.append(lbl)
        excl_note = f"（含 {len(excl)} 项单机专属子项）" if excl else ""
        main_txt = "、".join(main_parts) + excl_note
    else:
        by_model = OrderedDict()
        for m in mains:
            model = (m.get("spec_power") or "").splitlines()[0].strip() if m.get("spec_power") else m["name"].splitlines()[0].strip()
            qty_toks = str(m["quantity"]).split()
            q_num = float(qty_toks[0]) if qty_toks else 1.0
            q_unit = qty_toks[1] if len(qty_toks) > 1 else "台"
            by_model[(model, q_unit)] = by_model.get((model, q_unit), 0.0) + q_num
        model_str = "、".join(
            f"{k} {int(v) if abs(v - int(v)) < 1e-6 else v:g} {u}"
            for (k, u), v in by_model.items()
        )
        excl_note = f"（含 {len(excl)} 项单机专属子项）" if excl else ""
        main_txt = f"共 {len(mains)} 项主机（{model_str}）{excl_note}"

    shared_parts = []
    for s in shared:
        s_name = (s["name"] or "").splitlines()[0].strip()
        s_qty = str(s["quantity"]).strip()
        shared_parts.append(f"{s_name} {s_qty}")
    shared_txt = "、".join(shared_parts)

    parts = [f"含主项：{main_txt}"]
    if shared_txt:
        parts.append(f"共用配套：{shared_txt}")
    return "；".join(parts) + "。\n本行不单独计价，请按下方明细逐项分列报价，明细项目如下："


def _resolve_assembly_groups(cfg, items, item_code_set):
    """校验并归一化成套机组一级定义（支持显式 assembly_groups 数组/字典，缺省时按首主项编码前缀自动派生）。"""
    groups_in_order = []
    members_by_group = {}
    seen_closed = set()
    prev_ag = None
    for it in items:
        ag = it.get("assembly_group")
        if ag:
            if ag in seen_closed:
                raise ValueError(
                    f"assembly_group {ag!r} items must appear contiguously (found scattered item {it['item_code']})"
                )
            if ag not in members_by_group:
                groups_in_order.append(ag)
                members_by_group[ag] = []
            members_by_group[ag].append(it)
        if prev_ag and prev_ag != ag:
            seen_closed.add(prev_ag)
        prev_ag = ag

    raw_defs = cfg.get("assembly_groups")
    if not groups_in_order:
        if raw_defs:
            raise ValueError("assembly_groups declared in config, but no item specifies assembly_group")
        return []

    explicit_map = {}
    if raw_defs is not None:
        if isinstance(raw_defs, list):
            for idx, gd in enumerate(raw_defs, 1):
                if not isinstance(gd, dict) or not _norm_opt_str(gd.get("name")):
                    raise ValueError(f"assembly_groups[{idx}] must be an object with non-empty 'name'")
                gname = gd["name"].strip()
                if gname in explicit_map:
                    raise ValueError(f"Duplicate assembly_groups entry: {gname!r}")
                explicit_map[gname] = gd
        elif isinstance(raw_defs, dict):
            for gname, gd in raw_defs.items():
                if not isinstance(gd, dict):
                    raise ValueError(f"assembly_groups[{gname!r}] must be an object")
                explicit_map[str(gname).strip()] = dict(gd, name=str(gname).strip())
        else:
            raise ValueError("assembly_groups must be a list or dict")

        missing_defs = [g for g in groups_in_order if g not in explicit_map]
        if missing_defs:
            raise ValueError(f"assembly_groups missing definitions for: {missing_defs}")
        unused_defs = [g for g in explicit_map if g not in members_by_group]
        if unused_defs:
            raise ValueError(f"assembly_groups declares unused groups with 0 items: {unused_defs}")

    resolved = []
    seen_group_codes = set()
    for g_idx, gname in enumerate(groups_in_order, 1):
        members = members_by_group[gname]
        first_main = next((m for m in members if m["item_role"] == "main"), members[0])
        gd = explicit_map.get(gname) or {}

        g_code = _norm_opt_str(gd.get("item_code"))
        if not g_code:
            toks = str(first_main["item_code"]).split("-")
            if len(toks) >= 2:
                g_code = f"{toks[0]}-{toks[1]}-JZ-{g_idx:02d}"
            else:
                g_code = f"JZ-{g_idx:02d}"
        if g_code.strip() != g_code or " " in g_code:
            raise ValueError(f"assembly_group {gname!r} has invalid item_code: {g_code!r}")
        if g_code in item_code_set or g_code in seen_group_codes:
            raise ValueError(f"assembly_group {gname!r} item_code collides with existing code: {g_code!r}")
        seen_group_codes.add(g_code)

        qty = _norm_opt_str(gd.get("quantity")) or "1 组"
        if not QTY_RE.match(qty):
            raise ValueError(f"assembly_group {gname!r} invalid quantity: {qty!r}")

        resolved.append(
            {
                "name": gname,
                "item_code": g_code,
                "section": _norm_opt_str(gd.get("section")) or first_main["section"],
                "display_name": _norm_opt_str(gd.get("display_name")) or gname,
                "spec_power": _norm_opt_str(gd.get("spec_power")) or _auto_group_spec_summary(members),
                "quantity": qty,
                "supply_scope": _norm_opt_str(gd.get("supply_scope")) or _auto_group_supply_summary(members),
                "equipment_class": _norm_opt_str(gd.get("equipment_class")) or first_main.get("equipment_class"),
                "source_origin": _norm_opt_str(gd.get("source_origin")) or first_main.get("source_origin"),
                "first_member_code": members[0]["item_code"],
                "member_codes": [m["item_code"] for m in members],
            }
        )
    return resolved


def _argb(hex6):
    h = hex6.lstrip("#").upper()
    return f"FF{h}" if len(h) == 6 else h


def _vis_len(text):
    if not text:
        return 0
    return sum(2 if ord(ch) > 127 else 1 for ch in str(text))


def _estimate_lines(val, col_width, is_sub=False, indent_extra=0):
    if val is None or val == "":
        return 1
    eff_cap = max(8.0, (col_width - indent_extra - 2.0) * (1.06 if is_sub else 0.92))
    lines = 0
    for seg in str(val).split("\n"):
        vl = _vis_len(seg)
        lines += max(1, math.ceil(vl / eff_cap))
    return max(1, lines)


def _set_wb_default_font(wb):
    base_font = Font(name=EXCEL_FONT, size=11, color=_argb(M_BODY_HEX))
    try:
        wb._named_styles["Normal"].font = base_font
    except Exception:
        pass
    try:
        if getattr(wb, "_fonts", None):
            wb._fonts[0] = base_font
    except Exception:
        pass


def scrub_xlsx_theme_fonts(xlsx_path):
    """彻底清理 xl/theme/theme1.xml 中的 Calibri/Cambria/宋体（含 XML 实体编码）。"""
    tmp_path = xlsx_path + ".tmp"
    with zipfile.ZipFile(xlsx_path, "r") as zin, zipfile.ZipFile(tmp_path, "w", zipfile.ZIP_DEFLATED) as zout:
        for item in zin.infolist():
            data = zin.read(item.filename)
            if item.filename == "xl/theme/theme1.xml":
                text = data.decode("utf-8")
                for bad in ("Calibri Light", "Calibri", "Cambria", "SimSun", "&#x5B8B;&#x4F53;", "宋体"):
                    text = text.replace(bad, EXCEL_FONT)
                data = text.encode("utf-8")
            zout.writestr(item, data)
    os.replace(tmp_path, xlsx_path)


def _norm_opt_str(val):
    if val is None:
        return None
    s = str(val).strip()
    return s if s else None


def normalize_items(cfg):
    """将新版对象数组 `items` 或旧版 9 元组数组 `rows` 归一化为统一标准项列表。"""
    if "items" in cfg and cfg["items"] is not None:
        raw_items = cfg["items"]
        if not isinstance(raw_items, list) or not raw_items:
            raise ValueError("items must be a non-empty list")
        out = []
        for idx, it in enumerate(raw_items, 1):
            if not isinstance(it, dict):
                raise ValueError(f"Item {idx} must be a JSON object")
            role_raw = it.get("item_role")
            if role_raw is None and it.get("level") is not None:
                lvl_str = str(it.get("level")).strip()
                role_raw = "main" if lvl_str == "主项" else ("accessory" if lvl_str == "配套" else lvl_str)
            if role_raw not in ("main", "accessory"):
                raise ValueError(f"Item {idx} ({it.get('item_code')!r}) item_role must be 'main' or 'accessory', got {role_raw!r}")
            out.append(
                {
                    "item_code": it.get("item_code"),
                    "item_role": role_raw,
                    "level": "主项" if role_raw == "main" else "配套",
                    "assembly_group": _norm_opt_str(it.get("assembly_group")),
                    "parent_code": _norm_opt_str(it.get("parent_code")),
                    "section": it.get("section") or "",
                    "equipment_class": _norm_opt_str(it.get("equipment_class")),
                    "name": it.get("name") or "",
                    "spec_power": "" if it.get("spec_power") is None else str(it.get("spec_power")),
                    "quantity": "" if it.get("quantity") is None else str(it.get("quantity")),
                    "conditions": "" if it.get("conditions") is None else str(it.get("conditions")),
                    "tech_requirements": "" if it.get("tech_requirements") is None else str(it.get("tech_requirements")),
                    "supply_scope": "" if it.get("supply_scope") is None else str(it.get("supply_scope")),
                    "source_origin": _norm_opt_str(it.get("source_origin")),
                    "_legacy": False,
                }
            )
        return out

    if "rows" not in cfg or not isinstance(cfg["rows"], list) or not cfg["rows"]:
        raise ValueError("Missing required config field: items (or legacy rows)")

    out = []
    cur_main = None
    for idx, row in enumerate(cfg["rows"], 1):
        if not isinstance(row, list) or len(row) != 9:
            raise ValueError(
                f"Row {idx} must be a 9-element list, got {len(row) if isinstance(row, list) else type(row)}"
            )
        code, lvl, section, name, spec_pwr, qty, cond, tech, supply = row
        if lvl not in ("主项", "配套"):
            raise ValueError(f"Row {idx} ({code}) level must be '主项' or '配套', got {lvl!r}")
        if lvl == "主项":
            cur_main = code
            parent_code = None
            role = "main"
        else:
            parent_code = cur_main
            role = "accessory"
        out.append(
            {
                "item_code": code,
                "item_role": role,
                "level": lvl,
                "assembly_group": None,
                "parent_code": parent_code,
                "section": section or "",
                "equipment_class": None,
                "name": name or "",
                "spec_power": "" if spec_pwr is None else str(spec_pwr),
                "quantity": "" if qty is None else str(qty),
                "conditions": "" if cond is None else str(cond),
                "tech_requirements": "" if tech is None else str(tech),
                "supply_scope": "" if supply is None else str(supply),
                "source_origin": None,
                "_legacy": True,
            }
        )
    return out


def item_to_visible_row(item):
    return [
        item["item_code"],
        item["level"],
        item["section"],
        item["name"],
        item["spec_power"],
        item["quantity"],
        item["conditions"],
        item["tech_requirements"],
        item["supply_scope"],
    ]


def validate_tech_list_config(cfg):
    """校验标准化设备清单配置（兼容 v2 标准源 `items` 与旧版 `rows`）并返回汇总元数据。"""
    for k in ("title", "purchaser"):
        if k not in cfg or not cfg[k]:
            raise ValueError(f"Missing required config field: {k}")

    items = normalize_items(cfg)
    forbidden = tuple(DEFAULT_FORBIDDEN_TERMS) + tuple(cfg.get("extra_forbidden_terms", ()))
    allow_virtual_unit = bool(cfg.get("allow_virtual_unit", False))
    require_env_note = bool(cfg.get("require_env_note", False))
    allow_split_large_groups = bool(cfg.get("allow_split_large_groups", False))

    seen = set()
    by_code = {}
    main_cnt = 0
    sub_cnt = 0
    shared_acc_cnt = 0
    cur_main = None
    expected_legacy_sub_seq = 0
    mains_by_group = {}

    # 第一遍：字段级与唯一性校验
    for idx, it in enumerate(items, 1):
        code = it["item_code"]
        role = it["item_role"]
        section = it["section"]
        name = it["name"]
        spec_pwr = it["spec_power"]
        qty = it["quantity"]
        cond = it["conditions"]
        ag = it["assembly_group"]

        if not code or not isinstance(code, str) or code.strip() != code:
            raise ValueError(f"Row {idx} has invalid code: {code!r}")
        if code in seen:
            raise ValueError(f"Duplicate code: {code}")
        seen.add(code)
        by_code[code] = it

        if not section or not name:
            raise ValueError(f"Row {idx} ({code}) missing section or name")
        if not allow_virtual_unit and "浮选机组" in str(name):
            raise ValueError(f"Row {idx} ({code}) uses virtual '浮选机组'; list concrete equipment rows instead")

        if not qty or not QTY_RE.match(str(qty).strip()):
            raise ValueError(
                f"Row {idx} ({code}) invalid quantity {qty!r}; expected positive number + unit (e.g. '1 台', '1 项')"
            )

        for ln in str(spec_pwr).split("\n"):
            s = ln.strip()
            if not s:
                continue
            if s in ("-", "—", "0", "0 kW", "单机 0 kW", "合计 0 kW"):
                raise ValueError(f"Row {idx} ({code}) has invalid placeholder in E col: {s!r}")
            if s.startswith("功率请") or s.startswith("分机功率"):
                continue
            if POWER_LIKE_RE.search(s) and not POWER_LINE_RE.match(s):
                raise ValueError(
                    f"Row {idx} ({code}) has invalid power format in E col: {s!r}; "
                    "expected '单机 <正数> kW', '合计 <正数> kW' or '功率请厂家核算'"
                )

        if role == "main":
            main_cnt += 1
            cur_main = code
            expected_legacy_sub_seq = 0
            if it["parent_code"]:
                raise ValueError(f"Row {idx} ({code}) main item must not specify parent_code ({it['parent_code']!r})")
            if ag:
                mains_by_group.setdefault(ag, []).append(it)
            if require_env_note and "安装环境" not in str(cond or ""):
                raise ValueError(f"Row {idx} ({code}) missing installation environment note in G col")
        else:
            sub_cnt += 1
            if it["_legacy"]:
                if not cur_main:
                    raise ValueError(f"Row {idx} ({code}) sub-item appears before any main item")
                expected_legacy_sub_seq += 1
                expected_code = f"{cur_main}-{expected_legacy_sub_seq:02d}"
                if code != expected_code:
                    raise ValueError(
                        f"Row {idx} ({code}) sub-item code must sequentially follow parent as {expected_code}"
                    )

        visible_row = item_to_visible_row(it)
        joined = " ".join(str(x) for x in visible_row if x is not None)
        for bad in forbidden:
            if bad in joined:
                raise ValueError(f"Row {idx} ({code}) contains forbidden term {bad!r}")
        trace_m = TRACE_TAG_RE.search(joined)
        if trace_m:
            raise ValueError(f"Row {idx} ({code}) contains internal traceability tag {trace_m.group(0)!r}")

    # 第二遍：结构关系、PT 编码与防自相矛盾核验
    has_child_by_main = set()
    has_shared_by_group = set()
    for idx, it in enumerate(items, 1):
        code = it["item_code"]
        role = it["item_role"]
        pcode = it["parent_code"]
        ag = it["assembly_group"]

        if role == "accessory":
            if pcode:
                parent = by_code.get(pcode)
                if not parent:
                    raise ValueError(f"Row {idx} ({code}) parent_code {pcode!r} not found")
                if parent["item_role"] != "main":
                    raise ValueError(
                        f"Row {idx} ({code}) parent_code {pcode!r} is an accessory; only 2-level parent_code is allowed"
                    )
                if it["section"] != parent["section"]:
                    raise ValueError(
                        f"Row {idx} ({code}) section {it['section']!r} differs from parent {parent['section']!r}"
                    )
                if parent["assembly_group"] and ag != parent["assembly_group"]:
                    raise ValueError(
                        f"Row {idx} ({code}) assembly_group {ag!r} must match parent assembly_group {parent['assembly_group']!r}"
                    )
                if not it["_legacy"]:
                    is_pt = bool(PT_CODE_RE.match(code))
                    is_child_seq = bool(re.match(rf"^{re.escape(pcode)}-[0-9]{{2}}$", code))
                    if not (is_pt or is_child_seq):
                        raise ValueError(
                            f"Row {idx} ({code}) accessory code must use PT format (<P>-<S>-PT-<G>.<01..99>) or <parent>-<01..99>"
                        )
                has_child_by_main.add(pcode)
            else:
                shared_acc_cnt += 1
                if not ag:
                    raise ValueError(
                        f"Row {idx} ({code}) shared accessory (no parent_code) must specify assembly_group"
                    )
                grp_mains = mains_by_group.get(ag, [])
                if not grp_mains:
                    raise ValueError(
                        f"Row {idx} ({code}) assembly_group {ag!r} has no main items"
                    )
                if not any(m["section"] == it["section"] for m in grp_mains):
                    raise ValueError(
                        f"Row {idx} ({code}) section {it['section']!r} does not match any main item in assembly_group {ag!r}"
                    )
                if not cfg.get("allow_legacy_shared_code") and not PT_CODE_RE.match(code):
                    raise ValueError(
                        f"Row {idx} ({code}) shared accessory code must use PT format (<P>-<S>-PT-<G>.<01..99>)"
                    )
                has_shared_by_group.add(ag)

    has_ctrl_item = any("自控" in str(it["name"]) or "液位控制" in str(it["name"]) for it in items)
    for idx, it in enumerate(items, 1):
        code = it["item_code"]
        ag = it["assembly_group"]
        sup = it["supply_scope"]
        # 1. 严禁虚空引用清单中根本不存在的“自控项”
        if not has_ctrl_item and re.search(r"勿[在与]自控项重复计价", sup):
            raise ValueError(
                f"Row {idx} ({code}) references non-existent '自控项' in supply_scope while list defines no control accessory"
            )
        # 2. 严禁机械自吸气浮选机（BF/SF）套写“充气支管阀”或“充气量自控”
        spec_str = str(it["spec_power"])
        if re.search(r"\b(?:BF|SF)[-\s]?\d", spec_str, re.IGNORECASE):
            if "充气支管阀" in sup or "充气量自控" in sup:
                raise ValueError(
                    f"Row {idx} ({code}) self-aspirating flotation cell ({spec_str.splitlines()[0]}) must not mention 充气支管阀/充气量自控"
                )
        if it["item_role"] != "main":
            continue
        # 3. 严禁对只有组内共用配套（parent_code=null）的同组主项写“详见 <单机码> 配套子项”造成文实冲突
        if ag and ag in has_shared_by_group:
            m_stale = re.search(r"详见\s*([A-Za-z0-9-]+)\s*配套子项", sup)
            if m_stale and m_stale.group(1) not in has_child_by_main:
                raise ValueError(
                    f"Row {idx} ({code}) references '{m_stale.group(1)} 配套子项', but that host has no direct children (use PT shared accessory codes instead)"
                )
        if CONTRADICT_SUBPRICE_RE.search(sup):
            if code not in has_child_by_main and (not ag or ag not in has_shared_by_group):
                raise ValueError(
                    f"Row {idx} ({code}) requests sub-item pricing in I col without defining any accessory rows"
                )

    # 校验成套机组一级定义（确保组内成员连续、编号唯一、自动拼装组成清单）
    assembly_group_defs = _resolve_assembly_groups(cfg, items, seen)
    group_def_by_name = {g["name"]: g for g in assembly_group_defs}

    # 校验显式分页断点不会拆裂主配或同一机组（支持 page_break_before_codes 与旧版 page_breaks）
    pb_before_codes = cfg.get("page_break_before_codes") or []
    for bc in pb_before_codes:
        if bc not in by_code:
            raise ValueError(f"page_break_before_codes references unknown code: {bc!r}")
        target_it = by_code[bc]
        if target_it["item_role"] == "accessory" and target_it["parent_code"]:
            raise ValueError(
                f"page_break_before_codes ({bc}) splits parent from sub-item {bc}"
            )
        t_idx = next(i for i, x in enumerate(items) if x["item_code"] == bc)
        if t_idx > 0 and not allow_split_large_groups:
            prev_ag = items[t_idx - 1]["assembly_group"]
            cur_ag = target_it["assembly_group"]
            if cur_ag and cur_ag == prev_ag:
                raise ValueError(
                    f"page_break_before_codes ({bc}) splits assembly_group {cur_ag!r}"
                )

    page_breaks = cfg.get("page_breaks") or []
    start_row = 4
    for br in page_breaks:
        if not isinstance(br, int) or br < start_row or br >= start_row + len(items) - 1:
            raise ValueError(f"Invalid page break row id: {br}")
        cur_item = items[br - start_row]
        nxt_item = items[br - start_row + 1]
        if nxt_item["item_role"] == "accessory" and nxt_item["parent_code"]:
            raise ValueError(
                f"Page break after Excel row {br} splits parent from sub-item {nxt_item['item_code']}"
            )
        if (
            not allow_split_large_groups
            and cur_item["assembly_group"]
            and cur_item["assembly_group"] == nxt_item["assembly_group"]
        ):
            raise ValueError(
                f"Page break after Excel row {br} splits assembly_group {cur_item['assembly_group']!r}"
            )

    return {
        "total_rows": len(items) + len(assembly_group_defs),
        "demand_count": len(items),
        "group_count": len(assembly_group_defs),
        "main_count": main_cnt,
        "sub_count": sub_cnt,
        "shared_accessory_count": shared_acc_cnt,
        "assembly_group_count": len(assembly_group_defs),
        "assembly_groups": [g["name"] for g in assembly_group_defs],
        "assembly_group_defs": assembly_group_defs,
        "group_def_by_name": group_def_by_name,
        "items": items,
    }


def load_tech_list_config(path):
    with open(path, "r", encoding="utf-8") as f:
        cfg = json.load(f)
    meta = validate_tech_list_config(cfg)
    return cfg, meta


def build_tech_list_xlsx(cfg, out_xlsx):
    meta = validate_tech_list_config(cfg)
    items = meta["items"]
    group_def_by_name = meta["group_def_by_name"]
    has_groups = meta["group_count"] > 0

    wb = openpyxl.Workbook()
    _set_wb_default_font(wb)
    ws = wb.active
    ws.title = cfg.get("sheet_name", "设备清单及技术参数")
    ws.views.sheetView[0].showGridLines = False

    f_title = Font(name=EXCEL_FONT, size=14, bold=True, color=_argb(M_BLACK_HEX))
    f_sub = Font(name=EXCEL_FONT, size=8.5, color=_argb(M_NOTE_HEX))
    f_hdr = Font(name=EXCEL_FONT, size=9, bold=True, color=_argb(M_SLATE_HEX))

    # 统一三层极简视觉阶梯（无多余重框线，两级与三级完全一致的视觉语法）：
    #   Depth 0（顶级：机组 10.5pt 加粗 / 单机主项 9.0pt）：纯白无底色 (#FFFFFF)，缩进 0
    #   Depth 1（二级：机组下主项 8.6pt & 共用配套 8.1pt / 单机子项 8.1pt）：浅灰底 (#F5F7FA)，缩进 2
    #   Depth 2（三级：机组下主项的专属子项 7.9pt）：微深半阶灰底 (#EBEEF3)，缩进 4
    f_grp_main = Font(name=EXCEL_FONT, size=10.5, bold=True, color=_argb("0F172A"))
    f_grp_sec = Font(name=EXCEL_FONT, size=9.8, bold=True, color=_argb("1E293B"))
    f_grp_spec = Font(name=EXCEL_FONT, size=9.2, bold=True, color=_argb("1E293B"))
    f_grp_scope = Font(name=EXCEL_FONT, size=8.5, bold=False, color=_argb("334155"))

    f_top_code = Font(name=EXCEL_FONT, size=9, bold=True, color=_argb(M_SLATE_HEX))
    f_top_lvl = Font(name=EXCEL_FONT, size=9, bold=True, color=_argb(M_SLATE_HEX))
    f_top_body = Font(name=EXCEL_FONT, size=9, color=_argb(M_BODY_HEX))

    f_l1_main_code = Font(name=EXCEL_FONT, size=8.6, bold=True, color=_argb("334155"))
    f_l1_main_lvl = Font(name=EXCEL_FONT, size=8.6, bold=True, color=_argb("334155"))
    f_l1_main_body = Font(name=EXCEL_FONT, size=8.6, color=_argb(M_BODY_HEX))

    f_l1_acc_code = Font(name=EXCEL_FONT, size=8.1, color=_argb(M_SUBTITLE_HEX))
    f_l1_acc_lvl = Font(name=EXCEL_FONT, size=8.1, color=_argb("475569"))
    f_l1_acc_body = Font(name=EXCEL_FONT, size=8.1, color=_argb(M_SUBTITLE_HEX))

    f_l2_sub = Font(name=EXCEL_FONT, size=7.9, color=_argb("64748B"))

    fill_hdr = PatternFill("solid", fgColor=_argb(M_TH_BG_HEX))
    fill_d0 = PatternFill("solid", fgColor="FFFFFFFF")
    fill_d1 = PatternFill("solid", fgColor=_argb("F5F7FA"))
    fill_d2 = PatternFill("solid", fgColor=_argb("EBEEF3"))

    thin_light = Side(style="thin", color=_argb(M_LINE_LIGHT))
    thin_slate = Side(style="thin", color=_argb(M_SLATE_HEX))
    med_slate = Side(style="medium", color=_argb(M_SLATE_HEX))

    border_hdr = Border(top=thin_slate, bottom=med_slate)

    col_widths = dict(DEFAULT_COL_WIDTHS)
    col_widths.update(cfg.get("col_widths") or {})
    col_w_list = [col_widths[c] for c in "ABCDEFGHI"]

    ws.merge_cells("A1:I1")
    ws["A1"] = cfg["title"]
    for ci in range(1, 10):
        ws.cell(1, ci).font = f_title
    ws["A1"].alignment = Alignment(horizontal="left", vertical="center", wrap_text=True)
    ws.row_dimensions[1].height = 28

    default_note = SUBTITLE_GROUPED_NOTE if has_groups else SUBTITLE_DEFAULT_NOTE
    subtitle_note = cfg.get("subtitle_note", default_note)
    if has_groups:
        count_lead = f"{meta['group_count']} 个机组，{meta['main_count']} 个主项，{meta['sub_count']} 个配套/子项。"
    else:
        count_lead = f"{meta['main_count']} 个主项，{meta['sub_count']} 个子项。"
    ws.merge_cells("A2:I2")
    ws["A2"] = f"{cfg['purchaser']}  ｜  {count_lead}{subtitle_note}"
    for ci in range(1, 10):
        ws.cell(2, ci).font = f_sub
    ws["A2"].alignment = Alignment(horizontal="left", vertical="center", wrap_text=True)
    ws.row_dimensions[2].height = 20

    ws.row_dimensions[3].height = 28
    for ci, h in enumerate(TECH_LIST_HEADERS, 1):
        cell = ws.cell(3, ci, h)
        cell.font = f_hdr
        cell.fill = fill_hdr
        cell.border = border_hdr
        cell.alignment = Alignment(horizontal="center", vertical="center", wrap_text=True)

    pb_before_codes = set(cfg.get("page_break_before_codes") or [])
    legacy_breaks_by_idx = {br - 4 for br in (cfg.get("page_breaks") or [])}
    computed_break_rows = []
    contract_rows = []

    cur_row = 4
    for idx, it in enumerate(items):
        prev_ag = items[idx - 1]["assembly_group"] if idx > 0 else None
        cur_ag = it["assembly_group"]
        is_group_start = bool(cur_ag and cur_ag != prev_ag)

        # 若要求在本条目之前分页：若本条目为机组首成员，自动在「机组」行之前分页，杜绝机组行孤立在页底！
        if it["item_code"] in pb_before_codes and cur_row > 4:
            computed_break_rows.append(cur_row - 1)

        if is_group_start:
            g = group_def_by_name[cur_ag]
            r = cur_row
            ws.merge_cells(start_row=r, start_column=7, end_row=r, end_column=9)
            g_vals = [
                g["item_code"],
                "机组",
                g["section"],
                g["display_name"],
                g["spec_power"],
                g["quantity"],
                g["supply_scope"],
                "",
                "",
            ]
            ghi_w = col_w_list[6] + col_w_list[7] + col_w_list[8]
            max_lines = 1
            for ci, val in enumerate(g_vals, 1):
                if ci in (8, 9):
                    c = ws.cell(r, ci)
                    c.fill = fill_d0
                    c.border = Border(bottom=thin_light)
                    continue
                if ci == 7:
                    lines_needed = _estimate_lines(val, ghi_w, is_sub=False, indent_extra=1)
                else:
                    eff_w = col_w_list[ci - 1] * (0.86 if ci in (1, 4, 5) else 1.0)
                    lines_needed = _estimate_lines(val, eff_w, is_sub=False, indent_extra=0)
                if lines_needed > max_lines:
                    max_lines = lines_needed

                c = ws.cell(r, ci, val)
                c.fill = fill_d0
                c.border = Border(bottom=thin_light)
                if ci in (1, 2, 4, 6):
                    c.font = f_grp_main
                elif ci == 3:
                    c.font = f_grp_sec
                elif ci == 5:
                    c.font = f_grp_spec
                else:
                    c.font = f_grp_scope

                if ci == 6:
                    c.alignment = Alignment(horizontal="center", vertical="center", wrap_text=True)
                else:
                    c.alignment = Alignment(horizontal="left", vertical="center", indent=0, wrap_text=True)

            ws.row_dimensions[r].height = max(36.0, max_lines * 13.5 + 12.0)
            contract_rows.append([
                g["item_code"],
                g["name"],
                "group",
                "",
                g.get("equipment_class") or "",
                g.get("source_origin") or "",
            ])
            cur_row += 1

        # 常规明细行（按统一树深度着色与缩进）
        r = cur_row
        is_main = it["item_role"] == "main"
        is_shared = (it["item_role"] == "accessory") and (not it["parent_code"])
        is_excl = (it["item_role"] == "accessory") and bool(it["parent_code"])
        in_group = bool(cur_ag)

        if in_group:
            depth = 2 if is_excl else 1
        else:
            depth = 1 if is_excl else 0

        indent_lvl = depth * 2
        row_fill = fill_d0 if depth == 0 else (fill_d1 if depth == 1 else fill_d2)
        level_label = "主项" if is_main else ("共用配套" if is_shared else "子项")

        row_vals = [
            it["item_code"],
            level_label,
            it["section"],
            it["name"],
            it["spec_power"],
            it["quantity"],
            it["conditions"],
            it["tech_requirements"],
            it["supply_scope"],
        ]
        bottom_side = med_slate if idx == len(items) - 1 else thin_light

        max_lines = 1
        for ci, val in enumerate(row_vals, 1):
            extra = (indent_lvl * 1.4) if ci in (1, 2, 3, 4, 5) else (2 if ci in (8, 9) else 0)
            lines_needed = _estimate_lines(val, col_w_list[ci - 1], is_sub=(not is_main), indent_extra=extra)
            if lines_needed > max_lines:
                max_lines = lines_needed

            c = ws.cell(r, ci, val)
            c.border = Border(bottom=bottom_side)
            c.fill = row_fill
            if depth == 0:
                c.font = f_top_code if ci == 1 else (f_top_lvl if ci == 2 else f_top_body)
            elif depth == 1:
                if is_main:
                    c.font = f_l1_main_code if ci == 1 else (f_l1_main_lvl if ci == 2 else f_l1_main_body)
                else:
                    c.font = f_l1_acc_code if ci == 1 else (f_l1_acc_lvl if ci == 2 else f_l1_acc_body)
            else:
                c.font = f_l2_sub

            if ci == 6:
                c.alignment = Alignment(horizontal="center", vertical="center", wrap_text=True)
            elif ci in (1, 2, 3, 4, 5):
                c.alignment = Alignment(horizontal="left", vertical="center", indent=indent_lvl, wrap_text=True)
            elif ci in (8, 9):
                c.alignment = Alignment(horizontal="left", vertical="center", indent=1, wrap_text=True)
            else:
                c.alignment = Alignment(horizontal="left", vertical="center", wrap_text=True)

        if is_main:
            base_h, line_h, pad = 29.0, 12.6, 9.5
        elif depth == 1:
            base_h, line_h, pad = 21.5, 11.8, 8.0
        else:
            base_h, line_h, pad = 20.5, 11.6, 7.5
        ws.row_dimensions[r].height = max(base_h, max_lines * line_h + pad)

        contract_rows.append([
            it["item_code"],
            it["assembly_group"] or "",
            it["item_role"],
            it["parent_code"] or "",
            it["equipment_class"] or "",
            it["source_origin"] or "",
        ])

        if idx in legacy_breaks_by_idx:
            computed_break_rows.append(r)
        cur_row += 1

    for br in sorted(set(computed_break_rows)):
        ws.row_breaks.append(Break(id=br))

    for col, w in col_widths.items():
        ws.column_dimensions[col].width = w

    ws.freeze_panes = "D4"
    ws.page_setup.orientation = ws.ORIENTATION_LANDSCAPE
    ws.page_setup.paperSize = ws.PAPERSIZE_A4
    ws.sheet_properties.pageSetUpPr.fitToPage = True
    ws.page_setup.fitToWidth = 1
    ws.page_setup.fitToHeight = 0
    ws.print_title_rows = "1:3"
    ws.page_margins.left = 0.25
    ws.page_margins.right = 0.25
    ws.page_margins.top = 0.26
    ws.page_margins.bottom = 0.42
    ws.page_margins.header = 0.14
    ws.page_margins.footer = 0.18
    footer_left = cfg.get("footer_left", cfg["title"])
    ws.oddFooter.left.text = f"&K737373{footer_left}"
    ws.oddFooter.left.font = EXCEL_FONT
    ws.oddFooter.left.size = 8
    ws.oddFooter.right.text = "&K737373第 &P 页 / 共 &N 页"
    ws.oddFooter.right.font = EXCEL_FONT
    ws.oddFooter.right.size = 8

    # 隐藏 Sheet 2：系统导入契约 v1（含一级 group 机组行 + 全部明细，厂家不可见、妙搭 100% 精准无损读取）
    ws_contract = wb.create_sheet(title=CONTRACT_SHEET_NAME)
    ws_contract.sheet_state = "veryHidden"
    ws_contract.append(CONTRACT_HEADERS)
    for ci in range(1, len(CONTRACT_HEADERS) + 1):
        ws_contract.cell(1, ci).font = f_hdr
    for r_idx, vals in enumerate(contract_rows, 2):
        ws_contract.append(vals)
        for ci in range(1, len(vals) + 1):
            ws_contract.cell(r_idx, ci).font = f_top_body

    os.makedirs(os.path.dirname(os.path.abspath(out_xlsx)), exist_ok=True)
    wb.save(out_xlsx)
    scrub_xlsx_theme_fonts(out_xlsx)
    return meta


def verify_xlsx_zero_fallback_fonts(xlsx_path):
    """严格解码 XML 实体后复检 Excel ZIP 零 Calibri/Cambria/SimSun/宋体。"""
    with zipfile.ZipFile(xlsx_path) as z:
        for fn in z.namelist():
            if fn.endswith(".xml"):
                raw = z.read(fn).decode("utf-8", errors="ignore")
                decoded = html.unescape(raw)
                for bad in ("Calibri", "Cambria", "SimSun", "宋体"):
                    if bad in decoded:
                        raise AssertionError(f"Bad font {bad!r} found in {fn}")


def verify_pdf_layout(pdf_path, render_dir=None, expected_rows=None, expected_items=None, expected_groups=None):
    doc = fitz.open(pdf_path)
    verify_pdf_fonts(pdf_path, list(range(len(doc))))
    all_fonts = sorted({f[3] for p in doc for f in p.get_fonts(full=True)})

    if render_dir:
        os.makedirs(render_dir, exist_ok=True)
        for old in os.listdir(render_dir):
            if RENDER_PNG_RE.match(old):
                os.remove(os.path.join(render_dir, old))

    norm_expected = None
    if expected_items is not None:
        norm_expected = expected_items
    elif expected_rows is not None:
        cur_main = None
        norm_expected = []
        for r in expected_rows:
            code, lvl = r[0], r[1]
            if lvl == "主项":
                cur_main = code
                norm_expected.append({"item_code": code, "item_role": "main", "parent_code": None, "assembly_group": None})
            else:
                norm_expected.append({"item_code": code, "item_role": "accessory", "parent_code": cur_main, "assembly_group": None})

    group_defs = list(expected_groups or [])
    group_code_set = {gd["item_code"] for gd in group_defs}
    expected_set = {it["item_code"] for it in norm_expected} if norm_expected else set()
    for gd in group_defs:
        expected_set.add(gd["item_code"])
    code_pages = {}
    duplicate_codes = []
    lone_periods = []
    leading_punct = []
    group_leading_punct = []
    tight_gaps = []
    page_stats = []

    for pno, page in enumerate(doc, 1):
        if render_dir:
            pix = page.get_pixmap(dpi=150)
            pix.save(os.path.join(render_dir, f"page_{pno:02d}.png"))
        d = page.get_text("dict")
        lines = []
        col_a_lines = []
        group_y_bands = []
        for b in d["blocks"]:
            if b["type"] != 0:
                continue
            for ln in b["lines"]:
                txt = "".join(sp["text"] for sp in ln["spans"]).strip()
                if not txt:
                    continue
                x0, y0, x1, y1 = ln["bbox"]
                if 75 < y0 < 560:
                    lines.append((x0, y0, x1, y1, txt))
                    if x0 < 175:
                        col_a_lines.append((y0, txt))
                        if txt in group_code_set:
                            group_y_bands.append((txt, y0 - 24, y1 + 28))
                    if txt in ("。", "）。", "，", "、"):
                        lone_periods.append((pno, round(x0, 1), txt))
                    if re.match(r"^[，。、；：）\)\.,;:]", txt):
                        leading_punct.append((pno, round(x0, 1), txt[:24]))

        if group_y_bands:
            for x0, y0, x1, y1, txt in lines:
                if x0 >= 330 and re.match(r"^[，。、；：）\)\.,;:]", txt):
                    for gc, band_top, band_bot in group_y_bands:
                        if band_top <= y0 <= band_bot:
                            group_leading_punct.append((pno, gc, round(x0, 1), txt[:24]))
                            break

        if expected_set:
            col_a_lines.sort(key=lambda t: t[0])
            idx_a = 0
            while idx_a < len(col_a_lines):
                cand = col_a_lines[idx_a][1].strip()
                if cand not in expected_set and cand.endswith("-") and idx_a + 1 < len(col_a_lines):
                    merged = cand + col_a_lines[idx_a + 1][1].strip()
                    if merged in expected_set:
                        cand = merged
                        idx_a += 1
                if cand in expected_set:
                    if cand in code_pages:
                        duplicate_codes.append((cand, code_pages[cand], pno))
                    else:
                        code_pages[cand] = pno
                idx_a += 1

        lines.sort(key=lambda t: (round(t[1] / 4), t[0]))
        for i in range(len(lines)):
            ax0, ay0, ax1, ay1, atxt = lines[i]
            if ax0 < 330:
                continue
            for j in range(i + 1, len(lines)):
                bx0, by0, bx1, by1, btxt = lines[j]
                if abs(ay0 - by0) <= 5 and bx0 > ax0 + 20:
                    gap = bx0 - ax1
                    if gap < 3.5:
                        tight_gaps.append((pno, round(gap, 2), atxt[-10:], btxt[:10]))
        page_stats.append((pno, round(page.rect.width, 1), round(page.rect.height, 1), len(page.get_text())))

    missing_codes = []
    split_parent_sub = []
    split_assembly_groups = []
    orphaned_group_headers = []
    if norm_expected:
        all_expected_codes = [gd["item_code"] for gd in group_defs] + [it["item_code"] for it in norm_expected]
        missing_codes = [c for c in all_expected_codes if c not in code_pages]
        for it in norm_expected:
            pcode = it.get("parent_code")
            code = it["item_code"]
            if pcode and code in code_pages and pcode in code_pages:
                if code_pages[code] != code_pages[pcode]:
                    split_parent_sub.append((pcode, code_pages[pcode], code, code_pages[code]))
        pages_by_ag = {}
        for gd in group_defs:
            gc = gd["item_code"]
            fm = gd.get("first_member_code")
            if gc in code_pages:
                pages_by_ag.setdefault(gd["name"], set()).add(code_pages[gc])
                if fm and fm in code_pages and code_pages[gc] != code_pages[fm]:
                    orphaned_group_headers.append((gc, code_pages[gc], fm, code_pages[fm]))
        for it in norm_expected:
            ag = it.get("assembly_group")
            code = it["item_code"]
            if ag and code in code_pages:
                pages_by_ag.setdefault(ag, set()).add(code_pages[code])
        for ag, pset in sorted(pages_by_ag.items()):
            if len(pset) > 1:
                split_assembly_groups.append((ag, sorted(pset)))

    return {
        "pages": len(doc),
        "fonts": all_fonts,
        "page_stats": page_stats,
        "matched_codes": len(code_pages),
        "missing_codes": missing_codes,
        "duplicate_codes": duplicate_codes,
        "split_parent_sub": split_parent_sub,
        "split_assembly_groups": split_assembly_groups,
        "orphaned_group_headers": orphaned_group_headers,
        "lone_periods": lone_periods,
        "leading_punct": leading_punct,
        "group_leading_punct": group_leading_punct,
        "tight_gaps": tight_gaps,
    }


def _find_miaoda_repo_root():
    here = Path(__file__).resolve()
    for p in here.parents:
        if (p / "server" / "domain" / "excel-import.ts").is_file():
            return p
    return None


def verify_miaoda_import(xlsx_path, expected_meta, repo_root=None):
    """门禁 3 跨语言硬验收：直接运行妙搭真实 parseStandardExcelBuffer 逐行核对 0 错 0 警与契约一致性。"""
    root = Path(repo_root) if repo_root else _find_miaoda_repo_root()
    if not root or not (root / "server" / "domain" / "excel-import.ts").is_file():
        raise RuntimeError("未找到妙搭仓库 server/domain/excel-import.ts，无法执行 --check-miaoda")

    script = r"""
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { parseStandardExcelBuffer } from './server/domain/excel-import.ts';
const p = process.argv[1];
const buf = readFileSync(p);
const res = await parseStandardExcelBuffer(basename(p), buf, []);
console.log(JSON.stringify(res));
"""
    proc = subprocess.run(
        ["node", "--import", "./tests/register-aliases.mjs", "--input-type=module", "-e", script, os.path.abspath(xlsx_path)],
        cwd=str(root),
        capture_output=True,
        text=True,
        check=False,
    )
    if proc.returncode != 0:
        raise RuntimeError(f"Miaoda parser execution failed:\n{proc.stderr}\n{proc.stdout}")

    parsed = json.loads(proc.stdout.strip().splitlines()[-1])
    failures = []
    if parsed.get("errorCount", 0) != 0:
        errs = [f"{r['itemCode']}: {r['errors']}" for r in parsed["rows"] if r.get("errors")]
        failures.append(f"errorCount={parsed['errorCount']} ({errs[:5]})")
    if parsed.get("warningCount", 0) != 0:
        warns = [f"{r['itemCode']}: {r['warnings']}" for r in parsed["rows"] if r.get("warnings")]
        failures.append(f"warningCount={parsed['warningCount']} ({warns[:5]})")
    if parsed.get("contractVersion") != "v1":
        failures.append(f"expected contractVersion='v1', got {parsed.get('contractVersion')!r}")
    if parsed.get("totalRows") != expected_meta["total_rows"]:
        failures.append(f"totalRows mismatch: {parsed.get('totalRows')} != {expected_meta['total_rows']}")
    if (parsed.get("groupCount") or 0) != expected_meta.get("group_count", 0):
        failures.append(f"groupCount mismatch: {parsed.get('groupCount')} != {expected_meta.get('group_count', 0)}")
    if parsed.get("mainCount") != expected_meta["main_count"]:
        failures.append(f"mainCount mismatch: {parsed.get('mainCount')} != {expected_meta['main_count']}")
    if parsed.get("subCount") != expected_meta["sub_count"]:
        failures.append(f"subCount mismatch: {parsed.get('subCount')} != {expected_meta['sub_count']}")
    if (parsed.get("assemblyGroupCount") or 0) != expected_meta["assembly_group_count"]:
        failures.append(
            f"assemblyGroupCount mismatch: {parsed.get('assemblyGroupCount')} != {expected_meta['assembly_group_count']}"
        )

    parsed_by_code = {r["itemCode"]: r for r in parsed["rows"]}
    for gd in expected_meta.get("assembly_group_defs") or []:
        gc = gd["item_code"]
        pr = parsed_by_code.get(gc)
        if not pr:
            failures.append(f"missing group code in Miaoda preview: {gc}")
            continue
        if pr.get("itemKind") != "group":
            failures.append(f"{gc} expected itemKind='group', got {pr.get('itemKind')!r}")
        if (pr.get("assemblyGroup") or None) != gd["name"]:
            failures.append(f"{gc} assemblyGroup mismatch: {pr.get('assemblyGroup')!r} != {gd['name']!r}")
        if pr.get("parentCode") is not None:
            failures.append(f"{gc} group row must have parentCode=null, got {pr.get('parentCode')!r}")

    for it in expected_meta["items"]:
        code = it["item_code"]
        pr = parsed_by_code.get(code)
        if not pr:
            failures.append(f"missing code in Miaoda preview: {code}")
            continue
        if pr.get("itemKind") != "demand":
            failures.append(f"{code} expected itemKind='demand', got {pr.get('itemKind')!r}")
        if pr.get("itemRole") != it["item_role"]:
            failures.append(f"{code} itemRole mismatch: {pr.get('itemRole')} != {it['item_role']}")
        if (pr.get("assemblyGroup") or None) != it["assembly_group"]:
            failures.append(f"{code} assemblyGroup mismatch: {pr.get('assemblyGroup')!r} != {it['assembly_group']!r}")
        if (pr.get("parentCode") or None) != it["parent_code"]:
            failures.append(f"{code} parentCode mismatch: {pr.get('parentCode')!r} != {it['parent_code']!r}")
        if (pr.get("equipmentClass") or None) != it["equipment_class"]:
            failures.append(
                f"{code} equipmentClass mismatch: {pr.get('equipmentClass')!r} != {it['equipment_class']!r}"
            )

    if failures:
        raise AssertionError("MIAODA IMPORT CHECK FAIL: " + "; ".join(failures[:10]))
    return parsed


def main():
    parser = argparse.ArgumentParser(description="生成标准化 9 列采购设备清单（含隐藏系统导入契约 + PDF + 门禁验收）")
    parser.add_argument("--config", required=True, help="标准源 JSON 配置文件路径")
    parser.add_argument("--outdir", required=True, help="输出目录")
    parser.add_argument("--verify", action="store_true", help="导出 PDF 并执行字体、编码覆盖、主配同页与版面验收")
    parser.add_argument("--check-miaoda", action="store_true", help="调用妙搭真实解析器做 0 错 0 警跨语言契约核验")
    parser.add_argument("--render-dir", default=None, help="可选：渲染 PDF 各页 PNG 的目录")
    parser.add_argument("--xlsx-only", action="store_true", help="仅生成 Excel，不调用 LibreOffice 导出 PDF")
    args = parser.parse_args()

    cfg, meta = load_tech_list_config(args.config)
    stem = cfg.get("output_stem", "设备清单及技术参数")
    out_xlsx = os.path.join(args.outdir, f"{stem}.xlsx")
    build_tech_list_xlsx(cfg, out_xlsx)
    verify_xlsx_zero_fallback_fonts(out_xlsx)
    print(
        f"XLSX PASS: {out_xlsx} ({meta['group_count']} 机组 + {meta['main_count']} 主项 + {meta['sub_count']} 配套/子项 = {meta['total_rows']} 行, "
        f"组内共用配套={meta['shared_accessory_count']})"
    )

    if args.check_miaoda:
        parsed = verify_miaoda_import(out_xlsx, meta)
        print(
            f"MIAODA IMPORT PASS: contract={parsed.get('contractVersion')}, "
            f"rows={parsed['totalRows']} ({parsed.get('groupCount', 0)} 机组 + {parsed['mainCount']} 主项 + {parsed['subCount']} 配套/子项, "
            f"groups={parsed.get('assemblyGroupCount', 0)}), errors=0, warnings=0"
        )

    if not args.xlsx_only:
        pdf_path = soffice_to_pdf(out_xlsx, args.outdir)
        if args.verify or args.render_dir:
            report = verify_pdf_layout(
                pdf_path,
                render_dir=args.render_dir,
                expected_items=meta["items"],
                expected_groups=meta["assembly_group_defs"],
            )
            print(
                f"PDF REPORT: {pdf_path} ({report['pages']} 页, "
                f"codes={report['matched_codes']}/{meta['total_rows']}, fonts={report['fonts']})"
            )
            for pno, w, h, ch in report["page_stats"]:
                print(f"  Page {pno:02d}: {w}x{h} chars={ch}")
            print("Missing codes:", report["missing_codes"])
            print("Duplicate codes:", report["duplicate_codes"])
            print("Orphaned group headers:", report["orphaned_group_headers"])
            print("Split parent/sub across PDF pages:", report["split_parent_sub"])
            print("Split assembly groups across PDF pages:", report["split_assembly_groups"])
            print("Lone periods:", report["lone_periods"])
            print("Group leading punct:", report["group_leading_punct"])
            print(f"Leading punctuation count: {len(report['leading_punct'])}")
            for item in report["leading_punct"][:20]:
                print("  LEAD:", item)
            print("Tight gaps (<3.5pt):", report["tight_gaps"])
            if args.verify:
                failures = []
                if report["missing_codes"]:
                    failures.append(f"missing_codes={report['missing_codes'][:10]}")
                if report["duplicate_codes"]:
                    failures.append(f"duplicate_codes={report['duplicate_codes'][:10]}")
                if report["orphaned_group_headers"]:
                    failures.append(f"orphaned_group_headers={report['orphaned_group_headers'][:10]}")
                if report["split_parent_sub"]:
                    failures.append(f"split_parent_sub={report['split_parent_sub'][:10]}")
                if not cfg.get("allow_split_large_groups") and report["split_assembly_groups"]:
                    failures.append(f"split_assembly_groups={report['split_assembly_groups'][:10]}")
                if report["lone_periods"]:
                    failures.append(f"lone_periods={report['lone_periods'][:10]}")
                if report["group_leading_punct"]:
                    failures.append(f"group_leading_punct={report['group_leading_punct'][:10]}")
                if report["tight_gaps"]:
                    failures.append(f"tight_gaps={report['tight_gaps'][:10]}")
                if failures:
                    print("VERIFY FAIL:", "; ".join(failures), file=sys.stderr)
                    raise SystemExit(1)
                print("VERIFY PASS")
            else:
                print("PDF RENDERED (pass --verify to enforce layout/coverage assertions)")
        else:
            print(f"PDF DONE: {pdf_path} (pass --verify to run layout/coverage assertions)")


if __name__ == "__main__":
    main()
