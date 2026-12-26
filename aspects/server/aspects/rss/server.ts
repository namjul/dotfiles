#!/usr/bin/env -S deno run

/** Homelab RSS reader: SQLite WAL store, RSS/Atom syncer, digest snapshot API, and Hono + Deno.bundle server. */

import * as Evolu from "@evolu/common";
import tailwindScript from "@tailwindcss/browser" with { type: "text" };
import { XMLParser } from "fast-xml-parser";
import { Hono } from "hono";
import { html, raw } from "hono/html";
import * as Path from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";

// ============================================================================
// 1. Domain Types & Validation
// ============================================================================

export type FeedDimension = "author" | "platform" | "topics";
export type SliderMode = "age" | "velocity";
export type DigestFormat = "telegram-html" | "json";
export type DigestGroupBy = "topics" | "platform" | "author" | "none";

export interface FeedCatalogEntry {
  readonly url: string;
  readonly author: string;
  readonly platform: string;
  readonly topics: ReadonlyArray<string>;
}

export interface FeedRecord extends FeedCatalogEntry {
  readonly title: string;
  readonly active: boolean;
  readonly etag: string | undefined;
  readonly lastModified: string | undefined;
  readonly lastFetchedAt: number | undefined;
  readonly lastOkAt: number | undefined;
  readonly lastError: string | undefined;
  readonly latestPublishedAt: number | undefined;
  readonly postsPerWeek: number | undefined;
  readonly itemCount: number;
}

export interface FeedItem {
  readonly id: number;
  readonly feedUrl: string;
  readonly feedTitle: string;
  readonly feedAuthor: string;
  readonly platform: string;
  readonly topics: ReadonlyArray<string>;
  readonly itemKey: string;
  readonly title: string;
  readonly link: string;
  readonly author: string | undefined;
  readonly publishedAt: number | undefined;
  readonly firstSeenAt: number;
  readonly snippet: string;
  readonly wordCount: number | undefined;
  readonly readAt: number | undefined;
}

export interface ParsedFeedItem {
  readonly itemKey: string;
  readonly title: string;
  readonly link: string;
  readonly author: string | undefined;
  readonly publishedAt: number | undefined;
  readonly snippet: string;
  readonly wordCount: number | undefined;
}

export interface ParsedFeed {
  readonly title: string;
  readonly items: ReadonlyArray<ParsedFeedItem>;
}

export interface RefreshSummary {
  readonly attempted: number;
  readonly succeeded: number;
  readonly notModified: number;
  readonly failed: number;
  readonly newItems: number;
  readonly errors: ReadonlyArray<{ readonly url: string; readonly error: string }>;
}

export interface SnapshotPayload {
  readonly feeds: ReadonlyArray<FeedRecord>;
  readonly items: ReadonlyArray<FeedItem>;
}

export interface RefreshApiResponse extends SnapshotPayload {
  readonly summary: RefreshSummary;
}

export interface ReadApiResponse {
  readonly id: number;
  readonly readAt: number | undefined;
}

export interface DigestSnapshot {
  readonly generatedAt: string;
  readonly window: { readonly label: string; readonly ms: number };
  readonly filters: {
    readonly since: string;
    readonly unreadOnly: boolean;
    readonly topic?: string | undefined;
    readonly platform?: string | undefined;
    readonly author?: string | undefined;
    readonly maxVelocity?: number | undefined;
    readonly groupBy: DigestGroupBy;
    readonly limit: number;
  };
  readonly totalMatched: number;
  readonly shownCount: number;
  readonly groups: ReadonlyArray<{ readonly label: string; readonly items: ReadonlyArray<FeedItem> }>;
  readonly items: ReadonlyArray<FeedItem>;
}

export interface RssError extends Evolu.Typed<"RssError"> {
  readonly message: string;
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

const UI_SNAPSHOT_LIMIT = 2000; // ponytail: cap UI snapshot at 2000 newest items for instant client filtering; add server-side query params if deeper archive browsing is needed.
const REFRESH_INTERVAL_MS = 30 * 60 * 1000;
const FETCH_TIMEOUT_MS = 15_000;
const FETCH_CONCURRENCY = 6;
const MAX_FEED_BYTES = 8 * 1024 * 1024;
const USER_AGENT = "homelab-rss/1.0 (+https://rss.homelab.xyz/)";
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const WEEK_MS = 7 * DAY_MS;

const FeedCatalogSchema = Evolu.array(
  Evolu.object({
    url: Evolu.NonEmptyTrimmedString,
    author: Evolu.NonEmptyTrimmedString,
    platform: Evolu.NonEmptyTrimmedString,
    topics: Evolu.array(Evolu.NonEmptyTrimmedString),
  }),
);

const ReadBodySchema = Evolu.object({
  read: Evolu.Boolean,
});

const RefreshBodySchema = Evolu.object({
  urls: Evolu.optional(Evolu.array(Evolu.NonEmptyTrimmedString)),
  force: Evolu.optional(Evolu.Boolean),
});

const rssErr = (message: string): Evolu.Result<never, RssError> => Evolu.err({ type: "RssError", message });

const errMsg = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause));

export const isSafeHttpUrl = (raw: string): boolean => {
  try {
    const u = new URL(raw);
    return u.protocol === "https:" || u.protocol === "http:";
  } catch {
    return false;
  }
};

export const parseFeedCatalogJson = (
  rawJson: string,
): Evolu.Result<ReadonlyArray<FeedCatalogEntry>, RssError> => {
  const jsonRes = Evolu.trySync(
    () => JSON.parse(rawJson) as unknown,
    (e) => ({ type: "RssError" as const, message: `Invalid feeds JSON: ${errMsg(e)}` }),
  );
  if (!jsonRes.ok) return jsonRes;

  const parsed = FeedCatalogSchema.fromUnknown(jsonRes.value);
  if (!parsed.ok) return rssErr("Invalid feed catalog schema");

  const seen = new Set<string>();
  const entries: Array<FeedCatalogEntry> = [];
  for (const row of parsed.value) {
    const url = row.url.trim();
    if (!isSafeHttpUrl(url)) return rssErr(`Feed URL must be http(s): ${url}`);
    if (seen.has(url)) continue;
    seen.add(url);
    entries.push({
      url,
      author: row.author.trim(),
      platform: row.platform.trim(),
      topics: [...new Set(row.topics.map((t) => t.trim()).filter(Boolean))],
    });
  }
  return Evolu.ok(entries);
};

