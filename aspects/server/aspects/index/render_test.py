#!/usr/bin/env python3
"""Tests for aspects/server/aspects/index/render.py."""

from __future__ import annotations

import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import render

try:
    import yaml  # type: ignore[import-not-found]
except ModuleNotFoundError:
    yaml = None

SERVER_ROOT = Path(__file__).resolve().parents[2]


class RenderUnitTests(unittest.TestCase):
    def test_parse_caddyfile_hosts_expands_domain_and_handles_multiple_sites(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            caddyfile = Path(tmp) / "caddyfile"
            caddyfile.write_text(
                """
# Comment line
zigbee.{{ vars.DNS_DOMAIN }} {
    bind {{ vars.DNS_SERVER_IP }}
    tls internal
    reverse_proxy 127.0.0.1:8092
}

smarthome.{{ vars.DNS_DOMAIN }} {
    bind {{ vars.DNS_SERVER_IP }}
    tls internal
    handle /nested {
        respond 200
    }
    reverse_proxy 127.0.0.1:8093
}
""",
                encoding="utf-8",
            )
            self.assertEqual(
                render.parse_caddyfile_hosts(caddyfile, "homelab.xyz"),
                ["zigbee.homelab.xyz", "smarthome.homelab.xyz"],
            )


class RenderRepoIntegrationTests(unittest.TestCase):
    def test_discover_active_web_sites_excludes_non_ui_aspects(self) -> None:
        sites = render.discover_sites(SERVER_ROOT, domain="homelab.xyz")
        titles = {site.title for site in sites}
        hosts = {site.host for site in sites}

        for excluded in ("index", "backup", "caddy", "dns", "mail", "ollama"):
            self.assertNotIn(excluded, titles)

        self.assertIn("auth.homelab.xyz", hosts)
        self.assertIn("ca.homelab.xyz", hosts)
        self.assertIn("smarthome.homelab.xyz", hosts)
        self.assertIn("zigbee.homelab.xyz", hosts)
        self.assertNotIn("homelab.xyz", hosts)

    def test_render_glance_config_is_deterministic_valid_and_non_overlapping(self) -> None:
        sites = render.discover_sites(SERVER_ROOT, domain="homelab.xyz")
        first = render.render_glance_config(sites, domain="homelab.xyz")
        second = render.render_glance_config(sites, domain="homelab.xyz")

        self.assertEqual(first, second)
        self.assertNotIn("{{ vars.", first)

        for forbidden in ("type: monitor", "type: server-stats", "type: docker-containers", "type: releases", "type: html"):
            self.assertNotIn(forbidden, first)

        for excluded in ("backup", "caddy", "dns", "mail", "ollama"):
            self.assertNotIn(f'"{excluded}"', first)

        for expected in (
            "type: weather",
            'location: "Vienna, Austria"',
            "https://auth.homelab.xyz/",
            "http://ca.homelab.xyz/",
            "https://budget.homelab.xyz/",
            "https://health.homelab.xyz/",
            "https://health.homelab.xyz/api/v1/endpoints/statuses",
            "https://smarthome.homelab.xyz/",
            "https://zigbee.homelab.xyz/",
            "https://renovate.homelab.xyz/",
        ):
            self.assertIn(expected, first)

        if yaml is not None:
            parsed = yaml.safe_load(first)
            self.assertEqual(parsed["server"], {"host": "0.0.0.0", "port": 8080})
            columns = parsed["pages"][0]["columns"]
            self.assertEqual([c["size"] for c in columns], ["full", "small"])
            full_widgets = columns[0]["widgets"]
            small_widgets = columns[1]["widgets"]
            self.assertEqual([w["type"] for w in full_widgets], ["bookmarks"])
            self.assertEqual([w["type"] for w in small_widgets], ["weather", "custom-api"])
            self.assertEqual(small_widgets[0]["location"], "Vienna, Austria")
            self.assertEqual(small_widgets[0]["units"], "metric")
            self.assertEqual(small_widgets[0]["hour-format"], "24h")
            urls = [link["url"] for group in full_widgets[0]["groups"] for link in group["links"]]
            self.assertEqual(len(urls), 15)
            self.assertNotIn("https://homelab.xyz/", urls)


if __name__ == "__main__":
    unittest.main()
