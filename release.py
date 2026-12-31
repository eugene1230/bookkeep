"""Bookkeep Mobile release packager (pure standard library, never touches any ledger data).

Usage (from anywhere):
    python -B 記帳/mobile/release.py            # verify assets, stamp sw.js CACHE_NAME + PRECACHE_ASSETS
    python -B 記帳/mobile/release.py --check    # exit 1 if sw.js is stale or an asset breaks the rules
    python -B 記帳/mobile/release.py --zip out.zip   # stamp, then write an upload-ready zip

Rules enforced on every run:
  * zero external CDN / absolute URLs in <script src>, <link href>, CSS url()/@import, JS module imports
    and the web manifest (only relative paths, so https://<user>.github.io/<repo>/ works like the root);
  * sw.js keeps the safe update flow: skipWaiting() only inside the 'SKIP_WAITING' message handler.

Deploy to GitHub Pages: upload the folder contents (or the zip contents) to the repository root or
/docs. `.nojekyll` makes Pages serve every file verbatim.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import re
import sys
import zipfile
from pathlib import Path

MOBILE = Path(__file__).resolve().parent
SW = MOBILE / "sw.js"

# Not part of the precache / content hash.
NOT_ASSETS = {"sw.js", "release.py", "_headers", ".nojekyll", ".gitignore", "README.md"}
SKIP_DIRS = {"__pycache__", ".git", "node_modules", "github_quotes"}
SKIP_SUFFIXES = {".pyc", ".pyo", ".zip"}
# Not part of the upload zip.
NOT_IN_ZIP = {"release.py", ".gitignore"}

TEXT_SUFFIXES = {".html", ".js", ".css", ".webmanifest", ".json", ".svg"}
CACHE_RE = re.compile(r'const CACHE_NAME = "bk-mobile-[0-9a-z]+";')
PRECACHE_RE = re.compile(r"const PRECACHE_ASSETS = \[\n(?:.*\n)*?\];")
ABSOLUTE = re.compile(r"^(?:[a-z][a-z0-9+.-]*:|//|/)", re.I)


class ReleaseError(Exception):
    pass


def _skipped(rel: Path) -> bool:
    return any(part in SKIP_DIRS for part in rel.parts) or rel.suffix.lower() in SKIP_SUFFIXES


def _walk() -> list[Path]:
    files = []
    for path in MOBILE.rglob("*"):
        if path.is_file():
            rel = path.relative_to(MOBILE)
            if not _skipped(rel):
                files.append(rel)
    return sorted(files, key=lambda p: p.as_posix())


def asset_files() -> list[str]:
    """Deployable static assets (POSIX relative paths), sorted."""
    return [p.as_posix() for p in _walk() if p.as_posix() not in NOT_ASSETS]


def content_hash(assets: list[str]) -> str:
    digest = hashlib.sha256()
    for rel in assets:
        data = (MOBILE / rel).read_bytes()
        digest.update(rel.encode("utf-8") + b"\0" + str(len(data)).encode("ascii") + b"\0" + data)
    return digest.hexdigest()[:8]


def precache_list(assets: list[str]) -> list[str]:
    # "./" first: the start_url / navigation fallback.
    return ["./"] + [f"./{rel}" for rel in assets]


# ------------------------------------------------------------------ URL rules
def _bad_ref(ref: str) -> bool:
    ref = ref.strip()
    if not ref or ref.startswith("#") or ref.startswith("data:") or ref.startswith("blob:"):
        return False
    return bool(ABSOLUTE.match(ref))


def check_urls(assets: list[str]) -> list[str]:
    problems: list[str] = []
    for rel in assets + ["sw.js"]:
        if Path(rel).suffix.lower() not in TEXT_SUFFIXES:
            continue
        text = (MOBILE / rel).read_text(encoding="utf-8")
        refs: list[str] = []
        if rel.endswith(".html"):
            refs += re.findall(r"<script\b[^>]*\bsrc\s*=\s*[\"']([^\"']+)", text, re.I)
            refs += re.findall(r"<link\b[^>]*\bhref\s*=\s*[\"']([^\"']+)", text, re.I)
            refs += re.findall(r"<(?:img|source|iframe|audio|video)\b[^>]*\bsrc\s*=\s*[\"']([^\"']+)", text, re.I)
        if rel.endswith(".css") or rel.endswith(".html"):
            refs += re.findall(r"url\(\s*[\"']?([^\"')]+)", text, re.I)
            refs += re.findall(r"@import\s+[\"']([^\"']+)", text, re.I)
        if rel.endswith(".js"):
            refs += re.findall(r"^\s*import\b[^'\"]*?\bfrom\s*[\"']([^\"']+)", text, re.M)
            refs += re.findall(r"^\s*import\s*[\"']([^\"']+)", text, re.M)
            refs += re.findall(r"\bimport\(\s*[\"']([^\"']+)", text)
            refs += re.findall(r"\bimportScripts\(\s*[\"']([^\"']+)", text)
            refs += re.findall(r"\bserviceWorker\.register\(\s*[\"']([^\"']+)", text)
        if rel.endswith(".webmanifest"):
            manifest = json.loads(text)
            refs += [str(manifest.get(k, "")) for k in ("start_url", "scope", "id")]
            refs += [str(icon.get("src", "")) for icon in manifest.get("icons", [])]
        if rel == "sw.js":
            block = PRECACHE_RE.search(text)
            if block:
                refs += [a or b for a, b in re.findall(r"'([^']+)'|\"([^\"]+)\"", block.group(0))]
        for ref in refs:
            if _bad_ref(ref):
                problems.append(f"{rel}: non-relative or external URL {ref!r}")
        for m in re.finditer(r"<(script|link)\b[^>]*(?:src|href)\s*=\s*[\"'](?:https?:)?//", text, re.I):
            problems.append(f"{rel}: external CDN <{m.group(1)}> tag")
    return problems


def check_sw_safety(text: str) -> list[str]:
    problems = []
    calls = [m.start() for m in re.finditer(r"self\.skipWaiting\(\)", text)]
    handler = text.find("addEventListener('message'")
    if handler < 0:
        handler = text.find('addEventListener("message"')
    install = text.find("addEventListener('install'")
    if len(calls) != 1 or handler < 0 or calls[0] < handler or "SKIP_WAITING" not in text[handler:calls[0]]:
        problems.append("sw.js: self.skipWaiting() must appear exactly once, inside the SKIP_WAITING message handler")
    if install < 0 or "PRECACHE_ASSETS" not in text[install:]:
        problems.append("sw.js: install handler must precache PRECACHE_ASSETS")
    if not CACHE_RE.search(text):
        problems.append('sw.js: missing `const CACHE_NAME = "bk-mobile-<hash>";`')
    if not PRECACHE_RE.search(text):
        problems.append("sw.js: missing `const PRECACHE_ASSETS = [ ... ];` block")
    return problems


def stamped_sw(text: str, assets: list[str]) -> tuple[str, str]:
    name = f"bk-mobile-{content_hash(assets)}"
    body = "".join(f"  '{url}',\n" for url in precache_list(assets))
    text = CACHE_RE.sub(f'const CACHE_NAME = "{name}";', text, count=1)
    text = PRECACHE_RE.sub(lambda _m: f"const PRECACHE_ASSETS = [\n{body}];", text, count=1)
    return text, name


def build_zip(out: Path) -> int:
    out = out.resolve()
    files = [p for p in _walk() if p.as_posix() not in NOT_IN_ZIP]
    out.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(out, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for rel in files:
            info = zipfile.ZipInfo(rel.as_posix(), date_time=(2026, 1, 1, 0, 0, 0))
            info.compress_type = zipfile.ZIP_DEFLATED
            info.external_attr = 0o644 << 16
            zf.writestr(info, (MOBILE / rel).read_bytes())
    return len(files)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Stamp sw.js and package Bookkeep Mobile for static hosting.")
    parser.add_argument("--check", action="store_true", help="verify only; exit 1 when sw.js is out of date")
    parser.add_argument("--zip", metavar="OUT", help="also write an upload-ready zip to OUT")
    args = parser.parse_args(argv)
    if args.check and args.zip:
        parser.error("--check and --zip cannot be combined")

    assets = asset_files()
    if "index.html" not in assets:
        print("ERROR: index.html not found next to release.py", file=sys.stderr)
        return 1
    current = SW.read_text(encoding="utf-8")
    problems = check_urls(assets) + check_sw_safety(current)
    if problems:
        print("ERROR:\n  " + "\n  ".join(problems), file=sys.stderr)
        return 1

    expected, name = stamped_sw(current, assets)
    if args.check:
        if expected != current:
            have = CACHE_RE.search(current).group(0)
            print(f"ERROR: sw.js is out of date ({have} → {name}, {len(assets)} assets). "
                  f"Run: python -B {Path(__file__).name}", file=sys.stderr)
            return 1
        print(f"OK: sw.js up to date · {name} · {len(assets) + 1} precache entries")
        return 0

    if expected != current:
        SW.write_bytes(expected.encode("utf-8"))
        print(f"Stamped sw.js · {name} · {len(assets) + 1} precache entries")
    else:
        print(f"sw.js already up to date · {name}")
    if args.zip:
        count = build_zip(Path(args.zip))
        print(f"Wrote {args.zip} ({count} files; upload its contents to GitHub Pages / Cloudflare Pages)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
