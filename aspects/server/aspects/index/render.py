#!/usr/bin/env python3
"""Render a deterministic minimal Glance config for active homelab web aspects."""

from __future__ import annotations

import argparse
import math
import re
import sys
from dataclasses import dataclass
from pathlib import Path

CADDY_SITE_RE = re.compile(r"^([A-Za-z0-9._\-\{\}\s]+?)\s*\{\s*$")
VAR_DNS_DOMAIN_RE = re.compile(r"\{\{\s*vars\.DNS_DOMAIN\s*\}\}")


@dataclass(frozen=True)
class SiteLink:
    title: str
    host: str
    url: str


def find_server_root(start: Path) -> Path:
    resolved = start.resolve()
    for candidate in (resolved, *resolved.parents):
        if (candidate / "aspects").is_dir() and (candidate / ".mise" / "conf.d").is_dir():
            return candidate
    raise SystemExit(f"render.py: could not locate aspects/server root from {start}")


def parse_caddyfile_hosts(caddyfile_path: Path, domain: str) -> list[str]:
    if not caddyfile_path.is_file():
        return []
    hosts: list[str] = []
    depth = 0
    for raw_line in caddyfile_path.read_text(encoding="utf-8").splitlines():
        line = raw_line.split("#", 1)[0].strip()
        if not line:
            continue
        if depth == 0:
            match = CADDY_SITE_RE.match(line)
            if match:
                raw_addrs = match.group(1).strip()
                expanded = VAR_DNS_DOMAIN_RE.sub(domain, raw_addrs)
                for token in expanded.replace(",", " ").split():
                    host = re.sub(r"^https?://", "", token).strip("/")
                    if host and host not in hosts:
                        hosts.append(host)
        depth += line.count("{") - line.count("}")
        if depth < 0:
            depth = 0
    return hosts


def site_title(aspect_name: str, host: str, domain: str, host_count: int) -> str:
    if host_count == 1:
        return aspect_name
    suffix = f".{domain}"
    if host.endswith(suffix):
        return host[: -len(suffix)]
    return host.split(".", 1)[0]


def discover_sites(server_root: Path, domain: str) -> list[SiteLink]:
    conf_dir = server_root / ".mise" / "conf.d"
    aspects_dir = server_root / "aspects"

    active_names: set[str] = set()
    if conf_dir.is_dir():
        for entry in conf_dir.iterdir():
            if entry.is_dir() and (aspects_dir / entry.name).is_dir():
                active_names.add(entry.name)

    # Exclude the index aspect itself so the portal does not link back to itself.
    active_names.discard("index")

    sites: list[SiteLink] = [
        SiteLink(title="ca", host=f"ca.{domain}", url=f"http://ca.{domain}/"),
    ]
    for name in sorted(active_names):
        hosts = [h for h in parse_caddyfile_hosts(aspects_dir / name / "caddyfile", domain) if h != domain]
        for host in sorted(hosts):
            sites.append(
                SiteLink(
                    title=site_title(name, host, domain, len(hosts)),
                    host=host,
                    url=f"https://{host}/",
                )
            )
    return sorted(sites, key=lambda site: (site.title, site.host))


def yaml_quote(value: str) -> str:
    escaped = value.replace("\\", "\\\\").replace('"', '\\"').replace("\n", "\\n")
    return f'"{escaped}"'


def indent_block(text: str, spaces: int) -> str:
    prefix = " " * spaces
    return "\n".join(f"{prefix}{line}" if line else "" for line in text.splitlines())


def render_bookmarks_groups(sites: list[SiteLink]) -> str:
    if not sites:
        return ""
    group_count = 2 if len(sites) > 1 else 1
    chunk_size = math.ceil(len(sites) / group_count)
    groups: list[str] = []
    for start in range(0, len(sites), chunk_size):
        chunk = sites[start : start + chunk_size]
        lines = ["              - links:"]
        for site in chunk:
            lines.append(f"                  - title: {yaml_quote(site.title)}")
            lines.append(f"                    url: {yaml_quote(site.url)}")
            lines.append("                    same-tab: true")
        groups.append("\n".join(lines))
    return "\n".join(groups)