export const computePostsPerWeek = (timestamps: ReadonlyArray<number>): number | undefined => {
  const valid = timestamps.filter((t) => Number.isFinite(t)).sort((a, b) => a - b);
  if (valid.length < 2) return undefined;
  const spanMs = valid[valid.length - 1]! - valid[0]!;
  if (spanMs <= 0) return undefined;
  return WEEK_MS / (spanMs / (valid.length - 1));
};

// ============================================================================
// 2. Feed XML Parsing & Fetching
// ============================================================================

const XML_PARSER = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  textNodeName: "#text",
  parseTagValue: false,
  trimValues: true,
  processEntities: true,
  htmlEntities: true,
});

const CORE_ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

export const decodeHtmlEntities = (input: string): string =>
  input.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (full, ent: string) => {
    if (ent.startsWith("#x") || ent.startsWith("#X")) {
      const code = Number.parseInt(ent.slice(2), 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : full;
    }
    if (ent.startsWith("#")) {
      const code = Number.parseInt(ent.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : full;
    }
    return CORE_ENTITIES[ent.toLowerCase()] ?? full;
  });

export const stripHtmlToText = (raw: string): string =>
  decodeHtmlEntities(
    raw
      .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
      .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
      .replace(/<[^>]+>/g, " "),
  ).replace(/\s+/g, " ").trim();

export const toSnippet = (rawHtml: string): string => {
  const text = stripHtmlToText(rawHtml);
  return text.length <= 160 ? text : text.slice(0, 160).replace(/\s\S*$/, "…");
};

export const countWords = (rawHtml: string): number =>
  stripHtmlToText(rawHtml).split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;

const asArray = (val: unknown): ReadonlyArray<unknown> =>
  val === undefined || val === null ? [] : Array.isArray(val) ? val : [val];

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const textOf = (val: unknown): string => {
  if (typeof val === "string") return val.trim();
  if (typeof val === "number" || typeof val === "boolean") return String(val);
  if (isRecord(val) && (typeof val["#text"] === "string" || typeof val["#text"] === "number")) {
    return String(val["#text"]).trim();
  }
  return "";
};

const parseEpochMs = (raw: string): number | undefined => {
  const ms = Date.parse(raw.trim());
  return raw.trim().length > 0 && Number.isFinite(ms) ? ms : undefined;
};

const resolveUrl = (rawLink: string, baseUrl: string): string => {
  const trimmed = rawLink.trim();
  if (!trimmed) return "";
  try {
    const resolved = new URL(trimmed, baseUrl).toString();
    return isSafeHttpUrl(resolved) ? resolved : "";
  } catch {
    return "";
  }
};

const parseRssChannel = (
  channel: Record<string, unknown>,
  rawItems: ReadonlyArray<unknown>,
  url: string,
): ParsedFeed => {
  const title = stripHtmlToText(textOf(channel["title"])) || url;
  const items: Array<ParsedFeedItem> = [];
  const seen = new Set<string>();

  for (const raw of rawItems) {
    if (!isRecord(raw)) continue;
    const itemTitle = stripHtmlToText(textOf(raw["title"])) || "(no title)";
    const link = resolveUrl(textOf(raw["link"]), url);
    const publishedAt = parseEpochMs(textOf(raw["pubDate"]) || textOf(raw["dc:date"]));
    const itemKey = textOf(raw["guid"]) || link || `${itemTitle}\0${publishedAt ?? ""}`;
    if (seen.has(itemKey)) continue;
    seen.add(itemKey);

    const creator = stripHtmlToText(textOf(raw["dc:creator"]) || textOf(raw["author"]));
    const desc = textOf(raw["description"]);
    const full = textOf(raw["content:encoded"]);
    items.push({
      itemKey,
      title: itemTitle,
      link,
      author: creator || undefined,
      publishedAt,
      snippet: toSnippet(desc || full),
      wordCount: full.length > 0 ? countWords(full) : undefined,
    });
  }
  return { title, items };
};

const pickAtomLink = (rawLinks: unknown, baseUrl: string): string => {
  const links = asArray(rawLinks)
    .map((l): { readonly rel: string; readonly href: string } | undefined => {
      if (typeof l === "string") return { rel: "", href: l };
      if (!isRecord(l)) return undefined;
      const href = typeof l["@_href"] === "string" ? l["@_href"] : textOf(l);
      if (!href) return undefined;
      return { rel: typeof l["@_rel"] === "string" ? l["@_rel"].toLowerCase() : "", href };
    })
    .filter((v): v is { rel: string; href: string } => v !== undefined);

  const chosen = links.find((l) => l.rel === "alternate") ??
    links.find((l) => l.rel !== "self" && l.rel !== "enclosure") ??
    links[0];
  return chosen ? resolveUrl(chosen.href, baseUrl) : "";
};

const parseAtomFeed = (feed: Record<string, unknown>, url: string): ParsedFeed => {
  const title = stripHtmlToText(textOf(feed["title"])) || url;
  const items: Array<ParsedFeedItem> = [];
  const seen = new Set<string>();

  for (const raw of asArray(feed["entry"])) {
    if (!isRecord(raw)) continue;
    const itemTitle = stripHtmlToText(textOf(raw["title"])) || "(no title)";
    const link = pickAtomLink(raw["link"], url);
    // Reference contract: Atom uses only <published> for pubDate (not <updated>).
    const publishedAt = parseEpochMs(textOf(raw["published"]));
    const itemKey = textOf(raw["id"]) || link || `${itemTitle}\0${publishedAt ?? ""}`;
    if (seen.has(itemKey)) continue;
    seen.add(itemKey);

    const rawAuthor = raw["author"];
    const authorRec = isRecord(rawAuthor)
      ? rawAuthor
      : Array.isArray(rawAuthor) && isRecord(rawAuthor[0])
      ? rawAuthor[0]
      : undefined;
    const author = authorRec ? stripHtmlToText(textOf(authorRec["name"])) : "";

    const summary = textOf(raw["summary"]);
    const content = textOf(raw["content"]);
    const mediaGroup = isRecord(raw["media:group"]) ? raw["media:group"] : undefined;
    const mediaDesc = mediaGroup ? textOf(mediaGroup["media:description"]) : "";

    items.push({
      itemKey,
      title: itemTitle,
      link,
      author: author || undefined,
      publishedAt,
      snippet: toSnippet(summary || content || mediaDesc),
      wordCount: content.length > 0 ? countWords(content) : undefined,
    });
  }
  return { title, items };
};

export const discoverAlternateFeedUrl = (htmlText: string, baseUrl: string): string | undefined => {
  for (const tag of htmlText.match(/<link\b[^>]*>/gi) ?? []) {
    const rel = tag.match(/\brel\s*=\s*["']([^"']+)["']/i)?.[1]?.toLowerCase() ?? "";
    if (!rel.split(/\s+/).includes("alternate")) continue;
    const mime = tag.match(/\btype\s*=\s*["']([^"']+)["']/i)?.[1]?.toLowerCase() ?? "";
    if (!mime.includes("rss+xml") && !mime.includes("atom+xml") && !mime.includes("application/xml")) {
      continue;
    }
    const href = tag.match(/\bhref\s*=\s*["']([^"']+)["']/i)?.[1];
    if (!href) continue;
    const resolved = resolveUrl(decodeHtmlEntities(href), baseUrl);
    if (resolved) return resolved;
  }
  return undefined;
};

export const parseFeedXml = (xml: string, url: string): Evolu.Result<ParsedFeed, RssError> => {
  const trimmed = xml.trim();
  if (!trimmed) return rssErr("Empty response");

  const parsedRes = Evolu.trySync(
    () => XML_PARSER.parse(trimmed) as unknown,
    (e) => ({ type: "RssError" as const, message: `Invalid XML: ${errMsg(e)}` }),
  );
  if (!parsedRes.ok) return parsedRes;
  if (!isRecord(parsedRes.value)) return rssErr("Unrecognized XML document");

  const root = parsedRes.value;
  if (isRecord(root["rss"])) {
    const ch = root["rss"]["channel"];
    return isRecord(ch) ? Evolu.ok(parseRssChannel(ch, asArray(ch["item"]), url)) : rssErr("RSS missing <channel>");
  }
  const rdf = root["rdf:RDF"] ?? root["RDF"];
  if (isRecord(rdf)) {
    const ch = isRecord(rdf["channel"]) ? rdf["channel"] : {};
    const items = asArray(rdf["item"]).length > 0 ? asArray(rdf["item"]) : asArray(ch["item"]);
    return Evolu.ok(parseRssChannel(ch, items, url));
  }
  if (isRecord(root["feed"])) {
    return Evolu.ok(parseAtomFeed(root["feed"], url));
  }
  return rssErr("Unrecognized feed format");
};

const readCappedText = async (res: Response): Promise<string> => {
  const cl = res.headers.get("content-length");
  if (cl !== null && Number.parseInt(cl, 10) > MAX_FEED_BYTES) {
    throw new Error(`Response exceeds ${MAX_FEED_BYTES} bytes`);
  }
  const buf = new Uint8Array(await res.arrayBuffer());
  if (buf.byteLength > MAX_FEED_BYTES) throw new Error(`Response exceeds ${MAX_FEED_BYTES} bytes`);
  return new TextDecoder("utf-8").decode(buf);
};

export const fetchFeed = async (params: {
  readonly url: string;
  readonly etag?: string | undefined;
  readonly lastModified?: string | undefined;
  readonly fetchImpl?: FetchLike | undefined;
}): Promise<
  Evolu.Result<
    {
      readonly notModified: boolean;
      readonly feed?: ParsedFeed | undefined;
      readonly etag?: string | undefined;
      readonly lastModified?: string | undefined;
    },
    RssError
  >
> => {
  if (!isSafeHttpUrl(params.url)) return rssErr("Disallowed URL scheme");
  const doFetch = params.fetchImpl ?? ((u, init) => fetch(u, init));

  const get = async (target: string, conditional: boolean): Promise<Evolu.Result<Response, RssError>> => {
    const headers: Record<string, string> = {
      "user-agent": USER_AGENT,
      accept: "application/atom+xml, application/rss+xml, application/xml, text/xml;q=0.9, text/html;q=0.5",
    };
    if (conditional && params.etag) headers["if-none-match"] = params.etag;
    if (conditional && params.lastModified) headers["if-modified-since"] = params.lastModified;
    return await Evolu.tryAsync(
      () => doFetch(target, { headers, redirect: "follow", signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) }),
      (e) => ({ type: "RssError" as const, message: errMsg(e) }),
    );
  };

  const first = await get(params.url, true);
  if (!first.ok) return first;
  const res = first.value;

  if (res.status === 304) {
    return Evolu.ok({
      notModified: true,
      etag: res.headers.get("etag") ?? params.etag,
      lastModified: res.headers.get("last-modified") ?? params.lastModified,
    });
  }
  if (!res.ok) return rssErr(`HTTP ${res.status}`);

  const body = await Evolu.tryAsync(
    () => readCappedText(res),
    (e) => ({ type: "RssError" as const, message: errMsg(e) }),
  );
  if (!body.ok) return body;

  const parsed = parseFeedXml(body.value, params.url);
  if (parsed.ok) {
    return Evolu.ok({
      notModified: false,
      feed: parsed.value,
      etag: res.headers.get("etag") ?? undefined,
      lastModified: res.headers.get("last-modified") ?? undefined,
    });
  }

  // Homepage autodiscovery fallback (e.g. vaughntan.org).
  const ct = (res.headers.get("content-type") ?? "").toLowerCase();
  const lead = body.value.trimStart().slice(0, 32).toLowerCase();
  if (ct.includes("text/html") || lead.startsWith("<!doctype html") || lead.startsWith("<html")) {
    const altUrl = discoverAlternateFeedUrl(body.value, res.url || params.url);
    if (altUrl && altUrl !== params.url) {
      const altRes = await get(altUrl, false);
      if (!altRes.ok) return altRes;
      if (!altRes.value.ok) return rssErr(`HTTP ${altRes.value.status}`);
      const altBody = await Evolu.tryAsync(
        () => readCappedText(altRes.value),
        (e) => ({ type: "RssError" as const, message: errMsg(e) }),
      );
      if (!altBody.ok) return altBody;
      const altParsed = parseFeedXml(altBody.value, altUrl);
      if (!altParsed.ok) return altParsed;
      return Evolu.ok({
        notModified: false,
        feed: altParsed.value,
        etag: altRes.value.headers.get("etag") ?? undefined,
        lastModified: altRes.value.headers.get("last-modified") ?? undefined,
      });
    }
  }

  return parsed;
};

