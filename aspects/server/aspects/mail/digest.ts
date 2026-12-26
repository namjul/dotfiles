#!/usr/bin/env -S deno run

/** Daily Telegram HTML digest builder for homelab mail, reading index.sqlite via store.ts. */

import * as Evolu from "@evolu/common";
import {
  type CategoryCount,
  createMailReader,
  formatStoreError,
  type MailReader,
  type MessageSummary,
} from "./store.ts";

export type TriageSectionKey = "urgent" | "action" | "review";

export interface MailDigestOptions {
  readonly triageDays?: number | undefined;
  readonly activityDays?: number | undefined;
  readonly limitPerSection?: number | undefined;
  readonly nowMs?: number | undefined;
}

export interface MailDigestSection {
  readonly key: TriageSectionKey;
  readonly label: string;
  readonly total: number;
  readonly items: ReadonlyArray<MessageSummary>;
}

export interface MailDigestSnapshot {
  readonly sections: ReadonlyArray<MailDigestSection>;
  readonly received24h: number;
  readonly unclassified24h: number;
  readonly categoryCounts24h: ReadonlyArray<CategoryCount>;
}

export interface FormatMailDigestOptions {
  readonly appUrl?: string | undefined;
  readonly nowMs?: number | undefined;
}

const DEFAULT_TRIAGE_DAYS = 7;
const DEFAULT_ACTIVITY_DAYS = 1;
const DEFAULT_LIMIT_PER_SECTION = 8;
const DEFAULT_APP_URL = "https://mail.homelab.xyz";

const TRIAGE_SECTIONS: ReadonlyArray<{ readonly key: TriageSectionKey; readonly label: string }> = [
  { key: "urgent", label: "Urgent" },
  { key: "action", label: "Action" },
  { key: "review", label: "Review" },
];

const NON_ARCHIVE_BUCKETS: ReadonlySet<string> = new Set([
  "all",
  "urgent",
  "action",
  "review",
  "done",
  "unclassified",
]);

const escapeHtml = (value: string): string =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

const formatAge = (dateMs: number, nowMs: number): string => {
  const diffMs = Math.max(0, nowMs - dateMs);
  const mins = Math.floor(diffMs / 60_000);
  if (mins < 60) return `${Math.max(1, mins)}m`;
  const hours = Math.floor(diffMs / 3_600_000);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(diffMs / 86_400_000)}d`;
};

const formatSender = (msg: MessageSummary): string =>
  msg.fromName.trim() || msg.fromAddress.trim() || "unknown";

export const buildMailDigest = (
  reader: MailReader,
  options?: MailDigestOptions,
): Evolu.Result<MailDigestSnapshot | undefined, string> => {
  const nowMs = options?.nowMs ?? Date.now();
  const triageDays = options?.triageDays ?? DEFAULT_TRIAGE_DAYS;
  const activityDays = options?.activityDays ?? DEFAULT_ACTIVITY_DAYS;
  const limitPerSection = Math.max(1, Math.min(50, options?.limitPerSection ?? DEFAULT_LIMIT_PER_SECTION));

  const catsRes = reader.listCategories({ sinceDays: activityDays, nowMs });
  if (!catsRes.ok) return Evolu.err(formatStoreError(catsRes.error));
  if (!catsRes.value) return Evolu.ok(undefined);

  const seen = new Set<number>();
  const sections: Array<MailDigestSection> = [];

  for (const def of TRIAGE_SECTIONS) {
    const fetchSize = Math.min(100, limitPerSection + seen.size);
    const listRes = reader.listMessages({
      category: def.key,
      sinceDays: triageDays,
      nowMs,
      page: 1,
      pageSize: fetchSize,
    });
    if (!listRes.ok) return Evolu.err(formatStoreError(listRes.error));
    if (!listRes.value) return Evolu.ok(undefined);

    let overlap = 0;
    const items: Array<MessageSummary> = [];
    for (const item of listRes.value.items) {
      if (seen.has(item.id)) {
        overlap += 1;
        continue;
      }
      seen.add(item.id);
      if (items.length < limitPerSection) {
        items.push(item);
      }
    }

    const total = Math.max(items.length, listRes.value.total - overlap);
    if (items.length > 0) {
      sections.push({ key: def.key, label: def.label, total, items });
    }
  }

  const byName = new Map(catsRes.value.map((c) => [c.name, c.count]));
  const received24h = byName.get("all") ?? 0;
  const unclassified24h = byName.get("unclassified") ?? 0;
  const categoryCounts24h = catsRes.value.filter(
    (c) => !NON_ARCHIVE_BUCKETS.has(c.name) && c.count > 0,
  );

  return Evolu.ok({
    sections,
    received24h,
    unclassified24h,
    categoryCounts24h,
  });
};

export const formatMailDigestTelegramHtml = (
  snapshot: MailDigestSnapshot,
  options?: FormatMailDigestOptions,
): string => {
  if (snapshot.sections.length === 0 && snapshot.unclassified24h === 0) {
    return "";
  }

  const nowMs = options?.nowMs ?? Date.now();
  const baseUrl = (options?.appUrl ?? DEFAULT_APP_URL).replace(/\/$/, "");

  const headerParts = [
    ...snapshot.sections.map((s) => `${s.total} ${s.key}`),
    `${snapshot.received24h} received (24h)`,
  ];
  const lines: Array<string> = [`<i>${escapeHtml(headerParts.join(" · "))}</i>`];

  for (const section of snapshot.sections) {
    lines.push("");
    lines.push(`<b>${escapeHtml(section.label)}</b> (${section.total})`);
    for (const item of section.items) {
      const url = `${baseUrl}/m/${item.id}`;
      const subj = escapeHtml(item.subject || "(no subject)");
      const meta = `${formatSender(item)} · ${formatAge(item.dateMs, nowMs)}`;
      lines.push(`• <a href="${escapeHtml(url)}">${subj}</a> — <i>${escapeHtml(meta)}</i>`);
    }
    const remaining = section.total - section.items.length;
    if (remaining > 0) {
      const catUrl = `${baseUrl}/?cat=${section.key}`;
      lines.push(`<a href="${escapeHtml(catUrl)}">+${remaining} more in ${escapeHtml(section.label)}</a>`);
    }
  }

  if (snapshot.unclassified24h > 0) {
    lines.push("");
    lines.push(`<i>${snapshot.unclassified24h} unclassified in last 24h</i>`);
  }

  if (snapshot.categoryCounts24h.length > 0) {
    lines.push("");
    const vol = snapshot.categoryCounts24h.map((c) => `${c.count} ${c.name}`).join(" · ");
    lines.push(`<i>24h: ${escapeHtml(vol)}</i>`);
  }

  return lines.join("\n");
};

const main = (): number => {
  const env = Deno.env.toObject();
  const maildirPath = env["MAIL_DIR"] ?? "/root/.local/share/mail/maildir";
  const dbPath = env["MAIL_INDEX_DB"] ?? "/root/.local/share/mail/index/index.sqlite";
  const appUrl = env["OIDC_AUTH_EXTERNAL_URL"] ?? DEFAULT_APP_URL;

  const reader = createMailReader({ maildirPath, dbPath });
  const digestRes = buildMailDigest(reader);
  if (!digestRes.ok) {
    console.error(`mail-digest: ${digestRes.error}`);
    return 1;
  }
  if (!digestRes.value) return 0;

  const html = formatMailDigestTelegramHtml(digestRes.value, { appUrl });
  if (html.length > 0) {
    console.log(html);
  }
  return 0;
};

if (import.meta.main) {
  Deno.exit(main());
}