def render_gatus_template() -> str:
    return """{{ if eq .Response.StatusCode 200 }}
  {{ $endpoints := .JSON.Array "" }}
  {{ $ok := 0 }}
  {{ $fail := 0 }}
  {{ $pending := 0 }}
  {{ range $endpoints }}
    {{ if not (.Exists "results.0") }}
      {{ $pending = add $pending 1 }}
    {{ else if .Bool "results.@reverse.0.success" }}
      {{ $ok = add $ok 1 }}
    {{ else }}
      {{ $fail = add $fail 1 }}
    {{ end }}
  {{ end }}
  <div class="flex justify-between items-center margin-bottom-10">
    {{ if gt $fail 0 }}
      <span class="color-negative size-h4">{{ $fail }} failing</span>
    {{ else if gt $pending 0 }}
      <span class="color-subdue size-h4">{{ $ok }} / {{ len $endpoints }} ok</span>
    {{ else }}
      <span class="color-positive size-h4">{{ $ok }} / {{ len $endpoints }} ok</span>
    {{ end }}
    <span class="color-subdue size-h6">Gatus</span>
  </div>
  <ul class="list list-gap-8 collapsible-container" data-collapse-after="8">
    {{ range $endpoints }}
      <li class="flex justify-between items-center gap-10">
        <span class="color-base">{{ .String "name" }}</span>
        {{ if not (.Exists "results.0") }}
          <span class="color-subdue size-h6">pending</span>
        {{ else if .Bool "results.@reverse.0.success" }}
          <span class="color-positive size-h6">ok</span>
        {{ else }}
          <span class="color-negative size-h6">fail</span>
        {{ end }}
      </li>
    {{ end }}
  </ul>
{{ else }}
  <p class="color-negative">Health unavailable ({{ .Response.Status }})</p>
{{ end }}"""


def render_glance_config(sites: list[SiteLink], domain: str, location: str = "Vienna, Austria") -> str:
    bookmarks_yaml = render_bookmarks_groups(sites)
    gatus_template = indent_block(render_gatus_template(), 14)
    health_url = f"https://health.{domain}/"
    statuses_url = f"https://health.{domain}/api/v1/endpoints/statuses"

    return f"""server:
  host: 0.0.0.0
  port: 8080

theme:
  disable-picker: false
  presets:
    default-dark:
      background-color: 225 14 15
      primary-color: 200 80 50
      contrast-multiplier: 1.1
    default-light:
      light: true
      background-color: 220 23 95
      primary-color: 220 91 54
      contrast-multiplier: 1.0

pages:
  - name: Homelab
    hide-desktop-navigation: true
    columns:
      - size: full
        widgets:
          - type: bookmarks
            title: Services
            groups:
{bookmarks_yaml}
      - size: small
        widgets:
          - type: weather
            location: {yaml_quote(location)}
            units: metric
            hour-format: 24h
          - type: custom-api
            title: Health
            title-url: {yaml_quote(health_url)}
            cache: 30s
            url: {yaml_quote(statuses_url)}
            template: |
{gatus_template}
"""


def main() -> None:
    parser = argparse.ArgumentParser(description="Render minimal Glance config for active homelab web aspects")
    parser.add_argument("--server-root", default="", help="Path to aspects/server root (auto-detected if omitted)")
    parser.add_argument("--domain", default="homelab.xyz", help="Base DNS domain (default: homelab.xyz)")
    parser.add_argument("--location", default="Vienna, Austria", help="Weather widget location")
    parser.add_argument("--output", default="", help="Output YAML file path (writes to stdout if omitted)")
    args = parser.parse_args()

    server_root = Path(args.server_root) if args.server_root else find_server_root(Path(__file__).parent)
    sites = discover_sites(server_root, domain=args.domain)
    config = render_glance_config(sites, domain=args.domain, location=args.location)

    if args.output:
        out_path = Path(args.output)
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(config, encoding="utf-8")
    else:
        sys.stdout.write(config)


if __name__ == "__main__":
    main()