// ============================================================================
// 3. SQLite WAL Store (Single Narrow Result Seam)
// ============================================================================

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS feeds (
  url TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  author TEXT NOT NULL,
  platform TEXT NOT NULL,
  topics_json TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  etag TEXT,
  last_modified TEXT,
  last_fetched_at INTEGER,
  last_ok_at INTEGER,
  last_error TEXT,
  latest_published_at INTEGER,
  posts_per_week REAL,
  item_count INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  feed_url TEXT NOT NULL REFERENCES feeds(url),
  item_key TEXT NOT NULL,
  title TEXT NOT NULL,
  link TEXT NOT NULL,
  author TEXT,
  published_at INTEGER,
  first_seen_at INTEGER NOT NULL,
  snippet TEXT NOT NULL,
  word_count INTEGER,
  read_at INTEGER,
  UNIQUE(feed_url, item_key)
);

CREATE INDEX IF NOT EXISTS idx_feeds_active ON feeds(active);
CREATE INDEX IF NOT EXISTS idx_items_published_desc ON items(published_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_items_feed_published ON items(feed_url, published_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_items_unread_published ON items(published_at DESC, id DESC) WHERE read_at IS NULL;
`;

const optStr = (v: unknown): string | undefined =>
  typeof v === "string" && v.length > 0 ? v : undefined;

const optNum = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) ? v : undefined;

const parseTopicsJson = (raw: unknown): ReadonlyArray<string> => {
  if (typeof raw !== "string") return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string" && x.length > 0) : [];
  } catch {
    return [];
  }
};

const mapFeed = (r: Record<string, unknown>): FeedRecord => ({
  url: String(r["url"] ?? ""),
  title: String(r["title"] ?? ""),
  author: String(r["author"] ?? ""),
  platform: String(r["platform"] ?? ""),
  topics: parseTopicsJson(r["topics_json"]),
  active: Number(r["active"] ?? 0) === 1,
  etag: optStr(r["etag"]),
  lastModified: optStr(r["last_modified"]),
  lastFetchedAt: optNum(r["last_fetched_at"]),
  lastOkAt: optNum(r["last_ok_at"]),
  lastError: optStr(r["last_error"]),
  latestPublishedAt: optNum(r["latest_published_at"]),
  postsPerWeek: optNum(r["posts_per_week"]),
  itemCount: Number(r["item_count"] ?? 0),
});

const mapItem = (r: Record<string, unknown>, byUrl: ReadonlyMap<string, FeedRecord>): FeedItem => {
  const feedUrl = String(r["feed_url"] ?? "");
  const f = byUrl.get(feedUrl);
  return {
    id: Number(r["id"] ?? 0),
    feedUrl,
    feedTitle: f?.title ?? feedUrl,
    feedAuthor: f?.author ?? "",
    platform: f?.platform ?? "",
    topics: f?.topics ?? [],
    itemKey: String(r["item_key"] ?? ""),
    title: String(r["title"] ?? "(no title)"),
    link: String(r["link"] ?? ""),
    author: optStr(r["author"]),
    publishedAt: optNum(r["published_at"]),
    firstSeenAt: Number(r["first_seen_at"] ?? 0),
    snippet: String(r["snippet"] ?? ""),
    wordCount: optNum(r["word_count"]),
    readAt: optNum(r["read_at"]),
  };
};

export const createRssStore = (dbPath: string) => {
  let db: DatabaseSync | undefined;

  const withDb = <T>(op: string, fn: (conn: DatabaseSync) => T): Evolu.Result<T, RssError> =>
    Evolu.trySync(
      () => {
        if (db === undefined) {
          const dir = Path.dirname(dbPath);
          if (dir && dir !== "." && dbPath !== ":memory:") Deno.mkdirSync(dir, { recursive: true });
          const conn = new DatabaseSync(dbPath);
          conn.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON; PRAGMA synchronous = NORMAL;");
          conn.exec(SCHEMA_SQL);
          db = conn;
        }
        return fn(db);
      },
      (e) => ({ type: "RssError" as const, message: `${op}: ${errMsg(e)}` }),
    );

  const listActiveFeeds = (): Evolu.Result<ReadonlyArray<FeedRecord>, RssError> =>
    withDb("listActiveFeeds", (conn) =>
      (conn.prepare("SELECT * FROM feeds WHERE active = 1 ORDER BY author COLLATE NOCASE ASC, url ASC")
        .all() as Array<Record<string, unknown>>).map(mapFeed));

  const syncCatalog = (entries: ReadonlyArray<FeedCatalogEntry>): Evolu.Result<number, RssError> =>
    withDb("syncCatalog", (conn) => {
      conn.exec("BEGIN IMMEDIATE");
      try {
        const upsert = conn.prepare(`
          INSERT INTO feeds (url, title, author, platform, topics_json, active)
          VALUES (?, ?, ?, ?, ?, 1)
          ON CONFLICT(url) DO UPDATE SET
            author = excluded.author, platform = excluded.platform,
            topics_json = excluded.topics_json, active = 1
        `);
        const active = new Set<string>();
        for (const e of entries) {
          active.add(e.url);
          upsert.run(e.url, e.author, e.author, e.platform, JSON.stringify(e.topics));
        }
        const deactivate = conn.prepare("UPDATE feeds SET active = 0 WHERE url = ?");
        for (const row of conn.prepare("SELECT url FROM feeds WHERE active = 1").all() as Array<Record<string, unknown>>) {
          const u = String(row["url"] ?? "");
          if (!active.has(u)) deactivate.run(u);
        }
        conn.exec("COMMIT");
        return entries.length;
      } catch (e) {
        conn.exec("ROLLBACK");
        throw e;
      }
    });

  const upsertFeedItems = (input: {
    readonly url: string;
    readonly title: string;
    readonly etag?: string | undefined;
    readonly lastModified?: string | undefined;
    readonly fetchedAt: number;
    readonly items: ReadonlyArray<ParsedFeedItem>;
  }): Evolu.Result<{ readonly inserted: number; readonly updated: number }, RssError> =>
    withDb("upsertFeedItems", (conn) => {
      conn.exec("BEGIN IMMEDIATE");
      try {
        conn.prepare(`
          UPDATE feeds SET title = ?, etag = ?, last_modified = ?, last_fetched_at = ?, last_ok_at = ?, last_error = NULL
          WHERE url = ?
        `).run(input.title, input.etag ?? null, input.lastModified ?? null, input.fetchedAt, input.fetchedAt, input.url);

        const exists = conn.prepare("SELECT id FROM items WHERE feed_url = ? AND item_key = ?");
        const ins = conn.prepare(`
          INSERT INTO items (feed_url, item_key, title, link, author, published_at, first_seen_at, snippet, word_count)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
        const upd = conn.prepare(`
          UPDATE items SET title = ?, link = ?, author = ?, published_at = COALESCE(?, published_at),
                           snippet = ?, word_count = COALESCE(?, word_count)
          WHERE id = ?
        `);

        let inserted = 0;
        let updated = 0;
        for (const item of input.items) {
          const row = exists.get(input.url, item.itemKey) as Record<string, unknown> | undefined;
          if (row === undefined) {
            ins.run(input.url, item.itemKey, item.title, item.link, item.author ?? null, item.publishedAt ?? null, input.fetchedAt, item.snippet, item.wordCount ?? null);
            inserted += 1;
          } else {
            upd.run(item.title, item.link, item.author ?? null, item.publishedAt ?? null, item.snippet, item.wordCount ?? null, Number(row["id"]));
            updated += 1;
          }
        }

        const pubRows = conn.prepare("SELECT published_at FROM items WHERE feed_url = ?").all(input.url) as Array<Record<string, unknown>>;
        const dates = pubRows.map((r) => optNum(r["published_at"])).filter((t): t is number => t !== undefined);
        const latest = dates.length > 0 ? Math.max(...dates) : undefined;
        conn.prepare("UPDATE feeds SET item_count = ?, latest_published_at = ?, posts_per_week = ? WHERE url = ?")
          .run(pubRows.length, latest ?? null, computePostsPerWeek(dates) ?? null, input.url);

        conn.exec("COMMIT");
        return { inserted, updated };
      } catch (e) {
        conn.exec("ROLLBACK");
        throw e;
      }
    });

  const recordFeedNotModified = (p: {
    readonly url: string;
    readonly etag?: string | undefined;
    readonly lastModified?: string | undefined;
    readonly fetchedAt: number;
  }): Evolu.Result<void, RssError> =>
    withDb("recordFeedNotModified", (conn) => {
      conn.prepare(`
        UPDATE feeds SET etag = COALESCE(?, etag), last_modified = COALESCE(?, last_modified),
                         last_fetched_at = ?, last_ok_at = ?, last_error = NULL
        WHERE url = ?
      `).run(p.etag ?? null, p.lastModified ?? null, p.fetchedAt, p.fetchedAt, p.url);
    });

  const recordFeedError = (url: string, error: string, fetchedAt: number): Evolu.Result<void, RssError> =>
    withDb("recordFeedError", (conn) => {
      conn.prepare("UPDATE feeds SET last_fetched_at = ?, last_error = ? WHERE url = ?")
        .run(fetchedAt, error.slice(0, 400), url);
    });

  const setItemRead = (id: number, read: boolean, nowMs: number): Evolu.Result<{ readonly found: boolean; readonly readAt: number | undefined }, RssError> =>
    withDb("setItemRead", (conn) => {
      const info = conn.prepare("UPDATE items SET read_at = ? WHERE id = ?").run(read ? nowMs : null, id);
      return { found: info.changes > 0, readAt: info.changes > 0 && read ? nowMs : undefined };
    });

  const getSnapshot = (limit: number = UI_SNAPSHOT_LIMIT): Evolu.Result<SnapshotPayload, RssError> =>
    withDb("getSnapshot", (conn) => {
      const feeds = (conn.prepare("SELECT * FROM feeds WHERE active = 1 ORDER BY author COLLATE NOCASE ASC, url ASC")
        .all() as Array<Record<string, unknown>>).map(mapFeed);
      if (feeds.length === 0) return { feeds: [], items: [] };

      const byUrl = new Map(feeds.map((f) => [f.url, f]));
      const placeholders = feeds.map(() => "?").join(", ");
      const rows = conn.prepare(`
        SELECT id, feed_url, item_key, title, link, author, published_at, first_seen_at, snippet, word_count, read_at
        FROM items
        WHERE feed_url IN (${placeholders})
        ORDER BY published_at DESC, id DESC
        LIMIT ?
      `).all(...feeds.map((f) => f.url), limit) as Array<Record<string, unknown>>;

      return { feeds, items: rows.map((r) => mapItem(r, byUrl)) };
    });

  const queryDigestItems = (opts: {
    readonly sinceMs: number;
    readonly nowMs: number;
    readonly unreadOnly: boolean;
    readonly topic?: string | undefined;
    readonly platform?: string | undefined;
    readonly author?: string | undefined;
    readonly maxVelocity?: number | undefined;
    readonly limit: number;
  }): Evolu.Result<{ readonly totalMatched: number; readonly items: ReadonlyArray<FeedItem> }, RssError> =>
    withDb("queryDigestItems", (conn) => {
      const active = (conn.prepare("SELECT * FROM feeds WHERE active = 1").all() as Array<Record<string, unknown>>).map(mapFeed);
      const byUrl = new Map(active.map((f) => [f.url, f]));
      const matching = active.filter((f) => {
        if (opts.topic && !f.topics.includes(opts.topic)) return false;
        if (opts.platform && f.platform !== opts.platform) return false;
        if (opts.author && f.author.toLowerCase() !== opts.author.toLowerCase()) return false;
        if (opts.maxVelocity !== undefined && f.postsPerWeek !== undefined && f.postsPerWeek > opts.maxVelocity) {
          return false;
        }
        return true;
      });
      if (matching.length === 0) return { totalMatched: 0, items: [] };

      const placeholders = matching.map(() => "?").join(", ");
      const cutoff = opts.nowMs - opts.sinceMs;
      const unreadSql = opts.unreadOnly ? "AND read_at IS NULL" : "";
      const params: Array<SQLInputValue> = [...matching.map((f) => f.url), cutoff];

      const cntRow = conn.prepare(`
        SELECT COUNT(*) AS cnt FROM items
        WHERE feed_url IN (${placeholders}) AND published_at IS NOT NULL AND published_at >= ? ${unreadSql}
      `).get(...params) as Record<string, unknown> | undefined;

      const rows = conn.prepare(`
        SELECT id, feed_url, item_key, title, link, author, published_at, first_seen_at, snippet, word_count, read_at
        FROM items
        WHERE feed_url IN (${placeholders}) AND published_at IS NOT NULL AND published_at >= ? ${unreadSql}
        ORDER BY published_at DESC, id DESC
        LIMIT ?
      `).all(...params, opts.limit) as Array<Record<string, unknown>>;

      return { totalMatched: Number(cntRow?.["cnt"] ?? 0), items: rows.map((r) => mapItem(r, byUrl)) };
    });

  const getStatus = (nowMs: number) =>
    withDb("getStatus", (conn) => {
      const fRow = conn.prepare(`
        SELECT COUNT(*) AS total,
               SUM(CASE WHEN active = 1 THEN 1 ELSE 0 END) AS active,
               SUM(CASE WHEN active = 1 AND last_error IS NOT NULL THEN 1 ELSE 0 END) AS errored,
               MAX(CASE WHEN active = 1 THEN last_fetched_at ELSE NULL END) AS last_fetched
        FROM feeds
      `).get() as Record<string, unknown> | undefined;
      const iRow = conn.prepare(`
        SELECT COUNT(*) AS total,
               SUM(CASE WHEN i.read_at IS NULL THEN 1 ELSE 0 END) AS unread,
               SUM(CASE WHEN i.published_at IS NOT NULL AND i.published_at >= ? THEN 1 ELSE 0 END) AS last24h
        FROM items i JOIN feeds f ON f.url = i.feed_url WHERE f.active = 1
      `).get(nowMs - DAY_MS) as Record<string, unknown> | undefined;
      return {
        feeds: Number(fRow?.["total"] ?? 0),
        activeFeeds: Number(fRow?.["active"] ?? 0),
        errorFeeds: Number(fRow?.["errored"] ?? 0),
        items: Number(iRow?.["total"] ?? 0),
        unreadItems: Number(iRow?.["unread"] ?? 0),
        last24hItems: Number(iRow?.["last24h"] ?? 0),
        lastFetchedAt: optNum(fRow?.["last_fetched"]),
      };
    });

  const explainPlan = (sql: string, params: ReadonlyArray<SQLInputValue> = []): Evolu.Result<ReadonlyArray<string>, RssError> =>
    withDb("explainPlan", (conn) =>
      (conn.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<Record<string, unknown>>)
        .map((r) => String(r["detail"] ?? "")));

  const close = (): void => {
    db?.close();
    db = undefined;
  };

  return {
    listActiveFeeds,
    syncCatalog,
    upsertFeedItems,
    recordFeedNotModified,
    recordFeedError,
    setItemRead,
    getSnapshot,
    queryDigestItems,
    getStatus,
    explainPlan,
    close,
  };
};

