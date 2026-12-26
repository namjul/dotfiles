#!/usr/bin/env -S deno run

/** Local Maildir + SQLite FTS5 store: incremental/rebuild indexing, search, MIME reading, and classification writes. */

import * as Evolu from "@evolu/common";
import * as Path from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import PostalMime, { type Address, type Email } from "postal-mime";

export interface StoreDbError extends Evolu.Typed<"StoreDbError"> {
  readonly operation: string;
  readonly message: string;
}

export interface StoreFsError extends Evolu.Typed<"StoreFsError"> {
  readonly operation: string;
  readonly message: string;
}

export interface StoreMimeError extends Evolu.Typed<"StoreMimeError"> {
  readonly operation: string;
  readonly message: string;
}

export type StoreError = StoreDbError | StoreFsError | StoreMimeError;

export type UrgencyLevel = "high" | "low";

export interface MailStoreLocation {
  readonly maildirPath: string;
  readonly dbPath: string;
}

export interface IndexStatus {
  readonly ready: boolean;
  readonly indexed: number;
}

export interface MessageSummary {
  readonly id: number;
  readonly filename: string;
  readonly fromName: string;
  readonly fromAddress: string;
  readonly toText: string;
  readonly subject: string;
  readonly dateMs: number;
  readonly snippet: string;
  readonly hasHtml: boolean;
  readonly attachmentCount: number;
  readonly sizeBytes: number;
  readonly category: string | undefined;
  readonly directToYou: boolean | undefined;
  readonly needsAction: boolean;
  readonly urgency: UrgencyLevel | undefined;
  readonly needsReview: boolean;
  readonly dismissedAt: number | undefined;
}

export interface AttachmentRecord {
  readonly id: number;
  readonly messageId: number;
  readonly partIndex: number;
  readonly filename: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly contentId: string | undefined;
  readonly disposition: string;
}

export interface MessageDetail extends MessageSummary {
  readonly messageId: string | undefined;
  readonly inReplyTo: string | undefined;
  readonly referencesHdr: string | undefined;
  readonly listId: string;
  readonly listUnsubscribe: string;
  readonly bodyText: string;
  readonly classificationJson: string | undefined;
  readonly classifiedAt: number | undefined;
  readonly attachments: ReadonlyArray<AttachmentRecord>;
}

export interface AttachmentPayload {
  readonly filename: string;
  readonly mimeType: string;
  readonly bytes: Uint8Array;
}

export interface CategoryCount {
  readonly name: string;
  readonly count: number;
}

export interface ListCategoriesOptions {
  readonly sinceDays?: number | undefined;
  readonly nowMs?: number | undefined;
}

export interface ListMessagesOptions {
  readonly query?: string | undefined;
  readonly category?: string | undefined;
  readonly sinceDays?: number | undefined;
  readonly nowMs?: number | undefined;
  readonly page: number;
  readonly pageSize: number;
}

export interface DismissResult {
  readonly found: boolean;
  readonly dismissedAt: number | undefined;
}

export interface ListMessagesResult {
  readonly items: ReadonlyArray<MessageSummary>;
  readonly total: number;
  readonly page: number;
  readonly pageSize: number;
  readonly totalPages: number;
}

export interface IndexStats {
  readonly scanned: number;
  readonly indexed: number;
  readonly failed: number;
  readonly total: number;
}

export interface IndexRunOptions {
  readonly quiet?: boolean | undefined;
}

export interface SetClassificationInput {
  readonly category: string | undefined;
  readonly directToYou?: boolean | undefined;
  readonly needsAction?: boolean | undefined;
  readonly urgency?: UrgencyLevel | undefined;
  readonly needsReview?: boolean | undefined;
  readonly classificationJson?: string | undefined;
  readonly classifiedAt?: number | undefined;
}

export interface ThreadMessageContext {
  readonly fromText: string;
  readonly dateMs: number;
  readonly snippet: string;
}

export interface ClassificationMessage {
  readonly id: number;
  readonly fromText: string;
  readonly toText: string;
  readonly subject: string;
  readonly dateMs: number;
  readonly listId: string;
  readonly listUnsubscribe: string;
  readonly bodyText: string;
  readonly threadContext: ReadonlyArray<ThreadMessageContext>;
}

export interface ListClassificationCandidatesOptions {
  readonly limit: number;
  readonly reclassify?: boolean | undefined;
  readonly sinceMs?: number | undefined;
}

export interface MailReader {
  readonly getIndexStatus: () => Evolu.Result<IndexStatus, StoreError>;
  readonly listCategories: (
    options?: ListCategoriesOptions,
  ) => Evolu.Result<ReadonlyArray<CategoryCount> | undefined, StoreError>;
  readonly listMessages: (
    options: ListMessagesOptions,
  ) => Evolu.Result<ListMessagesResult | undefined, StoreError>;
  readonly getMessage: (id: number) => Evolu.Result<MessageDetail | undefined, StoreError>;
  readonly getHtmlBody: (id: number) => Promise<Evolu.Result<string | undefined, StoreError>>;
  readonly getAttachment: (
    id: number,
    partIndex: number,
  ) => Promise<Evolu.Result<AttachmentPayload | undefined, StoreError>>;
}

export interface MailWebStore extends MailReader {
  readonly ensureIndexes: () => Evolu.Result<boolean, StoreError>;
  readonly setDismissed: (
    id: number,
    dismissed: boolean,
    nowMs?: number,
  ) => Evolu.Result<DismissResult, StoreError>;
}

export interface MailStore extends MailWebStore {
  readonly indexNew: (options?: IndexRunOptions) => Evolu.Task<IndexStats, StoreError>;
  readonly rebuildIndex: (options?: IndexRunOptions) => Evolu.Task<IndexStats, StoreError>;
  readonly listCandidatesForClassification: (
    options: ListClassificationCandidatesOptions,
  ) => Evolu.Result<ReadonlyArray<number>, StoreError>;
  readonly getMessageForClassification: (
    id: number,
  ) => Promise<Evolu.Result<ClassificationMessage | undefined, StoreError>>;
  readonly setClassification: (
    id: number,
    input: SetClassificationInput,
  ) => Evolu.Result<boolean, StoreError>;
}

export const formatStoreError = (error: StoreError): string => {
  switch (error.type) {
    case "StoreDbError":
    case "StoreFsError":
    case "StoreMimeError":
      return `${error.operation}: ${error.message}`;
    default:
      return Evolu.exhaustiveCheck(error);
  }
};

// ============================================================================
// Private SQLite & MIME Implementation
// ============================================================================

