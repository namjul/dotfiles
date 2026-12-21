#!/usr/bin/env -S deno run

/** Append-only Gmail IMAP -> Maildir retriever with bounded UID windowing. */

import * as Evolu from "@evolu/common";
import { ImapFlow } from "imapflow";

const WINDOW_SIZE = 10_000;
const PROGRESS_EVERY = 50;
const DEFAULT_RETRY_SCHEDULE: Evolu.Schedule<Evolu.Millis> = Evolu.fromDelays("2s", "5s", "15s");
const ENCODER = new TextEncoder();

const TRANSIENT_CODES = new Set([
  "NoConnection",
  "ETIMEDOUT",
  "CONNECT_TIMEOUT",
  "ECONNRESET",
  "EPIPE",
  "ECONNREFUSED",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EAI_AGAIN",
  "Z_BUF_ERROR",
]);

export interface MailboxInfo {
  readonly uidvalidity: number;
  readonly uidnext: number;
  readonly exists: number;
}

export interface FetchPayload {
  readonly rawBytes: Uint8Array;
  readonly mtimeSec: number | undefined;
}

export interface ConnectConfig {
  readonly host: string;
  readonly port: number;
  readonly timeoutMs: number;
  readonly user: string;
  readonly password: Evolu.Redacted<string>;
}

export interface ImapClient extends AsyncDisposable {
  readonly examine: (mailboxName: string) => Promise<MailboxInfo>;
  readonly list: () => Promise<ReadonlyArray<string>>;
  readonly uidSearch: (low: number, high: number) => Promise<ReadonlyArray<number>>;
  readonly uidFetch: (uid: number) => Promise<FetchPayload | undefined>;
}

export interface ImapTransientError extends Evolu.Typed<"ImapTransientError"> {
  readonly operation: string;
  readonly message: string;
}

export interface ImapFatalError extends Evolu.Typed<"ImapFatalError"> {
  readonly operation: string;
  readonly message: string;
}

export interface StateMismatchError extends Evolu.Typed<"StateMismatchError"> {
  readonly message: string;
}

export type SyncFailure = ImapTransientError | ImapFatalError | StateMismatchError;

export interface SyncOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly connect?: (
    config: ConnectConfig,
  ) => Promise<Evolu.Result<ImapClient, ImapTransientError | ImapFatalError>>;
  readonly schedule?: Evolu.Schedule<unknown, SyncFailure>;
}

const SyncState = Evolu.object({
  mailbox: Evolu.NonEmptyTrimmedString,
  uidvalidity: Evolu.NonNegativeInt,
  last_uid: Evolu.NonNegativeInt,
  messages_downloaded: Evolu.NonNegativeInt,
});
type SyncState = Evolu.InferType<typeof SyncState>;

interface MailConfig extends ConnectConfig {
  readonly mailboxName: Evolu.NonEmptyTrimmedString;
  readonly maildirPath: string;
  readonly stateDir: string;
  readonly maxMessages: number;
  readonly maxBytes: number;
}

interface ImapErrorShape {
  readonly code?: string;
  readonly responseStatus?: string;
  readonly authenticationFailed?: boolean;
}

const isTransientImapError = (err: unknown): boolean => {
  const shape = err as ImapErrorShape | undefined;
  if (
    shape?.authenticationFailed === true ||
    shape?.responseStatus === "NO" ||
    shape?.responseStatus === "BAD"
  ) {
    return false;
  }
  if (shape?.responseStatus === "BYE") {
    return true;
  }
  if (typeof shape?.code === "string") {
    return TRANSIENT_CODES.has(shape.code) || shape.code.startsWith("ERR_SSL_");
  }
  return false;
};

const formatCause = (cause: unknown): string =>
  cause instanceof Error ? `${cause.name}: ${cause.message}` : String(cause);

const mapImapError = (
  operation: string,
  cause: unknown,
): ImapTransientError | ImapFatalError => ({
  type: isTransientImapError(cause) ? "ImapTransientError" : "ImapFatalError",
  operation,
  message: formatCause(cause),
});

const tryImap = <T>(
  operation: string,
  fn: () => Promise<T>,
): Promise<Evolu.Result<T, ImapTransientError | ImapFatalError>> =>
  Evolu.tryAsync(fn, (cause) => mapImapError(operation, cause));

