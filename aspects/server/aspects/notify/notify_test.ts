import * as Evolu from "@evolu/common";
import {
  buildTelegramPayloads,
  escapeHtml,
  extractDiscoveredChats,
  parseButtonSpec,
  parseRoutesJson,
  resolveRoute,
  sendNotification,
  splitTelegramMessage,
  type TelegramTransport,
} from "./notify.ts";

Deno.test("escapeHtml escapes HTML metacharacters cleanly", () => {
  Evolu.assert(
    escapeHtml('Bank <Alert> & "Quote"') === "Bank &lt;Alert&gt; &amp; &quot;Quote&quot;",
    "escapeHtml mismatch",
  );
});

Deno.test("splitTelegramMessage preserves line boundaries and hard-splits oversized lines", () => {
  const lines = ["line one", "line two", "line three", "line four"].join("\n");
  const chunks = splitTelegramMessage(lines, 18);
  Evolu.assert(chunks.length === 3, `expected 3 chunks, got ${chunks.length}`);
  Evolu.assert(chunks[0] === "line one\nline two", "first chunk mismatch");
  Evolu.assert(chunks[1] === "line three", "second chunk mismatch");
  Evolu.assert(chunks[2] === "line four", "third chunk mismatch");

  const longLine = "a".repeat(25);
  const hardSplit = splitTelegramMessage(longLine, 10);
  Evolu.assert(
    hardSplit.length === 3 && hardSplit[0] === "a".repeat(10) && hardSplit[2] === "aaaaa",
    "hard-split mismatch",
  );
});

Deno.test("buildTelegramPayloads escapes plain text, preserves HTML mode, and attaches buttons to final chunk", () => {
  const plain = buildTelegramPayloads({
    route: { chatId: "-100123456", threadId: 42 },
    title: "Mail <Urgent>",
    message: "Invoice & receipt <pdf>",
    buttons: [{ text: "Open Mail", url: "https://mail.homelab.xyz/?m=12" }],
    silent: true,
  });
  Evolu.assert(plain.length === 1, "expected 1 payload");
  const p = plain[0]!;
  Evolu.assert(p.chat_id === "-100123456" && p.message_thread_id === 42, "routing fields mismatch");
  Evolu.assert(
    p.text === "<b>Mail &lt;Urgent&gt;</b>\n\nInvoice &amp; receipt &lt;pdf&gt;",
    `unexpected text: ${p.text}`,
  );
  Evolu.assert(p.disable_notification === true, "silent flag should set disable_notification");
  Evolu.assert(p.link_preview_options?.is_disabled === true, "link previews should be disabled by default");
  Evolu.assert(
    p.reply_markup?.inline_keyboard[0]?.[0]?.url === "https://mail.homelab.xyz/?m=12",
    "button keyboard mismatch",
  );

  const multi = buildTelegramPayloads(
    {
      route: { chatId: "999" },
      message: "<b>First</b>\n<b>Second</b>",
      html: true,
      buttons: [{ text: "Open", url: "https://mail.homelab.xyz/" }],
    },
    14,
  );
  Evolu.assert(multi.length === 2, `expected 2 chunks, got ${multi.length}`);
  Evolu.assert(multi[0]?.reply_markup === undefined, "intermediate chunk must not carry buttons");
  Evolu.assert(multi[1]?.reply_markup !== undefined, "final chunk must carry buttons");
  Evolu.assert(multi[0]?.text === "<b>First</b>", "html mode must preserve markup");
});

Deno.test("parseRoutesJson and resolveRoute validate routes and fail closed on unknown route", () => {
  const okRes = parseRoutesJson(
    JSON.stringify({
      default: { chatId: 12345 },
      mail: { chatId: "-100999", threadId: 7 },
    }),
  );
  Evolu.assertOk(okRes);
  const mailRoute = resolveRoute(okRes.value, "mail");
  Evolu.assertOk(mailRoute);
  Evolu.assert(mailRoute.value.chatId === "-100999" && mailRoute.value.threadId === 7, "mail route mismatch");

  const missing = resolveRoute(okRes.value, "shared");
  Evolu.assert(!missing.ok && missing.error.type === "NotifyConfigError", "unknown route must fail closed");

  const badThread = parseRoutesJson(JSON.stringify({ bad: { chatId: "1", threadId: -5 } }));
  Evolu.assert(!badThread.ok, "negative threadId must fail");

  const btnOk = parseButtonSpec("Open Mail=https://mail.homelab.xyz/?m=1&tab=urgent");
  Evolu.assertOk(btnOk);
  Evolu.assert(
    btnOk.value.text === "Open Mail" && btnOk.value.url === "https://mail.homelab.xyz/?m=1&tab=urgent",
    "button parsing should preserve = in query string",
  );

  const btnBad = parseButtonSpec("Open=ftp://example.com");
  Evolu.assert(!btnBad.ok, "non-http button URL must fail");
});

