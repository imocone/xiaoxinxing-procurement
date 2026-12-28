import copy
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from lib.inquiry.generate_package import (
    build_equipment_list_xlsx,
    build_inquiry_docx,
    load_and_validate_config,
)


class TestInquiryPackage(unittest.TestCase):
    def test_fixture_config_validates_without_legacy_ledger(self):
        fixture = Path(__file__).resolve().parent / "fixtures" / "qingyuan_example.json"
        cfg, meta = load_and_validate_config(str(fixture))
        self.assertGreater(meta["main_count"], 0)
        self.assertEqual(cfg["project_short"], "清源矿业")
        import lib.inquiry.generate_package as gp

        self.assertFalse(hasattr(gp, "build_management_ledger_xlsx"))

    def test_standard_v1_assembly_group_config_builds_upgraded_inquiry_docx(self):
        example_path = (
            Path(__file__).resolve().parents[2]
            / "skills"
            / "equipment-list-standardization"
            / "references"
            / "package_example.json"
        )
        cfg, meta = load_and_validate_config(str(example_path))
        self.assertEqual(meta["group_count"], 1)
        self.assertEqual(meta["main_count"], 4)
        self.assertEqual(meta["sub_count"], 3)

        with tempfile.TemporaryDirectory() as td:
            out_xlsx = Path(td) / "std_list.xlsx"
            out_docx = Path(td) / "inquiry.docx"
            build_equipment_list_xlsx(cfg, meta, str(out_xlsx))
            build_inquiry_docx(
                cfg,
                meta,
                str(out_docx),
                recipient_full="青峰选矿成套有限公司",
                list_pages=9,
            )
            self.assertTrue(out_xlsx.is_file())
            self.assertTrue(out_docx.is_file())

            import docx
            import openpyxl

            wb = openpyxl.load_workbook(str(out_xlsx))
            self.assertIn("系统导入契约", wb.sheetnames)
            d = docx.Document(str(out_docx))
            all_text = "\n".join(p.text for p in d.paragraphs) + "\n" + "\n".join(
                c.text for t in d.tables for r in t.rows for c in r.cells
            )
            self.assertIn("青峰选矿成套有限公司：", all_text)
            self.assertIn("采购负责人", all_text)
            self.assertIn("收到本函后 3 日内", all_text)
            self.assertIn("附件共 9 页", all_text)
            self.assertIn("注明报价日期", all_text)
            self.assertIn("不计入免费随机备件", all_text)
            self.assertIn("须明确所报品牌", all_text)
            self.assertIn("按第 3.1 节编制", all_text)
            self.assertIn("按第 3.2 节编制", all_text)
            self.assertIn("3.1", all_text)
            self.assertIn("3.2", all_text)
            self.assertNotIn("报价有效期", all_text)
            self.assertNotIn("商务联系人", all_text)

    def test_operating_conditions_shifts_section_refs_dynamically(self):
        example_path = (
            Path(__file__).resolve().parents[2]
            / "skills"
            / "equipment-list-standardization"
            / "references"
            / "package_example.json"
        )
        cfg, meta = load_and_validate_config(str(example_path))
        cfg_with_cond = copy.deepcopy(cfg)
        cfg_with_cond["operating_conditions"] = "海拔 < 500 m，室内安装，三相 10 kV / 380 V，50 Hz。"

        with tempfile.TemporaryDirectory() as td:
            out_docx = Path(td) / "inquiry_cond.docx"
            build_inquiry_docx(cfg_with_cond, meta, str(out_docx), list_pages=4)
            import docx

            d = docx.Document(str(out_docx))
            all_text = "\n".join(p.text for p in d.paragraphs) + "\n" + "\n".join(
                c.text for t in d.tables for r in t.rows for c in r.cells
            )
            self.assertIn("本包工况与工艺要求", all_text)
            self.assertIn("按第 4.1 节编制", all_text)
            self.assertIn("按第 4.2 节编制", all_text)
            self.assertNotIn("按第 3.1 节编制", all_text)


if __name__ == "__main__":
    unittest.main()
