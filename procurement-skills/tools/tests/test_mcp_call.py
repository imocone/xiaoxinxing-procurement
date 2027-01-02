import json
import sys
import tempfile
import unittest
from pathlib import Path

TOOLS_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(TOOLS_ROOT))

from lib.miaoda.mcp_call import resolve_mcp_target


class McpCallPluginDiscoveryTests(unittest.TestCase):
    def test_resolves_online_via_plugins_json_include_only(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            repo = root / "miaoda-app"
            ws = root / "data-workspace"
            (repo / ".agents" / "plugins" / "mp-prod").mkdir(parents=True)
            (repo / ".agents" / "plugins" / "mp-dev").mkdir(parents=True)
            (ws / ".agents").mkdir(parents=True)

            (repo / ".agents" / "plugins" / "mp-prod" / "plugin.json").write_text(
                json.dumps({"name": "mp-prod"}), encoding="utf-8"
            )
            (repo / ".agents" / "plugins" / "mp-prod" / "mcp_config.json").write_text(
                json.dumps(
                    {
                        "mcpServers": {
                            "online": {
                                "command": "npx",
                                "args": ["-y", "mcp-remote", "https://example.feishuapp.com/mcp/app_test"],
                            }
                        }
                    }
                ),
                encoding="utf-8",
            )
            (repo / ".agents" / "plugins" / "mp-dev" / "plugin.json").write_text(
                json.dumps({"name": "mp-dev"}), encoding="utf-8"
            )
            (repo / ".agents" / "plugins" / "mp-dev" / "mcp_config.json").write_text(
                json.dumps({"mcpServers": {"dev": {"url": "http://localhost:8080/mcp"}}}),
                encoding="utf-8",
            )
            (ws / ".agents" / "plugins.json").write_text(
                json.dumps({"entries": [{"path": str(repo / ".agents" / "plugins"), "include_only": ["mp-prod"]}]}),
                encoding="utf-8",
            )

            empty_global = root / "empty_mcp.json"
            empty_global.write_text(json.dumps({"mcpServers": {}}), encoding="utf-8")

            url, _ = resolve_mcp_target(
                "miaoda-procurement",
                None,
                env_name="online",
                bearer_token="tok_test",
                cwd=ws,
                global_config_path=empty_global,
                repo_root=root / "nonexistent",
            )
            self.assertEqual(url, "https://example.feishuapp.com/mcp/app_test")

            # mp-dev was excluded by include_only in workspace plugins.json
            with self.assertRaises(RuntimeError):
                resolve_mcp_target(
                    "miaoda-procurement",
                    None,
                    env_name="dev",
                    cwd=ws,
                    global_config_path=empty_global,
                    repo_root=root / "nonexistent",
                )

    def test_resolves_online_and_dev_from_hosting_repo_plugins(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            empty_global = root / "empty_mcp.json"
            empty_global.write_text(json.dumps({"mcpServers": {}}), encoding="utf-8")

            # 构造模拟宿主仓 .agents/plugins/{mp-prod,mp-dev}/mcp.json，确保开源仓离线可复现通过
            mock_repo = root / "mock_hosting_repo"
            for slug, env_key, url in [
                ("mp-prod", "online", "https://example.feishuapp.com/mcp/app_demo"),
                ("mp-dev", "dev", "http://localhost:8080/app/app_demo/mcp"),
            ]:
                pdir = mock_repo / ".agents" / "plugins" / slug
                pdir.mkdir(parents=True)
                (pdir / "plugin.json").write_text(json.dumps({"name": slug}), encoding="utf-8")
                (pdir / "mcp_config.json").write_text(
                    json.dumps({
                        "mcpServers": {
                            env_key: {
                                "command": "npx",
                                "args": ["-y", "mcp-remote", url],
                            }
                        }
                    }),
                    encoding="utf-8",
                )

            online_url, _ = resolve_mcp_target(
                "miaoda-procurement",
                None,
                env_name="online",
                bearer_token="tok_test",
                cwd=root,
                global_config_path=empty_global,
                repo_root=mock_repo,
            )
            self.assertTrue(online_url.startswith("https://"))
            self.assertIn("/mcp/", online_url)

            dev_url, _ = resolve_mcp_target(
                "miaoda-procurement",
                None,
                env_name="dev",
                cwd=root,
                global_config_path=empty_global,
                repo_root=mock_repo,
            )
            self.assertIn("localhost:8080", dev_url)

    def test_falls_back_to_legacy_global_mcp_config(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            global_cfg = root / "mcp_config.json"
            global_cfg.write_text(
                json.dumps({"mcpServers": {"miaoda-procurement": {"url": "https://legacy.example/mcp"}}}),
                encoding="utf-8",
            )
            url, _ = resolve_mcp_target(
                "miaoda-procurement",
                None,
                env_name="online",
                bearer_token="tok_test",
                cwd=root,
                global_config_path=global_cfg,
                repo_root=root / "nonexistent",
            )
            self.assertEqual(url, "https://legacy.example/mcp")

    def test_upload_word_reuse_pdf_skips_libreoffice_render(self):
        import io
        from contextlib import redirect_stdout
        from unittest import mock
        from lib.miaoda import mcp_call

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            docx_file = root / "tech.docx"
            docx_file.write_bytes(b"fake-docx")
            pdf_file = root / "tech.pdf"
            pdf_file.write_bytes(b"%PDF-1.4\nfake")

            calls = []

            def fake_call(url, headers, tool, args):
                calls.append((tool, args["kind"], args.get("pageCount")))
                if args["kind"] == "original":
                    return {"documentId": "doc-123"}
                return {"previewId": "prv-456"}

            buf = io.StringIO()
            with (
                mock.patch.object(sys, "argv", [
                    "mcp_call.py", "--mcp-url", "https://example.test/mcp", "--token", "tok",
                    "upload-word", "--project", "prj-1", "--supplier", "sup-1",
                    "--file", str(docx_file), "--reuse-pdf", str(pdf_file),
                ]),
                mock.patch.object(mcp_call, "count_pdf_pages", return_value=7),
                mock.patch.object(mcp_call, "call_mcp_tool", side_effect=fake_call),
                mock.patch("lib.files.source_files.render_word_preview_pdf", side_effect=AssertionError("should not re-render")),
                redirect_stdout(buf),
            ):
                rc = mcp_call.main()

            self.assertEqual(rc, 0)
            out = json.loads(buf.getvalue())
            self.assertTrue(out["reusedPdf"])
            self.assertEqual(out["pageCount"], 7)
            self.assertEqual(calls, [("document_upload_controlled", "original", None), ("document_upload_controlled", "review_preview", 7)])


if __name__ == "__main__":
    unittest.main()
