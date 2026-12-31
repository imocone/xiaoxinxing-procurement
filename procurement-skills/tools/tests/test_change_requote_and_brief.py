import sys
import tempfile
import unittest
from pathlib import Path

import docx
import fitz
from docx.oxml.ns import qn

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from lib.inquiry.generate_change_requote_letter import build_change_requote_docx
from lib.inquiry.generate_sourcing_brief import build_sourcing_brief_docx
from lib.inquiry.inquiry_terms import (
    extract_list_code_page_map,
    resolve_codes_page_ref,
)


def _create_mock_list_pdf(path: Path, pages_codes: list[list[str]]) -> None:
    pdf = fitz.open()
    for idx, codes in enumerate(pages_codes, start=1):
        page = pdf.new_page(width=842, height=595)
        y = 60
        page.insert_text((40, 30), f"Standard Equipment List Page {idx}")
        for code in codes:
            page.insert_text((40, y), f"{code}   Equipment Item")
            y += 28
    pdf.save(str(path))
    pdf.close()


class TestChangeRequoteAndSourcingBrief(unittest.TestCase):
    def test_extract_list_code_page_map_exact_boundary(self):
        with tempfile.TemporaryDirectory() as td:
            pdf_path = Path(td) / "mock_list.pdf"
            _create_mock_list_pdf(
                pdf_path,
                [
                    ["QY-LHF-NMJ-207", "QY-LHF-FXJ-A2A"],
                    ["QY-WJF-NMJ-C1", "QY-WJF-PT-C4.01"],
                    ["QY-JKTS-JBC-J2", "QY-WKCL-NMJ-W3", "QY-WKCL-XNJ-606"],
                ],
            )
            total, mapping = extract_list_code_page_map(pdf_path)
            self.assertEqual(total, 3)
            self.assertEqual(mapping["QY-LHF-NMJ-207"], 1)
            self.assertEqual(mapping["QY-WJF-PT-C4.01"], 2)
            self.assertEqual(mapping["QY-WKCL-NMJ-W3"], 3)

            _, ref_single = resolve_codes_page_ref(["QY-WKCL-NMJ-W3"], mapping)
            self.assertEqual(ref_single, "→ 附件第 3 页")

            _, ref_range = resolve_codes_page_ref(["QY-LHF-FXJ-A2A", "QY-WJF-PT-C4.01"], mapping)
            self.assertEqual(ref_range, "→ 附件第 1～2 页")

            with self.assertRaises(ValueError):
                resolve_codes_page_ref(["QY-NOT-EXIST-999"], mapping)

    def test_small_vendor_change_requote_docx_and_strikethrough(self):
        code_map = {
            "QY-WKCL-NMJ-W3": 8,
            "QY-WJF-NMJ-C1": 6,
            "QY-LHF-NMJ-207": 2,
        }
        cfg = {
            "project_title": "清源多金属选矿厂",
            "sub_line": "1000 t/d 铅锌钨选厂  ·  星源矿业科技有限公司",
            "purchaser": "星源矿业科技有限公司",
            "contact": "张明 13800000001",
            "date_str": "2026 年 12 月 27 日",
            "location_short": "清源项目现场",
            "supplier_full_name": "华辰重工装备有限公司",
            "supplier_short_name": "华辰重工",
            "extra_callout_note": "原报价含现场安装费，本次请将主机、钢槽支腿、现场安装费分别列明",
            "rows": [
                {
                    "kind": "adj",
                    "orig_title": "尾矿浓缩机（原报 NXZS-18）",
                    "orig_price": "315.90 万",
                    "orig_detail": "（主机 73.9 + 钢槽 242）",
                    "change_headline": "深锥改为液压中心传动，口径加大",
                    "change_detail": "18 m 深锥（30 kW）→ Φ21×5 m NZY-21（7.5 kW），底流 38%",
                    "target_codes": ["QY-WKCL-NMJ-W3"],
                },
                {
                    "kind": "del",
                    "orig_title": "白钨精矿浓缩机（原报 NXZ-6）",
                    "orig_price": "23.30 万",
                    "orig_detail": "（主机 11.5 + 钢槽 11.8）",
                    "change_headline": "白钨精矿改用直接压滤，取消本设备",
                    "change_detail": "原报 Φ6 m 主机及配套钢槽支腿整项取消",
                    "old_code": "QY-JKTS-JBC-J4",
                },
                {
                    "kind": "add",
                    "orig_title": "铅锌硫混浮前浓缩机",
                    "orig_detail": "原清单无此项（未报）",
                    "change_headline": "新增 1 台 Φ9 m 浓缩机（NZY-9）",
                    "change_detail": "槽深 3.5 m，3.0 kW，给矿 48.2 t/h，浓度 24%→40%",
                    "target_codes": ["QY-LHF-NMJ-207"],
                },
            ],
        }
        with tempfile.TemporaryDirectory() as td:
            out_docx = Path(td) / "zhongfen_change.docx"
            norm = build_change_requote_docx(cfg, out_docx, list_pages=8, code_to_page=code_map)
            self.assertEqual([r["kind"] for r in norm], ["adj", "del", "add"])
            d = docx.Document(str(out_docx))
            all_text = "\n".join(p.text for p in d.paragraphs) + "\n" + "\n".join(
                c.text for t in d.tables for r in t.rows for c in r.cells
            )
            self.assertIn("收到本函后 3 日内", all_text)
            self.assertIn("采购负责人：张明 13800000001", all_text)
            self.assertIn("→ 附件第 8 页", all_text)
            self.assertIn("→ 附件第 2 页", all_text)
            self.assertIn("已取消，不报", all_text)
            self.assertNotIn("前轮原报 5 项合计", all_text)
            self.assertNotIn("商务联系人", all_text)
            self.assertNotIn("默认硬编码跨项目名", all_text)

            # 校验取消行原报列确实带有删除线
            tbl_diff = d.tables[0]
            del_cell = tbl_diff.rows[2].cells[1]
            self.assertTrue(
                any(r.font.strike for p in del_cell.paragraphs for r in p.runs),
                "Cancelled row should render with strikethrough",
            )

    def test_large_vendor_grouped_change_requote_docx_repeats_header(self):
        code_map = {f"QY-FX-EQ-{i:03d}": (i // 5) + 1 for i in range(1, 22)}
        rows = []
        for idx in range(1, 15):
            rows.append(
                {
                    "kind": "adj",
                    "orig_title": f"浮选机组与主设备 {idx}",
                    "orig_price": f"{idx * 12:.1f} 万",
                    "orig_detail": "（含主机及配套）",
                    "change_headline": f"槽数与配套配置调整 {idx}",
                    "change_detail": "按新版清单重新核定槽数、刮板与自控",
                    "target_codes": [f"QY-FX-EQ-{idx:03d}", f"QY-FX-EQ-{idx + 1:03d}"],
                }
            )
        rows.append(
            {
                "kind": "del",
                "orig_title": "旧版浓缩磁选机",
                "orig_price": "18.00 万",
                "change_headline": "新版清单取消该项",
                "old_code": "QY-CX-CXJ-X4",
            }
        )
        rows.append(
            {
                "kind": "add",
                "orig_title": "铅锌硫分离浮选机组（5 槽）",
                "orig_detail": "原清单无此项（未报）",
                "change_headline": "新增分离浮选机组及配套",
                "change_detail": "5 台 BF-2 及矿箱刮板按新清单增报",
                "target_codes": ["QY-FX-EQ-019", "QY-FX-EQ-020"],
            }
        )
        cfg = {
            "project_title": "清源多金属选矿厂",
            "supplier_full_name": "恒远矿山机械股份有限公司",
            "supplier_short_name": "恒远矿机",
            "rows": rows,
        }
        with tempfile.TemporaryDirectory() as td:
            out_docx = Path(td) / "xinhai_change.docx"
            build_change_requote_docx(cfg, out_docx, list_pages=8, code_to_page=code_map)
            d = docx.Document(str(out_docx))
            tbl_diff = d.tables[0]
            self.assertEqual(len(tbl_diff.rows), len(rows) + 1)
            self.assertIsNotNone(tbl_diff.rows[0]._tr.trPr.find(qn("w:tblHeader")))
            self.assertIsNotNone(tbl_diff.rows[1]._tr.trPr.find(qn("w:cantSplit")))

    def test_sourcing_brief_docx_builds_cleanly(self):
        cfg = {
            "title": "清源、云岭选厂项目 — 需增补厂家的单一供应商设备清单",
            "purchaser": "星源矿业科技有限公司",
            "date_str": "2026 年 12 月 27 日",
            "items": [
                {
                    "category": "高梯度强磁选机",
                    "spec_summary": "共 3 台：清源 1 台、云岭 2 台（2500 型，1.3 T / 1.5 T）",
                    "existing_supplier": "星河磁选装备",
                    "need_count": "再找 1～2 家",
                    "reference_peers": "山东华特磁电、沈阳隆基电磁",
                },
                {
                    "category": "快开隔膜压滤机",
                    "spec_summary": "共 10 台：清源 7 台、云岭 3 台",
                    "existing_supplier": "凯瑞环保装备",
                    "need_count": "再找 2 家",
                    "reference_peers": "示例过滤甲、示例过滤乙、示例过滤丙、示例过滤丁",
                },
            ],
        }
        with tempfile.TemporaryDirectory() as td:
            out_docx = Path(td) / "brief.docx"
            build_sourcing_brief_docx(cfg, out_docx)
            self.assertTrue(out_docx.is_file())
            d = docx.Document(str(out_docx))
            all_text = "\n".join(p.text for p in d.paragraphs) + "\n" + "\n".join(
                c.text for t in d.tables for r in t.rows for c in r.cells
            )
            self.assertIn("高梯度强磁选机", all_text)
            self.assertIn("山东华特磁电", all_text)
            self.assertNotIn("XRT", all_text)


if __name__ == "__main__":
    unittest.main()
