import ast
import json
import re
import subprocess
import sys
import unittest
from pathlib import Path

TOOLS_ROOT = Path(__file__).resolve().parents[1]
PACKAGE_ROOT = TOOLS_ROOT.parent
REPO_ROOT = PACKAGE_ROOT.parent
SKILLS_ROOT = PACKAGE_ROOT / "skills"

sys.path.insert(0, str(TOOLS_ROOT))
from lib.inquiry.generate_package import load_and_validate_config, resolve_packages


class SkillExamplesAndPackageIntegrityTests(unittest.TestCase):
    def test_repo_skills_json_registers_procurement_skills(self):
        cfg_path = REPO_ROOT / ".agents" / "skills.json"
        self.assertTrue(cfg_path.is_file(), "Missing .agents/skills.json at Miaoda repo root")
        cfg = json.loads(cfg_path.read_text(encoding="utf-8"))
        paths = [e.get("path") for e in cfg.get("entries", [])]
        self.assertIn("procurement-skills/skills", paths)

    def test_standardization_package_example_validates_and_resolves_packages(self):
        example_path = SKILLS_ROOT / "equipment-list-standardization" / "references" / "package_example.json"
        cfg, meta = load_and_validate_config(str(example_path))
        self.assertEqual(meta["main_count"], 4)
        self.assertEqual(meta["sub_count"], 3)
        resolved, code_map = resolve_packages(cfg)
        self.assertEqual(len(resolved), 2)
        self.assertIn("PRJ-PSSF-ESJ-101", code_map)
        self.assertIn("PRJ-FUXK-PT-407.01", code_map)

    def test_lib_has_no_circular_imports(self):
        lib_root = TOOLS_ROOT / "lib"
        graph = {}
        for py_file in sorted(lib_root.rglob("*.py")):
            rel = py_file.relative_to(TOOLS_ROOT).with_suffix("")
            parts = list(rel.parts)
            if parts[-1] == "__init__":
                parts = parts[:-1]
            mod_name = ".".join(parts)
            tree = ast.parse(py_file.read_text(encoding="utf-8"), filename=str(py_file))
            deps = set()
            pkg_parts = parts[:-1] if py_file.name != "__init__.py" else parts
            for node in ast.walk(tree):
                if isinstance(node, ast.Import):
                    for alias in node.names:
                        if alias.name.startswith("lib."):
                            deps.add(alias.name)
                elif isinstance(node, ast.ImportFrom):
                    if node.level > 0:
                        base = pkg_parts[: len(pkg_parts) - node.level + 1]
                        target = ".".join(base + node.module.split(".")) if node.module else ".".join(base)
                        if target.startswith("lib"):
                            deps.add(target)
                    elif node.module and node.module.startswith("lib."):
                        deps.add(node.module)
            graph[mod_name] = deps

        state = {}
        cycles = []

        def dfs(node, stack):
            state[node] = 0
            for nxt in sorted(graph.get(node, ())):
                if nxt not in graph:
                    continue
                if state.get(nxt) == 0:
                    idx = stack.index(nxt)
                    cycles.append(" -> ".join(stack[idx:] + [nxt]))
                elif nxt not in state:
                    dfs(nxt, stack + [nxt])
            state[node] = 1

        for mod in sorted(graph):
            if mod not in state:
                dfs(mod, [mod])
        self.assertEqual(cycles, [], f"Circular imports detected: {cycles}")

    def test_no_broken_relative_markdown_links(self):
        md_files = sorted(PACKAGE_ROOT.rglob("*.md"))
        broken = []
        link_re = re.compile(r"\[[^\]]*\]\(([^)]+)\)")
        for md in md_files:
            text = md.read_text(encoding="utf-8")
            cleaned = re.sub(r"```[\s\S]*?```", "", text)
            for match in link_re.finditer(cleaned):
                href = match.group(1).strip()
                if href.startswith(("http://", "https://", "mailto:", "#", "file://")):
                    continue
                target_str = href.split("#", 1)[0]
                if not target_str:
                    continue
                target = (md.parent / target_str).resolve()
                if not target.exists():
                    broken.append(f"{md.relative_to(PACKAGE_ROOT)} -> {href}")
        self.assertEqual(broken, [], f"Broken markdown links: {broken}")

    def test_no_stale_legacy_references_in_procurement_skills_package(self):
        forbidden = [
            "project-procurement-ledger",
            "procurement-files",
            "feishu-procurement-ops",
            "回写飞书",
            "--legacy-ledger",
            "CORE_7",
            "7 张大白话底表",
            "7 张核心底表",
            "7 张底表",
            "7 底表",
            "同时维护本地 Excel 总表与妙搭",
            "在采购系统与项目核心总表中登记定标结果",
            "03_采购系统与公共资产/采购工具",
            "03_采购系统与公共资产/02_文档样式与技术标准/采购评审标准",
            "local-excel-ledger",
            "lib.excel",
            "lib/excel",
            "采购.py",
            "采购数据规范_v2.0.json",
            "technical_layout.xlsx",
            "07_技术参数",
            "handoff_package.py",
            "numbered_receipt.py",
            "extract_quote_rows.py",
        ]
        hits = []
        scan_files = (
            list(PACKAGE_ROOT.rglob("*.md"))
            + list(SKILLS_ROOT.rglob("*.json"))
            + list((TOOLS_ROOT / "lib").rglob("*.py"))
        )
        for f in sorted(scan_files):
            text = f.read_text(encoding="utf-8")
            for term in forbidden:
                if term in text:
                    hits.append(f"{f.relative_to(PACKAGE_ROOT)} contains {term!r}")
        self.assertEqual(hits, [], f"Stale references found: {hits}")

    def test_exact_four_active_skills_and_slim_miaoda_lib(self):
        expected_skills = {
            "equipment-list-standardization",
            "m-doc-style",
            "miaoda-procurement",
            "procurement-review",
        }
        actual_skills = {p.name for p in SKILLS_ROOT.iterdir() if p.is_dir() and not p.name.startswith(".")}
        self.assertEqual(actual_skills, expected_skills)
        for skill_dir in sorted(SKILLS_ROOT.iterdir()):
            if not skill_dir.is_dir() or skill_dir.name.startswith("."):
                continue
            self.assertTrue((skill_dir / "SKILL.md").exists(), f"Missing SKILL.md in {skill_dir.name}")
            self.assertFalse((skill_dir / "scripts").exists(), f"Legacy scripts/ dir still exists in {skill_dir.name}")

        # procurement-review SKILL.md 精简护栏（<= 85 行）
        review_lines = (SKILLS_ROOT / "procurement-review" / "SKILL.md").read_text(encoding="utf-8").splitlines()
        self.assertLessEqual(len(review_lines), 85, f"procurement-review SKILL.md too long: {len(review_lines)} lines")

        # tools/lib/miaoda 仅保留 __init__.py 与 mcp_call.py，不再保留本地冗余编译器
        miaoda_py = sorted(p.name for p in (TOOLS_ROOT / "lib" / "miaoda").glob("*.py"))
        self.assertEqual(miaoda_py, ["__init__.py", "mcp_call.py"])
        self.assertFalse((PACKAGE_ROOT / "standards").exists(), "Legacy standards/ dir should be consolidated into knowledge/ and skill references")

    def test_no_long_duplicated_prose_across_skills(self):
        md_files = sorted(SKILLS_ROOT.rglob("*.md"))
        seen = {}
        dups = []
        for md in md_files:
            text = re.sub(r"\s+", " ", md.read_text(encoding="utf-8"))
            if len(text) < 250:
                continue
            rel = str(md.relative_to(SKILLS_ROOT))
            for idx in range(0, len(text) - 250, 50):
                chunk = text[idx : idx + 250]
                prev = seen.get(chunk)
                if prev and prev != rel:
                    dups.append((prev, rel, chunk[:60]))
                    break
                seen[chunk] = rel
        self.assertEqual(dups, [], f"Duplicated 250-char blocks across skills: {dups}")

    def test_cli_scripts_run_directly_without_pythonpath(self):
        scripts = [
            TOOLS_ROOT / "lib" / "files" / "source_files.py",
            TOOLS_ROOT / "lib" / "review" / "inspect_quote_doc.py",
            TOOLS_ROOT / "lib" / "review" / "double_entry.py",
            TOOLS_ROOT / "lib" / "inquiry" / "generate_clarification_letter.py",
            TOOLS_ROOT / "lib" / "inquiry" / "generate_change_requote_letter.py",
            TOOLS_ROOT / "lib" / "inquiry" / "generate_sourcing_brief.py",
            TOOLS_ROOT / "lib" / "miaoda" / "mcp_call.py",
        ]
        for script in scripts:
            proc = subprocess.run(
                [sys.executable, str(script), "--help"],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(proc.returncode, 0, f"{script.name} direct run failed: {proc.stderr}")

    def test_knowledge_base_structure_and_cards(self):
        kb_root = PACKAGE_ROOT / "knowledge"
        self.assertTrue((kb_root / "README.md").is_file(), "Missing knowledge/README.md")
        self.assertTrue(
            (kb_root / "commercial_and_aftersales.md").is_file(),
            "Missing knowledge/commercial_and_aftersales.md",
        )
        mining_cards = sorted((kb_root / "mining").glob("*.md"))
        self.assertGreaterEqual(len(mining_cards), 6, "Expected at least 6 mining knowledge cards (incl. 13-category overview)")

    def test_no_hardcoded_local_user_paths(self):
        hits = []
        scan_files = (
            list(PACKAGE_ROOT.rglob("*.md"))
            + list(SKILLS_ROOT.rglob("*.json"))
            + list((TOOLS_ROOT / "lib").rglob("*.py"))
        )
        for f in sorted(scan_files):
            text = f.read_text(encoding="utf-8")
            if "/Users/" in text or "C:\\Users\\" in text:
                hits.append(str(f.relative_to(PACKAGE_ROOT)))
        self.assertEqual(hits, [], f"Hardcoded local user paths found: {hits}")

    def test_mcp_call_supplier_docs_always_price_restricted(self):
        src = (TOOLS_ROOT / "lib" / "miaoda" / "mcp_call.py").read_text(encoding="utf-8")
        self.assertEqual(
            src.count('contains_price = True if args.supplier else (args.contains_price == "true")'),
            2,
            "Both upload-original and upload-word must force containsPrice=True when --supplier is set",
        )


if __name__ == "__main__":
    unittest.main()
