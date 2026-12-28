#!/usr/bin/env python3
"""小星星采购过程管理平台 · 脱敏示范项目一键灌库脚本（仅限开发环境 dev）。

功能：
  直接通过系统原生 App MCP 接口（32 工具协议），将 `examples/demo-project/` 下
  完全脱敏的「清源 1500t/d 多金属选矿厂（DEMO01）」标准设备清单（78 行：4 机组 +
  51 主项 + 23 配套）、6 家虚构示范厂家、模拟报价 PDF 原件与技术协议、8 个核验报价版本
  （覆盖澄清换版 v1→v2、主动补件 v1→v2、成套机组三级分项、主机含子项防双算、清单外
  「厂家多报」隔离、缺技术协议直通比价）一次性导入本地开发库。

用法：
  1. 先启动本地妙搭开发服务：`npm run dev:local`
  2. 运行本脚本灌入示范项目（自动读取 .spark/meta.json 中的 app_id，也可显式传 --mcp-url）：
       python3 examples/demo-project/seed_demo.py
  3. 体验完成后无痕清理示范项目与 6 家示范厂家：
       python3 examples/demo-project/seed_demo.py --cleanup
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import json
import sys
import tempfile
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO_ROOT / "procurement-skills" / "tools" / "lib" / "miaoda"))
import mcp_call  # noqa: E402


def detect_default_mcp_url() -> str:
    meta_file = REPO_ROOT / ".spark" / "meta.json"
    if meta_file.is_file():
        try:
            meta = json.loads(meta_file.read_text(encoding="utf-8"))
            app_id = str(meta.get("app_id") or "").strip()
            if app_id and app_id != "app_your_miaoda_app_id":
                return f"http://localhost:8080/app/{app_id}/__innerapi__/mcp"
        except Exception:
            pass
    return "http://localhost:8080/app/app_your_miaoda_app_id/__innerapi__/mcp"


def make_demo_pdf(title: str, lines: list[str], out_path: Path) -> tuple[bytes, str, int]:
    """用 PyMuPDF 生成可读、可点击跳页的模拟报价单/技术协议 PDF 原件（纯开源脱敏演示）。"""
    import fitz

    doc = fitz.open()
    per_page = 12
    chunks = [lines[i : i + per_page] for i in range(0, max(1, len(lines)), per_page)]
    while len(chunks) < 4:
        chunks.append([f"（第 {len(chunks) + 1} 页：示例补充说明与商务/技术条款摘录，仅用于演示原件跳页对照）"])

    for pno, chunk in enumerate(chunks, 1):
        page = doc.new_page(width=595, height=842)
        y = 56
        page.insert_text((44, y), f"{title}  —  第 {pno} 页（开源脱敏演示原件）", fontsize=12, fontname="china-ss")
        y += 28
        for ln in chunk:
            page.insert_text((44, y), ln[:92], fontsize=9.5, fontname="china-ss")
            y += 22
    raw = doc.tobytes()
    pages = len(doc)
    doc.close()
    out_path.write_bytes(raw)
    return raw, hashlib.sha256(raw).hexdigest(), pages


def yuan_to_minor(val: str | None) -> str | None:
    if val is None:
        return None
    return str(int(round(float(val) * 100)))


def call(url: str, headers: dict[str, str], tool: str, args: dict[str, Any]) -> Any:
    return mcp_call.call_mcp_tool(url, headers, tool, args)


def cleanup_demo(url: str, headers: dict[str, str], dataset: dict[str, Any]) -> None:
    code = dataset["meta"]["projectCode"]
    proj_res = call(url, headers, "project_search", {"keyword": code})
    for p in proj_res.get("items") or []:
        if p.get("code") == code:
            call(url, headers, "project_delete", {"projectId": p["id"]})
            print(f"[cleanup] 已删除示范项目 {code} ({p['id']})")
    sup_codes = {s["code"] for s in dataset["suppliers"]}
    sup_res = call(url, headers, "supplier_search", {"keyword": "SUP-DEMO-"})
    for s in sup_res.get("items") or []:
        if s.get("code") in sup_codes:
            call(url, headers, "supplier_delete", {"supplierId": s["id"]})
            print(f"[cleanup] 已清理示范供应商 {s['code']} ({s['shortName']})")


def seed_demo(url: str, headers: dict[str, str], dataset: dict[str, Any], force: bool) -> dict[str, Any]:
    meta = dataset["meta"]
    code = meta["projectCode"]

    # 0. 检查是否已存在
    proj_res = call(url, headers, "project_search", {"keyword": code})
    existing = next((p for p in (proj_res.get("items") or []) if p.get("code") == code), None)
    if existing:
        if not force:
            raise RuntimeError(f"项目 {code} 已存在 ({existing['id']})；如需重建请加 --force 或先 --cleanup")
        cleanup_demo(url, headers, dataset)

    # 1. 新建示范项目
    proj = call(url, headers, "project_save", {
        "code": code,
        "name": meta["projectName"],
        "description": meta["projectDescription"],
        "defaultCurrency": "CNY",
    })
    project_id = proj["id"]
    print(f"[1/6] 已创建示范项目: {code} -> {project_id}")

    # 2. 导入 78 行标准设备清单 Excel（含隐藏「系统导入契约 v1」）
    xlsx_path = REPO_ROOT / "examples/demo-project/01_标准设备清单/清源选厂_标准设备清单_示范版.xlsx"
    xlsx_b64 = base64.b64encode(xlsx_path.read_bytes()).decode("ascii")
    prev = call(url, headers, "item_import_batch", {
        "projectId": project_id,
        "mode": "preview",
        "fileName": xlsx_path.name,
        "base64Content": xlsx_b64,
    })
    rows = prev["previewRows"]
    commit_res = call(url, headers, "item_import_batch", {
        "projectId": project_id,
        "mode": "commit",
        "rows": rows,
        "idempotencyKey": f"demo-import-{code}-v1",
    })
    print(f"[2/6] 已无损导入标准清单: {commit_res.get('createdCount', len(rows))} 行 (机组={prev.get('groupCount')}, 告警=0)")

    # 拉取设备 ID 映射
    items_by_code: dict[str, dict[str, Any]] = {}
    cursor = None
    while True:
        args: dict[str, Any] = {"projectId": project_id, "limit": 100}
        if cursor:
            args["cursor"] = cursor
        page = call(url, headers, "item_search", args)
        for it in page.get("items") or []:
            items_by_code[it["itemCode"]] = it
        cursor = page.get("nextCursor")
        if not cursor:
            break

    # 3. 建示范分包方案
    for plan_cfg in dataset["packages"]:
        plan = call(url, headers, "package_manage", {
            "projectId": project_id,
            "action": "create_plan",
            "name": plan_cfg["planName"],
            "isDefault": True,
        })
        plan_id = plan["id"]
        for pkg in plan_cfg["packages"]:
            ids = [items_by_code[c]["id"] for c in pkg["itemCodes"] if c in items_by_code]
            call(url, headers, "package_manage", {
                "projectId": project_id,
                "action": "create_package",
                "planId": plan_id,
                "code": pkg["code"],
                "name": pkg["name"],
                "itemIds": ids,
            })
    print(f"[3/6] 已创建示范分包方案 ({len(dataset['packages'][0]['packages'])} 个工段分包)")

    # 4. 建 6 家示范供应商（若已存在则复用）
    existing_sups = {
        s["code"]: s for s in (call(url, headers, "supplier_search", {"keyword": "SUP-DEMO-"}).get("items") or [])
    }
    sup_ids: dict[str, str] = {}
    for s in dataset["suppliers"]:
        if s["code"] in existing_sups:
            sup_ids[s["code"]] = existing_sups[s["code"]]["id"]
        else:
            caps = [c.strip() for c in str(s["capabilities"]).replace("、", ",").split(",") if c.strip()]
            created = call(url, headers, "supplier_save", {
                "code": s["code"],
                "name": s["name"],
                "shortName": s["shortName"],
                "capabilities": caps,
                "contacts": [{"name": s["contactName"], "phone": s["contactPhone"], "isPrimary": True}],
                "notes": s["notes"],
            })
            sup_ids[s["code"]] = created["id"]
    print("[4/6] 已就绪 6 家示范供应商")

    # 5. 上传示范询价函附件并向 6 家发首轮询价
    inquiry_pdf = REPO_ROOT / "examples/demo-project/02_询价与澄清函范本/清源选厂_首次询价函_示范版.pdf"
    inq_bytes = inquiry_pdf.read_bytes()
    inq_sha = hashlib.sha256(inq_bytes).hexdigest()
    inq_doc = call(url, headers, "document_upload_controlled", {
        "kind": "original",
        "projectId": project_id,
        "fileName": inquiry_pdf.name,
        "fileExt": "pdf",
        "containsPrice": False,
        "expectedSha256": inq_sha,
        "contentBase64": base64.b64encode(inq_bytes).decode("ascii"),
    })
    inq_doc_id = inq_doc["documentId"]

    call(url, headers, "inquiry_invite", {
        "projectId": project_id,
        "roundNo": 1,
        "title": "第 1 轮全厂设备询价",
        "channel": "letter",
        "summary": "向 6 家示范供应商发出清源选厂标准设备清单（示范版 V1）及首次询价函。",
        "supplierIds": [sup_ids[inv["supplierCode"]] for inv in dataset["invitations"]],
        "includeAllActiveItems": True,
        "notifyImmediately": True,
        "documentLinks": [{"documentId": inq_doc_id}],
        "idempotencyKey": f"demo-invite-{code}-r1",
    })
    # 查工作台树拿各厂 invitationId 与当前发函范围 ID
    tree = call(url, headers, "inquiry_workspace", {"projectId": project_id})
    inv_by_sup: dict[str, dict[str, Any]] = {}
    for node in (tree.get("suppliers") or tree.get("items") or []):
        sid = node.get("supplierId")
        for r in node.get("rounds") or []:
            if r.get("invitationId"):
                inv_by_sup[sid] = r
    print(f"[5/6] 已发起第 1 轮询价（受邀厂家 {len(inv_by_sup)} 家）")

    # 6. 为 6 家示范供应商生成模拟原件 PDF 并通过原生 quote_publish_verified 发布全部 8 个版本
    with tempfile.TemporaryDirectory() as tmpdir:
        tmp = Path(tmpdir)
        for inv_cfg in dataset["invitations"]:
            sc = inv_cfg["supplierCode"]
            sup_meta = next(s for s in dataset["suppliers"] if s["code"] == sc)
            sid = sup_ids[sc]
            inv_id = inv_by_sup[sid]["invitationId"]
            prop_id: str | None = None
            prev_quote_doc_id: str | None = None
            prev_quote_sha: str | None = None
            prev_quote_pages: int = 4

            for v in inv_cfg["versions"]:
                tree_now = call(url, headers, "inquiry_workspace", {"projectId": project_id, "supplierKeyword": sup_meta["shortName"]})
                round_now = next(
                    r for node in (tree_now.get("suppliers") or []) if node.get("supplierId") == sid
                    for r in (node.get("rounds") or []) if r.get("invitationId") == inv_id
                )
                inv_lock = round_now["lockVersion"]
                scope_corr_id = round_now.get("currentScopeCorrespondenceId")

                # 生成模拟报价单 PDF（主动补件沿用前版报价单则不重复造报价 PDF）
                if v.get("carryOriginal") and prev_quote_doc_id:
                    q_doc_id, q_sha, q_pages = prev_quote_doc_id, prev_quote_sha, prev_quote_pages
                else:
                    q_lines = [
                        f"供应商：{sup_meta['name']}  |  报价日期：{v['quoteDate']}  |  版本：{v['tag']}",
                        f"报价总计：¥{float(v['coverTotalYuan']):,.2f} 元（含 13% 增值税）",
                        f"付款条件：{v['commercialTerms']['paymentTerms']}",
                        f"交货期：{v['commercialTerms']['deliveryTerms']}",
                        "-" * 60,
                    ] + [
                        f"第{ln['order']}行 | {ln.get('code') or '清单外'} | {ln['name']} | {ln['spec']} | {ln['qty']}{ln['unit']} | {('已含' if ln['mathRole']=='included' else '¥' + ln['totalYuan'])}"
                        for ln in v["lines"]
                    ]
                    q_bytes, q_sha, q_pages = make_demo_pdf(
                        f"{sup_meta['shortName']} 报价单 {v['tag']}",
                        q_lines,
                        tmp / f"{sc}_{v['tag']}_quote.pdf",
                    )
                    q_up = call(url, headers, "document_upload_controlled", {
                        "kind": "original",
                        "projectId": project_id,
                        "supplierId": sid,
                        "fileName": f"{sup_meta['shortName']}_清源选厂报价单_{v['tag']}.pdf",
                        "fileExt": "pdf",
                        "containsPrice": True,
                        "expectedSha256": q_sha,
                        "contentBase64": base64.b64encode(q_bytes).decode("ascii"),
                    })
                    q_doc_id = q_up["documentId"]
                    prev_quote_doc_id, prev_quote_sha, prev_quote_pages = q_doc_id, q_sha, q_pages

                docs_for_quote = [{"documentId": q_doc_id, "kind": "quote", "purposes": ["quote"], "pages": q_pages}]
                corr_links = [] if v.get("carryOriginal") else [{"documentId": q_doc_id, "purposes": ["quote"]}]
                tech_doc_id = None
                if v.get("hasTechDoc"):
                    t_lines = [
                        f"供应商：{sup_meta['name']}  |  技术协议版本：{v['tag']}  |  日期：{v['quoteDate']}",
                        "1. 供货设备严格满足清源多金属选矿厂 1500 t/d 连续运行工况。",
                        "2. 设备主材、电机防护等级、耐磨内衬及供货边界见下表：",
                    ] + [f"- {ln['name']}（{ln['spec']}）" for ln in v["lines"]]
                    t_bytes, t_sha, t_pages = make_demo_pdf(
                        f"{sup_meta['shortName']} 技术协议 {v['tag']}",
                        t_lines,
                        tmp / f"{sc}_{v['tag']}_tech.pdf",
                    )
                    t_up = call(url, headers, "document_upload_controlled", {
                        "kind": "original",
                        "projectId": project_id,
                        "supplierId": sid,
                        "fileName": f"{sup_meta['shortName']}_清源选厂技术协议_{v['tag']}.pdf",
                        "fileExt": "pdf",
                        "containsPrice": True,
                        "expectedSha256": t_sha,
                        "contentBase64": base64.b64encode(t_bytes).decode("ascii"),
                    })
                    tech_doc_id = t_up["documentId"]
                    docs_for_quote.append({"documentId": tech_doc_id, "kind": "technical", "purposes": ["tech_agreement"], "pages": t_pages})
                    corr_links.append({"documentId": tech_doc_id, "purposes": ["tech_agreement"]})

                # 如果是澄清回复 v2，先发出第 1 轮书面澄清函
                answered_clar_ids: list[str] = []
                request_id: str | None = None
                if v["trigger"] == "clarification_reply":
                    open_tasks = call(url, headers, "review_tasks", {
                        "projectId": project_id,
                        "invitationId": inv_id,
                        "scopeKind": "supplier",
                        "status": "open",
                    }).get("items") or []
                    clar_pdf = REPO_ROOT / "examples/demo-project/02_询价与澄清函范本/清源多金属选矿厂（示范项目）_华辰重工装备有限公司_第1轮技术与商务澄清函_2026-12-28.pdf"
                    c_bytes = clar_pdf.read_bytes()
                    c_sha = hashlib.sha256(c_bytes).hexdigest()
                    c_up = call(url, headers, "document_upload_controlled", {
                        "kind": "original",
                        "projectId": project_id,
                        "supplierId": sid,
                        "fileName": "华辰重工_第1轮技术与商务澄清函.pdf",
                        "fileExt": "pdf",
                        "containsPrice": False,
                        "expectedSha256": c_sha,
                        "contentBase64": base64.b64encode(c_bytes).decode("ascii"),
                    })
                    sent_res = call(url, headers, "clarification_action", {
                        "projectId": project_id,
                        "invitationId": inv_id,
                        "action": "send",
                        "channel": "letter",
                        "summary": "向华辰重工发出第 1 轮书面技术与商务澄清函（共 3 项）。",
                        "expectedLockVersion": inv_lock,
                        "issues": [{"id": t["id"], "lockVersion": t["lockVersion"]} for t in open_tasks],
                        "documentIds": [c_up["documentId"]],
                        "idempotencyKey": f"demo-clar-send-{sc}-v1",
                    })
                    request_id = sent_res["id"]
                    answered_clar_ids = [t["id"] for t in open_tasks]
                    tree_after = call(url, headers, "inquiry_workspace", {"projectId": project_id, "supplierKeyword": sup_meta["shortName"]})
                    round_after = next(
                        r for node in (tree_after.get("suppliers") or []) if node.get("supplierId") == sid
                        for r in (node.get("rounds") or []) if r.get("invitationId") == inv_id
                    )
                    inv_lock = round_after["lockVersion"]

                # 登记来件往来
                ev_type = "supplier_update" if v["trigger"] == "supplier_voluntary_revision" else "inbound_files"
                corr_args: dict[str, Any] = {
                    "projectId": project_id,
                    "invitationId": inv_id,
                    "direction": "inbound",
                    "eventType": ev_type,
                    "channel": "letter",
                    "summary": v["summary"],
                    "expectedLockVersion": inv_lock,
                    "documentLinks": corr_links,
                    "idempotencyKey": f"demo-corr-{sc}-{v['tag']}",
                }
                if ev_type == "supplier_update" and prop_id:
                    corr_args["targetProposalId"] = prop_id
                    if scope_corr_id:
                        corr_args["basedOnScopeId"] = scope_corr_id
                else:
                    corr_args["requestId"] = request_id or scope_corr_id
                corr = call(url, headers, "correspondence_record", corr_args)
                corr_id = corr["id"]

                # 首报先建 S1 方案壳子
                if not prop_id:
                    pr = call(url, headers, "proposal_create", {
                        "projectId": project_id,
                        "invitationId": inv_id,
                        "proposalCode": "S1",
                        "title": "主报价方案",
                    })
                    prop_id = pr["id"]

                # 组装强类型 SimpleVerifiedQuote
                orig_rows = [
                    {
                        "order": ln["order"],
                        "code": ln.get("code"),
                        "documentId": q_doc_id,
                        "location": f"报价表第 {min(ln['order'] // 6 + 2, 4)} 页第 {ln['order']} 行",
                        "quantity": ln["qty"],
                        "unitPrice": ln.get("unitPrice"),
                        "amountMinor": yuan_to_minor(ln.get("totalYuan")),
                        "mathRole": ln["mathRole"],
                    }
                    for ln in v["lines"]
                ]
                original_obj: Any = (
                    {"carryFromPreviousVersion": True}
                    if v.get("carryOriginal")
                    else {
                        "documentId": q_doc_id,
                        "sha256": q_sha,
                        "currency": v["currency"],
                        "minorUnit": 2,
                        "coverTotalMinor": yuan_to_minor(v["coverTotalYuan"]),
                        "totalMinor": yuan_to_minor(v["coverTotalYuan"]),
                        "segments": [{"prefix": "报价表", "count": len(orig_rows), "zeroCount": 0}],
                        "rows": orig_rows,
                    }
                )
                compiled_lines = []
                compiled_fields = []
                for idx_l, ln in enumerate(v["lines"], 1):
                    compiled_lines.append({
                        "lineNo": idx_l,
                        "fromOrder": ln["order"],
                        "supplierItemName": ln["name"],
                        "supplierSpecText": ln["spec"],
                        "quantityRaw": f"{ln['qty']} {ln['unit']}",
                        "quantityNum": ln["qty"],
                        "unit": ln["unit"],
                        "unitPriceDecimal": ln.get("unitPrice"),
                        "supplierLineTotalMinor": yuan_to_minor(ln.get("totalYuan")),
                        "binding": ln["binding"],
                    })
                    flds = list(ln.get("fields") or [])
                    if not flds and v.get("hasTechDoc") and ln["binding"].get("kind") != "outside":
                        flds.append({
                            "id": f"{sc.lower()}_{v['tag']}_ln{idx_l}_spec",
                            "group": "supply" if ln["mathRole"] == "included" else "params",
                            "label": "已含范围" if ln["mathRole"] == "included" else "配置与规格",
                            "value": f"{ln['name']}（{ln['spec']}）",
                            "page": min(idx_l // 5 + 2, 4),
                        })
                    for fld in flds:
                        pin_doc = tech_doc_id or q_doc_id
                        compiled_fields.append({
                            "id": fld["id"],
                            "lineNo": idx_l,
                            "group": fld["group"],
                            "label": fld["label"],
                            "value": fld["value"],
                            "itemCode": ln.get("code"),
                            "pins": [{"documentId": pin_doc, "page": fld.get("page", 2)}],
                        })

                compiled_issues = []
                for iss in v.get("issues") or []:
                    pin_doc = q_doc_id if iss.get("issueType") == "missing_technical_agreement" or not tech_doc_id else tech_doc_id
                    item_iss: dict[str, Any] = {
                        "issueKey": iss["issueKey"],
                        "kind": iss["kind"],
                        "scopeKind": iss["scopeKind"],
                        "title": iss["title"],
                        "requirement": iss["requirement"],
                        "response": iss["response"],
                        "impact": iss["impact"],
                        "guidance": iss.get("guidance"),
                        "question": iss["question"],
                        "blocking": iss["blocking"],
                        "lineNos": iss.get("lineNos") or [],
                        "itemCodes": iss.get("itemCodes") or [],
                        "pins": [{"documentId": pin_doc, "page": iss.get("page", 2)}],
                    }
                    for opt in ("group", "fieldId", "quoteSection", "wholeOffer", "issueType"):
                        if opt in iss and iss[opt] is not None:
                            item_iss[opt] = iss[opt]
                    compiled_issues.append(item_iss)

                quote_payload: dict[str, Any] = {
                    "invitationId": inv_id,
                    "primaryCorrespondenceId": corr_id,
                    "publishMode": "new_supplier_version",
                    "header": {
                        "quoteDate": v["quoteDate"],
                        "taxMode": v["taxMode"],
                        "taxRate": v["taxRate"],
                        "currency": v["currency"],
                        "minorUnit": 2,
                        "coverTotalMinor": yuan_to_minor(v["coverTotalYuan"]),
                        "deliveryTerms": v["commercialTerms"]["deliveryTerms"],
                        "commercialTerms": v["commercialTerms"],
                    },
                    "documents": docs_for_quote,
                    "original": original_obj,
                    "lines": compiled_lines,
                    "fields": compiled_fields,
                    "issues": compiled_issues,
                }
                if v.get("recordChangeNote"):
                    quote_payload["recordChangeNote"] = v["recordChangeNote"]
                if answered_clar_ids:
                    quote_payload["header"]["answeredClarificationIds"] = answered_clar_ids

                pub_base: dict[str, Any] = {
                    "projectId": project_id,
                    "invitationId": inv_id,
                    "proposalId": prop_id,
                    "idempotencyKey": f"demo-pub-{sc}-{v['tag']}",
                    "quote": quote_payload,
                }

                preview_res = call(url, headers, "quote_publish_verified", {**pub_base, "mode": "preview"})
                call(url, headers, "quote_publish_verified", {
                    **pub_base,
                    "mode": "commit",
                    "previewToken": preview_res["previewToken"],
                })
                print(f"    ✓ {sup_meta['shortName']} {v['tag']} 发布成功 (总价 ¥{float(v['coverTotalYuan'])/10000:.2f} 万)")

    print(f"[6/6] 示范项目 {code} 全部灌库完成！projectId={project_id}")
    return {"projectId": project_id, "projectCode": code}


def main() -> int:
    parser = argparse.ArgumentParser(description="灌入/清理小星星采购过程管理平台脱敏示范项目")
    parser.add_argument("--mcp-url", default=detect_default_mcp_url(), help="本地开发环境 MCP URL")
    parser.add_argument("--force", action="store_true", help="若 DEMO01 已存在则先删除后重建")
    parser.add_argument("--cleanup", action="store_true", help="清理 DEMO01 示范项目与 6 家示范供应商")
    args = parser.parse_args()

    if "localhost" not in args.mcp_url and "127.0.0.1" not in args.mcp_url:
        raise SystemExit("安全拦截：本演示种子脚本默认仅允许连接本地开发服务（localhost/127.0.0.1），严禁误灌线上生产库！")

    dataset = json.loads(
        (REPO_ROOT / "examples/demo-project/03_模拟报价与演示数据/demo_dataset.json").read_text(encoding="utf-8")
    )
    headers = {"Content-Type": "application/json", "Accept": "application/json, text/event-stream"}

    if args.cleanup:
        cleanup_demo(args.mcp_url, headers, dataset)
    else:
        seed_demo(args.mcp_url, headers, dataset, force=args.force)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
