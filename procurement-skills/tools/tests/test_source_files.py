import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from lib.files.source_files import audit_supplier_drawer, index_files, sha


class TestSourceFiles(unittest.TestCase):
    def test_audit_supplier_drawer_detects_loose_legacy_archive_and_duplicates(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td) / "03_供应商回函原件"
            root.mkdir()
            (root / "散放文件.pdf").write_bytes(b"loose")
            (root / "_已拆分标准件").mkdir()
            vendor = root / "测试厂家"
            vendor.mkdir()
            (vendor / "未入原包.zip").write_bytes(b"zip")
            (vendor / "报价1.pdf").write_bytes(b"same-content")
            (vendor / "报价1_副本.pdf").write_bytes(b"same-content")
            raw_box = vendor / "00_来件原始整包"
            raw_box.mkdir()
            (raw_box / "原始包.zip").write_bytes(b"same-content")

            res = audit_supplier_drawer(root)
            kinds = {x["kind"] for x in res["issues"]}
            self.assertEqual(
                kinds,
                {"loose_top_level", "legacy_split_dir", "archive_outside_raw_box", "duplicate_file"},
            )
            self.assertEqual(res["vendors"], ["测试厂家"])

    def test_audit_clean_drawer_passes(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td) / "03_供应商回函原件"
            vendor = root / "干净厂家"
            (vendor / "00_来件原始整包").mkdir(parents=True)
            (vendor / "00_来件原始整包" / "整包.zip").write_bytes(b"raw")
            (vendor / "干净厂家_03_报价单.pdf").write_bytes(b"quote")
            (vendor / "干净厂家_04_技术协议.docx").write_bytes(b"tech")
            res = audit_supplier_drawer(root)
            self.assertEqual(res["issues"], [])

    def test_sha_and_index_dedup(self):
        with tempfile.TemporaryDirectory() as td:
            p1 = Path(td) / "a.xlsx"
            p2 = Path(td) / "b.xlsx"
            import openpyxl

            wb = openpyxl.Workbook()
            wb.active.append(["采购编号", "设备名称"])
            wb.active.append(["QY-01", "颚破"])
            wb.save(p1)
            p2.write_bytes(p1.read_bytes())
            idx = index_files([p1, p2])
            self.assertEqual(len(idx), 1)
            entry = idx[sha(p1)]
            self.assertEqual(entry["duplicates"], ["b.xlsx"])
            self.assertFalse(entry["empty"])
