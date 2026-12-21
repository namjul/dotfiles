import {
  type FetchPayload,
  type ImapClient,
  type MailboxInfo,
  main,
  sync,
  SyncError,
} from "./sync.ts";

const ENCODER = new TextEncoder();

const assert = (condition: boolean, message: string): void => {
  if (!condition) {
    throw new Error(`Assertion failed: ${message}`);
  }
};

const assertEquals = (actual: unknown, expected: unknown, message: string): void => {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) {
    throw new Error(`Assertion failed (${message}): expected ${e}, got ${a}`);
  }
};

const assertRejects = async <E extends Error>(
  fn: () => Promise<unknown>,
  // deno-lint-ignore no-explicit-any
  errorClass: new (...args: any[]) => E,
  message: string,
): Promise<E> => {
  try {
    await fn();
  } catch (err: unknown) {
    if (err instanceof errorClass) {
      return err;
    }
    throw new Error(`Assertion failed (${message}): expected ${errorClass.name}, got ${String(err)}`);
  }
  throw new Error(`Assertion failed (${message}): expected rejection`);
};

interface FakeOptions {
  readonly uidvalidity?: number;
  readonly fetchErrors?: Readonly<Record<number, Error>>;
  readonly onClose?: () => void;
}

const fakeClient = (
  messages: Readonly<Record<number, Uint8Array>>,
  options?: FakeOptions,
): ImapClient => {
  const uids = Object.keys(messages).map((k) => Number.parseInt(k, 10)).sort((a, b) => a - b);
  const uidvalidity = options?.uidvalidity ?? 42;
  const uidnext = uids.length > 0 ? (uids[uids.length - 1] ?? 0) + 1 : 1;

  return {
    examine: (): Promise<MailboxInfo> =>
      Promise.resolve({ uidvalidity, uidnext, exists: uids.length }),
    list: (): Promise<ReadonlyArray<string>> =>
      Promise.resolve(["[Gmail]/Alle Nachrichten (\\All)"]),
    uidSearch: (low: number, high: number): Promise<ReadonlyArray<number>> =>
      Promise.resolve(uids.filter((u) => u >= low && u <= high)),
    uidFetch: (uid: number): Promise<FetchPayload | undefined> => {
      const err = options?.fetchErrors?.[uid];
      if (err !== undefined) {
        return Promise.reject(err);
      }
      const rawBytes = messages[uid];
      if (rawBytes === undefined) {
        return Promise.resolve(undefined);
      }
      return Promise.resolve({ rawBytes, mtimeSec: 1614499395 });
    },
    close: (): Promise<void> => {
      options?.onClose?.();
      return Promise.resolve();
    },
  };
};

const makeError = (message: string, props: Record<string, unknown>): Error =>
  Object.assign(new Error(message), props);

const withHarness = async (
  extraEnv: Readonly<Record<string, string>>,
  fn: (ctx: {
    readonly root: string;
    readonly maildir: string;
    readonly stateFile: string;
    readonly env: Record<string, string>;
    readonly delivered: () => Promise<string[]>;
    readonly state: () => Promise<Record<string, unknown>>;
  }) => Promise<void>,
): Promise<void> => {
  const root = await Deno.makeTempDir({ prefix: "mail-sync-test-" });
  const maildir = `${root}/maildir`;
  const stateDir = `${root}/state`;
  const passwordFile = `${root}/password`;
  await Deno.writeTextFile(passwordFile, "abcdefghijklmnop\n");
  const env: Record<string, string> = {
    MAIL_GMAIL_USER: "user@example.com",
    MAIL_GMAIL_MAILBOX: "[Gmail]/Alle Nachrichten",
    MAIL_PASSWORD_FILE: passwordFile,
    MAIL_DIR: maildir,
    MAIL_STATE_DIR: stateDir,
    MAIL_MAX_MESSAGES_PER_SESSION: "1000",
    MAIL_MAX_BYTES_PER_SESSION: "80000000",
    ...extraEnv,
  };
  try {
    await fn({
      root,
      maildir,
      stateFile: `${stateDir}/gmail.json`,
      env,
      delivered: async (): Promise<string[]> => {
        const out: string[] = [];
        for await (const entry of Deno.readDir(`${maildir}/new`)) {
          if (entry.isFile) {
            out.push(await Deno.readTextFile(`${maildir}/new/${entry.name}`));
          }
        }
        return out.sort();
      },
      state: async (): Promise<Record<string, unknown>> =>
        JSON.parse(await Deno.readTextFile(`${stateDir}/gmail.json`)) as Record<string, unknown>,
    });
  } finally {
    await Deno.remove(root, { recursive: true });
  }
};

