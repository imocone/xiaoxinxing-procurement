#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""纯离线原件双读封存、纯算术核对与 MCP OriginalRegister 生成工具。"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
from datetime import datetime, timezone
from decimal import Decimal as D, ROUND_HALF_UP
from pathlib import Path
from typing import Any

if not __package__:
    sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
    __package__ = "lib.review"

from ..files.source_files import demand, sha

FIRST = "01_首次识别.json"
SECOND = "02_独立复读.json"
RESULT = "03_核对结论.json"
VALID_MATH_ROLES = ("add", "included", "subtotal", "unpriced")


def read(path: str | Path) -> Any:
    return json.loads(Path(path).read_text(encoding="utf-8"), parse_float=str)


def seal(path: Path, data: Any) -> str:
    with path.open("x", encoding="utf-8") as out:
        json.dump(data, out, indent=2, ensure_ascii=False)
        out.flush()
        os.fsync(out.fileno())
    path.chmod(0o444)
    return sha(path)


def stamp() -> str:
    return datetime.now(timezone.utc).astimezone().isoformat()


def number(v: Any) -> D | None:
    if v is None:
        return None
    s = str(v).strip()
    demand(re.fullmatch(r"-?\d+(?:\.\d+)?", s), f"数值格式有误：{v!r}")
    return D(s)


def norm(v: Any) -> str | None:
    return None if v is None else re.sub(r"\s+", "", str(v))


def _normalize_row(raw_row: Any, idx: int) -> dict[str, Any]:
    """统一兼容字典行与传统 6/7/8 元列表行。"""
    if isinstance(raw_row, dict):
        loc = raw_row.get("location")
        code = raw_row.get("code")
        model = raw_row.get("model")
        qty = raw_row.get("quantity")
        unit_price = raw_row.get("unitPrice")
        amt = raw_row.get("amount")
        role = raw_row.get("mathRole")
        host_order = raw_row.get("hostOrder")
    elif isinstance(raw_row, (list, tuple)) and len(raw_row) in (6, 7, 8):
        loc, code, model, qty, unit_price, amt = raw_row[:6]
        role = raw_row[6] if len(raw_row) >= 7 else None
        host_order = raw_row[7] if len(raw_row) >= 8 else None
    else:
        raise ValueError(f"第{idx}行结构无效，需为字典或 6~8 元列表")

    demand(loc is not None and len(str(loc).strip()) > 0, f"第{idx}行原件位置无效")
    for label, v in (("采购编号", code), ("型号", model)):
        demand(v is None or (isinstance(v, str) and len(v.strip()) > 0), f"第{idx}行{label}无效")

    if role is None:
        amt_num = number(amt)
        qty_num = number(qty)
        up_num = number(unit_price)
        if (amt_num is None or amt_num == 0) and qty_num is None and up_num is None:
            role = "unpriced"
        else:
            role = "add"
    demand(role in VALID_MATH_ROLES, f"第{idx}行 mathRole 无效：{role!r}")

    if host_order is not None:
        demand(isinstance(host_order, int) and not isinstance(host_order, bool) and host_order > 0, f"第{idx}行 hostOrder 必须为正整数")

    return {
        "location": loc,
        "code": code,
        "model": model,
        "quantity": None if qty is None else str(qty),
        "unitPrice": None if unit_price is None else str(unit_price),
        "amount": None if amt is None else str(amt),
        "mathRole": role,
        "hostOrder": host_order,
    }


def _normalize_capture(data: dict[str, Any]) -> dict[str, Any]:
    demand(isinstance(data, dict) and data.get("rows"), "原件抄录数据或明细行缺失")
    unit = data.get("unit")
    demand(unit in ("元", "万元"), "金额单位仅支持「元」或「万元」")
    currency = str(data.get("currency") or "CNY").strip().upper()
    demand(re.fullmatch(r"[A-Z]{3}", currency), f"币种代码无效：{currency!r}")
    minor_unit = int(data.get("minorUnit", 2))
    demand(0 <= minor_unit <= 4, "minorUnit 必须在 0 到 4 之间")
    cover = data.get("cover", data.get("coverTotal"))
    anomaly = bool(data.get("sourceMathAnomaly", False))
    rows = [_normalize_row(r, i) for i, r in enumerate(data["rows"], 1)]
    return {
        "sha256": data.get("sha256"),
        "currency": currency,
        "unit": unit,
        "minorUnit": minor_unit,
        "cover": None if cover is None else str(cover),
        "sourceMathAnomaly": anomaly,
        "parts": [str(x) for x in data.get("parts", [])],
        "rows": rows,
    }


def _to_minor(val: D, scale: D, minor_factor: D) -> D:
    return (val * scale * minor_factor).quantize(D("1"), rounding=ROUND_HALF_UP)


