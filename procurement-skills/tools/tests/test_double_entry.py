import copy
import json
import sys
import tempfile
import time
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from lib.files.source_files import sha
from lib.review.double_entry import (
    FIRST,
    RESULT,
    SECOND,
    accepted,
    amount,
    amount_detail,
    build_original_register,
    build_original_register_direct,
    finish,
    first,
    read,
)


class DoubleEntryTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.d = Path(tmp.name)
        self.f = self.d / "厂家报价单.pdf"
        self.f.write_bytes(b"fixture-pdf-bytes")
        self.data = dict(
            sha256=sha(self.f),
            currency="CNY",
            unit="万元",
            minorUnit=2,
            cover="100",
            rows=[
                {
                    "location": 2,
                    "code": "QY-B7",
                    "model": "KYF-16",
                    "quantity": "1",
                    "unitPrice": "100",
                    "amount": "100",
                    "mathRole": "add",
                },
                {
                    "location": 2,
                    "code": "QY-B7.01",
                    "model": "Y2-37kW",
                    "quantity": "1",
                    "unitPrice": "20",
                    "amount": "20",
                    "mathRole": "included",
                    "hostOrder": 1,
                },
                {
                    "location": 2,
                    "code": None,
                    "model": "工段小计",
                    "quantity": None,
                    "unitPrice": None,
                    "amount": "100",
                    "mathRole": "subtotal",
                },
                {
                    "location": 3,
                    "code": "QY-C1",
                    "model": "备注说明行",
                    "quantity": None,
                    "unitPrice": None,
                    "amount": "0",
                    "mathRole": "unpriced",
                },
            ],
        )
        self.folder = self.d / "本次双读"
        self.before = self.write(self.data, "first.json")
        first(self.folder, self.f, self.before)
        time.sleep(0.01)

    def write(self, data, name="next.json"):
        p = self.d / name
        p.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
        return p

    def test_math_roles_prevent_double_counting_and_export_original_register(self):
        # 主机 100 万 + included 电机 20 万 + subtotal 100 万 + unpriced 0 -> 合计恒为 100 万元（100000000 分）
        self.assertEqual(str(amount(self.data)), "1000000")
        res = finish(self.folder, self.f, self.write(self.data, "second.json"))
        self.assertTrue(res["passed"])
        self.assertEqual(res["firstYuan"], "1000000")

        reg = build_original_register(self.folder, self.f, "11111111-1111-4111-8111-111111111111")
        self.assertEqual(reg["totalMinor"], "100000000")
        self.assertEqual(reg["coverTotalMinor"], "100000000")
        self.assertEqual([r["mathRole"] for r in reg["rows"]], ["add", "included", "subtotal", "unpriced"])
        self.assertEqual(reg["rows"][0]["location"], "报价第2页")
        self.assertEqual(reg["rows"][0]["unitPrice"], "1000000")
        self.assertEqual(reg["rows"][1]["amountMinor"], "20000000")
        self.assertEqual(
            reg["segments"],
            [
                {"prefix": "报价第2页", "count": 3, "zeroCount": 0},
                {"prefix": "报价第3页", "count": 1, "zeroCount": 1},
            ],
        )

    def test_included_requires_valid_add_host_order(self):
        bad = copy.deepcopy(self.data)
        bad["rows"][1]["hostOrder"] = 3  # 第 3 行是 subtotal，非 add 主行
        with self.assertRaisesRegex(ValueError, "并非 add 主计价行"):
            amount(bad)

        bad2 = copy.deepcopy(self.data)
        bad2["rows"][1]["hostOrder"] = None
        with self.assertRaisesRegex(ValueError, "有效的 hostOrder"):
            amount(bad2)

    def test_source_math_anomaly_escape_hatch_preserves_cover_diff(self):
        bad = copy.deepcopy(self.data)
        bad["cover"] = "105"
        with self.assertRaisesRegex(ValueError, "原件标明总额"):
            amount(bad)

        bad["sourceMathAnomaly"] = True
        detail = amount_detail(bad)
        self.assertEqual(str(detail["totalYuan"]), "1000000")
        self.assertEqual(detail["coverDiffYuan"], "50000")

    def test_no_early_copy_and_no_edit_after_difference(self):
        with self.assertRaises(ValueError):
            finish(self.folder, self.f, self.before)
        self.assertFalse((self.folder / RESULT).exists())

        d = copy.deepcopy(self.data)
        d["rows"][1]["mathRole"] = "subtotal"
        with self.assertRaises(ValueError):
            finish(self.folder, self.f, self.write(d, "mismatch.json"))
        self.assertEqual(read(self.folder / RESULT)["differences"][0]["field"], "算术角色")
        with self.assertRaises(ValueError):
            accepted(self.folder, self.f)

    def test_tamper_detection_and_excel_sheet_segment_merging(self):
        finish(self.folder, self.f, self.write(self.data, "second.json"))
        for name in (FIRST, SECOND):
            p = self.folder / name
            p.chmod(0o644)
            p.write_text(p.read_text(encoding="utf-8") + " ", encoding="utf-8")
            with self.assertRaises(ValueError):
                accepted(self.folder, self.f)

        xlsx = self.d / "报价.xlsx"
        xlsx.write_bytes(b"excel-fixture")
        excel_data = dict(
            sha256=sha(xlsx),
            unit="元",
            cover="300",
            rows=[
                ["报价表!2", "C1", "M1", "1", "100", "100"],
                ["报价表!3", "C2", "M2", "2", "100", "200"],
            ],
        )
        ex_folder = self.d / "excel_seal"
        first(ex_folder, xlsx, self.write(excel_data, "ex1.json"))
        time.sleep(0.01)
        self.assertTrue(finish(ex_folder, xlsx, self.write(excel_data, "ex2.json"))["passed"])
        ex_reg = build_original_register(ex_folder, xlsx, "22222222-2222-4222-8222-222222222222")
        self.assertEqual(ex_reg["segments"], [{"prefix": "报价表!", "count": 2, "zeroCount": 0}])
        self.assertEqual(ex_reg["totalMinor"], "30000")

    def test_null_amount_excluded_from_zero_count_and_non_contiguous_segments_preserved(self):
        pdf = self.d / "含空金额与交错页.pdf"
        pdf.write_bytes(b"interleaved-fixture")
        cap = dict(
            sha256=sha(pdf),
            unit="元",
            cover="150",
            rows=[
                {"location": 1, "code": "EQ-1", "model": "主设备", "quantity": "1", "unitPrice": "100", "amount": "100", "mathRole": "add"},
                {"location": 1, "code": "EQ-1.1", "model": "随主机电机(已含)", "quantity": "1", "unitPrice": None, "amount": None, "mathRole": "included", "hostOrder": 1},
                {"location": 2, "code": "EQ-2", "model": "零价备件", "quantity": "1", "unitPrice": "0", "amount": "0", "mathRole": "unpriced"},
                {"location": 1, "code": "EQ-3", "model": "附表返第1页", "quantity": "1", "unitPrice": "50", "amount": "50", "mathRole": "add"},
            ],
        )
        folder = self.d / "interleaved_seal"
        first(folder, pdf, self.write(cap, "i1.json"))
        time.sleep(0.01)
        self.assertTrue(finish(folder, pdf, self.write(cap, "i2.json"))["passed"])
        reg = build_original_register(folder, pdf, "33333333-3333-4333-8333-333333333333")
        self.assertEqual(
            reg["segments"],
            [
                {"prefix": "报价第1页", "count": 2, "zeroCount": 0},
                {"prefix": "报价第2页", "count": 1, "zeroCount": 1},
                {"prefix": "报价第1页", "count": 1, "zeroCount": 0},
            ],
        )
        self.assertEqual(reg["totalMinor"], "15000")

    def test_row_rounding_sum_matches_total_minor(self):
        pdf = self.d / "万元小数舍入.pdf"
        pdf.write_bytes(b"rounding-fixture")
        # 0.0000004 万元 = 0.004 元 -> 逐行舍入均为 0 分，总和 0.0000008 万元 = 0.008 元 -> 直接合再舍入会成 1 分
        cap = dict(
            sha256=sha(pdf),
            unit="万元",
            minorUnit=2,
            cover=None,
            rows=[
                {"location": 1, "code": "EQ-A", "model": "A", "quantity": None, "unitPrice": None, "amount": "1.0000004", "mathRole": "add"},
                {"location": 1, "code": "EQ-B", "model": "B", "quantity": None, "unitPrice": None, "amount": "1.0000004", "mathRole": "add"},
            ],
        )
        folder = self.d / "round_seal"
        first(folder, pdf, self.write(cap, "r1.json"))
        time.sleep(0.01)
        self.assertTrue(finish(folder, pdf, self.write(cap, "r2.json"))["passed"])
        reg = build_original_register(folder, pdf, "44444444-4444-4444-8444-444444444444")
        row_sum = sum(int(r["amountMinor"]) for r in reg["rows"] if r["mathRole"] == "add" and r["amountMinor"] is not None)
        self.assertEqual(int(reg["totalMinor"]), row_sum)

    def test_direct_mode_auto_hashes_and_enforces_arithmetic(self):
        cap = copy.deepcopy(self.data)
        cap.pop("sha256", None)
        reg = build_original_register_direct(cap, self.f, "55555555-5555-4555-8555-555555555555")
        self.assertEqual(reg["sha256"], sha(self.f))
        self.assertEqual(reg["totalMinor"], "100000000")
        self.assertEqual(reg["coverTotalMinor"], "100000000")
        self.assertEqual([r["mathRole"] for r in reg["rows"]], ["add", "included", "subtotal", "unpriced"])

        bad = copy.deepcopy(cap)
        bad["cover"] = "999"
        with self.assertRaisesRegex(ValueError, "原件标明总额"):
            build_original_register_direct(bad, self.f, "55555555-5555-4555-8555-555555555555")


if __name__ == "__main__":
    unittest.main()