Deno.test("mid-fetch TLS EOF reconnects and completes without duplicates", async () => {
  await withHarness({}, async ({ maildir, env, delivered, state }) => {
    const messages: Record<number, Uint8Array> = {
      10: ENCODER.encode("Subject: 10\r\n\r\nbody 10"),
      11: ENCODER.encode("Subject: 11\r\n\r\nbody 11"),
      12: ENCODER.encode("Subject: 12\r\n\r\nbody 12"),
      13: ENCODER.encode("Subject: 13\r\n\r\nbody 13"),
    };
    let closedCount = 0;
    const clients = [
      fakeClient(messages, {
        fetchErrors: { 12: makeError("unexpected EOF", { code: "ERR_SSL_UNEXPECTED_EOF_WHILE_READING" }) },
        onClose: () => {
          closedCount += 1;
        },
      }),
      fakeClient(messages, {
        onClose: () => {
          closedCount += 1;
        },
      }),
    ];
    let idx = 0;
    const sleeps: number[] = [];

    await sync({
      env,
      connect: () => Promise.resolve(clients[idx++]!),
      sleep: (s) => {
        sleeps.push(s);
        return Promise.resolve();
      },
      retryDelays: [2, 5, 15],
    });

    assertEquals(sleeps, [2], "single retry sleep");
    assertEquals(closedCount, 2, "both clients closed");
    assertEquals(
      await delivered(),
      Object.values(messages).map((b) => new TextDecoder().decode(b)).sort(),
      "all 4 messages delivered once",
    );
    assertEquals(await state(), {
      last_uid: 13,
      mailbox: "[Gmail]/Alle Nachrichten",
      messages_downloaded: 4,
      uidvalidity: 42,
    }, "checkpoint state");

    let tmpCount = 0;
    for await (const _entry of Deno.readDir(`${maildir}/tmp`)) {
      tmpCount += 1;
    }
    assertEquals(tmpCount, 0, "maildir/tmp empty");
  });
});

Deno.test("reconnect preserves cumulative session message cap", async () => {
  await withHarness({ MAIL_MAX_MESSAGES_PER_SESSION: "3" }, async ({ env, delivered, state }) => {
    const messages: Record<number, Uint8Array> = {
      1: ENCODER.encode("1"),
      2: ENCODER.encode("2"),
      3: ENCODER.encode("3"),
      4: ENCODER.encode("4"),
      5: ENCODER.encode("5"),
    };
    const clients = [
      fakeClient(messages, { fetchErrors: { 3: makeError("closed", { code: "NoConnection" }) } }),
      fakeClient(messages),
    ];
    let idx = 0;

    await sync({
      env,
      connect: () => Promise.resolve(clients[idx++]!),
      sleep: () => Promise.resolve(),
      retryDelays: [2, 5, 15],
    });

    assertEquals((await delivered()).length, 3, "capped at 3 messages");
    assertEquals((await state())["last_uid"], 3, "last_uid at cap");
  });
});