export type RssStore = ReturnType<typeof createRssStore>;

export const refreshFeeds = async (params: {
  readonly store: RssStore;
  readonly feeds: ReadonlyArray<FeedRecord>;
  readonly fetchImpl?: FetchLike | undefined;
  readonly force?: boolean | undefined;
  readonly nowMs?: (() => number) | undefined;
}): Promise<RefreshSummary> => {
  const { store, feeds } = params;
  const nowMs = params.nowMs ?? (() => Date.now());
  let cursor = 0;
  let succeeded = 0;
  let notModified = 0;
  let failed = 0;
  let newItems = 0;
  const errors: Array<{ readonly url: string; readonly error: string }> = [];

  const worker = async (): Promise<void> => {
    while (true) {
      const feed = feeds[cursor++];
      if (!feed) return;
      const fetchedAt = nowMs();
      const res = await fetchFeed({
        url: feed.url,
        etag: params.force ? undefined : feed.etag,
        lastModified: params.force ? undefined : feed.lastModified,
        fetchImpl: params.fetchImpl,
      });
      if (!res.ok) {
        store.recordFeedError(feed.url, res.error.message, fetchedAt);
        failed += 1;
        errors.push({ url: feed.url, error: res.error.message });
        continue;
      }
      if (res.value.notModified || !res.value.feed) {
        store.recordFeedNotModified({ url: feed.url, etag: res.value.etag, lastModified: res.value.lastModified, fetchedAt });
        succeeded += 1;
        notModified += 1;
        continue;
      }
      const up = store.upsertFeedItems({
        url: feed.url,
        title: res.value.feed.title,
        etag: res.value.etag,
        lastModified: res.value.lastModified,
        fetchedAt,
        items: res.value.feed.items,
      });
      if (!up.ok) {
        store.recordFeedError(feed.url, up.error.message, fetchedAt);
        failed += 1;
        errors.push({ url: feed.url, error: up.error.message });
        continue;
      }
      succeeded += 1;
      newItems += up.value.inserted;
    }
  };

  await Promise.all(Array.from({ length: Math.min(FETCH_CONCURRENCY, Math.max(1, feeds.length)) }, () => worker()));
  return { attempted: feeds.length, succeeded, notModified, failed, newItems, errors };
};

