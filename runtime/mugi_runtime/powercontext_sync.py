"""Sync mugi's shared Markdown memory into PowerContext Atomic Memory.

The script is intentionally small and stdlib-only so it can run on the mugi
execution host. It imports only shared rules/facts; per-user files, diaries,
state JSON, exports, archives and sandbox files are never read.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import sys
import urllib.error
import urllib.request
from dataclasses import dataclass
from pathlib import Path
from typing import Any

MAX_BYTES = 8000
INCLUDE_FILES = (
    "MEMORY.md",
    "files/misskey-social/PLAYBOOK.md",
    "files/misskey-social/persona.md",
    "files/misskey-social/feedback.md",
)
INCLUDE_GLOBS = ("repos/*.md", "services/*.md")
SECRET_PATTERNS = (
    re.compile(r"(?i)(api[_-]?key|access[_-]?token|refresh[_-]?token|secret|password)\s*[:=]\s*\S{8,}"),
    re.compile(r"\b(ghp_[A-Za-z0-9]{20,}|sk-[A-Za-z0-9_-]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,})\b"),
    re.compile(r"\beyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}\b"),
)


@dataclass
class Record:
    source_key: str
    path: str
    section: str
    kind: str
    text: str
    description: str
    text_sha: str


def _sha(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def _slug(text: str) -> str:
    value = re.sub(r"[^0-9A-Za-z_-]+", "-", text.strip()).strip("-").lower()
    return value[:48] or "root"


def _has_secret(text: str) -> bool:
    return any(pattern.search(text) for pattern in SECRET_PATTERNS)


def _kind_for(text: str) -> str:
    lowered = text.lower()
    if any(word in text for word in ("禁止", "しない", "してはいけない", "制限", "権限")) or any(
        word in lowered for word in ("must not", "never")
    ):
        return "constraint"
    if any(word in text for word in ("決定", "方針", "判断", "承認", "approval")):
        return "decision"
    if any(word in lowered for word in ("prefer", "style", "口調", "呼び", "好み", "希望", "話し方")):
        return "preference"
    return "fact"


def _split_text(text: str) -> list[str]:
    if len(text.encode("utf-8")) <= MAX_BYTES:
        return [text]
    parts: list[str] = []
    current = ""
    for line in text.splitlines():
        candidate = f"{current}\n{line}".strip() if current else line
        if len(candidate.encode("utf-8")) <= MAX_BYTES:
            current = candidate
            continue
        if current:
            parts.append(current)
        current = line
    if current:
        parts.append(current)
    return parts


def _relative_files(memory_dir: Path) -> list[Path]:
    files = [memory_dir / name for name in INCLUDE_FILES]
    for pattern in INCLUDE_GLOBS:
        files.extend(sorted(memory_dir.glob(pattern)))
    return [path for path in files if path.is_file()]


def collect_records(memory_dir: Path) -> list[Record]:
    records: list[Record] = []
    for path in _relative_files(memory_dir):
        rel = path.relative_to(memory_dir).as_posix()
        raw = path.read_text(encoding="utf-8")
        lines = raw.splitlines()
        section = "root"
        section_no = 0
        section_index = 0
        current: list[str] = []
        current_kind: str | None = None
        in_fence = False

        def flush() -> None:
            nonlocal current, current_kind, section_index
            if not current:
                return
            text = "\n".join(line.rstrip() for line in current).strip()
            current = []
            current_kind = None
            if len(text) < 8 or _has_secret(text):
                return
            section_index += 1
            for part_index, part in enumerate(_split_text(text), start=1):
                suffix = f":part{part_index}" if part_index > 1 else ""
                section_key = f"{section_no}-{_slug(section)}"
                key = f"{rel}:{section_key}:{section_index}{suffix}"
                description = f"mugi:{rel}:{section_key}:{section_index}{suffix}"[:200]
                records.append(
                    Record(
                        source_key=key,
                        path=rel,
                        section=section,
                        kind=_kind_for(part),
                        text=part,
                        description=description,
                        text_sha=_sha(part),
                    )
                )

        for line in lines:
            stripped = line.strip()
            if stripped.startswith("```"):
                flush()
                in_fence = not in_fence
                continue
            if in_fence:
                continue
            if stripped.startswith("#"):
                flush()
                heading = stripped.lstrip("#").strip()
                if heading:
                    section = heading
                    section_no += 1
                    section_index = 0
                continue
            if not stripped:
                flush()
                continue
            bullet = re.match(r"^(\s*)(?:[-*]|\d+\.)\s+(.*)$", line)
            if bullet:
                indent = len(bullet.group(1))
                content = bullet.group(2).strip()
                if indent >= 2 and current:
                    current.append(f"- {content}")
                else:
                    flush()
                    current = [content]
                    current_kind = _kind_for(content)
                continue
            if current is not None and line.startswith((" ", "\t")) and current:
                current.append(stripped)
                continue
            flush()
            current = [stripped]
            current_kind = _kind_for(stripped)
        flush()
    return records


def _request(
    method: str,
    url: str,
    body: dict[str, Any] | None = None,
    headers: dict[str, str] | None = None,
) -> tuple[int, dict[str, str], Any]:
    data = json.dumps(body, ensure_ascii=False).encode("utf-8") if body is not None else None
    request_headers = {"Content-Type": "application/json"}
    if headers:
        request_headers.update(headers)
    request = urllib.request.Request(url, data=data, headers=request_headers, method=method)
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            raw = response.read().decode("utf-8")
            return response.status, {k.lower(): v for k, v in response.headers.items()}, json.loads(raw) if raw else None
    except urllib.error.HTTPError as error:
        raw = error.read().decode("utf-8", "replace")
        raise RuntimeError(f"{method} {url} -> HTTP {error.code}: {raw[:400]}") from error


def _load_manifest(path: Path) -> dict[str, Any]:
    if not path.is_file():
        return {"version": 1, "entries": {}}
    data = json.loads(path.read_text(encoding="utf-8"))
    data.setdefault("entries", {})
    return data


def _save_manifest(path: Path, manifest: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_suffix(path.suffix + ".tmp")
    temp.write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
    os.replace(temp, path)


def _list_existing(base_url: str, scope_id: str) -> dict[tuple[str, str], str]:
    existing: dict[tuple[str, str], str] = {}
    cursor: str | None = None
    while True:
        body: dict[str, Any] = {"scope_id": scope_id, "limit": 100}
        if cursor:
            body["cursor"] = cursor
        _, _, payload = _request("POST", f"{base_url}/v1/memory/entries/list", body)
        for entry in payload.get("entries", []):
            artifact = entry.get("artifact", {})
            artifact_id = artifact.get("artifact_id")
            if artifact_id:
                existing[(_sha(entry.get("text", "")), entry.get("kind", ""))] = artifact_id
        cursor = payload.get("next_cursor")
        if not cursor:
            return existing


def sync(
    memory_dir: Path,
    base_url: str,
    scope_id: str,
    manifest_path: Path,
    dry_run: bool = False,
    update: bool = False,
) -> dict[str, int]:
    records = collect_records(memory_dir)
    manifest = _load_manifest(manifest_path)
    entries = manifest["entries"]
    existing = {} if dry_run else _list_existing(base_url, scope_id)
    counts = {"records": len(records), "created": 0, "updated": 0, "skipped": 0, "failed": 0}
    if dry_run:
        for record in records:
            print(f"{record.kind}\t{record.description}\t{record.text[:80].replace(chr(10), ' ')}")
        return counts
    for record in records:
        entry = entries.get(record.source_key)
        if entry and entry.get("text_sha") == record.text_sha:
            counts["skipped"] += 1
            continue
        try:
            if entry and update:
                artifact_id = entry["artifact_id"]
                _, headers, _ = _request(
                    "GET",
                    f"{base_url}/v1/scopes/{scope_id}/artifacts/atomic-memory/{artifact_id}",
                )
                etag = headers.get("etag")
                if not etag:
                    raise RuntimeError("missing ETag from artifact GET")
                _, response_headers, payload = _request(
                    "PUT",
                    f"{base_url}/v1/scopes/{scope_id}/artifacts/atomic-memory/{artifact_id}",
                    {
                        "content": {
                            "schema": "powercontext.atomic-memory.v1",
                            "kind": record.kind,
                            "text": record.text,
                            "description": record.description,
                        }
                    },
                    {"If-Match": etag},
                )
                counts["updated"] += 1
                entries[record.source_key] = {
                    "artifact_id": artifact_id,
                    "description": record.description,
                    "text_sha": record.text_sha,
                    "path": record.path,
                    "section": record.section,
                    "etag": response_headers.get("etag"),
                    "updated_at": payload.get("updated_at") if isinstance(payload, dict) else None,
                }
            else:
                duplicate = existing.get((record.text_sha, record.kind))
                if duplicate and not entry:
                    entries[record.source_key] = {
                        "artifact_id": duplicate,
                        "description": record.description,
                        "text_sha": record.text_sha,
                        "path": record.path,
                        "section": record.section,
                    }
                    counts["skipped"] += 1
                    continue
                _, response_headers, payload = _request(
                    "POST",
                    f"{base_url}/v1/memory/remember",
                    {
                        "scope_id": scope_id,
                        "kind": record.kind,
                        "text": record.text,
                        "description": record.description,
                        "expected_revision": None,
                    },
                )
                artifact_id = payload["records"][0]["artifact"]["artifact_id"]
                counts["created"] += 1
                entries[record.source_key] = {
                    "artifact_id": artifact_id,
                    "description": record.description,
                    "text_sha": record.text_sha,
                    "path": record.path,
                    "section": record.section,
                    "etag": response_headers.get("etag"),
                }
            _save_manifest(manifest_path, manifest)
        except Exception as error:  # noqa: BLE001 - report per-record failure and continue
            counts["failed"] += 1
            print(f"failed {record.description}: {error}", file=sys.stderr)
    manifest["scope_id"] = scope_id
    _save_manifest(manifest_path, manifest)
    return counts


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--memory-dir", default=str(Path.home() / "mugi/mugi-memory"))
    parser.add_argument("--base-url", default=os.environ.get("POWERCONTEXT_DSH_BASE_URL", "http://127.0.0.1:8000"))
    parser.add_argument("--scope-id", default=os.environ.get("POWERCONTEXT_DSH_SCOPE_ID", ""))
    parser.add_argument(
        "--manifest",
        default=str(Path.home() / ".local/state/mugi/powercontext-manifest.json"),
    )
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--update", action="store_true", help="replace changed memories via If-Match")
    args = parser.parse_args(argv)
    if not args.scope_id and not args.dry_run:
        parser.error("--scope-id or POWERCONTEXT_DSH_SCOPE_ID is required")
    counts = sync(
        Path(args.memory_dir),
        args.base_url.rstrip("/"),
        args.scope_id,
        Path(args.manifest),
        dry_run=args.dry_run,
        update=args.update,
    )
    print(json.dumps(counts, ensure_ascii=False))
    return 1 if counts["failed"] else 0


if __name__ == "__main__":
    raise SystemExit(main())
