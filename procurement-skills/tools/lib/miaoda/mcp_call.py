#!/usr/bin/env python3
"""Standard Streamable HTTP MCP caller for large binary/JSON payloads.

Why this exists:
- Native LLM tool calls should never stream 200 KB–10 MB of base64 binary bytes
  or 100 KB compiled handoff JSON through model tokens.
- This helper reads local files directly from disk, computes SHA-256 locally,
  and sends standard MCP JSON-RPC `tools/call` requests to the exact same
  Miaoda App MCP endpoint configured in mcp_config.json (zero auth/RLS bypass).
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import json
import os
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from pathlib import Path
from typing import Any

if not __package__:
    sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
    __package__ = "lib.miaoda"


DEFAULT_CONFIG_PATH = Path.home() / ".gemini" / "config" / "mcp_config.json"
ENV_SERVER_MAP = {
    "online": "miaoda-procurement",
    "prod": "miaoda-procurement",
    "dev": "miaoda-procurement-dev",
    "local": "miaoda-procurement-dev",
}
ENV_PLUGIN_SERVER_CANDIDATES: dict[str, list[tuple[str, str]]] = {
    "online": [("mp-prod", "online"), ("mp-prod", "mp-prod_online")],
    "prod": [("mp-prod", "online"), ("mp-prod", "mp-prod_online")],
    "dev": [("mp-dev", "dev"), ("mp-dev", "mp-dev_dev")],
    "local": [("mp-dev", "dev"), ("mp-dev", "mp-dev_dev")],
}
GLOBAL_SERVER_ALIASES: dict[str, list[str]] = {
    "miaoda-procurement": ["mp-prod_online", "miaoda-procurement"],
    "mp-prod_online": ["mp-prod_online", "miaoda-procurement"],
    "online": ["mp-prod_online", "miaoda-procurement"],
    "miaoda-procurement-dev": ["mp-dev_dev", "miaoda-procurement-dev"],
    "mp-dev_dev": ["mp-dev_dev", "miaoda-procurement-dev"],
    "dev": ["mp-dev_dev", "miaoda-procurement-dev"],
}
INLINE_LIMIT_BYTES = 8 * 1024 * 1024  # 8 MiB raw -> ~10.7 MiB base64 JSON, safely below 15 MB Express limit
MAX_CHUNKED_BYTES = 100 * 1024 * 1024


def stage_chunks_via_mcp(
    url: str,
    headers: dict[str, str],
    project_id: str,
    raw: bytes,
    contains_price: bool = True,
    chunk_size: int = INLINE_LIMIT_BYTES,
) -> tuple[str, int]:
    if len(raw) > MAX_CHUNKED_BYTES:
        raise RuntimeError(f"File exceeds 100 MiB upload limit ({len(raw)} bytes)")
    session_id = f"chk_{uuid.uuid4().hex[:24]}"
    total_chunks = (len(raw) + chunk_size - 1) // chunk_size
    if total_chunks > 20:
        raise RuntimeError(f"File requires {total_chunks} chunks (max 20)")
    for idx in range(total_chunks):
        chunk = raw[idx * chunk_size : (idx + 1) * chunk_size]
        chunk_sha = hashlib.sha256(chunk).hexdigest()
        call_mcp_tool(
            url,
            headers,
            "document_upload_controlled",
            {
                "kind": "stage_chunk",
                "projectId": project_id,
                "uploadSessionId": session_id,
                "chunkIndex": idx,
                "totalChunks": total_chunks,
                "contentBase64": base64.b64encode(chunk).decode("ascii"),
                "expectedSha256": chunk_sha,
                "containsPrice": contains_price,
            },
        )
    return session_id, total_chunks


def _extract_server_target(srv: dict[str, Any]) -> tuple[str | None, dict[str, str]]:
    """Support both direct Streamable HTTP (`url`/`headers`) and `mcp-remote` stdio bridge configs."""
    extracted_headers: dict[str, str] = {}
    url = srv.get("url") or srv.get("serverUrl")
    for k, v in (srv.get("headers") or {}).items():
        extracted_headers[str(k)] = str(v)
    if url:
        return str(url), extracted_headers

    args = srv.get("args") or []
    env_map = {str(k): str(v) for k, v in (srv.get("env") or {}).items()}
    found_url: str | None = None
    idx = 0
    while idx < len(args):
        token = str(args[idx])
        if token.startswith(("http://", "https://")) and found_url is None:
            found_url = token
        elif token == "--header" and idx + 1 < len(args):
            raw_hdr = str(args[idx + 1])
            for ek, ev in env_map.items():
                raw_hdr = raw_hdr.replace(f"${{{ek}}}", ev)
            if ":" in raw_hdr:
                hk, hv = raw_hdr.split(":", 1)
                extracted_headers[hk.strip()] = hv.strip()
            idx += 1
        idx += 1
    return found_url, extracted_headers


def _find_mcp_remote_auth_files(url: str) -> tuple[Path | None, Path | None]:
    auth_root = Path.home() / ".mcp-auth"
    if not auth_root.exists():
        return None, None
    url_hash = hashlib.md5(url.encode("utf-8")).hexdigest()
    token_files = sorted(auth_root.rglob(f"*{url_hash}*_tokens.json"), reverse=True)
    if not token_files:
        return None, None
    tok_file = token_files[0]
    cli_file = tok_file.with_name(tok_file.name.replace("_tokens.json", "_client_info.json"))
    return tok_file, (cli_file if cli_file.exists() else None)


def _discover_oauth_token_endpoint(issuer_or_url: str) -> str | None:
    parsed = urllib.parse.urlparse(issuer_or_url)
    if not parsed.scheme or not parsed.netloc:
        return None
    meta_url = f"{parsed.scheme}://{parsed.netloc}/.well-known/oauth-authorization-server"
    req = urllib.request.Request(meta_url, headers={"Accept": "application/json"}, method="GET")
    try:
        with urllib.request.urlopen(req, timeout=15) as resp:
            meta = json.loads(resp.read().decode("utf-8"))
        ep = meta.get("token_endpoint")
        return str(ep).strip() if isinstance(ep, str) and ep.strip() else None
    except Exception:
        return None


def _refresh_mcp_remote_oauth_token(url: str) -> str | None:
    """Refresh an expired `mcp-remote` OAuth access_token via refresh_token and persist back to cache."""
    tok_file, cli_file = _find_mcp_remote_auth_files(url)
    if not tok_file:
        return None
    try:
        tok_data = json.loads(tok_file.read_text(encoding="utf-8"))
        cli_data = json.loads(cli_file.read_text(encoding="utf-8")) if cli_file else {}
    except Exception:
        return None

    refresh_token = tok_data.get("refresh_token")
    client_id = cli_data.get("client_id")
    if not isinstance(refresh_token, str) or not refresh_token.strip():
        return None
    if not isinstance(client_id, str) or not client_id.strip():
        return None

    issuer = tok_data.get("issuer") or cli_data.get("issuer") or url
    token_endpoint = _discover_oauth_token_endpoint(str(issuer))
    if not token_endpoint:
        return None

    form = urllib.parse.urlencode(
        {
            "grant_type": "refresh_token",
            "refresh_token": refresh_token.strip(),
            "client_id": client_id.strip(),
        }
    ).encode("utf-8")
    req = urllib.request.Request(
        token_endpoint,
        data=form,
        headers={
            "Content-Type": "application/x-www-form-urlencoded",
            "Accept": "application/json",
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=20) as resp:
            refreshed = json.loads(resp.read().decode("utf-8"))
    except Exception:
        return None

    new_access = refreshed.get("access_token")
    if not isinstance(new_access, str) or not new_access.strip():
        return None

    merged = dict(tok_data)
    merged.update(refreshed)
    if isinstance(refreshed.get("expires_in"), (int, float)):
        merged["expires_at"] = int(time.time() * 1000) + int(refreshed["expires_in"]) * 1000
    try:
        tmp_path = tok_file.with_suffix(".json.tmp")
        tmp_path.write_text(json.dumps(merged, ensure_ascii=False, indent=2), encoding="utf-8")
        os.replace(tmp_path, tok_file)
    except Exception:
        pass
    return new_access.strip()


def _load_mcp_remote_oauth_token(url: str) -> str | None:
    """Reuse cached OAuth access_token written by `mcp-remote` in ~/.mcp-auth, auto-refreshing if expired."""
    tok_file, _ = _find_mcp_remote_auth_files(url)
    if not tok_file:
        return None
    try:
        payload = json.loads(tok_file.read_text(encoding="utf-8"))
    except Exception:
        return None

    tok = payload.get("access_token")
    expires_at = payload.get("expires_at")
    now_ms = int(time.time() * 1000)
    # Refresh proactively if token is expired or within 2 minutes of expiry (or mtime > 110 min without expires_at)
    needs_refresh = False
    if isinstance(expires_at, (int, float)):
        needs_refresh = now_ms >= int(expires_at) - 120_000
    else:
        try:
            age_sec = time.time() - tok_file.stat().st_mtime
            expires_in = float(payload.get("expires_in") or 7200)
            needs_refresh = age_sec >= max(60.0, expires_in - 120.0)
        except Exception:
            needs_refresh = False

    if needs_refresh:
        refreshed = _refresh_mcp_remote_oauth_token(url)
        if refreshed:
            return refreshed
    if isinstance(tok, str) and tok.strip():
        return tok.strip()
    return None


def _resolve_manifest_path(raw_path: str, base_dir: Path) -> Path:
    if raw_path.startswith("~/"):
        return Path.home() / raw_path[2:]
    p = Path(raw_path)
    return p if p.is_absolute() else (base_dir / p)


def _iter_plugin_dirs_from_manifest(
    manifest_path: Path,
    visited: set[Path] | None = None,
) -> list[Path]:
    """Parse `.agents/plugins.json` (`entries` + `inherits`, honoring `include_only`/`exclude`)."""
    seen = visited if visited is not None else set()
    resolved_manifest = manifest_path.resolve()
    if resolved_manifest in seen or not resolved_manifest.is_file():
        return []
    seen.add(resolved_manifest)
    try:
        data = json.loads(resolved_manifest.read_text(encoding="utf-8"))
    except Exception:
        return []
    if not isinstance(data, dict):
        return []

    anchor_dir = resolved_manifest.parent.parent  # directory containing `.agents/`
    found: list[Path] = []

    for inh in data.get("inherits") or []:
        if not isinstance(inh, dict) or not isinstance(inh.get("path"), str):
            continue
        inh_path = _resolve_manifest_path(inh["path"], anchor_dir)
        sub_dirs = _iter_plugin_dirs_from_manifest(inh_path, seen)
        inc = inh.get("include_only")
        exc = inh.get("exclude")
        for d in sub_dirs:
            if isinstance(inc, list) and inc and not any(
                (d.name == pat if "/" not in pat else str(d).endswith(pat)) for pat in inc
            ):
                continue
            if isinstance(exc, list) and any(
                (d.name == pat if "/" not in pat else str(d).endswith(pat)) for pat in exc
            ):
                continue
            found.append(d)

    for entry in data.get("entries") or []:
        if not isinstance(entry, dict) or not isinstance(entry.get("path"), str):
            continue
        root = _resolve_manifest_path(entry["path"], anchor_dir)
        if not root.is_dir():
            continue
        inc = entry.get("include_only")
        exc = entry.get("exclude")
        for child in sorted(root.iterdir()):
            if not child.is_dir():
                continue
            if isinstance(inc, list) and inc and child.name not in inc:
                continue
            if isinstance(exc, list) and any(
                (child.name == pat if "/" not in pat else str(child).endswith(pat)) for pat in exc
            ):
                continue
            if (child / "mcp_config.json").is_file():
                found.append(child)

    return found


def _discover_plugin_mcp_servers(
    cwd: Path | None = None,
    repo_root: Path | None = None,
) -> dict[tuple[str, str], dict[str, Any]]:
    """Discover project-scoped plugin MCP servers from `.agents/plugins.json` and `.agents/plugins/*/mcp_config.json`."""
    discovered: dict[tuple[str, str], dict[str, Any]] = {}
    plugin_dirs: list[Path] = []

    start_dir = (cwd or Path.cwd()).resolve()
    for ancestor in (start_dir, *start_dir.parents):
        agents_dir = ancestor / ".agents"
        if not agents_dir.is_dir():
            continue
        plugins_dir = agents_dir / "plugins"
        if plugins_dir.is_dir():
            for child in sorted(plugins_dir.iterdir()):
                if child.is_dir() and (child / "mcp_config.json").is_file():
                    plugin_dirs.append(child)
        manifest = agents_dir / "plugins.json"
        if manifest.is_file():
            plugin_dirs.extend(_iter_plugin_dirs_from_manifest(manifest))

    # Fallback: discover directly from the Miaoda repo that hosts this script (zero hardcoded user paths)
    effective_repo = repo_root or Path(__file__).resolve().parents[4]
    repo_plugins_dir = effective_repo / ".agents" / "plugins"
    if repo_plugins_dir.is_dir():
        for child in sorted(repo_plugins_dir.iterdir()):
            if child.is_dir() and (child / "mcp_config.json").is_file():
                plugin_dirs.append(child)

    seen_dirs: set[Path] = set()
    for pdir in plugin_dirs:
        rp = pdir.resolve()
        if rp in seen_dirs:
            continue
        seen_dirs.add(rp)
        plugin_name = pdir.name
        plugin_json = pdir / "plugin.json"
        if plugin_json.is_file():
            try:
                pmeta = json.loads(plugin_json.read_text(encoding="utf-8"))
                if isinstance(pmeta, dict) and isinstance(pmeta.get("name"), str) and pmeta["name"].strip():
                    plugin_name = pmeta["name"].strip()
            except Exception:
                pass
        cfg_file = pdir / "mcp_config.json"
        try:
            cfg = json.loads(cfg_file.read_text(encoding="utf-8"))
        except Exception:
            continue
        for srv_key, srv_cfg in (cfg.get("mcpServers") or {}).items():
            if not isinstance(srv_cfg, dict):
                continue
            discovered.setdefault((plugin_name, str(srv_key)), srv_cfg)
            discovered.setdefault((plugin_name, f"{plugin_name}_{srv_key}"), srv_cfg)

    return discovered


def _lookup_plugin_server(
    plugin_servers: dict[tuple[str, str], dict[str, Any]],
    effective_server: str,
    env_name: str | None,
) -> dict[str, Any] | None:
    candidates: list[tuple[str, str]] = []
    if env_name and env_name in ENV_PLUGIN_SERVER_CANDIDATES:
        candidates.extend(ENV_PLUGIN_SERVER_CANDIDATES[env_name])
    elif effective_server in ("miaoda-procurement", "mp-prod_online", "online"):
        candidates.extend(ENV_PLUGIN_SERVER_CANDIDATES["online"])
    elif effective_server in ("miaoda-procurement-dev", "mp-dev_dev", "dev"):
        candidates.extend(ENV_PLUGIN_SERVER_CANDIDATES["dev"])
    if "_" in effective_server:
        p_name, s_name = effective_server.split("_", 1)
        candidates.append((p_name, s_name))
        candidates.append((p_name, effective_server))

    for key in candidates:
        if key in plugin_servers:
            return plugin_servers[key]
    for (_, s_name), srv in plugin_servers.items():
        if s_name == effective_server:
            return srv
    return None


def resolve_mcp_target(
    server_name: str,
    mcp_url: str | None,
    env_name: str | None = None,
    bearer_token: str | None = None,
    *,
    cwd: Path | None = None,
    global_config_path: Path | None = None,
    repo_root: Path | None = None,
) -> tuple[str, dict[str, str]]:
    headers: dict[str, str] = {
        "Content-Type": "application/json",
        "Accept": "application/json, text/event-stream",
    }
    effective_server = ENV_SERVER_MAP.get(env_name, server_name) if env_name else server_name

    resolved_url = mcp_url
    if not resolved_url:
        # 1. Prefer project-scoped plugin MCP configs (`.agents/plugins.json`, `.agents/plugins/*`, or hosting repo)
        plugin_servers = _discover_plugin_mcp_servers(cwd=cwd, repo_root=repo_root)
        srv = _lookup_plugin_server(plugin_servers, effective_server, env_name)
        if srv:
            resolved_url, cfg_headers = _extract_server_target(srv)
            headers.update(cfg_headers)

    cfg_path = global_config_path or DEFAULT_CONFIG_PATH
    if not resolved_url and cfg_path.exists():
        cfg = json.loads(cfg_path.read_text(encoding="utf-8"))
        servers = cfg.get("mcpServers", {})
        srv = None
        for alias in GLOBAL_SERVER_ALIASES.get(effective_server, [effective_server]):
            if alias in servers:
                srv = servers[alias]
                break
        # Fallback: when dev server alias is not yet configured separately and main entry is localhost
        if not srv and effective_server == "miaoda-procurement-dev":
            fallback = servers.get("miaoda-procurement") or {}
            fb_url, _ = _extract_server_target(fallback)
            if fb_url and ("localhost" in fb_url or "127.0.0.1" in fb_url):
                srv = fallback
        if srv:
            resolved_url, cfg_headers = _extract_server_target(srv)
            headers.update(cfg_headers)

    if not resolved_url:
        raise RuntimeError(
            f"MCP server '{effective_server}' not found in project plugins (.agents/plugins[.json]) "
            f"or {cfg_path}; pass --mcp-url explicitly"
        )

    tok = bearer_token or os.environ.get("MIAODA_MCP_TOKEN")
    if not tok and "Authorization" not in headers and resolved_url.startswith("https://"):
        tok = _load_mcp_remote_oauth_token(resolved_url)
    if tok and "Authorization" not in headers:
        headers["Authorization"] = tok if tok.lower().startswith("bearer ") else f"Bearer {tok}"

    return resolved_url, headers


def _parse_mcp_http_response(raw: str, content_type: str) -> dict[str, Any]:
    text = raw.strip()
    if "text/event-stream" in content_type.lower() or text.startswith("event:") or text.startswith("data:"):
        last_obj: dict[str, Any] | None = None
        for line in text.splitlines():
            line = line.strip()
            if line.startswith("data:"):
                chunk = line[5:].strip()
                if not chunk or chunk == "[DONE]":
                    continue
                try:
                    parsed = json.loads(chunk)
                    if isinstance(parsed, dict):
                        last_obj = parsed
                except Exception:
                    continue
        if last_obj is not None:
            return last_obj
    return json.loads(text)


def call_mcp_tool(url: str, headers: dict[str, str], tool_name: str, arguments: dict[str, Any]) -> Any:
    payload = {
        "jsonrpc": "2.0",
        "id": 1,
        "method": "tools/call",
        "params": {
            "name": tool_name,
            "arguments": arguments,
        },
    }
    body = json.dumps(payload, ensure_ascii=False).encode("utf-8")

    def _send(req_headers: dict[str, str]) -> tuple[str, str]:
        req = urllib.request.Request(url, data=body, headers=req_headers, method="POST")
        with urllib.request.urlopen(req, timeout=180) as resp:
            ctype = resp.headers.get("Content-Type", "")
            return resp.read().decode("utf-8"), ctype

    try:
        raw, ctype = _send(headers)
    except urllib.error.HTTPError as exc:
        if exc.code == 401 and url.startswith("https://"):
            refreshed = _refresh_mcp_remote_oauth_token(url)
            if refreshed:
                headers["Authorization"] = f"Bearer {refreshed}"
                try:
                    raw, ctype = _send(headers)
                except urllib.error.HTTPError as retry_exc:
                    detail = retry_exc.read().decode("utf-8", errors="replace")
                    raise RuntimeError(
                        f"MCP HTTP {retry_exc.code} (after OAuth refresh): {detail}；"
                        "若 refresh_token 已过期，请在 Antigravity 重连 miaoda-procurement 重新完成飞书授权"
                    ) from retry_exc
            else:
                detail = exc.read().decode("utf-8", errors="replace")
                raise RuntimeError(
                    f"MCP HTTP 401: {detail}；自动刷新 OAuth 令牌失败，请在 Antigravity 重连 miaoda-procurement 重新授权"
                ) from exc
        else:
            detail = exc.read().decode("utf-8", errors="replace")
            raise RuntimeError(f"MCP HTTP {exc.code}: {detail}") from exc

    data = _parse_mcp_http_response(raw, ctype)
    if "error" in data:
        raise RuntimeError(f"MCP JSON-RPC error: {json.dumps(data['error'], ensure_ascii=False)}")
    result = data.get("result") or {}
    if result.get("isError"):
        texts = [c.get("text", "") for c in result.get("content") or [] if isinstance(c, dict)]
        raise RuntimeError(f"MCP tool error ({tool_name}): {' | '.join(texts) or json.dumps(result, ensure_ascii=False)}")
    if "structuredContent" in result and result["structuredContent"] is not None:
        return result["structuredContent"]
    for item in result.get("content") or []:
        if isinstance(item, dict) and item.get("type") == "text":
            txt = item.get("text", "")
            try:
                return json.loads(txt)
            except Exception:
                return {"text": txt}
    return result


def sha256_file(path: Path) -> tuple[bytes, str]:
    raw = path.read_bytes()
    return raw, hashlib.sha256(raw).hexdigest()


def count_pdf_pages(pdf_path: Path) -> int:
    try:
        import pypdf  # type: ignore

        return len(pypdf.PdfReader(str(pdf_path)).pages)
    except Exception:
        pass
    try:
        import fitz  # type: ignore

        doc = fitz.open(str(pdf_path))
        try:
            return len(doc)
        finally:
            doc.close()
    except Exception:
        pass
    raise RuntimeError("Neither pypdf nor PyMuPDF (fitz) available to count PDF pages; pass --page-count")


def main() -> int:
    parser = argparse.ArgumentParser(description="Call Miaoda MCP tools cleanly with local file payloads")
    parser.add_argument(
        "--env",
        choices=["online", "prod", "dev", "local"],
        default=None,
        help="Target environment shortcut: online/prod -> miaoda-procurement, dev/local -> miaoda-procurement-dev",
    )
    parser.add_argument("--server", default="miaoda-procurement")
    parser.add_argument("--mcp-url", default=None)
    parser.add_argument("--token", default=None, help="Optional Bearer token (or set MIAODA_MCP_TOKEN)")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_orig = sub.add_parser("upload-original", help="Upload a local file via document_upload_controlled(kind=original)")
    p_orig.add_argument("--project", required=True)
    p_orig.add_argument("--file", required=True)
    p_orig.add_argument("--supplier", default=None)
    p_orig.add_argument("--file-name", default=None)
    p_orig.add_argument("--contains-price", choices=["true", "false"], default="true")
    p_orig.add_argument("--upload-request-id", default=None)
    p_orig.add_argument("--notes", default=None)

    p_prev = sub.add_parser("upload-preview", help="Upload a paginated PDF via document_upload_controlled(kind=review_preview)")
    p_prev.add_argument("--project", required=True)
    p_prev.add_argument("--document", required=True)
    p_prev.add_argument("--source-file", required=True)
    p_prev.add_argument("--pdf-file", required=True)
    p_prev.add_argument("--page-count", type=int, default=None)

    p_word = sub.add_parser(
        "upload-word",
        help="Convert .doc/.docx to paginated PDF, upload original, and register review_preview in one shot",
    )
    p_word.add_argument("--project", required=True)
    p_word.add_argument("--file", required=True)
    p_word.add_argument("--supplier", default=None)
    p_word.add_argument("--file-name", default=None)
    p_word.add_argument("--contains-price", choices=["true", "false"], default="true")
    p_word.add_argument("--upload-request-id", default=None)
    p_word.add_argument("--notes", default=None)
    p_word.add_argument("--keep-pdf-dir", default=None, help="Optional directory to keep the converted paginated PDF")
    p_word.add_argument(
        "--reuse-pdf",
        default=None,
        help="Reuse an already-converted paginated PDF (e.g. from inspect_quote_doc.py --out-dir) to skip re-rendering",
    )

    p_call = sub.add_parser("call-json", help="Call any MCP tool with JSON arguments loaded from a file")
    p_call.add_argument("--tool", required=True)
    p_call.add_argument("--args-file", required=True)

    args = parser.parse_args()
    url, headers = resolve_mcp_target(args.server, args.mcp_url, env_name=args.env, bearer_token=args.token)

    if args.cmd == "upload-original":
        fp = Path(args.file)
        if not fp.is_file():
            raise FileNotFoundError(fp)
        raw, digest = sha256_file(fp)
        file_name = args.file_name or fp.name
        file_ext = fp.suffix.lstrip(".").lower() or None
        contains_price = True if args.supplier else (args.contains_price == "true")
        tool_args: dict[str, Any] = {
            "kind": "original",
            "projectId": args.project,
            "fileName": file_name,
            "expectedSha256": digest,
            "containsPrice": contains_price,
        }
        if len(raw) <= INLINE_LIMIT_BYTES:
            tool_args["contentBase64"] = base64.b64encode(raw).decode("ascii")
        else:
            session_id, chunk_count = stage_chunks_via_mcp(
                url, headers, args.project, raw, contains_price=contains_price
            )
            tool_args["uploadSessionId"] = session_id
            tool_args["chunkCount"] = chunk_count
        if args.supplier:
            tool_args["supplierId"] = args.supplier
        if file_ext:
            tool_args["fileExt"] = file_ext
        if args.upload_request_id:
            tool_args["uploadRequestId"] = args.upload_request_id
        if args.notes:
            tool_args["notes"] = args.notes
        out = call_mcp_tool(url, headers, "document_upload_controlled", tool_args)
        print(json.dumps(out, ensure_ascii=False, indent=2))
        return 0

    if args.cmd == "upload-preview":
        src_p = Path(args.source_file)
        pdf_p = Path(args.pdf_file)
        _, src_digest = sha256_file(src_p)
        pdf_raw, _ = sha256_file(pdf_p)
        page_count = args.page_count or count_pdf_pages(pdf_p)
        tool_args = {
            "kind": "review_preview",
            "projectId": args.project,
            "documentId": args.document,
            "sourceSha256": src_digest,
            "pageCount": page_count,
        }
        if len(pdf_raw) <= INLINE_LIMIT_BYTES:
            tool_args["pdfBase64"] = base64.b64encode(pdf_raw).decode("ascii")
        else:
            session_id, chunk_count = stage_chunks_via_mcp(
                url, headers, args.project, pdf_raw, contains_price=True
            )
            tool_args["uploadSessionId"] = session_id
            tool_args["chunkCount"] = chunk_count
        out = call_mcp_tool(url, headers, "document_upload_controlled", tool_args)
        print(json.dumps(out, ensure_ascii=False, indent=2))
        return 0

    if args.cmd == "upload-word":
        fp = Path(args.file)
        if not fp.is_file():
            raise FileNotFoundError(fp)
        raw, digest = sha256_file(fp)
        file_name = args.file_name or fp.name
        file_ext = fp.suffix.lstrip(".").lower() or None
        contains_price = True if args.supplier else (args.contains_price == "true")

        def _do_upload(pdf_out_dir: Path | None, reuse_pdf: Path | None) -> dict[str, Any]:
            if reuse_pdf is not None:
                if not reuse_pdf.is_file():
                    raise FileNotFoundError(f"--reuse-pdf file not found: {reuse_pdf}")
                rendered = {
                    "pdfPath": str(reuse_pdf.resolve()),
                    "pageCount": count_pdf_pages(reuse_pdf),
                }
            else:
                from ..files.source_files import render_word_preview_pdf

                assert pdf_out_dir is not None
                rendered = render_word_preview_pdf(fp, pdf_out_dir)
            orig_args: dict[str, Any] = {
                "kind": "original",
                "projectId": args.project,
                "fileName": file_name,
                "expectedSha256": digest,
                "containsPrice": contains_price,
            }
            if len(raw) <= INLINE_LIMIT_BYTES:
                orig_args["contentBase64"] = base64.b64encode(raw).decode("ascii")
            else:
                sid, cnt = stage_chunks_via_mcp(
                    url, headers, args.project, raw, contains_price=contains_price
                )
                orig_args["uploadSessionId"] = sid
                orig_args["chunkCount"] = cnt
            if args.supplier:
                orig_args["supplierId"] = args.supplier
            if file_ext:
                orig_args["fileExt"] = file_ext
            if args.upload_request_id:
                orig_args["uploadRequestId"] = args.upload_request_id
            if args.notes:
                orig_args["notes"] = args.notes
            orig_out = call_mcp_tool(url, headers, "document_upload_controlled", orig_args)
            doc_id = orig_out.get("documentId") or orig_out.get("id")
            if not doc_id:
                raise RuntimeError(f"upload-original did not return documentId: {orig_out}")
            pdf_p = Path(rendered["pdfPath"])
            pdf_raw, _ = sha256_file(pdf_p)
            prev_args: dict[str, Any] = {
                "kind": "review_preview",
                "projectId": args.project,
                "documentId": doc_id,
                "sourceSha256": digest,
                "pageCount": int(rendered["pageCount"]),
            }
            if len(pdf_raw) <= INLINE_LIMIT_BYTES:
                prev_args["pdfBase64"] = base64.b64encode(pdf_raw).decode("ascii")
            else:
                sid, cnt = stage_chunks_via_mcp(
                    url, headers, args.project, pdf_raw, contains_price=True
                )
                prev_args["uploadSessionId"] = sid
                prev_args["chunkCount"] = cnt
            prev_out = call_mcp_tool(url, headers, "document_upload_controlled", prev_args)
            return {
                "documentId": doc_id,
                "sourceSha256": digest,
                "pageCount": int(rendered["pageCount"]),
                "pdfPath": str(pdf_p) if (args.keep_pdf_dir or reuse_pdf is not None) else None,
                "reusedPdf": reuse_pdf is not None,
                "original": orig_out,
                "preview": prev_out,
            }

        if args.reuse_pdf:
            out = _do_upload(None, Path(args.reuse_pdf))
        elif args.keep_pdf_dir:
            out = _do_upload(Path(args.keep_pdf_dir), None)
        else:
            with tempfile.TemporaryDirectory(prefix="miaoda_word_pdf_") as tmpdir:
                out = _do_upload(Path(tmpdir), None)
        print(json.dumps(out, ensure_ascii=False, indent=2))
        return 0

    if args.cmd == "call-json":
        tool_args = json.loads(Path(args.args_file).read_text(encoding="utf-8"))
        out = call_mcp_tool(url, headers, args.tool, tool_args)
        print(json.dumps(out, ensure_ascii=False, indent=2))
        return 0

    return 1


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as exc:
        print(f"[mcp_call] ERROR: {exc}", file=sys.stderr)
        raise SystemExit(1)