const formatFailure = (error: SyncFailure): string => {
  switch (error.type) {
    case "ImapTransientError":
    case "ImapFatalError":
      return `${error.operation}: ${error.message}`;
    case "StateMismatchError":
      return `load_state: ${error.message}`;
    default:
      return Evolu.exhaustiveCheck(error);
  }
};

const parseInternalDate = (value: Date | string | undefined): number | undefined => {
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isNaN(ms) ? undefined : Math.floor(ms / 1000);
  }
  if (typeof value === "string") {
    const ms = Date.parse(value);
    return Number.isNaN(ms) ? undefined : Math.floor(ms / 1000);
  }
  return undefined;
};

const connectImapFlow = async (
  config: ConnectConfig,
): Promise<Evolu.Result<ImapClient, ImapTransientError | ImapFatalError>> => {
  const raw = new ImapFlow({
    host: config.host,
    port: config.port,
    secure: true,
    auth: { user: config.user, pass: Evolu.revealRedacted(config.password) },
    logger: false,
    disableAutoIdle: true,
    connectionTimeout: config.timeoutMs,
    greetingTimeout: config.timeoutMs,
    socketTimeout: config.timeoutMs,
  });
  // ImapFlow extends EventEmitter; an unhandled socket 'error' event crashes Node/Deno.
  raw.on("error", () => {});

  const connected = await Evolu.tryAsync(
    () => raw.connect(),
    (cause) => {
      raw.close();
      const shape = cause as ImapErrorShape | undefined;
      return mapImapError(shape?.authenticationFailed === true ? "login" : "connect", cause);
    },
  );
  if (!connected.ok) {
    return connected;
  }

  return Evolu.ok({
    examine: async (mailboxName: string): Promise<MailboxInfo> => {
      const box = await raw.mailboxOpen(mailboxName, { readOnly: true });
      return {
        uidvalidity: Number(box.uidValidity),
        uidnext: box.uidNext,
        exists: box.exists,
      };
    },

    list: async (): Promise<ReadonlyArray<string>> => {
      const boxes = await raw.list();
      return boxes.map((box) =>
        box.specialUse ? `${box.path} (${box.specialUse})` : box.path
      );
    },

    uidSearch: async (low: number, high: number): Promise<ReadonlyArray<number>> => {
      const res = await raw.search({ uid: `${low}:${high}` }, { uid: true });
      if (!Array.isArray(res)) {
        return [];
      }
      // RFC 3501 UID ranges can return the highest existing UID even when out of range.
      return res.filter((u) => u >= low && u <= high).sort((a, b) => a - b);
    },

    uidFetch: async (uid: number): Promise<FetchPayload | undefined> => {
      const msg = await raw.fetchOne(String(uid), { source: true, internalDate: true }, { uid: true });
      if (!msg || !msg.source) {
        return undefined;
      }
      return {
        rawBytes: new Uint8Array(msg.source.buffer, msg.source.byteOffset, msg.source.byteLength),
        mtimeSec: parseInternalDate(msg.internalDate),
      };
    },

    [Symbol.asyncDispose]: async (): Promise<void> => {
      try {
        await raw.logout();
      } catch {
        raw.close();
      }
    },
  });
};

const writeAtomic = async (
  tmpPath: string,
  destPath: string,
  data: Uint8Array,
  mode: number,
  createNew: boolean,
): Promise<void> => {
  try {
    using file = await Deno.open(
      tmpPath,
      createNew
        ? { write: true, createNew: true, mode }
        : { write: true, create: true, truncate: true, mode },
    );
    for (let offset = 0; offset < data.length;) {
      offset += await file.write(data.subarray(offset));
    }
    await file.sync();
  } catch (err: unknown) {
    await Deno.remove(tmpPath).catch(() => {});
    throw err;
  }
  await Deno.rename(tmpPath, destPath);
};

const toNonNegativeInt = (value: number): Evolu.NonNegativeInt =>
  Evolu.getOrThrow(Evolu.NonNegativeInt.fromUnknown(value));

const saveState = (stateFile: string, state: SyncState): Promise<void> => {
  const ordered = {
    last_uid: state.last_uid,
    mailbox: state.mailbox,
    messages_downloaded: state.messages_downloaded,
    uidvalidity: state.uidvalidity,
  };
  const payload = ENCODER.encode(JSON.stringify(ordered, undefined, 2) + "\n");
  return writeAtomic(`${stateFile}.tmp`, stateFile, payload, 0o600, false);
};

