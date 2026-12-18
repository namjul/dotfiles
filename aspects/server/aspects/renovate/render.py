#!/usr/bin/env python3
"""Render a Renovate JSON report into a static HTML page for renovate.homelab.xyz."""

from __future__ import annotations

import argparse
import html
import json
import os
import re
import sys
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

SEVERITY_ORDER = {
    "major": 0,
    "minor": 1,
    "patch": 2,
    "digest": 3,
}

IGNORED_SKIP_REASONS = {
    "contains-variable",
    "unspecified-version",
    "invalid-value",
}

MAX_RELEASES_PER_UPDATE = 5
MAX_RELEASE_BODY_CHARS = 3500

# Fallback GitHub repos for Docker Hub images without OCI source labels.
SOURCE_URL_OVERRIDES = {
    "docker.io/actualbudget/actual-server": "https://github.com/actualbudget/actual",
    "docker.io/coredns/coredns": "https://github.com/coredns/coredns",
}


def aspect_from_path(package_file: str) -> tuple[str, str]:
    parts = package_file.split("/")
    if len(parts) >= 4 and parts[:3] == ["aspects", "server", "aspects"]:
        return parts[3], "/".join(parts[4:])
    if len(parts) >= 3 and parts[0] == "aspects":
        return parts[1], "/".join(parts[2:])
    if package_file.startswith("aspects/server/"):
        return "server", package_file.removeprefix("aspects/server/")
    if "/" not in package_file and package_file:
        return "server", package_file
    return package_file, ""


def safe_url(value: Any) -> str:
    if isinstance(value, str) and value.startswith(("https://", "http://")):
        return value
    return ""


def github_repo_slug(source_url: str) -> str:
    url = source_url.rstrip("/")
    if url.startswith("https://github.com/"):
        parts = url.removeprefix("https://github.com/").split("/")
        if len(parts) == 2 and parts[0] and parts[1]:
            return f"{parts[0]}/{parts[1]}"
    return ""


def releases_url(source_url: str) -> str:
    slug = github_repo_slug(source_url)
    return f"https://github.com/{slug}/releases" if slug else ""


def parse_semver_tuple(raw: str) -> tuple[int, ...] | None:
    text = raw.strip()
    if not text:
        return None
    match = re.search(r"(\d+(?:\.\d+){1,3})", text)
    if not match:
        return None
    return tuple(int(part) for part in match.group(1).split("."))


def pad_tuple(ver: tuple[int, ...], width: int) -> tuple[int, ...]:
    return ver + (0,) * (width - len(ver))


def version_in_range(tag: str, current: str, target: str) -> bool:
    t = parse_semver_tuple(tag)
    c = parse_semver_tuple(current)
    n = parse_semver_tuple(target)
    if t is None or n is None:
        return tag.lstrip("v") == target.lstrip("v")
    width = max(len(t), len(n), len(c) if c is not None else 0)
    tp = pad_tuple(t, width)
    np = pad_tuple(n, width)
    if tp > np:
        return False
    if c is not None:
        return tp > pad_tuple(c, width)
    return tp == np


