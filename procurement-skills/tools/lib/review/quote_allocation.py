#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""纯离线合报拆分计算：根据已核实的原件工位与数量计算拆分金额，不猜归属，不依赖系统接口。"""

from decimal import Decimal as D, ROUND_HALF_UP


def require(ok, why):
    if not ok:
        raise ValueError(why)


def distribute(row, codes, minor_unit, *, basis, quantities=None, equivalent=False):
    """返回 (code, 整数台数, 最小货币单位合价) 列表；返回 None 表示不能按此依据拆分，须保留合报。"""
    codes = list(codes)
    require(
        len(codes) >= 2
        and all(c and c.strip() for c in codes)
        and len(set(codes)) == len(codes)
        and basis.strip(),
        "分配需有不同的工位和原件依据",
    )
    if row["quantity"] is None or row["unitPrice"] is None or row["amountMinor"] is None:
        return None
    total = D(row["quantity"])
    if total <= 0 or total != int(total) or D(row["unitPrice"]) < 0:
        return None
    if quantities is not None:
        # 明确已知各工位数量（含共用归并后）优先于均分。
        if set(quantities) != set(codes) or any(quantities[c] is None for c in codes):
            return None
        counts = [D(quantities[c]) for c in codes]
        if any(q <= 0 or q != int(q) for q in counts) or sum(counts) != total:
            return None
    elif equivalent and total % len(codes) == 0:
        counts = [total / len(codes)] * len(codes)
    else:
        return None
    price = D(row["unitPrice"]).scaleb(minor_unit)
    amounts = [int((q * price).quantize(D(1), rounding=ROUND_HALF_UP)) for q in counts]
    if sum(amounts) != int(row["amountMinor"]):
        return None
    return list(zip(codes, map(int, counts), amounts))


def _positive_int_decimal(raw):
    if raw is None or isinstance(raw, bool):
        return None
    try:
        val = D(str(raw).strip())
    except Exception:
        return None
    if val <= 0 or val != int(val):
        return None
    return int(val)


def scope_quantities(codes, scope_by_code):
    """从发函快照（按 itemCode 索引）提取各工位正整数需求数量；任一工位缺数或非正整数则返回 None。"""
    if not codes or len(codes) < 2 or len(set(codes)) != len(codes):
        return None
    out = {}
    for c in codes:
        item = scope_by_code.get(c)
        if not item:
            return None
        q = _positive_int_decimal(item.get("snapshotQuantityNum", item.get("quantityNum")))
        if q is None:
            return None
        out[c] = q
    return out


def detect_splittable_group(row, group_codes, scope_by_code, minor_unit, covered_item_ids=None):
    """判定一条被写成不拆合报（groupCodes）的原行是否本可按单价与发函工位台数精确拆算。

    返回 [(code, int_qty, amount_minor), ...] 表示必须拆分；返回 None 表示不可精确拆分、允许保留合报。
    """
    if not group_codes or len(group_codes) < 2 or len(set(group_codes)) != len(group_codes):
        return None
    covered = set(covered_item_ids or ())
    for c in group_codes:
        item = scope_by_code.get(c)
        if not item:
            return None
        if item.get("projectItemId") in covered:
            return None
    quantities = scope_quantities(group_codes, scope_by_code)
    if not quantities:
        return None
    return distribute(row, group_codes, minor_unit, basis="按发函工位需求数量复算", quantities=quantities)


def allocate_by_scope(row, codes, scope_items, minor_unit, *, basis, by="我方按采购规则核算"):
    """按发函冻结清单各工位需求数量，一键算出同单价合报行的精确拆分方案。"""
    scope_by_code = {
        (x.get("snapshotItemCode") or x.get("itemCode")): x
        for x in (scope_items or [])
        if (x.get("snapshotItemCode") or x.get("itemCode"))
    }
    quantities = scope_quantities(codes, scope_by_code)
    if not quantities:
        return None
    parts = distribute(row, codes, minor_unit, basis=basis, quantities=quantities)
    if not parts:
        return None
    return {
        "confirmedAllocation": {"by": by, "basis": basis},
        "allocations": [
            {
                "code": c,
                "projectItemId": scope_by_code[c]["projectItemId"],
                "quantity": str(q),
                "amountMinor": str(amt),
            }
            for c, q, amt in parts
        ],
    }


def verify_distribution(row, lines_by_no, minor_unit):
    """核验合报拆行后的逐行数量与金额严格守恒，防止一增一减掩盖拆算差错。"""
    shares = list(row.get("shares") or [])
    require(len(shares) >= 2, "合报拆分至少须含 2 条子行")
    require(row.get("unitPrice") is not None and row.get("amountMinor") is not None, "合报原行缺单价或合价")
    price = D(str(row["unitPrice"])).scaleb(minor_unit)
    qty_sum = D(0)
    amt_sum = 0
    for s in shares:
        ln = lines_by_no[s["lineNo"]]
        q = D(str(ln["quantityNum"]))
        amt = int(ln["supplierLineTotalMinor"])
        expected_amt = int((q * price).quantize(D(1), rounding=ROUND_HALF_UP))
        require(amt == expected_amt, f"第 {s['lineNo']} 行拆分金额（{amt}）与单价×数量（{expected_amt}）不符")
        qty_sum += q
        amt_sum += amt
    require(qty_sum == D(str(row["quantity"])), "拆分后总数量与原行不守恒")
    require(amt_sum == int(row["amountMinor"]), "拆分后总金额与原行不守恒")