def amount_detail(data: dict[str, Any]) -> dict[str, Any]:
    """执行严格纯算术校验：仅累加 mathRole=='add' 行，校验 included 主机归属与量价守恒。"""
    cap = _normalize_capture(data)
    scale = D(10000) if cap["unit"] == "万元" else D(1)
    minor_factor = D(10) ** cap["minorUnit"]
    rows = cap["rows"]
    total = D(0)
    line_anomalies: list[str] = []

    for i, r in enumerate(rows, 1):
        role = r["mathRole"]
        q = number(r["quantity"])
        u = number(r["unitPrice"])
        a = number(r["amount"])

        if role == "included":
            host = r["hostOrder"]
            demand(
                host is not None and 1 <= host <= len(rows) and host != i,
                f"第{i}行 mathRole=included 必须指明有效的 hostOrder",
            )
            demand(
                rows[host - 1]["mathRole"] == "add",
                f"第{i}行 hostOrder={host} 指向的行并非 add 主计价行",
            )
            if a is not None and q is not None and u is not None:
                if _to_minor(q * u, scale, minor_factor) != _to_minor(a, scale, minor_factor):
                    msg = f"第{i}行(included)量价不符"
                    if cap["sourceMathAnomaly"]:
                        line_anomalies.append(msg)
                    else:
                        raise ValueError(msg)
            continue

        if role == "subtotal":
            continue

        if role == "unpriced":
            demand(a is None or a == 0, f"第{i}行 mathRole=unpriced 金额必须为空或 0")
            continue

        # role == "add"
        demand(a is not None, f"第{i}行(add)缺少合价")
        if q is not None and u is not None:
            if _to_minor(q * u, scale, minor_factor) != _to_minor(a, scale, minor_factor):
                msg = f"第{i}行量价不符"
                if cap["sourceMathAnomaly"]:
                    line_anomalies.append(msg)
                else:
                    raise ValueError(msg)
        total += a

    cover_num = number(cap["cover"])
    cover_diff: D | None = None
    if cover_num is not None and cover_num != total:
        cover_diff = (cover_num - total) * scale
        if not cap["sourceMathAnomaly"]:
            raise ValueError(f"原件标明总额（{cover_num}）与计算合计（{total}）不符")

    return {
        "totalYuan": total * scale,
        "totalMinor": str(int(_to_minor(total, scale, minor_factor))),
        "coverDiffYuan": None if cover_diff is None else str(cover_diff),
        "lineAnomalies": line_anomalies,
    }


def amount(data: dict[str, Any]) -> D:
    return amount_detail(data)["totalYuan"]


def first(folder: str | Path, source: str | Path, capture: str | Path) -> str:
    root = Path(folder)
    data = read(capture)
    cap = _normalize_capture(data)
    demand(cap["sha256"] == sha(source), "原件摘要不一致")
    info = amount_detail(data)
    root.mkdir(parents=True, exist_ok=False)
    digest = seal(
        root / FIRST,
        dict(
            created=stamp(),
            file=Path(source).name,
            raw=cap,
            totalYuan=str(info["totalYuan"]),
            totalMinor=info["totalMinor"],
            coverDiffYuan=info["coverDiffYuan"],
            lineAnomalies=info["lineAnomalies"],
        ),
    )
    seal(root / "首次指纹.json", dict(first=digest, created=stamp()))
    return digest


def checked_first(root: Path) -> dict[str, Any]:
    demand(sha(root / FIRST) == read(root / "首次指纹.json")["first"], "首次底稿已变动，整份重做")
    return _normalize_capture(read(root / FIRST)["raw"])


def diff(a_raw: dict[str, Any], b_raw: dict[str, Any]) -> list[dict[str, Any]]:
    a = _normalize_capture(a_raw)
    b = _normalize_capture(b_raw)
    errors: list[dict[str, Any]] = []
    header_specs = [
        ("sha256", lambda v: v),
        ("currency", lambda v: v),
        ("unit", lambda v: v),
        ("minorUnit", int),
        ("cover", number),
        ("sourceMathAnomaly", bool),
        ("parts", lambda v: [number(x) for x in v]),
    ]
    for key, fn in header_specs:
        if fn(a[key]) != fn(b[key]):
            errors.append(dict(field=key, first=a[key], second=b[key]))
    if len(a["rows"]) != len(b["rows"]):
        errors.append(dict(field="行数", first=len(a["rows"]), second=len(b["rows"])))
    row_specs = [
        ("location", "原件位置", norm),
        ("code", "采购编号", norm),
        ("model", "型号", norm),
        ("quantity", "数量", number),
        ("unitPrice", "单价", number),
        ("amount", "合价", number),
        ("mathRole", "算术角色", lambda v: v),
        ("hostOrder", "所属主机行序", lambda v: v),
    ]
    for i, (rx, ry) in enumerate(zip(a["rows"], b["rows"]), 1):
        for key, label, fn in row_specs:
            if fn(rx[key]) != fn(ry[key]):
                errors.append(dict(order=i, field=label, first=rx[key], second=ry[key]))
    return errors


