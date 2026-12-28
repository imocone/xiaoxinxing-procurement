import sys
import tempfile
import unittest
from pathlib import Path

import fitz
import openpyxl
from openpyxl.worksheet.formula import ArrayFormula

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from lib.review.inspect_quote_doc import inspect_doc, inspect_excel, inspect_pdf


class InspectQuoteDocTests(unittest.TestCase):
    def test_inspect_excel_extracts_array_formula_sumifs_hidden_and_merged(self):
        with tempfile.TemporaryDirectory() as tmp:
            xlsx = Path(tmp) / "quote_trap.xlsx"
            wb = openpyxl.Workbook()
            ws = wb.active
            ws.title = "报价表"
            ws["A1"] = "序号"
            ws["B1"] = "设备名称"
            ws["C1"] = "金额"
            ws["A2"] = "B7"
            ws["B2"] = "浮选机主机"
            # 模拟真实南方矿机 ArrayFormula + SUMIFS 暗含子行累加陷阱
            ws["C2"] = ArrayFormula("C2", "=SUMIFS(C3:C4,A3:A4,\"B7.*\")")
            ws["A3"] = "B7.01"
            ws["B3"] = "配套电机"
            ws["C3"] = 200000
            ws["A4"] = "B7.02"
            ws["B4"] = "电控柜"
            ws["C4"] = 50000
            ws["A5"] = "小计"
            ws["C5"] = "=SUM(C2:C2)"
            ws["D5"] = "=汇总!B1"

            ws.merge_cells("A1:A1")
            ws.merge_cells("A6:C6")
            ws.row_dimensions[4].hidden = True
            ws.column_dimensions["E"].hidden = True

            ws2 = wb.create_sheet("汇总")
            ws2["B1"] = 250000
            ws2.sheet_state = "hidden"
            wb.save(xlsx)

            report = inspect_excel(xlsx)
            self.assertEqual(report["kind"], "excel")
            self.assertEqual(report["sheet_count"], 2)

            s1 = report["sheets"][0]
            self.assertEqual(s1["name"], "报价表")
            self.assertEqual(s1["hidden_rows"], [4])
            self.assertEqual(s1["hidden_cols"], ["E"])
            self.assertIn("A6:C6", s1["merged_ranges"])
            self.assertEqual(s1["array_formula_count"], 1)
            self.assertIn(2, s1["aggregate_rows"])
            self.assertIn(5, s1["aggregate_rows"])

            c2 = next(f for f in s1["formulas"] if f["coord"] == "C2")
            self.assertTrue(c2["is_array_formula"])
            self.assertTrue(c2["aggregates_rows"])
            self.assertIn("SUMIFS", c2["formula"])

            self.assertEqual(len(s1["cross_sheet_refs"]), 1)
            self.assertEqual(s1["cross_sheet_refs"][0]["coord"], "D5")
            self.assertEqual(report["sheets"][1]["sheet_state"], "hidden")
            self.assertTrue(any("数组公式" in w for w in report["warnings"]))
            self.assertTrue(any("隐藏状态" in w for w in report["warnings"]))

    def test_inspect_pdf_detects_scan_page_and_renders_png(self):
        with tempfile.TemporaryDirectory() as tmp:
            pdf_path = Path(tmp) / "mixed.pdf"
            out_dir = Path(tmp) / "pngs"
            doc = fitz.open()
            p1 = doc.new_page()
            p1.insert_text((50, 50), "这是一份清晰的文本型报价单，包含设备名称、规格型号、数量、单价、合价、税率与交货期等完整商务与技术条款内容。" * 2)
            # 第 2 页刻意留极少字符（模拟扫描图片页）
            p2 = doc.new_page()
            p2.insert_text((50, 50), "P.2")
            doc.save(pdf_path)
            doc.close()

            report = inspect_doc(pdf_path, render_pages=[2], out_dir=out_dir)
            self.assertEqual(report["kind"], "pdf")
            self.assertEqual(report["page_count"], 2)
            self.assertEqual(report["needs_vision_pages"], [2])
            self.assertFalse(report["pages"][0]["needs_vision"])
            self.assertTrue(report["pages"][1]["needs_vision"])
            self.assertEqual(len(report["rendered_files"]), 1)
            self.assertTrue(Path(report["rendered_files"][0]["path"]).is_file())


if __name__ == "__main__":
    unittest.main()
