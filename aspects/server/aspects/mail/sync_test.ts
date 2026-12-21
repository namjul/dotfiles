import * as Evolu from "@evolu/common";
import { type ImapClient, sync } from "./sync.ts";

const ENCODER = new TextEncoder();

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
    [Symbol.asyncDispose]: () => Promise.resolve(),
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
    await using run = Evolu.testCreateRun();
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

    Evolu.assertOk(
      await run(
        sync({
          env,
          connect: () => Promise.resolve(Evolu.ok(clients[idx++]!)),
          schedule: Evolu.recurs(3),
        }),
      ),
    );

    const delivered: string[] = [];
    for await (const e of Deno.readDir(`${maildir}/new`)) {
      if (e.isFile) delivered.push(await Deno.readTextFile(`${maildir}/new/${e.name}`));
    }
    let tmpFiles = 0;
    for await (const _e of Deno.readDir(`${maildir}/tmp`)) tmpFiles += 1;

    Evolu.assert(
      JSON.stringify(delivered.sort()) === JSON.stringify(["msg-10", "msg-11", "msg-12", "msg-13"]),
      "delivered messages",
    );
    Evolu.assert(tmpFiles === 0, "maildir/tmp empty");
    Evolu.assert(
      JSON.stringify(JSON.parse(await Deno.readTextFile(stateFile))) === JSON.stringify({
        last_uid: 13,
        mailbox: "[Gmail]/Alle Nachrichten",
        messages_downloaded: 4,
        uidvalidity: 42,
      }),
      "checkpoint state",
    );
  });
});

Deno.test("auth failure and UIDVALIDITY change fail fast; exhausted retries preserve prior checkpoint", async () => {
  await withTempEnv({}, async ({ stateFile, env }) => {
    await using run = Evolu.testCreateRun();

    let authAttempts = 0;
    const authRes = await run(
      sync({
        env,
        connect: () => {
          authAttempts += 1;
          return Promise.resolve(
            Evolu.err({ type: "ImapFatalError", operation: "login", message: "bad auth" }),
          );
        },
        schedule: Evolu.recurs(3),
      }),
    );
    Evolu.assertErr(authRes);
    Evolu.assert(authAttempts === 1, "auth failure does not retry");
    Evolu.assert(authRes.error.type === "ImapFatalError", "auth non-transient");

    const messages: Record<number, Uint8Array> = { 10: ENCODER.encode("ok"), 11: ENCODER.encode("bad") };
    let attempts = 0;
    const dropRes = await run(
      sync({
        env,
        connect: () => {
          attempts += 1;
          return Promise.resolve(
            Evolu.ok(fakeClient(messages, { fetchErrors: { 11: makeError("reset", { code: "ECONNRESET" }) } })),
          );
        },
        schedule: Evolu.recurs(3),
      }),
    );
    Evolu.assertErr(dropRes);
    Evolu.assert(attempts === 4, "1 initial + 3 retries");
    Evolu.assert(
      dropRes.error.type === "ImapTransientError" && dropRes.error.operation === "fetch uid=11",
      "failing op preserved",
    );
    Evolu.assert(
      (JSON.parse(await Deno.readTextFile(stateFile)) as { last_uid: number }).last_uid === 10,
      "uid 10 saved",
    );

    let uvAttempts = 0;
    const uvRes = await run(
      sync({
        env,
        connect: () => {
          uvAttempts += 1;
          return Promise.resolve(Evolu.ok(fakeClient(messages, { uidvalidity: 99 })));
        },
        schedule: Evolu.recurs(3),
      }),
    );
    Evolu.assertErr(uvRes);
    Evolu.assert(uvAttempts === 1, "UIDVALIDITY mismatch does not retry");
    Evolu.assert(uvRes.error.type === "StateMismatchError", "state mismatch error");
  });
});
