import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from lib.review.quote_allocation import distribute, verify_distribution


class QuoteAllocation(unittest.TestCase):
    def test_equal(self):
        row = dict(quantity="6", unitPrice="10.20", amountMinor="6120")
        self.assertEqual(
            distribute(row, ["A", "B", "C"], 2, basis="三个相同工位", equivalent=True),
            [("A", 2, 2040), ("B", 2, 2040), ("C", 2, 2040)],
        )
        self.assertIsNone(distribute(row, ["A", "B", "C"], 2, basis="无法判断是否共用"))
        self.assertIsNone(
            distribute(row, ["A", "B", "C"], 2, basis="清单另有明确配置", equivalent=True, quantities={"A": 1, "B": 1, "C": 1})
        )
        self.assertEqual(
            distribute(row, ["A", "B", "C"], 2, basis="发函分台数", quantities={"A": 1, "B": 2, "C": 3}),
            [("A", 1, 1020), ("B", 2, 2040), ("C", 3, 3060)],
        )

    def test_no_fractional_or_invented_amount(self):
        for q, price, total in [("3", "1", "300"), ("2", "0.005", "1"), ("2", None, "2020")]:
            self.assertIsNone(
                distribute(dict(quantity=q, unitPrice=price, amountMinor=total), ["A", "B"], 2, basis="两个工位", equivalent=True)
            )

    def test_offset_cannot_mask_error(self):
        row = dict(
            quantity="2",
            unitPrice="55000",
            amountMinor="11000000",
            confirmedAllocation=dict(basis="同型号各一"),
            shares=[dict(lineNo=1, confirmedCode="A"), dict(lineNo=2, confirmedCode="B")],
        )
        lines = {i: dict(quantityNum="1", supplierLineTotalMinor="5500000") for i in (1, 2)}
        verify_distribution(row, lines, 2)
        lines[1]["supplierLineTotalMinor"] = "5499999"
        lines[2]["supplierLineTotalMinor"] = "5500001"
        with self.assertRaises(ValueError):
            verify_distribution(row, lines, 2)
