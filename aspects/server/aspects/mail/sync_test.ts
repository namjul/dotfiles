import { type ImapClient, sync, SyncError } from "./sync.ts";

const ENCODER = new TextEncoder();

const assertEquals = (actual: unknown, expected: unknown, label: string): void => {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) {
    throw new Error(`${label}: expected ${e}, got ${a}`);
  }
};

const fakeClient = (
  messages: Readonly<Record<number, Uint8Array>>,
  opts?: { readonly uidvalidity?: number; readonly fetchErrors?: Readonly<Record<number, Error>> },
): ImapClient => {
  const uids = Object.keys(messages).map(Number).sort((a, b) => a - b);
  const uidvalidity = opts?.uidvalidity ?? 42;
  const uidnext = uids.length > 0 ? (uids[uids.length - 1] ?? 0) + 1 : 1;
  return {
    examine: () => Promise.resolve({ uidvalidity, uidnext, exists: uids.length }),
    list: () => Promise.resolve([]),
    uidSearch: (low, high) => Promise.resolve(uids.filter((u) => u >= low && u <= high)),
    uidFetch: (uid) => {
      const err = opts?.fetchErrors?.[uid];
      if (err) {
        return Promise.reject(err);
      }
      const rawBytes = messages[uid];
      return Promise.resolve(rawBytes ? { rawBytes, mtimeSec: 1614499395 } : undefined);
    },
    close: () => Promise.resolve(),
  };
};

const makeError = (message: string, props: Record<string, unknown>): Error =>
  Object.assign(new Error(message), props);

const withTempEnv = async (
  extra: Readonly<Record<string, string>>,
  fn: (ctx: { readonly maildir: string; readonly stateFile: string; readonly env: Record<string, string> }) => Promise<void>,
): Promise<void> => {
  const root = await Deno.makeTempDir({ prefix: "mail-sync-test-" });
  const passwordFile = `${root}/password`;
  await Deno.writeTextFile(passwordFile, "abcdefghijklmnop\n");
  try {
    await fn({
      maildir: `${root}/maildir`,
      stateFile: `${root}/state/gmail.json`,
      env: {
        MAIL_GMAIL_USER: "user@example.com",
        MAIL_GMAIL_MAILBOX: "[Gmail]/Alle Nachrichten",
        MAIL_PASSWORD_FILE: passwordFile,
        MAIL_DIR: `${root}/maildir`,
        MAIL_STATE_DIR: `${root}/state`,
        ...extra,
      },
    });
  } finally {
    await Deno.remove(root, { recursive: true });
  }
};

Deno.test("mid-fetch drop reconnects from last_uid without skipping, duplicating, or exceeding cap", async () => {
  await withTempEnv({ MAIL_MAX_MESSAGES_PER_SESSION: "4" }, async ({ maildir, stateFile, env }) => {
    const messages: Record<number, Uint8Array> = {
      10: ENCODER.encode("msg-10"),
      11: ENCODER.encode("msg-11"),
      12: ENCODER.encode("msg-12"),
      13: ENCODER.encode("msg-13"),
      14: ENCODER.encode("msg-14"),
    };
    const clients = [
      fakeClient(messages, {
        fetchErrors: { 12: makeError("EOF", { code: "ERR_SSL_UNEXPECTED_EOF_WHILE_READING" }) },
      }),
      fakeClient(messages),
    ];
    let idx = 0;

    await sync({ env, connect: () => Promise.resolve(clients[idx++]!), retryDelays: [0, 0, 0] });

    const delivered: string[] = [];
    for await (const e of Deno.readDir(`${maildir}/new`)) {
      if (e.isFile) delivered.push(await Deno.readTextFile(`${maildir}/new/${e.name}`));
    }
    let tmpFiles = 0;
    for await (const _e of Deno.readDir(`${maildir}/tmp`)) tmpFiles += 1;

    assertEquals(delivered.sort(), ["msg-10", "msg-11", "msg-12", "msg-13"], "delivered messages");
    assertEquals(tmpFiles, 0, "maildir/tmp empty");
    assertEquals(JSON.parse(await Deno.readTextFile(stateFile)), {
      last_uid: 13,
      mailbox: "[Gmail]/Alle Nachrichten",
      messages_downloaded: 4,
      uidvalidity: 42,
    }, "checkpoint state");
  });
});

Deno.test("auth failure and UIDVALIDITY change fail fast; exhausted retries preserve prior checkpoint", async () => {
  await withTempEnv({}, async ({ stateFile, env }) => {
    let authAttempts = 0;
    let authErr: unknown;
    try {
      await sync({
        env,
        connect: () => {
          authAttempts += 1;
          return Promise.reject(makeError("bad auth", { authenticationFailed: true, responseStatus: "NO" }));
        },
        retryDelays: [0, 0, 0],
      });
    } catch (e: unknown) {
      authErr = e;
    }
    assertEquals(authAttempts, 1, "auth failure does not retry");
    assertEquals(authErr instanceof SyncError && authErr.transient, false, "auth non-transient");

    const messages: Record<number, Uint8Array> = { 10: ENCODER.encode("ok"), 11: ENCODER.encode("bad") };
    let attempts = 0;
    let dropErr: unknown;
    try {
      await sync({
        env,
        connect: () => {
          attempts += 1;
          return Promise.resolve(fakeClient(messages, { fetchErrors: { 11: makeError("reset", { code: "ECONNRESET" }) } }));
        },
        retryDelays: [0, 0, 0],
      });
    } catch (e: unknown) {
      dropErr = e;
    }
    assertEquals(attempts, 4, "1 initial + 3 retries");
    assertEquals(dropErr instanceof SyncError ? dropErr.operation : undefined, "fetch uid=11", "failing op");
    assertEquals((JSON.parse(await Deno.readTextFile(stateFile)) as { last_uid: number }).last_uid, 10, "uid 10 saved");

    let uvAttempts = 0;
    let uvErr: unknown;
    try {
      await sync({
        env,
        connect: () => {
          uvAttempts += 1;
          return Promise.resolve(fakeClient(messages, { uidvalidity: 99 }));
        },
        retryDelays: [0, 0, 0],
      });
    } catch (e: unknown) {
      uvErr = e;
    }
    assertEquals(uvAttempts, 1, "UIDVALIDITY mismatch does not retry");
    assertEquals(uvErr instanceof SyncError ? uvErr.operation : undefined, "load_state", "load_state op");
  });
});