// ============================================================================
// 4. Digest Snapshot Builder (Telegram HTML & JSON for notify aspect)
// ============================================================================

export const parseDigestWindow = (raw: string | undefined): { readonly label: string; readonly ms: number } => {
  const cleaned = (raw ?? "24h").trim().toLowerCase();
  if (cleaned === "1mo") return { label: "30d", ms: 30 * DAY_MS };
  const m = cleaned.match(/^(\d+)(h|d|w)$/);
  if (!m) return { label: "24h", ms: DAY_MS };
  const n = Number.parseInt(m[1]!, 10);
  if (!Number.isFinite(n) || n <= 0) return { label: "24h", ms: DAY_MS };
  const unitMs = m[2] === "h" ? HOUR_MS : m[2] === "d" ? DAY_MS : WEEK_MS;
  return { label: `${n}${m[2]}`, ms: Math.max(HOUR_MS, Math.min(365 * DAY_MS, n * unitMs)) };
};

const escapeTelegramHtml = (v: string): string =>
  v.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

export const formatDigestTelegramHtml = (snapshot: DigestSnapshot, appUrl?: string): string => {
  if (snapshot.totalMatched === 0) {
    const scope = snapshot.filters.unreadOnly ? "unread items" : "new items";
    return `<i>No ${scope} in the last ${escapeTelegramHtml(snapshot.window.label)}.</i>`;
  }

  const f = snapshot.filters;
  const headerParts = [
    `${snapshot.totalMatched} ${f.unreadOnly ? "unread " : ""}${snapshot.totalMatched === 1 ? "item" : "items"}`,
    `last ${snapshot.window.label}`,
    f.topic ? `topic:${f.topic}` : "",
    f.platform ? `platform:${f.platform}` : "",
    f.author ? `author:${f.author}` : "",
    f.maxVelocity !== undefined ? `vel<=${f.maxVelocity}/w` : "",
  ].filter(Boolean);

  const lines: Array<string> = [`<i>${escapeTelegramHtml(headerParts.join(" · "))}</i>`];
  for (const group of snapshot.groups) {
    lines.push("");
    if (f.groupBy !== "none") lines.push(`<b>${escapeTelegramHtml(group.label)}</b> (${group.items.length})`);
    for (const item of group.items) {
      const title = escapeTelegramHtml(item.title);
      const titlePart = isSafeHttpUrl(item.link) ? `<a href="${escapeTelegramHtml(item.link)}">${title}</a>` : title;
      const wc = item.wordCount && item.wordCount > 0
        ? item.wordCount >= 1000 ? `${(item.wordCount / 1000).toFixed(1)}k` : `${item.wordCount}w`
        : "";
      const meta = [
        f.groupBy !== "author" ? (item.feedAuthor || item.author || "") : "",
        f.groupBy !== "platform" && item.platform && item.platform !== "blog" ? item.platform : "",
        wc,
      ].filter(Boolean).join(" · ");
      lines.push(`• ${titlePart}${meta ? ` — <i>${escapeTelegramHtml(meta)}</i>` : ""}`);
    }
  }

  const remaining = snapshot.totalMatched - snapshot.shownCount;
  if (remaining > 0) {
    lines.push("");
    lines.push(
      appUrl && isSafeHttpUrl(appUrl)
        ? `<a href="${escapeTelegramHtml(appUrl)}">+${remaining} more in RSS</a>`
        : `<i>+${remaining} more in RSS</i>`,
    );
  }
  return lines.join("\n");
};

