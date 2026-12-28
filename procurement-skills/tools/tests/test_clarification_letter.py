import sys
import tempfile
import unittest
from pathlib import Path

from docx import Document

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from lib.inquiry.generate_clarification_letter import (
    generate_clarification_letter,
    normalize_letter_items,
)


class ClarificationLetterTests(unittest.TestCase):
    def test_filters_out_internal_and_closed_tasks_and_strips_internal_guidance(self):
        raw_tasks = [
            {
                "id": "t1",
                "scopeKind": "supplier",
                "status": "open",
                "question": "请书面明确主电机防护等级是否为 IP55。",
                "context": {
                    "itemCodes": ["QY-A1"],
                    "title": "主电机未明确防护等级",
                    "requirement": "湿区电机防护等级不低于 IP55",
                    "response": "技术协议仅写 380V 110kW，未注明防护等级",
                    "impact": "内部高危风险评估：若为 IP23 易受潮烧毁",
                    "guidance": "内部建议：让厂家免费升级为 IP55，不要先暴露我方预算",
                },
            },
            {
                "id": "t2",
                "scopeKind": "supplier",
                "status": "resolved",
                "question": "已被人工取消的伪问题，不得入函。",
                "context": {"title": "已取消项"},
            },
            {
                "id": "t3",
                "scopeKind": "design_institute",
                "status": "open",
                "question": "请设计院核实厂房净空，绝对不能发给厂家。",
                "context": {"title": "设计院内部核实"},
            },
        ]

        items = normalize_letter_items(raw_tasks)
        self.assertEqual(len(items), 1)
        self.assertEqual(items[0]["title"], "QY-A1 · 主电机未明确防护等级")

        with tempfile.TemporaryDirectory() as tmp:
            res = generate_clarification_letter(
                {
                    "project": "清源多金属矿业",
                    "supplier": "测试矿机厂",
                    "roundNo": 1,
                    "date": "2026-12-26",
                    "items": raw_tasks,
                },
                Path(tmp),
                render_pdf=False,
            )
            self.assertEqual(res["item_count"], 1)
            docx_path = Path(res["docx_path"])
            self.assertTrue(docx_path.is_file())

            doc = Document(str(docx_path))
            full_text = "\n".join(p.text for p in doc.paragraphs)
            self.assertIn("请书面明确主电机防护等级是否为 IP55", full_text)
            self.assertNotIn("不要先暴露我方预算", full_text)
            self.assertNotIn("内部高危风险评估", full_text)
            self.assertNotIn("已被人工取消的伪问题", full_text)
            self.assertNotIn("请设计院核实厂房净空", full_text)


if __name__ == "__main__":
    unittest.main()