const loadState = async (
  stateFile: string,
  mailboxName: Evolu.NonEmptyTrimmedString,
  uidvalidity: number,
): Promise<Evolu.Result<SyncState, StateMismatchError>> => {
  let raw: string;
  try {
    raw = await Deno.readTextFile(stateFile);
  } catch (err: unknown) {
    if (err instanceof Deno.errors.NotFound) {
      const initial: SyncState = {
        mailbox: mailboxName,
        uidvalidity: toNonNegativeInt(uidvalidity),
        last_uid: toNonNegativeInt(0),
        messages_downloaded: toNonNegativeInt(0),
      };
      await saveState(stateFile, initial);
      return Evolu.ok(initial);
    }
    throw err;
  }

  const parsed = SyncState.fromUnknown(JSON.parse(raw));
  if (!parsed.ok) {
    return Evolu.err({
      type: "StateMismatchError",
      message: `Invalid state file ${stateFile}: ${JSON.stringify(parsed.error)}`,
    });
  }
  if (parsed.value.mailbox !== mailboxName) {
    return Evolu.err({
      type: "StateMismatchError",
      message: `State mailbox mismatch: state has ${JSON.stringify(parsed.value.mailbox)}, config has ${JSON.stringify(mailboxName)}`,
    });
  }
  if (parsed.value.uidvalidity !== uidvalidity) {
    return Evolu.err({
      type: "StateMismatchError",
      message: `IMAP UIDVALIDITY changed (${parsed.value.uidvalidity} -> ${uidvalidity}); refusing to guess state`,
    });
  }
  return Evolu.ok(parsed.value);
};

let maildirSeq = 0;

const deliverMaildir = async (
  maildirPath: string,
  rawBytes: Uint8Array,
  mtimeSec: number | undefined,
): Promise<string> => {
  maildirSeq += 1;
  const nowMs = Date.now();
  const sec = Math.floor(nowMs / 1000);
  const usec = (nowMs % 1000) * 1000 + (maildirSeq % 1000);
  const host = Deno.hostname().replaceAll("/", "\\057").replaceAll(":", "\\072");
  const key = `${sec}.M${usec}P${Deno.pid}Q${maildirSeq}.${host}`;
  const newPath = `${maildirPath}/new/${key}`;

  await writeAtomic(`${maildirPath}/tmp/${key}`, newPath, rawBytes, 0o660, true);
  if (mtimeSec !== undefined) {
    await Deno.utime(newPath, mtimeSec, mtimeSec);
  }
  return key;
};

const requireEnv = (
  env: Readonly<Record<string, string | undefined>>,
  key: string,
): Evolu.NonEmptyTrimmedString => {
  const res = Evolu.NonEmptyTrimmedString.fromUnknown(env[key]);
  if (!res.ok) {
    throw new Error(`Missing or empty environment variable: ${key}`);
  }
  return res.value;
};

const parseIntEnv = (raw: string, key: string): number => {
  if (!/^\d+$/.test(raw)) {
    throw new Error(`Invalid integer for ${key}: ${raw}`);
  }
  return Number.parseInt(raw, 10);
};

const readConfig = async (
  env: Readonly<Record<string, string | undefined>>,
  requirePaths: boolean,
): Promise<MailConfig> => {
  const passwordFile = requireEnv(env, "MAIL_PASSWORD_FILE");
  return {
    host: env["MAIL_IMAP_HOST"] ?? "imap.gmail.com",
    port: parseIntEnv(env["MAIL_IMAP_PORT"] ?? "993", "MAIL_IMAP_PORT"),
    timeoutMs: parseIntEnv(env["MAIL_IMAP_TIMEOUT"] ?? "60", "MAIL_IMAP_TIMEOUT") * 1000,
    user: requireEnv(env, "MAIL_GMAIL_USER"),
    password: Evolu.createRedacted((await Deno.readTextFile(passwordFile)).trim()),
    mailboxName: requireEnv(env, "MAIL_GMAIL_MAILBOX"),
    maildirPath: requirePaths ? requireEnv(env, "MAIL_DIR") : "",
    stateDir: requirePaths ? requireEnv(env, "MAIL_STATE_DIR") : "",
    maxMessages: parseIntEnv(env["MAIL_MAX_MESSAGES_PER_SESSION"] ?? "1000", "MAIL_MAX_MESSAGES_PER_SESSION"),
    maxBytes: parseIntEnv(env["MAIL_MAX_BYTES_PER_SESSION"] ?? "80000000", "MAIL_MAX_BYTES_PER_SESSION"),
  };
};