const buildDigestSnapshot = (params: {
  readonly items: ReadonlyArray<FeedItem>;
  readonly totalMatched: number;
  readonly window: { readonly label: string; readonly ms: number };
  readonly filters: DigestSnapshot["filters"];
  readonly nowMs: number;
}): DigestSnapshot => {
  const byGroup = new Map<string, Array<FeedItem>>();
  for (const item of params.items) {
    const key = params.filters.groupBy === "topics"
      ? (item.topics[0] ?? "untagged")
      : params.filters.groupBy === "platform"
      ? (item.platform || "other")
      : params.filters.groupBy === "author"
      ? (item.feedAuthor || item.author || "unknown")
      : "all";
    const list = byGroup.get(key);
    if (list) list.push(item);
    else byGroup.set(key, [item]);
  }

  const tail = new Set(["untagged", "other", "unknown"]);
  const groups = [...byGroup.entries()]
    .sort((a, b) => {
      const at = tail.has(a[0]);
      const bt = tail.has(b[0]);
      return at !== bt ? (at ? 1 : -1) : a[0].localeCompare(b[0]);
    })
    .map(([label, items]) => ({ label, items }));

  return {
    generatedAt: new Date(params.nowMs).toISOString(),
    window: params.window,
    filters: params.filters,
    totalMatched: params.totalMatched,
    shownCount: params.items.length,
    groups,
    items: params.items,
  };
};