const BATCH_SIZE = 250;
const PROGRESS_EVERY = 500;
const MAX_BODY_CHARS = 200_000;
const SNIPPET_CHARS = 220;
const MAX_THREAD_CONTEXT_MESSAGES = 3;
const ENCODER = new TextEncoder();

interface ManagedDb extends Disposable {
  readonly raw: DatabaseSync;
}

interface InsertMessageInput {
  readonly filename: string;
  readonly messageId: string | undefined;
  readonly inReplyTo: string | undefined;
  readonly referencesHdr: string | undefined;
  readonly listId: string;
  readonly listUnsubscribe: string;
  readonly fromName: string;
  readonly fromAddress: string;
  readonly toText: string;
  readonly subject: string;
  readonly dateMs: number;
  readonly snippet: string;
  readonly bodyText: string;
  readonly hasHtml: boolean;
  readonly sizeBytes: number;
  readonly indexedAt: number;
  readonly attachments: ReadonlyArray<{
    readonly partIndex: number;
    readonly filename: string;
    readonly mimeType: string;
    readonly sizeBytes: number;
    readonly contentId: string | undefined;
    readonly disposition: string;
  }>;
}

interface RawMessageRow {
  readonly id: number;
  readonly filename: string;
  readonly from_name: string;
  readonly from_address: string;
  readonly to_text: string;
  readonly subject: string;
  readonly date_ms: number;
  readonly snippet: string;
  readonly has_html: number;
  readonly attachment_count: number;
  readonly size_bytes: number;
  readonly category: string | null;
  readonly direct_to_you?: number | null;
  readonly needs_action?: number | null;
  readonly urgency?: string | null;
  readonly needs_review?: number | null;
  readonly dismissed_at?: number | null;
}

interface RawDetailRow extends RawMessageRow {
  readonly message_id: string | null;
  readonly in_reply_to: string | null;
  readonly references_hdr: string | null;
  readonly list_id?: string | null;
  readonly list_unsubscribe?: string | null;
  readonly body_text: string;
  readonly classification_json: string | null;
  readonly classified_at: number | null;
}

interface RawAttachmentRow {
  readonly id: number;
  readonly message_id_fk: number;
  readonly part_index: number;
  readonly filename: string;
  readonly mime_type: string;
  readonly size_bytes: number;
  readonly content_id: string | null;
  readonly disposition: string;
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  filename TEXT NOT NULL UNIQUE,
  message_id TEXT,
  in_reply_to TEXT,
  references_hdr TEXT,
  list_id TEXT NOT NULL DEFAULT '',
  list_unsubscribe TEXT NOT NULL DEFAULT '',
  from_name TEXT NOT NULL DEFAULT '',
  from_address TEXT NOT NULL DEFAULT '',
  to_text TEXT NOT NULL DEFAULT '',
  subject TEXT NOT NULL DEFAULT '',
  date_ms INTEGER NOT NULL,
  snippet TEXT NOT NULL DEFAULT '',
  body_text TEXT NOT NULL DEFAULT '',
  has_html INTEGER NOT NULL DEFAULT 0,
  attachment_count INTEGER NOT NULL DEFAULT 0,
  size_bytes INTEGER NOT NULL DEFAULT 0,
  category TEXT,
  direct_to_you INTEGER,
  needs_action INTEGER NOT NULL DEFAULT 0,
  urgency TEXT,
  needs_review INTEGER NOT NULL DEFAULT 0,
  classification_json TEXT,
  classified_at INTEGER,
  dismissed_at INTEGER,
  indexed_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS attachments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  message_id_fk INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  part_index INTEGER NOT NULL,
  filename TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  content_id TEXT,
  disposition TEXT NOT NULL DEFAULT 'attachment'
);