def fetch_github_releases(slug: str, token: str = "") -> list[dict[str, Any]]:
    url = f"https://api.github.com/repos/{slug}/releases?per_page=30"
    headers = {
        "Accept": "application/vnd.github+json",
        "User-Agent": "homelab-renovate-render",
    }
    if token:
        headers["Authorization"] = f"Bearer {token}"
    req = urllib.request.Request(url, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            data = json.loads(resp.read().decode("utf-8"))
            return data if isinstance(data, list) else []
    except (urllib.error.URLError, TimeoutError, json.JSONDecodeError, OSError) as exc:
        print(f"render.py: skipping release notes for {slug}: {exc}", file=sys.stderr)
        return []


def select_release_notes(
    releases: list[dict[str, Any]],
    current: str,
    target: str,
) -> list[dict[str, str]]:
    matched: list[dict[str, str]] = []
    for rel in releases:
        if not isinstance(rel, dict):
            continue
        if rel.get("draft") or rel.get("prerelease"):
            continue
        tag = str(rel.get("tag_name") or "")
        if not tag or not version_in_range(tag, current, target):
            continue
        body = str(rel.get("body") or "").strip()
        if not body:
            continue
        matched.append(
            {
                "tag": tag,
                "name": str(rel.get("name") or tag),
                "url": safe_url(rel.get("html_url")),
                "date": format_date(rel.get("published_at")),
                "body": body,
            }
        )
        if len(matched) >= MAX_RELEASES_PER_UPDATE:
            break
    return matched


def format_inline_md(escaped_text: str) -> str:
    text = re.sub(
        r"\[([^\]]+)\]\((https?://[^)\s]+)\)",
        lambda m: f'<a href="{m.group(2)}" rel="noreferrer">{m.group(1)}</a>',
        escaped_text,
    )
    text = re.sub(r"`([^`]+)`", r"<code>\1</code>", text)
    text = re.sub(r"\*\*([^*]+)\*\*", r"<strong>\1</strong>", text)
    return text


def render_markdown_safe(body: str, full_url: str) -> str:
    truncated = False
    text = body.replace("\r\n", "\n").strip()
    if len(text) > MAX_RELEASE_BODY_CHARS:
        text = text[:MAX_RELEASE_BODY_CHARS].rsplit("\n", 1)[0].rstrip()
        truncated = True

    out: list[str] = []
    in_list = False
    in_code = False
    code_lines: list[str] = []

    def close_list() -> None:
        nonlocal in_list
        if in_list:
            out.append("</ul>")
            in_list = False

    for raw_line in text.split("\n"):
        if raw_line.strip().startswith("```"):
            close_list()
            if in_code:
                out.append(f"<pre><code>{html.escape(chr(10).join(code_lines))}</code></pre>")
                code_lines = []
                in_code = False
            else:
                in_code = True
            continue
        if in_code:
            code_lines.append(raw_line)
            continue

        stripped = raw_line.strip()
        if not stripped:
            close_list()
            continue

        heading = re.match(r"^#{1,6}\s+(.*)$", stripped)
        if heading:
            close_list()
            out.append(f"<h4>{format_inline_md(html.escape(heading.group(1), quote=True))}</h4>")
            continue

        bullet = re.match(r"^[-*+]\s+(.*)$", stripped)
        if bullet:
            if not in_list:
                out.append("<ul>")
                in_list = True
            out.append(f"<li>{format_inline_md(html.escape(bullet.group(1), quote=True))}</li>")
            continue

        close_list()
        out.append(f"<p>{format_inline_md(html.escape(stripped, quote=True))}</p>")

    if in_code and code_lines:
        out.append(f"<pre><code>{html.escape(chr(10).join(code_lines))}</code></pre>")
    close_list()

    if truncated and full_url:
        out.append(
            f'<p class="muted"><a href="{html.escape(full_url, quote=True)}" rel="noreferrer">Read full release notes &rarr;</a></p>'
        )
    elif truncated:
        out.append('<p class="muted">&hellip;</p>')

    return "\n".join(out)


def format_date(timestamp: Any) -> str:
    if not isinstance(timestamp, str) or not timestamp:
        return ""
    try:
        parsed = datetime.fromisoformat(timestamp.replace("Z", "+00:00"))
        return parsed.strftime("%Y-%m-%d")
    except ValueError:
        return timestamp[:10]


def normalize_repo_web_url(repo_url: str) -> str:
    url = repo_url.strip()
    if url.endswith(".git"):
        url = url[:-4]
    return safe_url(url)


def extract_entries(
    report: dict[str, Any],
) -> tuple[list[dict[str, Any]], list[dict[str, str]], list[dict[str, str]], list[str]]:
    updates: list[dict[str, Any]] = []
    up_to_date: list[dict[str, str]] = []
    skipped: list[dict[str, str]] = []

    repositories = report.get("repositories")
    if isinstance(repositories, dict):
        for repo_data in repositories.values():
            if not isinstance(repo_data, dict):
                continue
            package_files = repo_data.get("packageFiles")
            if not isinstance(package_files, dict):
                continue
            for manager, files in package_files.items():
                if not isinstance(files, list):
                    continue
                for file_entry in files:
                    if not isinstance(file_entry, dict):
                        continue
                    package_file = str(file_entry.get("packageFile") or "")
                    aspect, short_file = aspect_from_path(package_file)
                    deps = file_entry.get("deps")
                    if not isinstance(deps, list):
                        continue
                    for dep in deps:
                        if not isinstance(dep, dict):
                            continue
                        skip_reason = str(dep.get("skipReason") or "")
                        dep_name = str(dep.get("depName") or dep.get("packageName") or "")
                        current = str(dep.get("currentValue") or dep.get("currentVersion") or "")
                        current_version = str(dep.get("currentVersion") or current)
                        if skip_reason in IGNORED_SKIP_REASONS or not dep_name:
                            continue
                        if skip_reason and current == "latest":
                            continue

                        datasource = str(dep.get("datasource") or manager)
                        source_url = safe_url(dep.get("sourceUrl")) or SOURCE_URL_OVERRIDES.get(dep_name, "")
                        link = source_url or safe_url(dep.get("homepage"))
                        rel_url = releases_url(source_url)
                        slug = github_repo_slug(source_url)
                        dep_updates = dep.get("updates")

                        if isinstance(dep_updates, list) and dep_updates:
                            for upd in dep_updates:
                                if not isinstance(upd, dict):
                                    continue
                                new_val = str(upd.get("newValue") or upd.get("newVersion") or "")
                                new_version = str(upd.get("newVersion") or new_val)
                                update_type = str(upd.get("updateType") or "update")
                                updates.append(
                                    {
                                        "aspect": aspect,
                                        "file": short_file or package_file,
                                        "package_file": package_file,
                                        "dep": dep_name,
                                        "link": link,
                                        "releases": rel_url,
                                        "github_slug": slug,
                                        "current": current,
                                        "current_version": current_version,
                                        "new": new_val,
                                        "new_version": new_version,
                                        "type": update_type,
                                        "released": format_date(upd.get("releaseTimestamp")),
                                        "datasource": datasource,
                                        "notes": [],
                                    }
                                )
                        elif skip_reason:
                            skipped.append(
                                {
                                    "aspect": aspect,
                                    "file": short_file or package_file,
                                    "package_file": package_file,
                                    "dep": dep_name,
                                    "link": link,
                                    "current": current,
                                    "reason": skip_reason,
                                }
                            )
                        else:
                            up_to_date.append(
                                {
                                    "aspect": aspect,
                                    "file": short_file or package_file,
                                    "package_file": package_file,
                                    "dep": dep_name,
                                    "link": link,
                                    "current": current,
                                    "datasource": datasource,
                                }
                            )

    updates.sort(
        key=lambda row: (
            SEVERITY_ORDER.get(row["type"], 99),
            row["aspect"],
            row["dep"],
            row["new"],
        )
    )
    up_to_date.sort(key=lambda row: (row["aspect"], row["dep"], row["file"]))
    skipped.sort(key=lambda row: (row["aspect"], row["dep"], row["file"]))

    problems: list[str] = []
    raw_problems = report.get("problems")
    if isinstance(raw_problems, list):
        for item in raw_problems:
            if isinstance(item, dict):
                topic = item.get("topic") or item.get("name") or "problem"
                message = item.get("message") or json.dumps(item)
                problems.append(f"{topic}: {message}")
            else:
                problems.append(str(item))

    return updates, up_to_date, skipped, problems


def attach_release_notes(updates: list[dict[str, Any]], token: str = "") -> None:
    cache: dict[str, list[dict[str, Any]]] = {}
    for row in updates:
        slug = row.get("github_slug", "")
        if not slug:
            continue
        if slug not in cache:
            cache[slug] = fetch_github_releases(slug, token=token)
        row["notes"] = select_release_notes(
            cache[slug],
            row["current_version"],
            row["new_version"],
        )


def render_dep_cell(dep: str, link: str) -> str:
    escaped = html.escape(dep)
    if link:
        return f'<a href="{html.escape(link, quote=True)}" rel="noreferrer">{escaped}</a>'
    return escaped


def render_notes_row(notes: list[dict[str, str]]) -> str:
    blocks = []
    for rel in notes:
        title = html.escape(rel["name"])
        date = f' <span class="muted">({html.escape(rel["date"])})</span>' if rel["date"] else ""
        if rel["url"]:
            heading = f'<a href="{html.escape(rel["url"], quote=True)}" rel="noreferrer"><strong>{title}</strong></a>{date}'
        else:
            heading = f"<strong>{title}</strong>{date}"
        body_html = render_markdown_safe(rel["body"], rel["url"])
        blocks.append(f'<article class="release"><div class="release-head">{heading}</div>{body_html}</article>')

    label = "Release notes" if len(notes) == 1 else f"Release notes ({len(notes)} releases)"
    return (
        '<tr class="notes-row"><td colspan="5">'
        f'<details class="notes"><summary>{label}</summary>'
        f'<div class="notes-body">{"".join(blocks)}</div>'
        "</details></td></tr>"
    )


def render_html(
    updates: list[dict[str, Any]],
    up_to_date: list[dict[str, str]],
    skipped: list[dict[str, str]],
    problems: list[str],
    *,
    generated_at: str,
    repo_web_url: str,
    commit: str,
) -> str:
    checked_count = len(
        {(r["package_file"], r["dep"]) for r in updates}
        | {(r["package_file"], r["dep"]) for r in up_to_date}
    )
    update_count = len(updates)

    if update_count == 0:
        headline = "All checked dependencies are up to date."
    elif update_count == 1:
        headline = "1 update available."
    else:
        headline = f"{update_count} updates available."

    skipped_meta = f" ({len(skipped)} skipped)" if skipped else ""

    commit_html = ""
    if commit:
        short_sha = html.escape(commit[:8])
        if repo_web_url:
            commit_url = html.escape(f"{repo_web_url}/commit/{commit}", quote=True)
            commit_html = f' &middot; commit <a href="{commit_url}" rel="noreferrer"><code>{short_sha}</code></a>'
        else:
            commit_html = f" &middot; commit <code>{short_sha}</code>"

    problems_section = ""
    if problems:
        items = "".join(f"<li>{html.escape(p)}</li>" for p in problems)
        problems_section = f"""
<section class="problems">
<h2>Problems ({len(problems)})</h2>
<ul>{items}</ul>
</section>"""

    if updates:
        rows = []
        for row in updates:
            badge_cls = row["type"] if row["type"] in SEVERITY_ORDER else "other"
            released = html.escape(row["released"]) if row["released"] else "&mdash;"
            rel_link = (
                f' <a class="sub" href="{html.escape(row["releases"], quote=True)}" rel="noreferrer">releases</a>'
                if row["releases"]
                else ""
            )
            has_notes = bool(row.get("notes"))
            row_cls = ' class="has-notes"' if has_notes else ""
            rows.append(
                f"<tr{row_cls}>"
                f"<td><strong>{html.escape(row['aspect'])}</strong><div class=\"sub\"><code>{html.escape(row['file'])}</code></div></td>"
                f"<td>{render_dep_cell(row['dep'], row['link'])}{rel_link}</td>"
                f"<td><code>{html.escape(row['current'])}</code> &rarr; <code>{html.escape(row['new'])}</code></td>"
                f"<td><span class=\"badge {badge_cls}\">{html.escape(row['type'])}</span></td>"
                f"<td class=\"muted\">{released}</td>"
                "</tr>"
            )
            if has_notes:
                rows.append(render_notes_row(row["notes"]))
        updates_section = f"""
<section>
<h2>Available updates ({update_count})</h2>
<div class="table-wrap">
<table>
<thead>
<tr><th>Aspect</th><th>Dependency</th><th>Version</th><th>Type</th><th>Released</th></tr>
</thead>
<tbody>
{"".join(rows)}
</tbody>
</table>
</div>
</section>"""
    else:
        updates_section = """
<section>
<h2>Available updates</h2>
<p class="muted">None.</p>
</section>"""

    up_to_date_rows = []
    for row in up_to_date:
        up_to_date_rows.append(
            "<tr>"
            f"<td>{html.escape(row['aspect'])}<div class=\"sub\"><code>{html.escape(row['file'])}</code></div></td>"
            f"<td>{render_dep_cell(row['dep'], row['link'])}</td>"
            f"<td><code>{html.escape(row['current'])}</code></td>"
            f"<td class=\"muted\">{html.escape(row['datasource'])}</td>"
            "</tr>"
        )

    up_to_date_section = f"""
<details>
<summary>Up to date ({len(up_to_date)})</summary>
<div class="table-wrap">
<table>
<thead>
<tr><th>Aspect</th><th>Dependency</th><th>Version</th><th>Source</th></tr>
</thead>
<tbody>
{"".join(up_to_date_rows)}
</tbody>
</table>
</div>
</details>"""

    skipped_section = ""
    if skipped:
        skipped_rows = []
        for row in skipped:
            skipped_rows.append(
                "<tr>"
                f"<td>{html.escape(row['aspect'])}<div class=\"sub\"><code>{html.escape(row['file'])}</code></div></td>"
                f"<td>{render_dep_cell(row['dep'], row['link'])}</td>"
                f"<td><code>{html.escape(row['current'])}</code></td>"
                f"<td class=\"muted\"><code>{html.escape(row['reason'])}</code></td>"
                "</tr>"
            )
        skipped_section = f"""
<details>
<summary>Skipped ({len(skipped)})</summary>
<div class="table-wrap">
<table>
<thead>
<tr><th>Aspect</th><th>Dependency</th><th>Version</th><th>Reason</th></tr>
</thead>
<tbody>
{"".join(skipped_rows)}
</tbody>
</table>
</div>
</details>"""

    return f"""<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>renovate &middot; homelab</title>
<style>
:root {{ color-scheme: light dark; font-family: system-ui, sans-serif; }}
body {{ margin: 0; padding: 2rem 1.25rem; line-height: 1.5; }}
main {{ max-width: 60rem; margin: 0 auto; }}
header {{ margin-bottom: 1.5rem; }}
h1 {{ margin: 0 0 0.25rem; font-size: 1.5rem; }}
h2 {{ font-size: 1.1rem; margin: 1.75rem 0 0.75rem; }}
.meta {{ margin: 0; font-size: 0.9rem; opacity: 0.75; }}
.table-wrap {{ overflow-x: auto; }}
table {{ width: 100%; border-collapse: collapse; font-size: 0.92rem; }}
th, td {{ text-align: left; padding: 0.5rem 0.65rem; border-bottom: 1px solid color-mix(in srgb, currentColor 14%, transparent); vertical-align: top; }}
th {{ font-weight: 600; font-size: 0.82rem; opacity: 0.75; }}
tr.has-notes td {{ border-bottom: none; padding-bottom: 0.25rem; }}
tr.notes-row td {{ padding-top: 0; padding-bottom: 0.65rem; }}
code {{ font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.88em; }}
.sub {{ font-size: 0.78rem; opacity: 0.65; }}
.muted {{ opacity: 0.7; }}
.badge {{ display: inline-block; padding: 0.1rem 0.45rem; border-radius: 0.3rem; font-size: 0.78rem; font-weight: 600; }}
.badge.major {{ background: color-mix(in srgb, #e5534b 22%, transparent); color: #e5534b; }}
.badge.minor {{ background: color-mix(in srgb, #d29922 22%, transparent); color: #c69026; }}
.badge.patch {{ background: color-mix(in srgb, #3fb950 20%, transparent); color: #3fb950; }}
.badge.digest, .badge.other {{ background: color-mix(in srgb, currentColor 12%, transparent); }}
.problems {{ margin: 1.25rem 0; padding: 0.75rem 1rem; border-radius: 0.4rem; background: color-mix(in srgb, #e5534b 12%, transparent); }}
.problems h2 {{ margin-top: 0; }}
details {{ margin-top: 1.25rem; }}
summary {{ cursor: pointer; font-weight: 600; font-size: 1rem; padding: 0.25rem 0; }}
details.notes {{ margin-top: 0; }}
details.notes summary {{ font-size: 0.82rem; font-weight: 500; opacity: 0.75; padding: 0.1rem 0; }}
.notes-body {{ margin-top: 0.5rem; padding: 0.75rem 1rem; border-left: 2px solid color-mix(in srgb, currentColor 20%, transparent); font-size: 0.86rem; }}
.release + .release {{ margin-top: 1rem; padding-top: 0.85rem; border-top: 1px solid color-mix(in srgb, currentColor 12%, transparent); }}
.release-head {{ margin-bottom: 0.35rem; }}
.release h4 {{ margin: 0.6rem 0 0.25rem; font-size: 0.86rem; }}
.release p {{ margin: 0.3rem 0; }}
.release ul {{ margin: 0.3rem 0; padding-left: 1.25rem; }}
.release pre {{ overflow-x: auto; padding: 0.5rem; border-radius: 0.3rem; background: color-mix(in srgb, currentColor 8%, transparent); }}
footer {{ margin-top: 2.5rem; font-size: 0.8rem; opacity: 0.65; }}
</style>
</head>
<body>
<main>
<header>
<h1>Homelab Updates</h1>
<p class="meta">{html.escape(headline)} Checked {checked_count} dependencies{html.escape(skipped_meta)} &middot; {html.escape(generated_at)}{commit_html}</p>
</header>{problems_section}{updates_section}{up_to_date_section}{skipped_section}
<footer>
<a href="report.json">report.json</a>
</footer>
</main>
</body>
</html>
"""


def main() -> None:
    parser = argparse.ArgumentParser(description="Render Renovate JSON report to HTML")
    parser.add_argument("--report", required=True, help="Path to Renovate JSON report")
    parser.add_argument("--output", required=True, help="Output HTML file path")
    parser.add_argument("--repo-url", default="", help="Repository HTTPS URL for commit link")
    parser.add_argument("--commit", default="", help="Scanned git commit SHA")
    parser.add_argument("--generated-at", default="", help="Override timestamp label")
    parser.add_argument("--no-fetch-notes", action="store_true", help="Skip fetching GitHub release notes")
    args = parser.parse_args()

    report_path = Path(args.report)
    output_path = Path(args.output)
    report = json.loads(report_path.read_text(encoding="utf-8"))

    generated_at = args.generated_at or datetime.now(timezone.utc).astimezone().strftime("%Y-%m-%d %H:%M %Z")
    updates, up_to_date, skipped, problems = extract_entries(report)
    if not args.no_fetch_notes:
        token = os.environ.get("GITHUB_COM_TOKEN") or os.environ.get("RENOVATE_TOKEN") or ""
        attach_release_notes(updates, token=token)

    page = render_html(
        updates,
        up_to_date,
        skipped,
        problems,
        generated_at=generated_at,
        repo_web_url=normalize_repo_web_url(args.repo_url),
        commit=args.commit.strip(),
    )

    output_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = output_path.with_name(f".{output_path.name}.tmp")
    tmp_path.write_text(page, encoding="utf-8")
    os.chmod(tmp_path, 0o644)
    os.replace(tmp_path, output_path)


if __name__ == "__main__":
    main()