// ============================================================================
// 5. Hono Web Server + Deno.bundle Client Host
// ============================================================================

const CLIENT_ENTRY = decodeURIComponent(new URL("./client.tsx", import.meta.url).pathname);
let cachedClientBundle: Promise<Evolu.Result<string, string>> | undefined;

export const bundleClientJs = (): Promise<Evolu.Result<string, string>> => {
  if (cachedClientBundle !== undefined) return cachedClientBundle;
  const pending = Evolu.tryAsync(
    async () => {
      const result = await Deno.bundle({
        entrypoints: [CLIENT_ENTRY],
        platform: "browser",
        write: false,
        minify: true,
      });
      if (!result.success) throw new Error(result.errors.map((e) => e.text).join("; "));
      const out = result.outputFiles?.[0];
      if (!out) throw new Error("Client bundle produced no output");
      return out.text();
    },
    errMsg,
  ).then((res) => {
    if (!res.ok) cachedClientBundle = undefined;
    return res;
  });
  cachedClientBundle = pending;
  return pending;
};

const parsePosInt = (raw: string | undefined): number | undefined => {
  if (!raw || !/^\d+$/.test(raw)) return undefined;
  const n = Number.parseInt(raw, 10);
  return n > 0 ? n : undefined;
};

const parsePosFloat = (raw: string | undefined): number | undefined => {
  if (!raw) return undefined;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : undefined;
};

export interface RssAppOptions {
  readonly store: RssStore;
  readonly appUrl?: string | undefined;
  readonly fetchImpl?: FetchLike | undefined;
  readonly nowMs?: (() => number) | undefined;
}

