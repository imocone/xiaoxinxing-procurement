import copy
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

import fitz
import openpyxl

TOOLS_ROOT = Path(__file__).resolve().parents[1]
PACKAGE_ROOT = TOOLS_ROOT.parent
SKILLS_ROOT = PACKAGE_ROOT / "skills"
REPO_ROOT = PACKAGE_ROOT.parent


def _has_node_miaoda_deps() -> bool:
    return (REPO_ROOT / "node_modules" / "jszip").is_dir()

sys.path.insert(0, str(TOOLS_ROOT))
from lib.inquiry.generate_tech_list import (
    CONTRACT_HEADERS,
    CONTRACT_SHEET_NAME,
    TECH_LIST_HEADERS,
    build_tech_list_xlsx,
    load_tech_list_config,
    validate_tech_list_config,
    verify_miaoda_import,
    verify_pdf_layout,
    verify_xlsx_zero_fallback_fonts,
)


class TechListGeneratorTests(unittest.TestCase):
    def setUp(self):
        self.example_path = (
            SKILLS_ROOT / "equipment-list-standardization" / "references" / "standard_list_example.json"
        )
        self.cfg, self.meta = load_tech_list_config(str(self.example_path))

    def test_v2_standard_example_builds_clean_xlsx_contract_and_passes_real_miaoda_parser(self):
        self.assertEqual(self.meta["group_count"], 1)
        self.assertEqual(self.meta["main_count"], 4)
        self.assertEqual(self.meta["sub_count"], 3)
        self.assertEqual(self.meta["shared_accessory_count"], 2)
        self.assertEqual(self.meta["assembly_group_count"], 1)
        self.assertEqual(self.meta["total_rows"], 8)

        with tempfile.TemporaryDirectory() as td:
            out_xlsx = Path(td) / "out.xlsx"
            build_tech_list_xlsx(self.cfg, str(out_xlsx))
            self.assertTrue(out_xlsx.is_file())
            verify_xlsx_zero_fallback_fonts(str(out_xlsx))

            wb = openpyxl.load_workbook(str(out_xlsx))
            ws = wb.active
            headers = [ws.cell(3, c).value for c in range(1, 10)]
            self.assertEqual(headers, TECH_LIST_HEADERS)
            # Row 4: 单机主项 (depth 0, 纯白底, indent 0)
            self.assertEqual(ws.cell(4, 1).value, "PRJ-PSSF-ESJ-101")
            self.assertEqual(ws.cell(4, 1).alignment.indent, 0)
            self.assertEqual(ws.cell(4, 1).fill.fgColor.rgb, "FFFFFFFF")

            # Row 5: 一级「机组」行（纯白底、10.5pt 粗体、G5:I5 合并自动生成组成清单）
            self.assertEqual(ws.cell(5, 1).value, "PRJ-FUXK-FXJ-407")
            self.assertEqual(ws.cell(5, 2).value, "机组")
            self.assertEqual(ws.cell(5, 1).font.size, 10.5)
            self.assertTrue(ws.cell(5, 1).font.bold)
            self.assertEqual(ws.cell(5, 1).fill.fgColor.rgb, "FFFFFFFF")
            self.assertIn("G5:I5", [str(rng) for rng in ws.merged_cells.ranges])
            g5_txt = ws.cell(5, 7).value
            self.assertIn("含主项：", g5_txt)
            self.assertIn("共用配套：", g5_txt)
            self.assertIn("\n本行不单独计价，请按下方明细逐项分列报价，明细项目如下：", g5_txt)

            # Row 6/7 (组内主项) 与 Row 8/9 (组内共用配套) 严格同 1 级缩进 (indent=2，数量前 A-E 五列统一左对齐缩进) + 统一浅灰底 (#F5F7FA) 并列！
            self.assertEqual(ws.cell(6, 1).value, "PRJ-FUXK-FXJ-407A")
            self.assertEqual(ws.cell(6, 2).value, "主项")
            for ci in (1, 2, 3, 4, 5):
                self.assertEqual(ws.cell(5, ci).alignment.horizontal, "left")
                self.assertEqual(ws.cell(5, ci).alignment.indent, 0)
                self.assertEqual(ws.cell(6, ci).alignment.horizontal, "left")
                self.assertEqual(ws.cell(6, ci).alignment.indent, 2)
                self.assertEqual(ws.cell(8, ci).alignment.horizontal, "left")
                self.assertEqual(ws.cell(8, ci).alignment.indent, 2)
            self.assertEqual(ws.cell(6, 1).fill.fgColor.rgb, "FFF5F7FA")

            sub_code_cell = ws.cell(8, 1)
            self.assertEqual(sub_code_cell.value, "PRJ-FUXK-PT-407.01")
            self.assertEqual(ws.cell(8, 2).value, "共用配套")
            self.assertEqual(sub_code_cell.fill.fgColor.rgb, "FFF5F7FA")
            self.assertEqual(ws.cell(9, 4).value, "刮板部件")
            self.assertEqual(ws.cell(9, 6).value, "1 项")

            # Row 10/11: 单机主项 (depth 0 纯白) -> 单机子项 (depth 1 浅灰 indent=2)
            self.assertEqual(ws.cell(10, 1).value, "PRJ-FUXK-FXJ-410")
            self.assertEqual(ws.cell(10, 1).alignment.indent, 0)
            self.assertEqual(ws.cell(10, 1).fill.fgColor.rgb, "FFFFFFFF")
            self.assertEqual(ws.cell(11, 1).value, "PRJ-FUXK-PT-410.01")
            self.assertEqual(ws.cell(11, 2).value, "子项")
            self.assertEqual(ws.cell(11, 1).alignment.indent, 2)
            self.assertEqual(ws.cell(11, 1).fill.fgColor.rgb, "FFF5F7FA")

            # 校验隐藏契约 Sheet 存在且为 veryHidden，含一级 group 行与全部明细
            self.assertIn(CONTRACT_SHEET_NAME, wb.sheetnames)
            ws_c = wb[CONTRACT_SHEET_NAME]
            self.assertEqual(ws_c.sheet_state, "veryHidden")
            self.assertEqual([ws_c.cell(1, c).value for c in range(1, 7)], CONTRACT_HEADERS)
            # Row 3 in contract: 一级机组行 role=group
            self.assertEqual(ws_c.cell(3, 1).value, "PRJ-FUXK-FXJ-407")
            self.assertEqual(ws_c.cell(3, 2).value, "407 主浮选作业（1粗3扫）")
            self.assertEqual(ws_c.cell(3, 3).value, "group")
            self.assertIn(ws_c.cell(3, 4).value, (None, ""))
            # Row 6 in contract: 407.01 是组内共用配套：parent_code 为空、assembly_group 非空
            self.assertEqual(ws_c.cell(6, 1).value, "PRJ-FUXK-PT-407.01")
            self.assertEqual(ws_c.cell(6, 2).value, "407 主浮选作业（1粗3扫）")
            self.assertEqual(ws_c.cell(6, 3).value, "accessory")
            self.assertIn(ws_c.cell(6, 4).value, (None, ""))
            self.assertEqual(ws_c.cell(6, 5).value, "浮选设备")
            self.assertEqual(ws_c.cell(6, 6).value, "原表第4页 序号407")
            # Row 9 in contract: 410.01 是单机专属子项：parent_code 为 PRJ-FUXK-FXJ-410、assembly_group 为空
            self.assertEqual(ws_c.cell(9, 1).value, "PRJ-FUXK-PT-410.01")
            self.assertIn(ws_c.cell(9, 2).value, (None, ""))
            self.assertEqual(ws_c.cell(9, 3).value, "accessory")
            self.assertEqual(ws_c.cell(9, 4).value, "PRJ-FUXK-FXJ-410")

            # 门禁 3 跨语言硬验收：当仓库已安装 node_modules 时，直接调用真实 TypeScript parseStandardExcelBuffer 验证 0 错 0 警
            if _has_node_miaoda_deps():
                parsed = verify_miaoda_import(str(out_xlsx), self.meta)
                self.assertEqual(parsed["errorCount"], 0)
                self.assertEqual(parsed["warningCount"], 0)
                self.assertEqual(parsed["contractVersion"], "v1")
                self.assertEqual(parsed["groupCount"], 1)
                self.assertEqual(parsed["mainCount"], 4)
                self.assertEqual(parsed["subCount"], 3)
                self.assertEqual(parsed["totalRows"], 8)
                self.assertEqual(parsed["assemblyGroupCount"], 1)

    def test_three_level_nested_exclusive_subitem_and_orphaned_group_header_check(self):
        nested_cfg = copy.deepcopy(self.cfg)
        nested_cfg["items"].insert(
            3,
            {
                "item_code": "PRJ-FUXK-PT-407B.01",
                "item_role": "accessory",
                "assembly_group": "407 主浮选作业（1粗3扫）",
                "parent_code": "PRJ-FUXK-FXJ-407B",
                "section": "浮选",
                "equipment_class": "浮选设备",
                "name": "专属液位检测仪",
                "spec_power": "",
                "quantity": "1 套",
                "conditions": "仅配 407B。",
                "tech_requirements": "超声波式。",
                "supply_scope": "407B 专属子项。",
                "source_origin": "原表第4页 序号407",
            },
        )
        with tempfile.TemporaryDirectory() as td:
            out_xlsx = Path(td) / "three_level.xlsx"
            meta = build_tech_list_xlsx(nested_cfg, str(out_xlsx))
            wb = openpyxl.load_workbook(str(out_xlsx))
            ws = wb.active
            # Row 5: 机组 (indent 0, FFFFFF); Row 7: 407B 主项 (indent 2, F5F7FA);
            # Row 8: 407B.01 三级专属子项 (indent 4, EBEEF3); Row 9: 407.01 共用配套 (退回 indent 2, F5F7FA)
            self.assertEqual(ws.cell(8, 1).value, "PRJ-FUXK-PT-407B.01")
            self.assertEqual(ws.cell(8, 2).value, "子项")
            for ci in (1, 2, 3, 4, 5):
                self.assertEqual(ws.cell(8, ci).alignment.horizontal, "left")
                self.assertEqual(ws.cell(8, ci).alignment.indent, 4)
            self.assertEqual(ws.cell(8, 1).fill.fgColor.rgb, "FFEBEEF3")
            self.assertEqual(ws.cell(9, 1).value, "PRJ-FUXK-PT-407.01")
            self.assertEqual(ws.cell(9, 2).value, "共用配套")
            for ci in (1, 2, 3, 4, 5):
                self.assertEqual(ws.cell(9, ci).alignment.indent, 2)
            self.assertEqual(ws.cell(9, 1).fill.fgColor.rgb, "FFF5F7FA")
            if _has_node_miaoda_deps():
                parsed = verify_miaoda_import(str(out_xlsx), meta)
                self.assertEqual(parsed["errorCount"], 0)
                self.assertEqual(parsed["warningCount"], 0)

            # 合成 PDF 验证 orphaned_group_headers 门禁可精准抓出孤立挂页底的机组行
            pdf_path = Path(td) / "orphan_grp.pdf"
            doc = fitz.open()
            p1 = doc.new_page(width=842, height=595)
            p1.insert_text((30, 500), "PRJ-FUXK-FXJ-407", fontsize=10)
            p2 = doc.new_page(width=842, height=595)
            p2.insert_text((50, 120), "PRJ-FUXK-FXJ-407A", fontsize=9)
            doc.save(str(pdf_path))
            doc.close()
            import lib.inquiry.generate_tech_list as mod
            orig_vf = mod.verify_pdf_fonts
            mod.verify_pdf_fonts = lambda *a, **kw: None
            try:
                rep = verify_pdf_layout(
                    str(pdf_path),
                    expected_items=[{"item_code": "PRJ-FUXK-FXJ-407A", "item_role": "main", "parent_code": None, "assembly_group": "407组"}],
                    expected_groups=[{"name": "407组", "item_code": "PRJ-FUXK-FXJ-407", "first_member_code": "PRJ-FUXK-FXJ-407A"}],
                )
            finally:
                mod.verify_pdf_fonts = orig_vf
            self.assertEqual(rep["orphaned_group_headers"], [("PRJ-FUXK-FXJ-407", 1, "PRJ-FUXK-FXJ-407A", 2)])

    def test_legacy_rows_array_remains_backward_compatible(self):
        legacy_cfg = {
            "title": "旧版兼容测试清单",
            "purchaser": "示例公司",
            "rows": [
                ["PRJ-PSSF-ESJ-101", "主项", "破碎筛分", "颚式破碎机\n粗碎", "PE-600×900\n单机 75 kW", "1 台", "100 t/h", "高锰钢", "配电机"],
                ["PRJ-PSSF-ESJ-101-01", "配套", "破碎筛分", "稀油站", "单机 2.2 kW", "1 套", "适配101", "带冷却", "独立计价"],
            ],
        }
        meta = validate_tech_list_config(legacy_cfg)
        self.assertEqual(meta["main_count"], 1)
        self.assertEqual(meta["sub_count"], 1)

    def test_rejects_virtual_flotation_unit_by_default(self):
        bad = copy.deepcopy(self.cfg)
        bad["items"][1]["name"] = "浮选机组\n粗选"
        with self.assertRaisesRegex(ValueError, "浮选机组"):
            validate_tech_list_config(bad)

    def test_rejects_non_numeric_or_fullwidth_quantity(self):
        for bad_qty in ("按配置", "1２ 台", "0 台", "-1 套"):
            bad = copy.deepcopy(self.cfg)
            bad["items"][3]["quantity"] = bad_qty
            with self.assertRaisesRegex(ValueError, "invalid quantity"):
                validate_tech_list_config(bad)

    def test_enforces_strict_power_line_format_and_positive_values(self):
        for bad_pwr in (
            "XCF-16\n单机 37kW",
            "XCF-16\n单机 -2 kW",
            "XCF-16\n合计 0.0 kW",
            "XCF-16\n37 kW",
        ):
            bad = copy.deepcopy(self.cfg)
            bad["items"][1]["spec_power"] = bad_pwr
            with self.assertRaisesRegex(ValueError, "invalid power format"):
                validate_tech_list_config(bad)

        bad_zero = copy.deepcopy(self.cfg)
        bad_zero["items"][1]["spec_power"] = "XCF-16\n合计 0 kW"
        with self.assertRaisesRegex(ValueError, "invalid placeholder"):
            validate_tech_list_config(bad_zero)

        good = copy.deepcopy(self.cfg)
        good["items"][0]["spec_power"] = "JYM-100\n单机 0.55 kW"
        good["items"][1]["spec_power"] = "XCF-16\n单机 2×7.5 kW\n合计 30 kW"
        good["items"][2]["spec_power"] = "KYF16\n功率请厂家核算"
        meta = validate_tech_list_config(good)
        self.assertEqual(meta["total_rows"], 8)
        self.assertEqual(meta["demand_count"], 7)

    def test_rejects_orphan_shared_accessory_nested_accessory_and_contradictory_subprice(self):
        # 1. 无 parent_code 又无 assembly_group 的孤儿配套必拒
        orphan = copy.deepcopy(self.cfg)
        orphan["items"][3]["assembly_group"] = None
        with self.assertRaisesRegex(ValueError, "must specify assembly_group"):
            validate_tech_list_config(orphan)

        # 2. 配套挂在另一个配套之下（超 2 层）必拒
        nested = copy.deepcopy(self.cfg)
        nested["items"][4]["parent_code"] = "PRJ-FUXK-PT-407.01"
        with self.assertRaisesRegex(ValueError, "is an accessory"):
            validate_tech_list_config(nested)

        # 3. 无任何配套子项却在 I 列写“请报分项价格”的自相矛盾必拒
        contradict = copy.deepcopy(self.cfg)
        contradict["items"][0]["supply_scope"] = "配稀油站及电机，请报分项价格。"
        with self.assertRaisesRegex(ValueError, "requests sub-item pricing"):
            validate_tech_list_config(contradict)

    def test_rejects_internal_traceability_tags_and_forbidden_review_terms(self):
        bad = copy.deepcopy(self.cfg)
        bad["items"][0]["supply_scope"] = "配电气控制系统。[V6汇总表第12行]"
        with self.assertRaisesRegex(ValueError, "internal traceability tag"):
            validate_tech_list_config(bad)

        bad_review = copy.deepcopy(self.cfg)
        bad_review["items"][0]["tech_requirements"] = "有效容积与尺寸存在笔误，待设计院确认。"
        with self.assertRaisesRegex(ValueError, "forbidden term"):
            validate_tech_list_config(bad_review)

    def test_verify_pdf_layout_detects_exact_missing_code_and_parent_sub_split(self):
        with tempfile.TemporaryDirectory() as td:
            pdf_path = Path(td) / "synthetic.pdf"
            render_dir = Path(td) / "renders"
            render_dir.mkdir()
            unrelated_png = render_dir / "keep_me.png"
            unrelated_png.write_bytes(b"unrelated")

            doc = fitz.open()
            p1 = doc.new_page(width=842, height=595)
            p1.insert_text((30, 120), "PRJ-PSSF-ESJ-101", fontsize=9)
            p1.insert_text((30, 160), "PRJ-FUXK-PT-401.01", fontsize=8)
            p1.insert_text((600, 160), "详见 PRJ-FUXK-FXJ-401A 说明", fontsize=8)
            p2 = doc.new_page(width=842, height=595)
            p2.insert_text((30, 120), "PRJ-PSSF-PT-101.01", fontsize=8)
            doc.save(str(pdf_path))
            doc.close()

            expected_items = [
                {"item_code": "PRJ-PSSF-ESJ-101", "item_role": "main", "parent_code": None, "assembly_group": None},
                {"item_code": "PRJ-PSSF-PT-101.01", "item_role": "accessory", "parent_code": "PRJ-PSSF-ESJ-101", "assembly_group": None},
                {"item_code": "PRJ-FUXK-FXJ-401A", "item_role": "main", "parent_code": None, "assembly_group": "401组"},
                {"item_code": "PRJ-FUXK-PT-401.01", "item_role": "accessory", "parent_code": None, "assembly_group": "401组"},
            ]
            import lib.inquiry.generate_tech_list as mod

            orig_verify_fonts = mod.verify_pdf_fonts
            mod.verify_pdf_fonts = lambda *a, **kw: None
            try:
                rep = verify_pdf_layout(str(pdf_path), render_dir=str(render_dir), expected_items=expected_items)
            finally:
                mod.verify_pdf_fonts = orig_verify_fonts

            self.assertEqual(rep["missing_codes"], ["PRJ-FUXK-FXJ-401A"])
            self.assertEqual(rep["split_parent_sub"], [("PRJ-PSSF-ESJ-101", 1, "PRJ-PSSF-PT-101.01", 2)])
            self.assertTrue(unrelated_png.is_file())

    def test_rejects_page_break_splitting_parent_sub_or_assembly_group(self):
        # Excel row 5 = 407A, row 6 = 407B (same assembly_group)
        bad_grp = copy.deepcopy(self.cfg)
        bad_grp["page_breaks"] = [5]
        with self.assertRaisesRegex(ValueError, "splits assembly_group"):
            validate_tech_list_config(bad_grp)

        # Excel row 9 = 410, row 10 = 410.01 (parent -> sub)
        bad_sub = copy.deepcopy(self.cfg)
        bad_sub["page_breaks"] = [9]
        with self.assertRaisesRegex(ValueError, "splits parent from sub-item"):
            validate_tech_list_config(bad_sub)

    def test_rejects_phantom_ctrl_ref_self_aspirating_air_valve_and_stale_host_child_ref(self):
        # 1. 无自控配套行却写“勿在自控项重复计价”必拒
        phantom_ctrl = copy.deepcopy(self.cfg)
        phantom_ctrl["items"][6]["supply_scope"] = "如含自控请注明，勿在自控项重复计价。"
        with self.assertRaisesRegex(ValueError, "non-existent '自控项'"):
            validate_tech_list_config(phantom_ctrl)

        # 2. BF/SF 机械自吸气浮选机套写“充气支管阀”必拒
        bad_bf = copy.deepcopy(self.cfg)
        bad_bf["items"][5]["spec_power"] = "BF-2\n单机 7.5 kW"
        bad_bf["items"][5]["supply_scope"] = "请注明泡沫槽、充气支管阀及电控柜含价归属。"
        with self.assertRaisesRegex(ValueError, "self-aspirating"):
            validate_tech_list_config(bad_bf)

        # 3. 组内共用配套模式下，同组主项仍写“详见 <主项码> 配套子项”必拒
        stale_ref = copy.deepcopy(self.cfg)
        stale_ref["items"][2]["supply_scope"] = "共用配套详见 PRJ-FUXK-FXJ-407A 配套子项。"
        with self.assertRaisesRegex(ValueError, "no direct children"):
            validate_tech_list_config(stale_ref)

    def test_generate_package_single_source_outputs_v1_contract_and_keeps_assembly_group_atomic(self):
        from lib.inquiry.generate_package import (
            build_equipment_list_xlsx,
            load_and_validate_config,
            resolve_packages,
        )

        pkg_example = SKILLS_ROOT / "equipment-list-standardization" / "references" / "package_example.json"
        cfg, meta = load_and_validate_config(str(pkg_example))
        resolved, _ = resolve_packages(cfg)
        flot_pkg = next(p for p in resolved if p["code"] == "02")
        # 407 机组 2 主项 + 2 组内共用配套 + 410 主项 + 1 专属配套 = 6 行完整原子入包
        self.assertEqual(len(flot_pkg["cfg"]["_standard_items"]), 6)

        with tempfile.TemporaryDirectory() as td:
            out_xlsx = Path(td) / "pkg02.xlsx"
            build_equipment_list_xlsx(flot_pkg["cfg"], flot_pkg["meta"], str(out_xlsx), package_info=flot_pkg)
            verify_xlsx_zero_fallback_fonts(str(out_xlsx))
            wb = openpyxl.load_workbook(str(out_xlsx))
            self.assertIn(CONTRACT_SHEET_NAME, wb.sheetnames)
            self.assertEqual(wb[CONTRACT_SHEET_NAME].sheet_state, "veryHidden")

    def test_unified_assembly_group_topologies_and_leading_punct_gate(self):
        """验证统一机组范式（单主项+共用配套、多主项+无共用配套、单主项+无共用配套）均可 0 错 0 警入妙搭，且 PDF 门禁可精准抓出机组行首孤标点。"""
        cfg = {
            "title": "统一机组全拓扑测试清单",
            "purchaser": "示例公司",
            "assembly_groups": [
                {
                    "name": "单主项带共用机组",
                    "item_code": "TST-FUXK-FXJ-10",
                    "section": "浮选",
                    "equipment_class": "浮选设备",
                    "display_name": "浮选机组\n单主项带共用",
                    "spec_power": "XCF-4 × 2 台",
                    "quantity": "1 组",
                    "source_origin": "测试1",
                },
                {
                    "name": "多主项无共用机组",
                    "item_code": "TST-TSGL-YLJ-20",
                    "section": "脱水",
                    "equipment_class": "脱水设备",
                    "display_name": "压滤机组\n多主项无共用",
                    "spec_power": "主压滤 A/B",
                    "quantity": "1 组",
                    "source_origin": "测试2",
                },
                {
                    "name": "单主项无共用机组",
                    "item_code": "TST-TSGL-TCJ-30",
                    "section": "脱水",
                    "equipment_class": "脱水设备",
                    "display_name": "过滤机组\n单主项无共用",
                    "spec_power": "TT-60 × 2 台",
                    "quantity": "1 组",
                    "source_origin": "测试3",
                },
            ],
            "items": [
                {
                    "item_code": "TST-FUXK-FXJ-10A",
                    "item_role": "main",
                    "assembly_group": "单主项带共用机组",
                    "parent_code": None,
                    "section": "浮选",
                    "equipment_class": "浮选设备",
                    "name": "浮选机\n白钨加温",
                    "spec_power": "XCF-4\n单机 11 kW\n合计 22 kW",
                    "quantity": "2 台",
                    "conditions": "工况1。",
                    "tech_requirements": "参数1。",
                    "supply_scope": "配电机。",
                    "source_origin": "测试1",
                },
                {
                    "item_code": "TST-FUXK-PT-10.01",
                    "item_role": "accessory",
                    "assembly_group": "单主项带共用机组",
                    "parent_code": None,
                    "section": "浮选",
                    "equipment_class": "浮选设备",
                    "name": "给矿箱",
                    "spec_power": "",
                    "quantity": "1 台",
                    "conditions": "单主项带共用机组共用。",
                    "tech_requirements": "内衬耐磨。",
                    "supply_scope": "请单列报价。",
                    "source_origin": "测试1",
                },
                {
                    "item_code": "TST-TSGL-YLJ-20A",
                    "item_role": "main",
                    "assembly_group": "多主项无共用机组",
                    "parent_code": None,
                    "section": "脱水",
                    "equipment_class": "脱水设备",
                    "name": "压滤主机A",
                    "spec_power": "XMZ100\n单机 15 kW",
                    "quantity": "1 台",
                    "conditions": "工况2A。",
                    "tech_requirements": "参数2A。",
                    "supply_scope": "主机A成套。",
                    "source_origin": "测试2",
                },
                {
                    "item_code": "TST-TSGL-YLJ-20B",
                    "item_role": "main",
                    "assembly_group": "多主项无共用机组",
                    "parent_code": None,
                    "section": "脱水",
                    "equipment_class": "脱水设备",
                    "name": "压滤主机B",
                    "spec_power": "XMZ200\n单机 22 kW",
                    "quantity": "1 台",
                    "conditions": "工况2B。",
                    "tech_requirements": "参数2B。",
                    "supply_scope": "主机B成套。",
                    "source_origin": "测试2",
                },
                {
                    "item_code": "TST-TSGL-TCJ-30A",
                    "item_role": "main",
                    "assembly_group": "单主项无共用机组",
                    "parent_code": None,
                    "section": "脱水",
                    "equipment_class": "脱水设备",
                    "name": "陶瓷过滤机",
                    "spec_power": "TT-60\n单机 18.5 kW\n合计 37 kW",
                    "quantity": "2 台",
                    "conditions": "工况3。",
                    "tech_requirements": "参数3。",
                    "supply_scope": "整机成套。",
                    "source_origin": "测试3",
                },
            ],
        }
        with tempfile.TemporaryDirectory() as td:
            out_xlsx = Path(td) / "topologies.xlsx"
            meta = build_tech_list_xlsx(cfg, str(out_xlsx))
            self.assertEqual(meta["group_count"], 3)
            self.assertEqual(meta["main_count"], 4)
            self.assertEqual(meta["sub_count"], 1)
            wb = openpyxl.load_workbook(str(out_xlsx))
            ws = wb.active
            # 检查 3 条机组行 G 列均为清爽两行“明细项目如下：”
            self.assertIn("含主项：XCF-4 浮选机 2 台；共用配套：给矿箱 1 台。\n本行不单独计价，请按下方明细逐项分列报价，明细项目如下：", ws.cell(4, 7).value)
            self.assertIn("含主项：XMZ100 压滤主机A 1 台、XMZ200 压滤主机B 1 台。\n本行不单独计价，请按下方明细逐项分列报价，明细项目如下：", ws.cell(7, 7).value)
            self.assertIn("含主项：TT-60 陶瓷过滤机 2 台。\n本行不单独计价，请按下方明细逐项分列报价，明细项目如下：", ws.cell(10, 7).value)
            if _has_node_miaoda_deps():
                parsed = verify_miaoda_import(str(out_xlsx), meta)
                self.assertEqual(parsed["errorCount"], 0)
                self.assertEqual(parsed["warningCount"], 0)
                self.assertEqual(parsed["groupCount"], 3)

            # 合成 PDF 验证 group_leading_punct 精准抓出机组行首孤标点
            pdf_path = Path(td) / "leading_punct.pdf"
            doc = fitz.open()
            p1 = doc.new_page(width=842, height=595)
            p1.insert_text((30, 120), "TST-FUXK-FXJ-10", fontsize=10)
            p1.insert_text((360, 118), "XCF-4 2", fontsize=9)
            p1.insert_text((360, 130), ", bad leading punct", fontsize=9)
            p1.insert_text((50, 160), "TST-FUXK-FXJ-10A", fontsize=9)
            doc.save(str(pdf_path))
            doc.close()
            import lib.inquiry.generate_tech_list as mod
            orig_vf = mod.verify_pdf_fonts
            mod.verify_pdf_fonts = lambda *a, **kw: None
            try:
                rep = verify_pdf_layout(
                    str(pdf_path),
                    expected_items=[{"item_code": "TST-FUXK-FXJ-10A", "item_role": "main", "parent_code": None, "assembly_group": "单主项带共用机组"}],
                    expected_groups=[{"name": "单主项带共用机组", "item_code": "TST-FUXK-FXJ-10", "first_member_code": "TST-FUXK-FXJ-10A"}],
                )
            finally:
                mod.verify_pdf_fonts = orig_vf
            self.assertEqual(len(rep["group_leading_punct"]), 1)
            self.assertEqual(rep["group_leading_punct"][0][0], 1)
            self.assertEqual(rep["group_leading_punct"][0][1], "TST-FUXK-FXJ-10")

    @unittest.skipUnless(
        _has_node_miaoda_deps(),
        "跳过跨语言 TS 解析器联调：请先在仓库根目录执行 `npm install` 后重跑以开启",
    )
    def test_cross_language_real_ts_excel_parser_gate(self):
        with tempfile.TemporaryDirectory() as td:
            out_xlsx = Path(td) / "cross_lang.xlsx"
            meta = build_tech_list_xlsx(self.cfg, str(out_xlsx))
            parsed = verify_miaoda_import(str(out_xlsx), meta)
            self.assertEqual(parsed["errorCount"], 0)
            self.assertEqual(parsed["warningCount"], 0)
            self.assertEqual(parsed["contractVersion"], "v1")
            self.assertEqual(parsed["totalRows"], 8)

    def test_cli_runs_directly_without_pythonpath(self):
        script = TOOLS_ROOT / "lib" / "inquiry" / "generate_tech_list.py"
        proc = subprocess.run(
            [sys.executable, str(script), "--help"],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)


if __name__ == "__main__":
    unittest.main()