CREATE INDEX IF NOT EXISTS idx_messages_date ON messages(date_ms DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_messages_category_date ON messages(category, date_ms DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_messages_msgid ON messages(message_id);
CREATE INDEX IF NOT EXISTS idx_attachments_msg ON attachments(message_id_fk, part_index);

CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
  subject,
  from_name,
  from_address,
  to_text,
  body_text,
  content='messages',
  content_rowid='id',
  tokenize='unicode61'
);

CREATE TRIGGER IF NOT EXISTS messages_ai AFTER INSERT ON messages BEGIN
  INSERT INTO messages_fts(rowid, subject, from_name, from_address, to_text, body_text)
  VALUES (new.id, new.subject, new.from_name, new.from_address, new.to_text, new.body_text);
END;

CREATE TRIGGER IF NOT EXISTS messages_ad AFTER DELETE ON messages BEGIN
  INSERT INTO messages_fts(messages_fts, rowid, subject, from_name, from_address, to_text, body_text)
  VALUES ('delete', old.id, old.subject, old.from_name, old.from_address, old.to_text, old.body_text);
END;

CREATE TRIGGER IF NOT EXISTS messages_au AFTER UPDATE ON messages BEGIN
  INSERT INTO messages_fts(messages_fts, rowid, subject, from_name, from_address, to_text, body_text)
  VALUES ('delete', old.id, old.subject, old.from_name, old.from_address, old.to_text, old.body_text);
  INSERT INTO messages_fts(rowid, subject, from_name, from_address, to_text, body_text)
  VALUES (new.id, new.subject, new.from_name, new.from_address, new.to_text, new.body_text);
END;
`;

const MIGRATION_COLUMNS: ReadonlyArray<readonly [string, string]> = [
  ["list_id", "TEXT NOT NULL DEFAULT ''"],
  ["list_unsubscribe", "TEXT NOT NULL DEFAULT ''"],
  ["direct_to_you", "INTEGER"],
  ["needs_action", "INTEGER NOT NULL DEFAULT 0"],
  ["urgency", "TEXT"],
  ["needs_review", "INTEGER NOT NULL DEFAULT 0"],
  ["dismissed_at", "INTEGER"],
];

const getMessageColumns = (db: DatabaseSync): ReadonlySet<string> => {
  const cols = db.prepare("PRAGMA table_info(messages)").all() as unknown as ReadonlyArray<{
    readonly name: string;
  }>;
  return new Set(cols.map((c) => c.name));
};

const ensureMigrations = (db: DatabaseSync): void => {
  const existing = getMessageColumns(db);
  for (const [col, def] of MIGRATION_COLUMNS) {
    if (!existing.has(col)) {
      db.exec(`ALTER TABLE messages ADD COLUMN ${col} ${def};`);
    }
  }
  // Drop broad non-partial indexes that trick SQLite into scanning all dismissed_at IS NULL rows.
  db.exec("DROP INDEX IF EXISTS idx_messages_triage;");
  db.exec("DROP INDEX IF EXISTS idx_messages_dismissed;");
  // Covering partial indexes so triage/category counts and tab switches never scan body_text table pages.
  db.exec(
    "CREATE INDEX IF NOT EXISTS idx_messages_urgent_active ON messages(urgency, date_ms DESC, id DESC) WHERE urgency IN ('high', 'low') AND dismissed_at IS NULL;",
  );
  db.exec(
    "CREATE INDEX IF NOT EXISTS idx_messages_action_active ON messages(date_ms DESC, id DESC) WHERE needs_action = 1 AND dismissed_at IS NULL;",
  );
  db.exec(
    "CREATE INDEX IF NOT EXISTS idx_messages_review_active ON messages(date_ms DESC, id DESC) WHERE needs_review = 1 AND dismissed_at IS NULL;",
  );
  db.exec(
    "CREATE INDEX IF NOT EXISTS idx_messages_done_active ON messages(dismissed_at DESC, id DESC, date_ms) WHERE dismissed_at IS NOT NULL;",
  );
  db.exec(
    "CREATE INDEX IF NOT EXISTS idx_messages_classified_date ON messages(date_ms DESC, id DESC) WHERE classified_at IS NOT NULL;",
  );
  db.exec(
    "CREATE INDEX IF NOT EXISTS idx_messages_unclassified_date ON messages(date_ms DESC, id DESC) WHERE classified_at IS NULL;",
  );
};

const formatCause = (cause: unknown): string =>
  cause instanceof Error ? `${cause.name}: ${cause.message}` : String(cause);

const dbError = (operation: string, cause: unknown): StoreDbError => ({
  type: "StoreDbError",
  operation,
  message: formatCause(cause),
});

const fsError = (operation: string, cause: unknown): StoreFsError => ({
  type: "StoreFsError",
  operation,
  message: formatCause(cause),
});

const mimeError = (operation: string, cause: unknown): StoreMimeError => ({
  type: "StoreMimeError",
  operation,
  message: formatCause(cause),
});

const wrapDb = (raw: DatabaseSync): ManagedDb => ({
  raw,
  [Symbol.dispose]: (): void => {
    raw.close();
  },
});

const openWriteDb = (dbPath: string): Evolu.Result<ManagedDb, StoreDbError> =>
  Evolu.trySync(
    () => {
      const db = new DatabaseSync(dbPath);
      try {
        db.exec("PRAGMA journal_mode = WAL;");
        db.exec("PRAGMA synchronous = NORMAL;");
        db.exec("PRAGMA foreign_keys = ON;");
        db.exec("PRAGMA busy_timeout = 5000;");
        db.exec(SCHEMA_SQL);
        ensureMigrations(db);
      } catch (err) {
        db.close();
        throw err;
      }
      return wrapDb(db);
    },
    (cause) => dbError("open_write", cause),
  );

const withReadDb = <T>(
  dbPath: string,
  operation: string,
  fn: (db: DatabaseSync) => T,
): Evolu.Result<T | undefined, StoreError> => {
  try {
    Deno.statSync(dbPath);
  } catch (err) {
    if (err instanceof Deno.errors.NotFound) return Evolu.ok(undefined);
    return Evolu.err(fsError("stat_db", err));
  }

  const openRes = Evolu.trySync(
    () => {
      const db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        db.exec("PRAGMA busy_timeout = 5000;");
      } catch (err) {
        db.close();
        throw err;
      }
      return wrapDb(db);
    },
    (cause) => dbError("open_read", cause),
  );
  if (!openRes.ok) return openRes;

  using db = openRes.value;
  return Evolu.trySync(() => fn(db.raw), (cause) => dbError(operation, cause));
};

const buildFtsQuery = (raw: string): string | undefined => {
  const tokens = raw
    .trim()
    .split(/\s+/)
    .map((tok) => tok.replaceAll('"', "").trim())
    .filter((tok) => tok.length > 0);
  if (tokens.length === 0) return undefined;
  return tokens.map((tok) => `"${tok}"*`).join(" ");
};

const stripHtml = (html: string): string =>
  html
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\s+/g, " ")
    .trim();

const buildSnippet = (text: string): string => {
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (collapsed.length <= SNIPPET_CHARS) return collapsed;
  return `${collapsed.slice(0, SNIPPET_CHARS - 1).trimEnd()}...`;
};

const formatAddresses = (addresses: ReadonlyArray<Address> | undefined): string => {
  if (!addresses || addresses.length === 0) return "";
  const parts: Array<string> = [];
  for (const addr of addresses) {
    if (addr.group && addr.group.length > 0) {
      parts.push(formatAddresses(addr.group));
    } else if (addr.name && addr.address) {
      parts.push(`${addr.name} <${addr.address}>`);
    } else if (addr.address) {
      parts.push(addr.address);
    } else if (addr.name) {
      parts.push(addr.name);
    }
  }
  return parts.filter((p) => p.length > 0).join(", ");
};

const formatFromText = (name: string, address: string): string => {
  if (name && address) return `${name} <${address}>`;
  return name || address || "(unknown sender)";
};

const parseDateMs = (dateStr: string | undefined, fallbackMs: number): number => {
  if (!dateStr) return fallbackMs;
  const parsed = Date.parse(dateStr);
  return Number.isFinite(parsed) ? parsed : fallbackMs;
};

const toUint8Array = (content: string | ArrayBuffer | Uint8Array): Uint8Array => {
  if (typeof content === "string") return ENCODER.encode(content);
  if (content instanceof Uint8Array) return content;
  return new Uint8Array(content);
};

const byteLengthOf = (content: string | ArrayBuffer | Uint8Array): number => {
  if (typeof content === "string") return ENCODER.encode(content).byteLength;
  return content.byteLength;
};

const findHeaderValue = (parsed: Email, key: string): string =>
  parsed.headers.find((h) => h.key === key)?.value?.trim() ?? "";

const toInsertInput = (
  relFilename: string,
  parsed: Email,
  sizeBytes: number,
  fallbackDateMs: number,
  nowMs: number,
): InsertMessageInput => {
  const rawBody = parsed.text?.trim()
    ? parsed.text.trim()
    : parsed.html
    ? stripHtml(parsed.html)
    : "";
  const bodyText = rawBody.length > MAX_BODY_CHARS ? rawBody.slice(0, MAX_BODY_CHARS) : rawBody;
  const fromName = parsed.from?.name?.trim() ?? "";
  const fromAddress = parsed.from?.address?.trim() ?? "";

  return {
    filename: relFilename,
    messageId: parsed.messageId?.trim() || undefined,
    inReplyTo: parsed.inReplyTo?.trim() || undefined,
    referencesHdr: findHeaderValue(parsed, "references") || undefined,
    listId: findHeaderValue(parsed, "list-id"),
    listUnsubscribe: findHeaderValue(parsed, "list-unsubscribe"),
    fromName,
    fromAddress,
    toText: formatAddresses(parsed.to),
    subject: parsed.subject?.trim() || "(no subject)",
    dateMs: parseDateMs(parsed.date, fallbackDateMs),
    snippet: buildSnippet(bodyText),
    bodyText,
    hasHtml: Boolean(parsed.html && parsed.html.trim().length > 0),
    sizeBytes,
    indexedAt: nowMs,
    attachments: parsed.attachments.map((att, idx) => ({
      partIndex: idx,
      filename: att.filename?.trim() || `attachment-${idx + 1}`,
      mimeType: att.mimeType || "application/octet-stream",
      sizeBytes: byteLengthOf(att.content),
      contentId: att.contentId?.trim() || undefined,
      disposition: att.disposition ?? "attachment",
    })),
  };
};

const parseUrgency = (raw: string | null | undefined): UrgencyLevel | undefined =>
  raw === "high" || raw === "low" ? raw : undefined;

const mapSummary = (row: RawMessageRow): MessageSummary => ({
  id: row.id,
  filename: row.filename,
  fromName: row.from_name,
  fromAddress: row.from_address,
  toText: row.to_text,
  subject: row.subject,
  dateMs: row.date_ms,
  snippet: row.snippet,
  hasHtml: row.has_html !== 0,
  attachmentCount: row.attachment_count,
  sizeBytes: row.size_bytes,
  category: row.category ?? undefined,
  directToYou: row.direct_to_you === null || row.direct_to_you === undefined
    ? undefined
    : row.direct_to_you !== 0,
  needsAction: (row.needs_action ?? 0) !== 0,
  urgency: parseUrgency(row.urgency),
  needsReview: (row.needs_review ?? 0) !== 0,
  dismissedAt: row.dismissed_at ?? undefined,
});

const insertMessageRow = (db: DatabaseSync, msg: InsertMessageInput): number => {
  const result = db
    .prepare(
      `INSERT OR IGNORE INTO messages (
        filename, message_id, in_reply_to, references_hdr, list_id, list_unsubscribe,
        from_name, from_address, to_text, subject, date_ms,
        snippet, body_text, has_html, attachment_count, size_bytes, indexed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      msg.filename,
      msg.messageId ?? null,
      msg.inReplyTo ?? null,
      msg.referencesHdr ?? null,
      msg.listId,
      msg.listUnsubscribe,
      msg.fromName,
      msg.fromAddress,
      msg.toText,
      msg.subject,
      msg.dateMs,
      msg.snippet,
      msg.bodyText,
      msg.hasHtml ? 1 : 0,
      msg.attachments.length,
      msg.sizeBytes,
      msg.indexedAt,
    );

  if (result.changes === 0) return 0;
  const messageId = Number(result.lastInsertRowid);

  if (msg.attachments.length > 0) {
    const insertAtt = db.prepare(
      `INSERT INTO attachments (
        message_id_fk, part_index, filename, mime_type, size_bytes, content_id, disposition
      ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const att of msg.attachments) {
      insertAtt.run(
        messageId,
        att.partIndex,
        att.filename,
        att.mimeType,
        att.sizeBytes,
        att.contentId ?? null,
        att.disposition,
      );
    }
  }

  return messageId;
};

const queryMessageCount = (db: DatabaseSync): number => {
  const row = db.prepare("SELECT COUNT(*) AS n FROM messages").get() as { readonly n: number };
  return row.n;
};

const queryMessageDetail = (db: DatabaseSync, id: number): MessageDetail | undefined => {
  const cols = getMessageColumns(db);
  const hasTriage = cols.has("needs_review");
  const hasDismissed = cols.has("dismissed_at");
  const extraCols = [
    hasTriage ? "list_id, list_unsubscribe, direct_to_you, needs_action, urgency, needs_review" : "",
    hasDismissed ? "dismissed_at" : "",
  ]
    .filter(Boolean)
    .join(", ");
  const extraSelect = extraCols ? `, ${extraCols}` : "";
  const row = db
    .prepare(
      `SELECT id, filename, message_id, in_reply_to, references_hdr,
              from_name, from_address, to_text, subject, date_ms,
              snippet, body_text, has_html, attachment_count, size_bytes,
              category, classification_json, classified_at${extraSelect}
       FROM messages
       WHERE id = ?`,
    )
    .get(id) as RawDetailRow | undefined;

  if (!row) return undefined;

  const attRows = db
    .prepare(
      `SELECT id, message_id_fk, part_index, filename, mime_type, size_bytes, content_id, disposition
       FROM attachments
       WHERE message_id_fk = ?
       ORDER BY part_index ASC`,
    )
    .all(id) as unknown as ReadonlyArray<RawAttachmentRow>;

  return {
    ...mapSummary(row),
    messageId: row.message_id ?? undefined,
    inReplyTo: row.in_reply_to ?? undefined,
    referencesHdr: row.references_hdr ?? undefined,
    listId: row.list_id ?? "",
    listUnsubscribe: row.list_unsubscribe ?? "",
    bodyText: row.body_text,
    classificationJson: row.classification_json ?? undefined,
    classifiedAt: row.classified_at ?? undefined,
    attachments: attRows.map((a) => ({
      id: a.id,
      messageId: a.message_id_fk,
      partIndex: a.part_index,
      filename: a.filename,
      mimeType: a.mime_type,
      sizeBytes: a.size_bytes,
      contentId: a.content_id ?? undefined,
      disposition: a.disposition,
    })),
  };
};

const extractReferencedIds = (msg: MessageDetail): ReadonlyArray<string> => {
  const raw = [msg.inReplyTo ?? "", msg.referencesHdr ?? ""].join(" ");
  const matches = raw.match(/<[^>]+>/g) ?? [];
  const seen = new Set<string>();
  const unique: Array<string> = [];
  for (const id of matches) {
    if (id !== msg.messageId && !seen.has(id)) {
      seen.add(id);
      unique.push(id);
    }
  }
  return unique.slice(-6);
};

const queryThreadContext = (
  db: DatabaseSync,
  msg: MessageDetail,
): ReadonlyArray<ThreadMessageContext> => {
  const refIds = extractReferencedIds(msg);
  if (refIds.length === 0) return [];
  const placeholders = refIds.map(() => "?").join(", ");
  const rows = db
    .prepare(
      `SELECT from_name, from_address, date_ms, snippet
       FROM messages
       WHERE id != ? AND message_id IN (${placeholders})
       ORDER BY date_ms DESC
       LIMIT ?`,
    )
    .all(msg.id, ...refIds, MAX_THREAD_CONTEXT_MESSAGES) as unknown as ReadonlyArray<{
      readonly from_name: string;
      readonly from_address: string;
      readonly date_ms: number;
      readonly snippet: string;
    }>;

  return rows.map((r) => ({
    fromText: formatFromText(r.from_name, r.from_address),
    dateMs: r.date_ms,
    snippet: r.snippet,
  }));
};

const resolveMailFile = (maildirPath: string, relFilename: string): string | undefined => {
  const root = Path.resolve(maildirPath);
  const full = Path.resolve(root, relFilename);
  if (!full.startsWith(`${root}${Path.sep}`)) return undefined;
  return full;
};

const parseMailFile = (
  maildirPath: string,
  relFilename: string,
): Promise<Evolu.Result<Email | undefined, StoreError>> => {
  const fullPath = resolveMailFile(maildirPath, relFilename);
  if (!fullPath) return Promise.resolve(Evolu.ok(undefined));

  return Evolu.tryAsync(
    async () => {
      let bytes: Uint8Array;
      try {
        bytes = Deno.readFileSync(fullPath);
      } catch (err) {
        if (err instanceof Deno.errors.NotFound) return undefined;
        throw err;
      }
      return await PostalMime.parse(bytes);
    },
    (cause) => mimeError(`parse ${relFilename}`, cause),
  );
};

const listMaildirFiles = (maildirPath: string): Evolu.Result<ReadonlyArray<string>, StoreFsError> =>
  Evolu.trySync(
    () => {
      const files: Array<string> = [];
      for (const subdir of ["new", "cur"]) {
        const dir = Path.join(maildirPath, subdir);
        let entries: Iterable<Deno.DirEntry>;
        try {
          entries = Deno.readDirSync(dir);
        } catch (err) {
          if (err instanceof Deno.errors.NotFound) continue;
          throw err;
        }
        for (const entry of entries) {
          if (entry.isFile && !entry.name.startsWith(".")) {
            files.push(`${subdir}/${entry.name}`);
          }
        }
      }
      files.sort();
      return files;
    },
    (cause) => fsError("list_maildir", cause),
  );

const removeIfExists = (filePath: string): void => {
  try {
    Deno.removeSync(filePath);
  } catch (err) {
    if (!(err instanceof Deno.errors.NotFound)) throw err;
  }
};

interface PreservedMessageState {
  readonly filename: string;
  readonly category: string | null;
  readonly direct_to_you: number | null;
  readonly needs_action: number;
  readonly urgency: string | null;
  readonly needs_review: number;
  readonly classification_json: string | null;
  readonly classified_at: number | null;
  readonly dismissed_at: number | null;
}

const snapshotPreservedState = (
  dbPath: string,
): Evolu.Result<ReadonlyArray<PreservedMessageState>, StoreError> => {
  const res = withReadDb(dbPath, "snapshot_preserved_state", (db) => {
    const cols = getMessageColumns(db);
    const hasTriage = cols.has("needs_review");
    const hasDismissed = cols.has("dismissed_at");
    const directExpr = hasTriage ? "direct_to_you" : "NULL AS direct_to_you";
    const actionExpr = hasTriage ? "needs_action" : "0 AS needs_action";
    const urgencyExpr = hasTriage ? "urgency" : "NULL AS urgency";
    const reviewExpr = hasTriage ? "needs_review" : "0 AS needs_review";
    const dismissedExpr = hasDismissed ? "dismissed_at" : "NULL AS dismissed_at";
    const whereClause = hasDismissed
      ? "WHERE classified_at IS NOT NULL OR dismissed_at IS NOT NULL"
      : "WHERE classified_at IS NOT NULL";
    return db
      .prepare(
        `SELECT filename, category, ${directExpr}, ${actionExpr}, ${urgencyExpr},
                ${reviewExpr}, classification_json, classified_at, ${dismissedExpr}
         FROM messages
         ${whereClause}`,
      )
      .all() as unknown as ReadonlyArray<PreservedMessageState>;
  });
  if (!res.ok) return res;
  return Evolu.ok(res.value ?? []);
};

const runIndexing = (
  location: MailStoreLocation,
  rebuild: boolean,
  options?: IndexRunOptions,
): Evolu.Task<IndexStats, StoreError> =>
async () => {
  const { maildirPath, dbPath } = location;
  const quiet = options?.quiet === true;

  // Preserve user dismissals and paid classifications across atomic full rebuilds.
  let preservedState: ReadonlyArray<PreservedMessageState> = [];
  if (rebuild) {
    const snapRes = snapshotPreservedState(dbPath);
    if (!snapRes.ok) return snapRes;
    preservedState = snapRes.value;
  }

  const prepRes = Evolu.trySync(
    () => {
      Deno.mkdirSync(Path.dirname(dbPath), { recursive: true });
      if (rebuild) {
        const target = `${dbPath}.rebuild`;
        for (const suffix of ["", "-wal", "-shm"]) {
          removeIfExists(`${target}${suffix}`);
        }
      }
    },
    (cause) => fsError("prepare_dir", cause),
  );
  if (!prepRes.ok) return prepRes;

  const targetDbPath = rebuild ? `${dbPath}.rebuild` : dbPath;
  const dbRes = openWriteDb(targetDbPath);
  if (!dbRes.ok) return dbRes;

  let total = 0;
  let indexed = 0;
  let failed = 0;
  let scanned = 0;

  {
    using db = dbRes.value;
    const filesRes = listMaildirFiles(maildirPath);
    if (!filesRes.ok) return filesRes;

    const allFiles = filesRes.value;
    scanned = allFiles.length;
    const existingRows = rebuild
      ? []
      : (db.raw.prepare("SELECT filename FROM messages").all() as unknown as ReadonlyArray<{
        readonly filename: string;
      }>);
    const existing = new Set(existingRows.map((r) => r.filename));
    const pending = allFiles.filter((f) => !existing.has(f));

    if (!quiet) {
      console.log(
        `mail-index: maildir_files=${allFiles.length} already_indexed=${existing.size} pending=${pending.length}`,
      );
    }

    for (let offset = 0; offset < pending.length; offset += BATCH_SIZE) {
      const slice = pending.slice(offset, offset + BATCH_SIZE);
      const batchInputs: Array<InsertMessageInput> = [];

      for (const relFilename of slice) {
        const fullPath = Path.join(maildirPath, relFilename);
        const statRes = Evolu.trySync(
          () => Deno.statSync(fullPath),
          (cause) => fsError(`stat ${relFilename}`, cause),
        );
        if (!statRes.ok) return statRes;

        const stat = statRes.value;
        const fallbackDateMs = stat.mtime ? stat.mtime.getTime() : Date.now();
        const nowMs = Date.now();

        const parsedRes = await Evolu.tryAsync(
          async () => {
            const raw = Deno.readFileSync(fullPath);
            const parsed = await PostalMime.parse(raw);
            return toInsertInput(relFilename, parsed, raw.byteLength, fallbackDateMs, nowMs);
          },
          (cause) => formatCause(cause),
        );

        if (parsedRes.ok) {
          batchInputs.push(parsedRes.value);
        } else {
          failed += 1;
          if (!quiet) {
            console.error(`mail-index: parse failed for ${relFilename}: ${parsedRes.error}`);
          }
          batchInputs.push({
            filename: relFilename,
            messageId: undefined,
            inReplyTo: undefined,
            referencesHdr: undefined,
            listId: "",
            listUnsubscribe: "",
            fromName: "",
            fromAddress: "",
            toText: "",
            subject: "(unparseable message)",
            dateMs: fallbackDateMs,
            snippet: parsedRes.error.slice(0, SNIPPET_CHARS),
            bodyText: "",
            hasHtml: false,
            sizeBytes: stat.size,
            indexedAt: nowMs,
            attachments: [],
          });
        }
      }

      const commitRes = Evolu.trySync(
        () => {
          db.raw.exec("BEGIN IMMEDIATE");
          try {
            for (const item of batchInputs) {
              insertMessageRow(db.raw, item);
              indexed += 1;
            }
            db.raw.exec("COMMIT");
          } catch (err) {
            db.raw.exec("ROLLBACK");
            throw err;
          }
        },
        (cause) => dbError("commit_batch", cause),
      );
      if (!commitRes.ok) return commitRes;

      if (!quiet && (indexed % PROGRESS_EVERY === 0 || offset + BATCH_SIZE >= pending.length)) {
        console.log(`mail-index: progress indexed=${indexed}/${pending.length} failed=${failed}`);
      }
    }

    if (rebuild && preservedState.length > 0) {
      const restoreRes = Evolu.trySync(
        () => {
          const updateStmt = db.raw.prepare(
            `UPDATE messages
             SET category = ?,
                 direct_to_you = ?,
                 needs_action = ?,
                 urgency = ?,
                 needs_review = ?,
                 classification_json = ?,
                 classified_at = ?,
                 dismissed_at = ?
             WHERE filename = ?`,
          );
          db.raw.exec("BEGIN IMMEDIATE");
          try {
            for (const row of preservedState) {
              updateStmt.run(
                row.category,
                row.direct_to_you,
                row.needs_action,
                row.urgency,
                row.needs_review,
                row.classification_json,
                row.classified_at,
                row.dismissed_at,
                row.filename,
              );
            }
            db.raw.exec("COMMIT");
          } catch (err) {
            db.raw.exec("ROLLBACK");
            throw err;
          }
        },
        (cause) => dbError("restore_preserved_state", cause),
      );
      if (!restoreRes.ok) return restoreRes;
    }

    total = queryMessageCount(db.raw);
    if (rebuild) {
      db.raw.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    }
  }

  if (rebuild) {
    const swapRes = Evolu.trySync(
      () => {
        Deno.renameSync(targetDbPath, dbPath);
        for (const suffix of ["-wal", "-shm"]) {
          removeIfExists(`${targetDbPath}${suffix}`);
        }
      },
      (cause) => fsError("swap_rebuild", cause),
    );
    if (!swapRes.ok) return swapRes;
  }

  if (!quiet) {
    console.log(`mail-index: done indexed=${indexed} failed=${failed} total=${total}`);
  }

  return Evolu.ok({ scanned, indexed, failed, total });
};

// ============================================================================
// Public Factories & CLI Entrypoint
// ============================================================================

export const createMailReader = (location: MailStoreLocation): MailReader => {
  const { maildirPath, dbPath } = location;

  const getMessage = (id: number): Evolu.Result<MessageDetail | undefined, StoreError> =>
    withReadDb(dbPath, "get_message", (db) => queryMessageDetail(db, id));

  return {
    getIndexStatus: (): Evolu.Result<IndexStatus, StoreError> => {
      const res = withReadDb(dbPath, "count_messages", queryMessageCount);
      if (!res.ok) return res;
      return Evolu.ok({
        ready: res.value !== undefined,
        indexed: res.value ?? 0,
      });
    },

    listCategories: (
      options?: ListCategoriesOptions,
    ): Evolu.Result<ReadonlyArray<CategoryCount> | undefined, StoreError> =>
      withReadDb(dbPath, "list_categories", (db) => {
        const cols = getMessageColumns(db);
        const hasTriage = cols.has("needs_review");
        const hasDismissed = cols.has("dismissed_at");
        const cutoffMs = options?.sinceDays !== undefined && options.sinceDays > 0
          ? (options.nowMs ?? Date.now()) - options.sinceDays * 86_400_000
          : undefined;
        const dateFilter = cutoffMs !== undefined ? "date_ms >= ?" : "";
        const dateParams: ReadonlyArray<SQLInputValue> = cutoffMs !== undefined ? [cutoffMs] : [];
        const andDate = dateFilter ? ` AND ${dateFilter}` : "";
        const whereDate = dateFilter ? `WHERE ${dateFilter}` : "";
        const activeFilter = hasDismissed ? " AND dismissed_at IS NULL" : "";

        const totalRow = db
          .prepare(`SELECT COUNT(*) AS n FROM messages ${whereDate}`)
          .get(...dateParams) as { readonly n: number };
        const categories: Array<CategoryCount> = [{ name: "all", count: totalRow.n }];

        if (hasTriage) {
          const urgentRow = db
            .prepare(
              `SELECT COUNT(*) AS n FROM messages WHERE urgency IN ('high', 'low')${activeFilter}${andDate}`,
            )
            .get(...dateParams) as { readonly n: number };
          const actionRow = db
            .prepare(`SELECT COUNT(*) AS n FROM messages WHERE needs_action = 1${activeFilter}${andDate}`)
            .get(...dateParams) as { readonly n: number };
          const reviewRow = db
            .prepare(`SELECT COUNT(*) AS n FROM messages WHERE needs_review = 1${activeFilter}${andDate}`)
            .get(...dateParams) as { readonly n: number };
          if (urgentRow.n > 0) categories.push({ name: "urgent", count: urgentRow.n });
          if (actionRow.n > 0) categories.push({ name: "action", count: actionRow.n });
          if (reviewRow.n > 0) categories.push({ name: "review", count: reviewRow.n });
        }

        if (hasDismissed) {
          const doneRow = db
            .prepare(`SELECT COUNT(*) AS n FROM messages WHERE dismissed_at IS NOT NULL${andDate}`)
            .get(...dateParams) as { readonly n: number };
          if (doneRow.n > 0) categories.push({ name: "done", count: doneRow.n });
        }

        const groupedRows = db
          .prepare(
            `SELECT category AS name, COUNT(*) AS n
             FROM messages
             WHERE category IS NOT NULL${andDate}
             GROUP BY category
             ORDER BY n DESC, name ASC`,
          )
          .all(...dateParams) as unknown as ReadonlyArray<{ readonly name: string; readonly n: number }>;

        for (const row of groupedRows) {
          categories.push({ name: row.name, count: row.n });
        }

        const classifiedRow = db
          .prepare(`SELECT COUNT(*) AS n FROM messages WHERE classified_at IS NOT NULL${andDate}`)
          .get(...dateParams) as { readonly n: number };
        categories.push({
          name: "unclassified",
          count: Math.max(0, totalRow.n - classifiedRow.n),
        });
        return categories;
      }),

    listMessages: (
      options: ListMessagesOptions,
    ): Evolu.Result<ListMessagesResult | undefined, StoreError> =>
      withReadDb(dbPath, "list_messages", (db) => {
        const cols = getMessageColumns(db);
        const hasTriage = cols.has("needs_review");
        const hasDismissed = cols.has("dismissed_at");
        const pageSize = Math.max(1, Math.min(options.pageSize, 100));
        const page = Math.max(1, options.page);
        const offset = (page - 1) * pageSize;
        const ftsQuery = options.query ? buildFtsQuery(options.query) : undefined;
        const category = options.category && options.category !== "all"
          ? options.category
          : undefined;
        const cutoffMs = options.sinceDays !== undefined && options.sinceDays > 0
          ? (options.nowMs ?? Date.now()) - options.sinceDays * 86_400_000
          : undefined;

        const whereParts: Array<string> = [];
        const params: Array<SQLInputValue> = [];

        let fromClause = "FROM messages m";
        if (ftsQuery) {
          fromClause = "FROM messages_fts f JOIN messages m ON m.id = f.rowid";
          whereParts.push("messages_fts MATCH ?");
          params.push(ftsQuery);
        }

        if (cutoffMs !== undefined) {
          whereParts.push("m.date_ms >= ?");
          params.push(cutoffMs);
        }

        let orderClause = "ORDER BY m.date_ms DESC, m.id DESC";
        if (category === "unclassified") {
          whereParts.push("m.classified_at IS NULL");
        } else if (category === "done") {
          whereParts.push(hasDismissed ? "m.dismissed_at IS NOT NULL" : "1 = 0");
          if (hasDismissed) {
            orderClause = "ORDER BY m.dismissed_at DESC, m.id DESC";
          }
        } else if (category === "urgent") {
          whereParts.push(hasTriage ? "m.urgency IN ('high', 'low')" : "1 = 0");
          if (hasDismissed) whereParts.push("m.dismissed_at IS NULL");
          if (hasTriage) {
            orderClause =
              "ORDER BY CASE m.urgency WHEN 'high' THEN 0 ELSE 1 END, m.date_ms DESC, m.id DESC";
          }
        } else if (category === "action") {
          whereParts.push(hasTriage ? "m.needs_action = 1" : "1 = 0");
          if (hasDismissed) whereParts.push("m.dismissed_at IS NULL");
        } else if (category === "review") {
          whereParts.push(hasTriage ? "m.needs_review = 1" : "1 = 0");
          if (hasDismissed) whereParts.push("m.dismissed_at IS NULL");
        } else if (category !== undefined) {
          whereParts.push("m.category = ?");
          params.push(category);
        }

        const whereSql = whereParts.length > 0 ? `WHERE ${whereParts.join(" AND ")}` : "";

        let total: number;
        if (ftsQuery === undefined && category === "unclassified") {
          const totalAll = db
            .prepare(
              cutoffMs !== undefined
                ? "SELECT COUNT(*) AS n FROM messages WHERE date_ms >= ?"
                : "SELECT COUNT(*) AS n FROM messages",
            )
            .get(...(cutoffMs !== undefined ? [cutoffMs] : [])) as { readonly n: number };
          const totalClassified = db
            .prepare(
              cutoffMs !== undefined
                ? "SELECT COUNT(*) AS n FROM messages WHERE classified_at IS NOT NULL AND date_ms >= ?"
                : "SELECT COUNT(*) AS n FROM messages WHERE classified_at IS NOT NULL",
            )
            .get(...(cutoffMs !== undefined ? [cutoffMs] : [])) as { readonly n: number };
          total = Math.max(0, totalAll.n - totalClassified.n);
        } else {
          const countRow = db
            .prepare(`SELECT COUNT(*) AS n ${fromClause} ${whereSql}`)
            .get(...params) as { readonly n: number };
          total = countRow.n;
        }
        const totalPages = Math.max(1, Math.ceil(total / pageSize));

        const extraCols = [
          hasTriage ? "m.direct_to_you, m.needs_action, m.urgency, m.needs_review" : "",
          hasDismissed ? "m.dismissed_at" : "",
        ]
          .filter(Boolean)
          .join(", ");
        const extraSelect = extraCols ? `, ${extraCols}` : "";
        const rows = db
          .prepare(
            `SELECT m.id, m.filename, m.from_name, m.from_address, m.to_text,
                    m.subject, m.date_ms, m.snippet, m.has_html, m.attachment_count,
                    m.size_bytes, m.category${extraSelect}
             ${fromClause}
             ${whereSql}
             ${orderClause}
             LIMIT ? OFFSET ?`,
          )
          .all(...params, pageSize, offset) as unknown as ReadonlyArray<RawMessageRow>;

        return {
          items: rows.map(mapSummary),
          total,
          page,
          pageSize,
          totalPages,
        };
      }),

    getMessage,

    getHtmlBody: async (id: number): Promise<Evolu.Result<string | undefined, StoreError>> => {
      const msgRes = getMessage(id);
      if (!msgRes.ok) return msgRes;
      if (!msgRes.value) return Evolu.ok(undefined);

      const parsedRes = await parseMailFile(maildirPath, msgRes.value.filename);
      if (!parsedRes.ok) return parsedRes;
      return Evolu.ok(parsedRes.value?.html || undefined);
    },

    getAttachment: async (
      id: number,
      partIndex: number,
    ): Promise<Evolu.Result<AttachmentPayload | undefined, StoreError>> => {
      if (partIndex < 0) return Evolu.ok(undefined);
      const msgRes = getMessage(id);
      if (!msgRes.ok) return msgRes;
      if (!msgRes.value) return Evolu.ok(undefined);

      const parsedRes = await parseMailFile(maildirPath, msgRes.value.filename);
      if (!parsedRes.ok) return parsedRes;
      const att = parsedRes.value?.attachments[partIndex];
      if (!att) return Evolu.ok(undefined);

      return Evolu.ok({
        filename: att.filename?.trim() || `attachment-${partIndex + 1}`,
        mimeType: att.mimeType || "application/octet-stream",
        bytes: toUint8Array(att.content),
      });
    },
  };
};

export const createMailStore = (location: MailStoreLocation): MailStore => {
  const reader = createMailReader(location);

  return {
    ...reader,

    ensureIndexes: (): Evolu.Result<boolean, StoreError> => {
      try {
        Deno.statSync(location.dbPath);
      } catch (err) {
        if (err instanceof Deno.errors.NotFound) return Evolu.ok(false);
        return Evolu.err(fsError("stat_db", err));
      }
      const dbRes = openWriteDb(location.dbPath);
      if (!dbRes.ok) return dbRes;
      using _db = dbRes.value;
      return Evolu.ok(true);
    },

    setDismissed: (
      id: number,
      dismissed: boolean,
      nowMs?: number,
    ): Evolu.Result<DismissResult, StoreError> => {
      const dbRes = openWriteDb(location.dbPath);
      if (!dbRes.ok) return dbRes;

      using db = dbRes.value;
      return Evolu.trySync(
        () => {
          const ts = dismissed ? (nowMs ?? Date.now()) : null;
          const res = db.raw
            .prepare("UPDATE messages SET dismissed_at = ? WHERE id = ?")
            .run(ts, id);
          return { found: res.changes > 0, dismissedAt: ts ?? undefined };
        },
        (cause) => dbError("set_dismissed", cause),
      );
    },

    indexNew: (options?: IndexRunOptions): Evolu.Task<IndexStats, StoreError> =>
      runIndexing(location, false, options),

    rebuildIndex: (options?: IndexRunOptions): Evolu.Task<IndexStats, StoreError> =>
      runIndexing(location, true, options),

    listCandidatesForClassification: (
      options: ListClassificationCandidatesOptions,
    ): Evolu.Result<ReadonlyArray<number>, StoreError> => {
      const limit = Math.max(1, options.limit);
      const dbRes = openWriteDb(location.dbPath);
      if (!dbRes.ok) return dbRes;

      using db = dbRes.value;
      return Evolu.trySync(
        () => {
          const whereParts: Array<string> = [];
          const params: Array<SQLInputValue> = [];
          if (options.reclassify !== true) {
            whereParts.push("classified_at IS NULL");
          }
          if (options.sinceMs !== undefined) {
            whereParts.push("date_ms >= ?");
            params.push(options.sinceMs);
          }
          const where = whereParts.length > 0 ? `WHERE ${whereParts.join(" AND ")}` : "";
          params.push(limit);
          const rows = db.raw
            .prepare(`SELECT id FROM messages ${where} ORDER BY date_ms DESC, id DESC LIMIT ?`)
            .all(...params) as unknown as ReadonlyArray<{ readonly id: number }>;
          return rows.map((r) => r.id);
        },
        (cause) => dbError("list_candidates", cause),
      );
    },

    getMessageForClassification: async (
      id: number,
    ): Promise<Evolu.Result<ClassificationMessage | undefined, StoreError>> => {
      const dataRes = withReadDb(location.dbPath, "get_for_classification", (db) => {
        const msg = queryMessageDetail(db, id);
        if (!msg) return undefined;
        return { msg, threadContext: queryThreadContext(db, msg) };
      });
      if (!dataRes.ok) return dataRes;
      if (!dataRes.value) return Evolu.ok(undefined);

      const { msg, threadContext } = dataRes.value;
      let listId = msg.listId;
      let listUnsubscribe = msg.listUnsubscribe;

      // Emails indexed before List-ID / List-Unsubscribe columns existed can still supply headers from Maildir.
      if (!listId && !listUnsubscribe) {
        const parsedRes = await parseMailFile(location.maildirPath, msg.filename);
        if (parsedRes.ok && parsedRes.value) {
          listId = findHeaderValue(parsedRes.value, "list-id");
          listUnsubscribe = findHeaderValue(parsedRes.value, "list-unsubscribe");
        }
      }

      return Evolu.ok({
        id: msg.id,
        fromText: formatFromText(msg.fromName, msg.fromAddress),
        toText: msg.toText,
        subject: msg.subject,
        dateMs: msg.dateMs,
        listId,
        listUnsubscribe,
        bodyText: msg.bodyText,
        threadContext,
      });
    },

    setClassification: (
      id: number,
      input: SetClassificationInput,
    ): Evolu.Result<boolean, StoreError> => {
      const dbRes = openWriteDb(location.dbPath);
      if (!dbRes.ok) return dbRes;

      using db = dbRes.value;
      return Evolu.trySync(
        () => {
          const classifiedAt = input.classifiedAt ?? Date.now();
          const res = db.raw
            .prepare(
              `UPDATE messages
               SET category = ?,
                   direct_to_you = ?,
                   needs_action = ?,
                   urgency = ?,
                   needs_review = ?,
                   classification_json = ?,
                   classified_at = ?
               WHERE id = ?`,
            )
            .run(
              input.category ?? null,
              input.directToYou === undefined ? null : (input.directToYou ? 1 : 0),
              input.needsAction === true ? 1 : 0,
              input.urgency ?? null,
              input.needsReview === true ? 1 : 0,
              input.classificationJson ?? null,
              classifiedAt,
              id,
            );
          return res.changes > 0;
        },
        (cause) => dbError("set_classification", cause),
      );
    },
  };
};

const recordErrorFile = async (
  env: Readonly<Record<string, string | undefined>>,
  message: string,
): Promise<void> => {
  const errPath = env["MAIL_ERROR_FILE"];
  if (!errPath) return;
  const singleLine = message.split(/\r?\n/).join(" ").trim();
  await Deno.writeTextFile(errPath, `${singleLine}\n`).catch(() => {});
};

const main = async (): Promise<number> => {
  const env = Deno.env.toObject();
  const maildirPath = env["MAIL_DIR"] ?? "/root/.local/share/mail/maildir";
  const dbPath = env["MAIL_INDEX_DB"] ?? "/root/.local/share/mail/index/index.sqlite";
  const rebuild = Deno.args.includes("--rebuild");

  const store = createMailStore({ maildirPath, dbPath });
  await using run = Evolu.createRun();
  const result = await run(rebuild ? store.rebuildIndex() : store.indexNew());
  if (result.ok) return 0;

  const msg = formatStoreError(result.error);
  await recordErrorFile(env, msg);
  console.error(`mail-index: error: ${msg}`);
  return 1;
};

if (import.meta.main) {
  Deno.exit(await main());
}
