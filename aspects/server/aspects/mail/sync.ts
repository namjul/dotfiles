#!/usr/bin/env -S deno run

/** Append-only Gmail IMAP -> Maildir retriever with bounded UID windowing. */

import { ImapFlow } from "imapflow";

const WINDOW_SIZE = 10_000;
const PROGRESS_EVERY = 50;
const DEFAULT_RETRY_DELAYS: readonly number[] = [2, 5, 15];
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

export interface ImapClient {
  readonly examine: (mailboxName: string) => Promise<MailboxInfo>;
  readonly list: () => Promise<ReadonlyArray<string>>;
  readonly uidSearch: (low: number, high: number) => Promise<ReadonlyArray<number>>;
  readonly uidFetch: (uid: number) => Promise<FetchPayload | undefined>;
  readonly close: () => Promise<void>;
}

export interface ConnectConfig {
  readonly host: string;
  readonly port: number;
  readonly timeoutMs: number;
  readonly user: string;
  readonly password: string;
}

export interface SyncOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly connect?: (config: ConnectConfig) => Promise<ImapClient>;
  readonly sleep?: (seconds: number) => Promise<void>;
  readonly retryDelays?: ReadonlyArray<number>;
  readonly deliver?: (
    maildirPath: string,
    rawBytes: Uint8Array,
    mtimeSec: number | undefined,
  ) => Promise<string>;
}

export class SyncError extends Error {
  readonly operation: string;
  readonly transient: boolean;

  constructor(operation: string, cause: unknown, transient: boolean) {
    const err = cause instanceof Error ? cause : new Error(String(cause));
    super(`${operation}: ${err.name}: ${err.message}`, { cause: err });
    this.name = "SyncError";
    this.operation = operation;
    this.transient = transient;
  }
}

interface SyncState {
  readonly mailbox: string;
  readonly uidvalidity: number;
  readonly last_uid: number;
  readonly messages_downloaded: number;
}

interface MailConfig extends ConnectConfig {
  readonly mailboxName: string;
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
  if (err instanceof SyncError) {
    return err.transient;
  }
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

const runOp = async <T>(operation: string, fn: () => Promise<T>): Promise<T> => {
  try {
    return await fn();
  } catch (err: unknown) {
    if (err instanceof SyncError) {
      throw err;
    }
    throw new SyncError(operation, err, isTransientImapError(err));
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

const connectImapFlow = async (config: ConnectConfig): Promise<ImapClient> => {
  const raw = new ImapFlow({
    host: config.host,
    port: config.port,
    secure: true,
    auth: { user: config.user, pass: config.password },
    logger: false,
    disableAutoIdle: true,
    connectionTimeout: config.timeoutMs,
    greetingTimeout: config.timeoutMs,
    socketTimeout: config.timeoutMs,
  });
  // ImapFlow extends EventEmitter; an unhandled socket 'error' event crashes Node/Deno.
  raw.on("error", () => {});

  try {
    await raw.connect();
  } catch (err: unknown) {
    raw.close();
    const shape = err as ImapErrorShape | undefined;
    const op = shape?.authenticationFailed === true ? "login" : "connect";
    throw new SyncError(op, err, isTransientImapError(err));
  }

  return {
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

    close: async (): Promise<void> => {
      try {
        await raw.logout();
      } catch {
        raw.close();
      }
    },
  };
};

const writeAtomic = async (
  tmpPath: string,
  destPath: string,
  data: Uint8Array,
  mode: number,
  createNew: boolean,
): Promise<void> => {
  const file = await Deno.open(
    tmpPath,
    createNew
      ? { write: true, createNew: true, mode }
      : { write: true, create: true, truncate: true, mode },
  );
  try {
    for (let offset = 0; offset < data.length;) {
      offset += await file.write(data.subarray(offset));
    }
    await file.sync();
  } catch (err: unknown) {
    file.close();
    await Deno.remove(tmpPath).catch(() => {});
    throw err;
  }
  file.close();
  await Deno.rename(tmpPath, destPath);
};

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
  mailboxName: string,
  uidvalidity: number,
): Promise<SyncState> => {
  let raw: string;
  try {
    raw = await Deno.readTextFile(stateFile);
  } catch (err: unknown) {
    if (err instanceof Deno.errors.NotFound) {
      const initial: SyncState = {
        mailbox: mailboxName,
        uidvalidity,
        last_uid: 0,
        messages_downloaded: 0,
      };
      await saveState(stateFile, initial);
      return initial;
    }
    throw err;
  }

  const parsed = JSON.parse(raw) as Partial<SyncState>;
  if (parsed.mailbox !== mailboxName) {
    throw new SyncError(
      "load_state",
      new Error(`State mailbox mismatch: state has ${JSON.stringify(parsed.mailbox)}, config has ${JSON.stringify(mailboxName)}`),
      false,
    );
  }
  if (parsed.uidvalidity !== uidvalidity) {
    throw new SyncError(
      "load_state",
      new Error(`IMAP UIDVALIDITY changed (${String(parsed.uidvalidity)} -> ${uidvalidity}); refusing to guess state`),
      false,
    );
  }
  return {
    mailbox: mailboxName,
    uidvalidity,
    last_uid: Number(parsed.last_uid ?? 0),
    messages_downloaded: Number(parsed.messages_downloaded ?? 0),
  };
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
): string => {
  const value = env[key];
  if (!value) {
    throw new Error(`Missing required environment variable: ${key}`);
  }
  return value;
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
    password: (await Deno.readTextFile(passwordFile)).trim(),
    mailboxName: requireEnv(env, "MAIL_GMAIL_MAILBOX"),
    maildirPath: requirePaths ? requireEnv(env, "MAIL_DIR") : "",
    stateDir: requirePaths ? requireEnv(env, "MAIL_STATE_DIR") : "",
    maxMessages: parseIntEnv(env["MAIL_MAX_MESSAGES_PER_SESSION"] ?? "1000", "MAIL_MAX_MESSAGES_PER_SESSION"),
    maxBytes: parseIntEnv(env["MAIL_MAX_BYTES_PER_SESSION"] ?? "80000000", "MAIL_MAX_BYTES_PER_SESSION"),
  };
};

const defaultSleep = (seconds: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, seconds * 1000));