const listFolders = (
  env: Readonly<Record<string, string | undefined>>,
): Evolu.Task<void, SyncFailure> =>
async () => {
  const cfg = await readConfig(env, false);
  const connRes = await connectImapFlow(cfg);
  if (!connRes.ok) {
    return connRes;
  }
  await using client = connRes.value;

  const listRes = await tryImap("list", () => client.list());
  if (!listRes.ok) {
    return listRes;
  }
  for (const folder of listRes.value) {
    console.log(folder);
  }

  const infoRes = await tryImap("examine", () => client.examine(cfg.mailboxName));
  if (!infoRes.ok) {
    return infoRes;
  }
  console.log(
    `\nEXAMINE ${cfg.mailboxName}: OK (exists=${infoRes.value.exists} uidvalidity=${infoRes.value.uidvalidity} uidnext=${infoRes.value.uidnext})`,
  );
  return Evolu.ok();
};

export const sync = (options?: SyncOptions): Evolu.Task<void, SyncFailure | Evolu.AbortError> =>
async (run) => {
  const env = options?.env ?? Deno.env.toObject();
  const cfg = await readConfig(env, true);
  const connect = options?.connect ?? connectImapFlow;
  const schedule = options?.schedule ?? DEFAULT_RETRY_SCHEDULE;

  await Deno.mkdir(`${cfg.maildirPath}/cur`, { recursive: true });
  await Deno.mkdir(`${cfg.maildirPath}/new`, { recursive: true });
  await Deno.mkdir(`${cfg.maildirPath}/tmp`, { recursive: true });
  await Deno.mkdir(cfg.stateDir, { recursive: true });
  const stateFile = `${cfg.stateDir}/gmail.json`;

  let fetchedCount = 0;
  let fetchedBytes = 0;
  let hitCap = false;
  let reconnects = 0;
  let connectedOnce = false;
  let lastUid = 0;
  let totalDownloaded = 0;
  let maxUid = 0;
  let upToDate = false;

  const attemptSync: Evolu.Task<void, SyncFailure> = async () => {
    const connRes = await connect(cfg);
    if (!connRes.ok) {
      return connRes;
    }
    await using client = connRes.value;

    const infoRes = await tryImap("examine", () => client.examine(cfg.mailboxName));
    if (!infoRes.ok) {
      return infoRes;
    }
    const info = infoRes.value;

    const stateRes = await loadState(stateFile, cfg.mailboxName, info.uidvalidity);
    if (!stateRes.ok) {
      return stateRes;
    }
    let state = stateRes.value;

    lastUid = state.last_uid;
    totalDownloaded = state.messages_downloaded;
    maxUid = Math.max(0, info.uidnext - 1);

    if (!connectedOnce) {
      console.log(
        `mail: connected mailbox=${JSON.stringify(cfg.mailboxName)} server_messages=${info.exists} uidvalidity=${info.uidvalidity} last_uid=${lastUid} max_uid=${maxUid}`,
      );
      connectedOnce = true;
    } else {
      console.log(
        `mail: reconnected attempt=${reconnects} last_uid=${lastUid}/${maxUid} fetched=${fetchedCount}`,
      );
    }

    if (lastUid >= maxUid) {
      if (fetchedCount === 0) {
        upToDate = true;
      }
      return Evolu.ok();
    }

    for (let cursor = lastUid + 1; cursor <= maxUid && !hitCap;) {
      const windowEnd = Math.min(cursor + WINDOW_SIZE - 1, maxUid);
      const uidsRes = await tryImap(`search ${cursor}:${windowEnd}`, () =>
        client.uidSearch(cursor, windowEnd)
      );
      if (!uidsRes.ok) {
        return uidsRes;
      }

      for (const uid of uidsRes.value) {
        const fetchRes = await tryImap(`fetch uid=${uid}`, () => client.uidFetch(uid));
        if (!fetchRes.ok) {
          return fetchRes;
        }
        const payload = fetchRes.value;
        if (payload === undefined) {
          console.log(`mail: uid=${uid} vanished before fetch; skipping`);
          lastUid = uid;
          state = { ...state, last_uid: toNonNegativeInt(lastUid) };
          await saveState(stateFile, state);
          continue;
        }

        await deliverMaildir(cfg.maildirPath, payload.rawBytes, payload.mtimeSec);
        fetchedCount += 1;
        fetchedBytes += payload.rawBytes.length;
        totalDownloaded += 1;
        lastUid = uid;
        state = {
          ...state,
          last_uid: toNonNegativeInt(lastUid),
          messages_downloaded: toNonNegativeInt(totalDownloaded),
        };
        await saveState(stateFile, state);

        if (fetchedCount % PROGRESS_EVERY === 0) {
          const mb = (fetchedBytes / (1024 * 1024)).toFixed(1);
          console.log(
            `mail: progress fetched=${fetchedCount} (${mb} MiB) total=${totalDownloaded} last_uid=${lastUid}/${maxUid}`,
          );
        }

        if (fetchedCount >= cfg.maxMessages || fetchedBytes >= cfg.maxBytes) {
          hitCap = true;
          break;
        }
      }

      if (!hitCap) {
        lastUid = Math.max(lastUid, windowEnd);
        state = { ...state, last_uid: toNonNegativeInt(lastUid) };
        await saveState(stateFile, state);
        cursor = windowEnd + 1;
      }
    }

    return Evolu.ok();
  };

  const result = await run(
    Evolu.retry(attemptSync, schedule, {
      shouldRetry: (error) => error.type === "ImapTransientError",
      onRetry: ({ error, attempt, delay }) => {
        reconnects = attempt;
        const delaySec = (delay / 1000).toFixed(delay % 1000 === 0 ? 0 : 1);
        console.error(
          `mail: transient error during ${formatFailure(error)}; reconnecting in ${delaySec}s (attempt ${attempt})`,
        );
      },
    }),
  );

  if (!result.ok) {
    if (Evolu.AbortError.is(result.error)) {
      return Evolu.err(result.error);
    }
    return Evolu.err(result.error.lastError);
  }

  if (upToDate) {
    console.log(`mail: up to date (total_downloaded=${totalDownloaded})`);
    return Evolu.ok();
  }

  const mb = (fetchedBytes / (1024 * 1024)).toFixed(2);
  const pct = (maxUid > 0 ? (lastUid / maxUid) * 100.0 : 100.0).toFixed(1);
  const reason = hitCap ? "session cap reached" : "caught up";
  const reconnectSuffix = reconnects > 0 ? ` reconnects=${reconnects}` : "";
  console.log(
    `mail: done (${reason}) fetched=${fetchedCount} (${mb} MiB) total=${totalDownloaded} last_uid=${lastUid}/${maxUid} (${pct}%)${reconnectSuffix}`,
  );
  return Evolu.ok();
};