def finish(folder: str | Path, source: str | Path, capture: str | Path) -> dict[str, Any]:
    root = Path(folder)
    demand((root / "首次指纹.json").exists(), "必须先形成首次识别底稿")
    demand(not (root / RESULT).exists() and not (root / SECOND).exists(), "本次已封存，需要重做请新建批次")
    a = checked_first(root)
    path = Path(capture)
    stat = path.stat()
    boundary = (root / "首次指纹.json").stat().st_mtime_ns
    demand(
        not path.samefile(root / FIRST)
        and stat.st_mtime_ns > boundary
        and getattr(stat, "st_birthtime_ns", stat.st_mtime_ns) > boundary,
        "复读必须在首次底稿封存后另行开始",
    )
    b = _normalize_capture(read(path))
    h = seal(root / SECOND, dict(created=stamp(), file=Path(source).name, raw=b))
    result: dict[str, Any] = dict(
        created=stamp(), first=sha(root / FIRST), second=h, source=sha(source), passed=False
    )
    try:
        result["differences"] = diff(a, b)
        demand(a["sha256"] == result["source"], "原件发生变化")
        info_a = amount_detail(a)
        info_b = amount_detail(b)
        result["firstYuan"] = str(info_a["totalYuan"])
        result["secondYuan"] = str(info_b["totalYuan"])
        result["coverDiffYuan"] = info_a["coverDiffYuan"]
        result["lineAnomalies"] = info_a["lineAnomalies"]
        demand(not result["differences"], "两次识别不一致")
        result["passed"] = True
        result["rows"] = len(a["rows"])
    except (ValueError, KeyError, TypeError, ArithmeticError, IndexError) as ex:
        result["error"] = str(ex) + "，整份重新识别"
    seal(root / RESULT, result)
    demand(result["passed"], result.get("error", "未核实"))
    return result


def accepted(folder: str | Path, source: str | Path) -> dict[str, Any]:
    root = Path(folder)
    a = checked_first(root)
    verdict = read(root / RESULT)
    demand(
        verdict["passed"] is True
        and verdict["first"] == sha(root / FIRST)
        and verdict["second"] == sha(root / SECOND),
        "未通过独立核对或底稿已变化",
    )
    b = _normalize_capture(read(root / SECOND)["raw"])
    demand(
        a["sha256"] == sha(source) == verdict["source"]
        and not diff(a, b)
        and amount(a) == amount(b),
        "原件或复核内容变化，整份重做",
    )
    return a


def _format_location(loc: Any) -> tuple[str, str]:
    """返回 (展示位置, 分段前缀)。Excel '表名!行号' 归并为 '表名!'，PDF 页码归为 '报价第N页'。"""
    s = str(loc).strip()
    if "!" in s:
        sheet = s.split("!", 1)[0]
        return s, f"{sheet}!"
    if re.fullmatch(r"\d+", s):
        text = f"报价第{s}页"
        return text, text
    m = re.match(r"^(.*第\d+页)", s)
    return s, (m.group(1) if m else s)


def _format_decimal_plain(val: D) -> str:
    s = format(val.normalize(), "f")
    if "." in s:
        s = s.rstrip("0").rstrip(".")
    return s or "0"