Deno.test("exhausted retries surface failing fetch operation and preserve prior checkpoints", async () => {
  await withHarness({}, async ({ env, state }) => {
    const messages: Record<number, Uint8Array> = {
      10: ENCODER.encode("ok"),
      11: ENCODER.encode("bad"),
    };
    let attempts = 0;
    const sleeps: number[] = [];

    const err = await assertRejects(
      () =>
        sync({
          env,
          connect: () => {
            attempts += 1;
            return Promise.resolve(
              fakeClient(messages, {
                fetchErrors: { 11: makeError("dropped", { code: "ECONNRESET" }) },
              }),
            );
          },
          sleep: (s) => {
            sleeps.push(s);
            return Promise.resolve();
          },
          retryDelays: [2, 5, 15],
        }),
      SyncError,
      "exhausted retries",
    );

    assertEquals(attempts, 4, "1 initial + 3 retries");
    assertEquals(sleeps, [2, 5, 15], "full backoff");
    assertEquals(err.operation, "fetch uid=11", "failing operation");
    assert(err.transient, "marked transient");
    assertEquals((await state())["last_uid"], 10, "uid 10 preserved");
  });
});

Deno.test("auth failure, UIDVALIDITY change, and local disk error do not retry", async () => {
  await withHarness({}, async ({ env }) => {
    let attempts = 0;
    const sleeps: number[] = [];

    const authErr = await assertRejects(
      () =>
        sync({
          env,
          connect: () => {
            attempts += 1;
            return Promise.reject(
              makeError("Invalid credentials", { authenticationFailed: true, responseStatus: "NO" }),
            );
          },
          sleep: (s) => {
            sleeps.push(s);
            return Promise.resolve();
          },
        }),
      SyncError,
      "auth failure",
    );
    assertEquals(attempts, 1, "auth failure not retried");
    assertEquals(sleeps, [], "no sleep");
    assert(!authErr.transient, "auth failure non-transient");

    const messages: Record<number, Uint8Array> = { 10: ENCODER.encode("ok"), 11: ENCODER.encode("next") };
    const clients = [
      fakeClient(messages, {
        uidvalidity: 42,
        fetchErrors: { 11: makeError("reset", { code: "ECONNRESET" }) },
      }),
      fakeClient(messages, { uidvalidity: 99 }),
    ];
    let idx = 0;
    const uvErr = await assertRejects(
      () =>
        sync({
          env,
          connect: () => Promise.resolve(clients[idx++]!),
          sleep: () => Promise.resolve(),
        }),
      SyncError,
      "uidvalidity changed",
    );
    assertEquals(uvErr.operation, "load_state", "load_state op");
    assert(!uvErr.transient, "uidvalidity non-transient");

    let diskAttempts = 0;
    await assertRejects(
      () =>
        sync({
          env,
          connect: () => {
            diskAttempts += 1;
            return Promise.resolve(fakeClient({ 12: ENCODER.encode("ok") }));
          },
          deliver: () => Promise.reject(new Error("ENOSPC")),
          sleep: () => Promise.resolve(),
        }),
      Error,
      "local disk error",
    );
    assertEquals(diskAttempts, 1, "disk error not retried");
  });
});

Deno.test("main writes MAIL_ERROR_FILE and supports --list-folders", async () => {
  await withHarness({}, async ({ root, env }) => {
    const errFile = `${root}/err.txt`;
    const rcFail = await main([], {
      env: { ...env, MAIL_ERROR_FILE: errFile },
      connect: () => Promise.reject(new SyncError("login", new Error("AUTHENTICATIONFAILED"), false)),
      retryDelays: [],
    });
    assertEquals(rcFail, 1, "non-zero exit");
    assertEquals(
      (await Deno.readTextFile(errFile)).trim(),
      "login: Error: AUTHENTICATIONFAILED",
      "recorded error line",
    );

    const rcList = await main(["--list-folders"], {
      env,
      connect: () => Promise.resolve(fakeClient({})),
    });
    assertEquals(rcList, 0, "list-folders exit 0");
  });
});