const recordErrorFile = async (
  env: Readonly<Record<string, string | undefined>>,
  message: string,
): Promise<void> => {
  const errPath = env["MAIL_ERROR_FILE"];
  if (!errPath) {
    return;
  }
  const singleLine = message.split(/\r?\n/).join(" ").trim();
  await Deno.writeTextFile(errPath, singleLine + "\n").catch(() => {});
};

const unwrapDefect = (err: unknown): Error => {
  if (Evolu.AbortError.is(err)) {
    const reason = err.reason as { readonly defect?: unknown } | undefined;
    if (reason?.defect !== undefined) {
      return reason.defect instanceof Error ? reason.defect : new Error(String(reason.defect));
    }
  }
  return err instanceof Error ? err : new Error(String(err));
};

const main = async (): Promise<number> => {
  const env = Deno.env.toObject();
  try {
    await using run = Evolu.createRun();
    const task = Deno.args.includes("--list-folders") ? listFolders(env) : sync({ env });
    const result = await run(task);
    if (result.ok) {
      return 0;
    }
    if (Evolu.AbortError.is(result.error)) {
      throw result.error;
    }
    const msg = formatFailure(result.error);
    await recordErrorFile(env, msg);
    console.error(`mail: error: ${msg}`);
    return 1;
  } catch (err: unknown) {
    const unexpected = unwrapDefect(err);
    const msg = `unexpected ${unexpected.name}: ${unexpected.message}`;
    await recordErrorFile(env, msg);
    console.error(`mail: error: ${msg}`);
    if (unexpected.stack) {
      console.error(unexpected.stack);
    }
    return 1;
  }
};

if (import.meta.main) {
  Deno.exit(await main());
}