def _cap_to_original_register(cap: dict[str, Any], document_id: str) -> dict[str, Any]:
    scale = D(10000) if cap["unit"] == "万元" else D(1)
    minor_factor = D(10) ** cap["minorUnit"]

    rows_out: list[dict[str, Any]] = []
    segments: list[dict[str, Any]] = []
    add_minor_sum = 0

    for order, r in enumerate(cap["rows"], 1):
        location, prefix = _format_location(r["location"])
        if not segments or segments[-1]["prefix"] != prefix:
            segments.append({"prefix": prefix, "count": 0, "zeroCount": 0})
        cur_seg = segments[-1]
        cur_seg["count"] += 1

        q_num = number(r["quantity"])
        u_num = number(r["unitPrice"])
        a_num = number(r["amount"])

        unit_price_str = None if u_num is None else _format_decimal_plain(u_num * scale)
        amount_minor_int = None if a_num is None else int(_to_minor(a_num, scale, minor_factor))
        amount_minor_str = None if amount_minor_int is None else str(amount_minor_int)
        # 严格对齐服务端 quote-integrity.ts：仅 amountMinor === "0" 计入 zeroCount，空金额（None）不计入
        if amount_minor_str == "0":
            cur_seg["zeroCount"] += 1
        if r["mathRole"] == "add" and amount_minor_int is not None:
            add_minor_sum += amount_minor_int

        rows_out.append(
            {
                "order": order,
                "code": r["code"],
                "documentId": document_id,
                "location": location,
                "quantity": None if q_num is None else _format_decimal_plain(q_num),
                "unitPrice": unit_price_str,
                "amountMinor": amount_minor_str,
                "mathRole": r["mathRole"],
            }
        )

    cover_num = number(cap["cover"])
    cover_minor_int = None if cover_num is None else int(_to_minor(cover_num, scale, minor_factor))
    cover_minor = None if cover_minor_int is None else str(cover_minor_int)
    if cover_minor_int is not None and add_minor_sum != cover_minor_int and not cap["sourceMathAnomaly"]:
        raise ValueError(
            f"逐行舍入后的最小币值合计（{add_minor_sum}）与原件标明总额（{cover_minor_int}）相差 {cover_minor_int - add_minor_sum}，请核实原件精度"
        )

    return {
        "documentId": document_id,
        "sha256": cap["sha256"],
        "currency": cap["currency"],
        "minorUnit": cap["minorUnit"],
        "coverTotalMinor": cover_minor,
        "totalMinor": str(add_minor_sum),
        "segments": segments,
        "rows": rows_out,
    }


def build_original_register(folder: str | Path, source: str | Path, document_id: str) -> dict[str, Any]:
    """从已封存通过的双读底稿直接导出符合服务端 OriginalRegisterSchema 的原表 JSON。"""
    cap = accepted(folder, source)
    return _cap_to_original_register(cap, document_id)


def build_original_register_direct(
    data: dict[str, Any], source: str | Path, document_id: str
) -> dict[str, Any]:
    """一步原表算术核验与 OriginalRegister 导出（单文件默认主轨；若省略 sha256 自动计算）。"""
    demand(isinstance(data, dict), "原件抄录数据必须是 JSON 对象")
    actual_sha = sha(source)
    patched = dict(data)
    if not patched.get("sha256"):
        patched["sha256"] = actual_sha
    else:
        demand(patched["sha256"] == actual_sha, "原件摘要不一致")
    cap = _normalize_capture(patched)
    amount_detail(cap)
    return _cap_to_original_register(cap, document_id)


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(description="离线原件一步算术核验（direct）或双件交叉封存（first/second）与 MCP 原表导出")
    p.add_argument("mode", choices=["direct", "first", "second", "verify", "to-original"])
    p.add_argument("arg1", type=Path, help="direct 模式为原件路径；其余模式为封存目录路径")
    p.add_argument("arg2", type=Path, help="direct 模式为 capture.json 路径；其余模式为原件路径")
    p.add_argument("capture", type=Path, nargs="?", help="first/second 模式必填：转录 JSON 路径")
    p.add_argument("--document-id", default=None, help="direct / to-original 模式必填：妙搭原件 UUID")
    p.add_argument("--out", type=Path, default=None, help="direct / to-original 模式可选：输出 JSON 文件路径")
    args = p.parse_args(argv)

    if args.mode == "direct":
        if not args.document_id:
            p.error("direct 模式必须传 --document-id")
        if args.capture is not None:
            p.error("direct 模式参数格式为：direct <source> <capture.json> --document-id <uuid>")
        reg = build_original_register_direct(read(args.arg2), args.arg1, args.document_id)
        text = json.dumps(reg, ensure_ascii=False, indent=2)
        if args.out:
            args.out.parent.mkdir(parents=True, exist_ok=True)
            args.out.write_text(text, encoding="utf-8")
        else:
            print(text)
        return 0
    if args.mode == "verify":
        info = amount_detail(accepted(args.arg1, args.arg2))
        print(json.dumps({"passed": True, "totalYuan": str(info["totalYuan"]), "totalMinor": info["totalMinor"], "coverDiffYuan": info["coverDiffYuan"]}, ensure_ascii=False))
        return 0
    if args.mode == "to-original":
        if not args.document_id:
            p.error("to-original 模式必须传 --document-id")
        reg = build_original_register(args.arg1, args.arg2, args.document_id)
        text = json.dumps(reg, ensure_ascii=False, indent=2)
        if args.out:
            args.out.parent.mkdir(parents=True, exist_ok=True)
            args.out.write_text(text, encoding="utf-8")
        else:
            print(text)
        return 0
    if not args.capture:
        p.error("缺原始转录文件")
    res = (first if args.mode == "first" else finish)(args.arg1, args.arg2, args.capture)
    print(json.dumps(res, ensure_ascii=False) if isinstance(res, dict) else res)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