Deno.test("sendNotification retries transient errors and stops immediately on fatal errors", async () => {
  await using run = Evolu.testCreateRun();

  let attempts = 0;
  const flakyTransport: TelegramTransport = {
    call: () => {
      attempts += 1;
      if (attempts === 1) {
        return Promise.resolve(
          Evolu.err({
            type: "NotifyTransientError",
            status: 502,
            message: "Telegram sendMessage HTTP 502: Bad Gateway",
          }),
        );
      }
      return Promise.resolve(Evolu.ok({ ok: true, result: { message_id: 777 } }));
    },
  };

  const retryRes = await run(
    sendNotification({
      transport: flakyTransport,
      input: { route: { chatId: "123" }, message: "hello" },
      schedule: Evolu.recurs(2),
    }),
  );
  Evolu.assertOk(retryRes);
  Evolu.assert(attempts === 2 && retryRes.value.messageIds[0] === 777, "transient error should retry and succeed");

  let fatalAttempts = 0;
  const fatalTransport: TelegramTransport = {
    call: () => {
      fatalAttempts += 1;
      return Promise.resolve(
        Evolu.err({
          type: "NotifyFatalError",
          status: 400,
          message: "Telegram sendMessage HTTP 400: chat not found",
        }),
      );
    },
  };

  const fatalRes = await run(
    sendNotification({
      transport: fatalTransport,
      input: { route: { chatId: "123" }, message: "hello" },
      schedule: Evolu.recurs(2),
    }),
  );
  Evolu.assert(!fatalRes.ok && fatalRes.error.type === "NotifyFatalError", "fatal error should fail");
  Evolu.assert(fatalAttempts === 1, "fatal error must not retry");
});

Deno.test("extractDiscoveredChats deduplicates by chatId and threadId", () => {
  const chats = extractDiscoveredChats([
    {
      message: {
        chat: { id: -100555, type: "supergroup", title: "Homelab" },
        message_thread_id: 2,
        from: { username: "samuel" },
        text: "mail topic test",
      },
    },
    {
      message: {
        chat: { id: -100555, type: "supergroup", title: "Homelab" },
        message_thread_id: 5,
        from: { username: "samuel" },
        text: "health topic test",
      },
    },
    {
      message: {
        chat: { id: 98765, type: "private", first_name: "Samuel" },
        from: { username: "samuel" },
        text: "/start",
      },
    },
  ]);

  Evolu.assert(chats.length === 3, `expected 3 distinct chat/topic entries, got ${chats.length}`);
  Evolu.assert(chats[0]?.chatId === "-100555" && chats[0]?.threadId === 2, "first topic mismatch");
  Evolu.assert(chats[1]?.threadId === 5, "second topic mismatch");
  Evolu.assert(chats[2]?.chatId === "98765" && chats[2]?.threadId === undefined, "private chat mismatch");
});

Deno.test("CLI --skip-empty exits 0 on empty stdin even with --title and still validates routes", async () => {
  const tmp = Deno.makeTempDirSync();
  const routesPath = `${tmp}/routes.json`;
  Deno.writeTextFileSync(routesPath, JSON.stringify({ digest: { chatId: "-100123", threadId: 3 } }));
  const notifyUrl = new URL("./notify.ts", import.meta.url).pathname;
  const configUrl = new URL("./deno.json", import.meta.url).pathname;

  try {
    const runCli = async (args: ReadonlyArray<string>): Promise<{ code: number; stdout: string; stderr: string }> => {
      const cmd = new Deno.Command(Deno.execPath(), {
        args: ["run", `--config=${configUrl}`, `--allow-read=${tmp}`, "--allow-env", notifyUrl, ...args],
        stdin: "piped",
        stdout: "piped",
        stderr: "piped",
      });
      const child = cmd.spawn();
      await child.stdin.close();
      const out = await child.output();
      return {
        code: out.code,
        stdout: new TextDecoder().decode(out.stdout),
        stderr: new TextDecoder().decode(out.stderr),
      };
    };

    const skipped = await runCli([
      "--routes",
      routesPath,
      "--route",
      "digest",
      "--title",
      "RSS Digest",
      "--skip-empty",
    ]);
    Evolu.assert(skipped.code === 0, `expected exit 0, got ${skipped.code}: ${skipped.stderr}`);
    Evolu.assert(skipped.stdout.includes("skipping"), `expected skip log, got: ${skipped.stdout}`);

    const badRoute = await runCli([
      "--routes",
      routesPath,
      "--route",
      "missing",
      "--title",
      "RSS Digest",
      "--skip-empty",
    ]);
    Evolu.assert(badRoute.code === 1, "unknown route must still fail closed with --skip-empty");
  } finally {
    Deno.removeSync(tmp, { recursive: true });
  }
});