const listFolders = async (options?: SyncOptions): Promise<void> => {
  const env = options?.env ?? Deno.env.toObject();
  const cfg = await readConfig(env, false);
  const connect = options?.connect ?? connectImapFlow;

  const client = await runOp("connect", () => connect(cfg));
  try {
    for (const folder of await runOp("list", () => client.list())) {
      console.log(folder);
    }
    const info = await runOp("examine", () => client.examine(cfg.mailboxName));
    console.log(
      `\nEXAMINE ${cfg.mailboxName}: OK (exists=${info.exists} uidvalidity=${info.uidvalidity} uidnext=${info.uidnext})`,
    );
  } finally {
    await client.close();
  }
};

export const sync = async (options?: SyncOptions): Promise<void> => {
  const env = options?.env ?? Deno.env.toObject();
  const cfg = await readConfig(env, true);
  const connect = options?.connect ?? connectImapFlow;
  const sleep = options?.sleep ?? defaultSleep;
  const retryDelays = options?.retryDelays ?? DEFAULT_RETRY_DELAYS;
  const deliver = options?.deliver ?? deliverMaildir;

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

  while (true) {
    let client: ImapClient | undefined;
    try {
      client = await runOp("connect", () => connect(cfg));
      const info = await runOp("examine", () => client!.examine(cfg.mailboxName));
      let state = await loadState(stateFile, cfg.mailboxName, info.uidvalidity);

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
          console.log(`mail: up to date (total_downloaded=${totalDownloaded})`);
          return;
        }
        break;
      }

      for (let cursor = lastUid + 1; cursor <= maxUid && !hitCap;) {
        const windowEnd = Math.min(cursor + WINDOW_SIZE - 1, maxUid);
        const uids = await runOp(`search ${cursor}:${windowEnd}`, () =>
          client!.uidSearch(cursor, windowEnd)
        );

        for (const uid of uids) {
          const payload = await runOp(`fetch uid=${uid}`, () => client!.uidFetch(uid));
          if (payload === undefined) {
            console.log(`mail: uid=${uid} vanished before fetch; skipping`);
            lastUid = uid;
            state = { ...state, last_uid: lastUid };
            await saveState(stateFile, state);
            continue;
          }

          await deliver(cfg.maildirPath, payload.rawBytes, payload.mtimeSec);
          fetchedCount += 1;
          fetchedBytes += payload.rawBytes.length;
          totalDownloaded += 1;
          lastUid = uid;
          state = { ...state, last_uid: lastUid, messages_downloaded: totalDownloaded };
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
          state = { ...state, last_uid: lastUid };
          await saveState(stateFile, state);
          cursor = windowEnd + 1;
        }
      }

      break;
    } catch (err: unknown) {
      if (err instanceof SyncError && err.transient) {
        await client?.close();
        client = undefined;
        const delay = retryDelays[reconnects];
        if (delay === undefined) {
          throw err;
        }
        reconnects += 1;
        console.error(
          `mail: transient error during ${err.message}; reconnecting in ${delay}s (${reconnects}/${retryDelays.length})`,
        );
        await sleep(delay);
        continue;
      }
      throw err;
    } finally {
      await client?.close();
    }
  }

  const mb = (fetchedBytes / (1024 * 1024)).toFixed(2);
  const pct = (maxUid > 0 ? (lastUid / maxUid) * 100.0 : 100.0).toFixed(1);
  const reason = hitCap ? "session cap reached" : "caught up";
  const reconnectSuffix = reconnects > 0 ? ` reconnects=${reconnects}` : "";
  console.log(
    `mail: done (${reason}) fetched=${fetchedCount} (${mb} MiB) total=${totalDownloaded} last_uid=${lastUid}/${maxUid} (${pct}%)${reconnectSuffix}`,
  );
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

export const main = async (
  args: ReadonlyArray<string> = Deno.args,
  options?: SyncOptions,
): Promise<number> => {
  const env = options?.env ?? Deno.env.toObject();
  try {
    if (args.includes("--list-folders")) {
      await listFolders(options);
    } else {
      await sync(options);
    }
    return 0;
  } catch (err: unknown) {
    if (err instanceof SyncError) {
      await recordErrorFile(env, err.message);
      console.error(`mail: error: ${err.message}`);
      return 1;
    }
    const unexpected = err instanceof Error ? err : new Error(String(err));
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