export const createRssApp = (options: RssAppOptions) => {
  const app = new Hono();
  const { store } = options;
  const appUrl = options.appUrl ?? "https://rss.homelab.xyz/";
  const nowMs = options.nowMs ?? (() => Date.now());
  const inflight = new Map<string, Promise<RefreshSummary>>();
  let lastFullSyncFailed = false;

  const runRefresh = (feeds: ReadonlyArray<FeedRecord>, key: string, force: boolean): Promise<RefreshSummary> => {
    const existing = inflight.get(key);
    if (existing) return existing;
    const promise = refreshFeeds({ store, feeds, fetchImpl: options.fetchImpl, force, nowMs })
      .then((summary) => {
        if (key === "all") lastFullSyncFailed = summary.attempted > 0 && summary.succeeded === 0;
        return summary;
      })
      .finally(() => inflight.delete(key));
    inflight.set(key, promise);
    return promise;
  };

  app.get("/healthz", (c) => {
    const res = store.getStatus(nowMs());
    if (!res.ok) return c.json({ ok: false, error: res.error.message }, 500);
    const ok = !lastFullSyncFailed;
    return c.json({ ok, ...res.value }, ok ? 200 : 500);
  });

  app.get("/tailwind.js", (c) =>
    c.body(tailwindScript, 200, {
      "content-type": "text/javascript; charset=utf-8",
      "cache-control": "public, max-age=86400",
    }));

  app.get("/client.js", async (c) => {
    const bundled = await bundleClientJs();
    if (!bundled.ok) return c.text(`Failed to bundle client.tsx: ${bundled.error}`, 500);
    return c.body(bundled.value, 200, {
      "content-type": "text/javascript; charset=utf-8",
      "cache-control": "no-cache",
    });
  });

  app.get("/", (c) => {
    const snap = store.getSnapshot();
    if (!snap.ok) return c.text(`Store error: ${snap.error.message}`, 500);
    const json = JSON.stringify(snap.value).replaceAll("<", "\\u003c");
    return c.html(html`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>rss · homelab</title>
  <script src="/tailwind.js"></script>
</head>
<body class="bg-white text-neutral-900 dark:bg-neutral-950 dark:text-neutral-100 antialiased">
<script type="application/json" id="initial-state">${raw(json)}</script>
<div id="root"></div>
<script type="module" src="/client.js"></script>
</body>
</html>`);
  });

  app.post("/api/items/:id/read", async (c) => {
    const id = parsePosInt(c.req.param("id"));
    if (id === undefined) return c.json({ error: "Not found" }, 404);
    const bodyRes = await Evolu.tryAsync(() => c.req.json() as Promise<unknown>, () => "Invalid JSON");
    if (!bodyRes.ok) return c.json({ error: bodyRes.error }, 400);
    const parsed = ReadBodySchema.fromUnknown(bodyRes.value);
    if (!parsed.ok) return c.json({ error: "Expected { read: boolean }" }, 400);

    const upd = store.setItemRead(id, parsed.value.read, nowMs());
    if (!upd.ok) return c.json({ error: upd.error.message }, 500);
    if (!upd.value.found) return c.json({ error: "Not found" }, 404);
    return c.json({ id, readAt: upd.value.readAt } satisfies ReadApiResponse);
  });

  app.post("/api/refresh", async (c) => {
    const rawText = await c.req.text();
    let urls: ReadonlyArray<string> | undefined;
    let force = false;
    if (rawText.trim().length > 0) {
      const jsonRes = Evolu.trySync(() => JSON.parse(rawText) as unknown, () => "Invalid JSON");
      if (!jsonRes.ok) return c.json({ error: jsonRes.error }, 400);
      const parsed = RefreshBodySchema.fromUnknown(jsonRes.value);
      if (!parsed.ok) return c.json({ error: "Expected { urls?: string[], force?: boolean }" }, 400);
      urls = parsed.value.urls;
      force = parsed.value.force === true;
    }

    const activeRes = store.listActiveFeeds();
    if (!activeRes.ok) return c.json({ error: activeRes.error.message }, 500);

    let targets: ReadonlyArray<FeedRecord> = activeRes.value;
    let key = "all";
    if (urls !== undefined) {
      const byUrl = new Map(activeRes.value.map((f) => [f.url, f]));
      const picked: Array<FeedRecord> = [];
      for (const u of new Set(urls)) {
        const f = byUrl.get(u);
        if (!f) return c.json({ error: `Unknown feed URL: ${u}` }, 404);
        picked.push(f);
      }
      targets = picked;
      key = picked.map((f) => f.url).sort().join("\0");
    }

    const summary = await runRefresh(targets, key, force);
    const snap = store.getSnapshot();
    if (!snap.ok) return c.json({ error: snap.error.message }, 500);
    return c.json({ summary, ...snap.value } satisfies RefreshApiResponse);
  });

  app.get("/api/digest", (c) => {
    const format: DigestFormat = c.req.query("format") === "json" ? "json" : "telegram-html";
    const window = parseDigestWindow(c.req.query("since"));
    const rawGroup = c.req.query("groupBy");
    const groupBy: DigestGroupBy =
      rawGroup === "platform" || rawGroup === "author" || rawGroup === "none" ? rawGroup : "topics";
    const unreadOnly = c.req.query("unread") === "1" || c.req.query("unread") === "true";
    const topic = c.req.query("topic")?.trim() || undefined;
    const platform = c.req.query("platform")?.trim() || undefined;
    const author = c.req.query("author")?.trim() || undefined;
    const maxVelocity = parsePosFloat(c.req.query("maxVelocity"));
    const limit = Math.max(1, Math.min(100, parsePosInt(c.req.query("limit")) ?? 30));
    const now = nowMs();

    const q = store.queryDigestItems({
      sinceMs: window.ms,
      nowMs: now,
      unreadOnly,
      topic,
      platform,
      author,
      maxVelocity,
      limit,
    });
    if (!q.ok) return c.json({ error: q.error.message }, 500);

    const snapshot = buildDigestSnapshot({
      items: q.value.items,
      totalMatched: q.value.totalMatched,
      window,
      filters: { since: window.label, unreadOnly, topic, platform, author, maxVelocity, groupBy, limit },
      nowMs: now,
    });

    const headers = {
      "X-Digest-Count": String(snapshot.totalMatched),
      "X-Digest-Shown": String(snapshot.shownCount),
      "Cache-Control": "no-store",
    };

    if (c.req.query("empty") === "204" && snapshot.totalMatched === 0) {
      return new Response(null, { status: 204, headers });
    }
    if (format === "json") return c.json(snapshot, 200, headers);
    return c.body(formatDigestTelegramHtml(snapshot, appUrl), 200, {
      ...headers,
      "content-type": "text/plain; charset=utf-8",
    });
  });

  return { app, runRefresh };
};

if (import.meta.main) {
  const port = parsePosInt(Deno.env.get("PORT")) ?? 8096;
  const hostname = Deno.env.get("HOST") ?? "127.0.0.1";
  const dbPath = Deno.env.get("RSS_DB_PATH") ?? "/root/.local/share/rss/feeds.sqlite";
  const catalogPath = Deno.env.get("RSS_FEEDS_FILE") ?? "/root/.config/rss/feeds.json";
  const appUrl = Deno.env.get("RSS_APP_URL") ?? "https://rss.homelab.xyz/";
  const refreshIntervalMs = parsePosInt(Deno.env.get("RSS_REFRESH_INTERVAL_MS")) ?? REFRESH_INTERVAL_MS;

  const store = createRssStore(dbPath);
  const catalogRes = parseFeedCatalogJson(Deno.readTextFileSync(catalogPath));
  if (!catalogRes.ok) {
    console.error(`rss-web: ${catalogRes.error.message}`);
    Deno.exit(1);
  }
  const syncRes = store.syncCatalog(catalogRes.value);
  if (!syncRes.ok) {
    console.error(`rss-web: ${syncRes.error.message}`);
    Deno.exit(1);
  }

  const { app, runRefresh } = createRssApp({ store, appUrl });

  const syncAll = async (): Promise<void> => {
    const active = store.listActiveFeeds();
    if (!active.ok) {
      console.error(`rss-web: sync failed: ${active.error.message}`);
      return;
    }
    const s = await runRefresh(active.value, "all", false);
    console.log(`rss-web: sync attempted=${s.attempted} ok=${s.succeeded} 304=${s.notModified} failed=${s.failed} new=${s.newItems}`);
  };

  // Sync on startup if never fetched or stale, then every 30 minutes.
  const status = store.getStatus(Date.now());
  if (status.ok && (status.value.lastFetchedAt === undefined || Date.now() - status.value.lastFetchedAt >= refreshIntervalMs)) {
    void syncAll();
  }
  setInterval(() => void syncAll(), refreshIntervalMs);

  console.log(`rss-web: listening on http://${hostname}:${port} (${syncRes.value} feeds, interval=${refreshIntervalMs / 60000}m)`);
  Deno.serve({ hostname, port }, app.fetch);
}
