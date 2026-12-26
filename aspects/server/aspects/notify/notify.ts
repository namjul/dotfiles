#!/usr/bin/env -S deno run

/** Shared Telegram Bot API notification sender with named chat/topic routes. */

import * as Evolu from "@evolu/common";

const TELEGRAM_API_BASE = "https://api.telegram.org";
const TELEGRAM_MAX_MESSAGE_LENGTH = 4096;
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_RETRY_SCHEDULE: Evolu.Schedule<Evolu.Millis> = Evolu.fromDelays("1s", "3s");

export interface NotifyRoute {
  readonly chatId: string;
  readonly threadId?: number | undefined;
}

export type NotifyRoutes = Readonly<Record<string, NotifyRoute>>;

export interface InlineUrlButton {
  readonly text: string;
  readonly url: string;
}

export interface NotificationInput {
  readonly route: NotifyRoute;
  readonly title?: string | undefined;
  readonly message: string;
  readonly html?: boolean | undefined;
  readonly buttons?: ReadonlyArray<InlineUrlButton> | undefined;
  readonly silent?: boolean | undefined;
  readonly disableLinkPreview?: boolean | undefined;
}

export interface TelegramSendMessagePayload {
  readonly chat_id: string;
  readonly message_thread_id?: number | undefined;
  readonly text: string;
  readonly parse_mode: "HTML";
  readonly disable_notification?: boolean | undefined;
  readonly link_preview_options?: { readonly is_disabled: boolean } | undefined;
  readonly reply_markup?: {
    readonly inline_keyboard: ReadonlyArray<ReadonlyArray<InlineUrlButton>>;
  } | undefined;
}

export interface TelegramApiResult {
  readonly ok: boolean;
  readonly result?: unknown;
  readonly description?: string | undefined;
  readonly error_code?: number | undefined;
  readonly parameters?: { readonly retry_after?: number | undefined } | undefined;
}

export interface NotifyConfigError extends Evolu.Typed<"NotifyConfigError"> {
  readonly message: string;
}

export interface NotifyTransientError extends Evolu.Typed<"NotifyTransientError"> {
  readonly status?: number | undefined;
  readonly message: string;
}

export interface NotifyFatalError extends Evolu.Typed<"NotifyFatalError"> {
  readonly status?: number | undefined;
  readonly message: string;
}

export type NotifyError = NotifyConfigError | NotifyTransientError | NotifyFatalError;

export interface TelegramTransport {
  readonly call: (
    method: string,
    body?: Readonly<Record<string, unknown>>,
  ) => Promise<Evolu.Result<TelegramApiResult, NotifyTransientError | NotifyFatalError>>;
}

export interface SendNotificationResult {
  readonly chunksSent: number;
  readonly messageIds: ReadonlyArray<number>;
}

export interface DiscoveredChat {
  readonly chatId: string;
  readonly type: string;
  readonly title: string;
  readonly threadId?: number | undefined;
  readonly from: string;
  readonly sampleText: string;
}

export const escapeHtml = (value: string): string =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

export const splitTelegramMessage = (
  text: string,
  maxLength: number = TELEGRAM_MAX_MESSAGE_LENGTH,
): ReadonlyArray<string> => {
  const trimmed = text.trim();
  if (trimmed.length === 0) return [];
  if (trimmed.length <= maxLength) return [trimmed];

  const chunks: Array<string> = [];
  const lines = trimmed.split("\n");
  let current = "";

  const flush = (): void => {
    if (current.length > 0) {
      chunks.push(current);
      current = "";
    }
  };

  for (const line of lines) {
    if (line.length > maxLength) {
      flush();
      for (let offset = 0; offset < line.length; offset += maxLength) {
        chunks.push(line.slice(offset, offset + maxLength));
      }
      continue;
    }

    const candidate = current.length === 0 ? line : `${current}\n${line}`;
    if (candidate.length <= maxLength) {
      current = candidate;
    } else {
      flush();
      current = line;
    }
  }

  flush();
  return chunks;
};

export const formatNotificationBody = (
  input: Pick<NotificationInput, "title" | "message" | "html">,
): string => {
  const body = input.html === true ? input.message.trim() : escapeHtml(input.message.trim());
  const title = input.title?.trim();
  if (!title) return body;
  const header = `<b>${escapeHtml(title)}</b>`;
  return body.length > 0 ? `${header}\n\n${body}` : header;
};

export const buildTelegramPayloads = (
  input: NotificationInput,
  maxLength: number = TELEGRAM_MAX_MESSAGE_LENGTH,
): ReadonlyArray<TelegramSendMessagePayload> => {
  const formatted = formatNotificationBody(input);
  const chunks = splitTelegramMessage(formatted, maxLength);
  const buttons = input.buttons && input.buttons.length > 0 ? input.buttons : undefined;

  return chunks.map((chunk, idx) => {
    const isLast = idx === chunks.length - 1;
    const payload: TelegramSendMessagePayload = {
      chat_id: input.route.chatId,
      ...(input.route.threadId !== undefined ? { message_thread_id: input.route.threadId } : {}),
      text: chunk,
      parse_mode: "HTML",
      ...(input.silent === true ? { disable_notification: true } : {}),
      ...(input.disableLinkPreview !== false
        ? { link_preview_options: { is_disabled: true } }
        : {}),
      ...(isLast && buttons !== undefined
        ? { reply_markup: { inline_keyboard: [buttons] } }
        : {}),
    };
    return payload;
  });
};

export const parseButtonSpec = (
  raw: string,
): Evolu.Result<InlineUrlButton, NotifyConfigError> => {
  const eq = raw.indexOf("=");
  if (eq <= 0) {
    return Evolu.err({
      type: "NotifyConfigError",
      message: `invalid --button "${raw}" (expected "Label=https://...")`,
    });
  }
  const text = raw.slice(0, eq).trim();
  const url = raw.slice(eq + 1).trim();
  if (!text || (!url.startsWith("https://") && !url.startsWith("http://"))) {
    return Evolu.err({
      type: "NotifyConfigError",
      message: `invalid --button "${raw}" (label must be non-empty and URL must start with http:// or https://)`,
    });
  }
  return Evolu.ok({ text, url });
};

export const parseRoutesJson = (
  raw: string,
): Evolu.Result<NotifyRoutes, NotifyConfigError> => {
  const parsedRes = Evolu.trySync(
    () => JSON.parse(raw) as unknown,
    (cause): NotifyConfigError => ({
      type: "NotifyConfigError",
      message: `invalid routes JSON: ${cause instanceof Error ? cause.message : String(cause)}`,
    }),
  );
  if (!parsedRes.ok) return parsedRes;

  const value = parsedRes.value;
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return Evolu.err({
      type: "NotifyConfigError",
      message: "routes.json must be an object mapping route names to { chatId, threadId? }",
    });
  }

  const routes: Record<string, NotifyRoute> = {};
  for (const [name, entry] of Object.entries(value as Record<string, unknown>)) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      return Evolu.err({
        type: "NotifyConfigError",
        message: `route "${name}" must be an object`,
      });
    }
    const obj = entry as Record<string, unknown>;
    const chatIdRaw = obj["chatId"];
    const chatId = typeof chatIdRaw === "number" && Number.isInteger(chatIdRaw)
      ? String(chatIdRaw)
      : typeof chatIdRaw === "string"
      ? chatIdRaw.trim()
      : "";
    if (!chatId) {
      return Evolu.err({
        type: "NotifyConfigError",
        message: `route "${name}" requires a non-empty string or integer chatId`,
      });
    }

    const threadRaw = obj["threadId"];
    let threadId: number | undefined;
    if (threadRaw !== undefined && threadRaw !== null) {
      if (typeof threadRaw !== "number" || !Number.isInteger(threadRaw) || threadRaw <= 0) {
        return Evolu.err({
          type: "NotifyConfigError",
          message: `route "${name}" threadId must be a positive integer`,
        });
      }
      threadId = threadRaw;
    }

    routes[name] = threadId !== undefined ? { chatId, threadId } : { chatId };
  }

  return Evolu.ok(routes);
};

export const resolveRoute = (
  routes: NotifyRoutes,
  routeName: string,
): Evolu.Result<NotifyRoute, NotifyConfigError> => {
  const found = routes[routeName];
  if (!found) {
    const known = Object.keys(routes).sort().join(", ") || "(none)";
    return Evolu.err({
      type: "NotifyConfigError",
      message: `unknown route "${routeName}" (configured: ${known})`,
    });
  }
  return Evolu.ok(found);
};

const redactToken = (text: string, token: string): string =>
  token.length > 0 ? text.replaceAll(token, "[REDACTED]") : text;

const isTransientStatus = (status: number): boolean =>
  status === 429 || status === 408 || status >= 500;

export const createHttpTelegramTransport = (options: {
  readonly token: Evolu.Redacted<string>;
  readonly baseUrl?: string | undefined;
  readonly timeoutMs?: number | undefined;
}): TelegramTransport => {
  const baseUrl = (options.baseUrl ?? TELEGRAM_API_BASE).replace(/\/$/, "");
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  return {
    call: async (method, body) => {
      const rawToken = Evolu.revealRedacted(options.token);
      const url = `${baseUrl}/bot${rawToken}/${method}`;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);

      try {
        const res = await fetch(url, {
          method: body !== undefined ? "POST" : "GET",
          headers: body !== undefined ? { "Content-Type": "application/json" } : undefined,
          body: body !== undefined ? JSON.stringify(body) : undefined,
          signal: controller.signal,
        });

        const rawText = await res.text();
        let parsed: TelegramApiResult | undefined;
        try {
          parsed = JSON.parse(rawText) as TelegramApiResult;
        } catch {
          parsed = undefined;
        }

        if (!res.ok || parsed?.ok === false) {
          const detail = redactToken(
            parsed?.description ?? rawText.slice(0, 200) ?? `HTTP ${res.status}`,
            rawToken,
          );
          if (isTransientStatus(res.status)) {
            return Evolu.err({
              type: "NotifyTransientError",
              status: res.status,
              message: `Telegram ${method} HTTP ${res.status}: ${detail}`,
            });
          }
          return Evolu.err({
            type: "NotifyFatalError",
            status: res.status,
            message: `Telegram ${method} HTTP ${res.status}: ${detail}`,
          });
        }

        if (!parsed) {
          return Evolu.err({
            type: "NotifyTransientError",
            status: res.status,
            message: `Telegram ${method} returned non-JSON response`,
          });
        }

        return Evolu.ok(parsed);
      } catch (cause) {
        const msg = redactToken(
          cause instanceof Error ? `${cause.name}: ${cause.message}` : String(cause),
          rawToken,
        );
        return Evolu.err({
          type: "NotifyTransientError",
          message: `Telegram ${method} request failed: ${msg}`,
        });
      } finally {
        clearTimeout(timer);
      }
    },
  };
};

export const sendNotification = (options: {
  readonly transport: TelegramTransport;
  readonly input: NotificationInput;
  readonly schedule?: Evolu.Schedule<unknown, NotifyTransientError | NotifyFatalError> | undefined;
}): Evolu.Task<SendNotificationResult, NotifyError> =>
async (run) => {
  const payloads = buildTelegramPayloads(options.input);
  if (payloads.length === 0) {
    return Evolu.err({
      type: "NotifyConfigError",
      message: "notification message is empty",
    });
  }

  const retrySchedule = options.schedule ?? DEFAULT_RETRY_SCHEDULE;

  const messageIds: Array<number> = [];
  for (const payload of payloads) {
    const res = await run(
      Evolu.retry(
        async () =>
          await options.transport.call(
            "sendMessage",
            payload as unknown as Readonly<Record<string, unknown>>,
          ),
        retrySchedule,
        {
          shouldRetry: (error) => error.type === "NotifyTransientError",
        },
      ),
    );
    if (!res.ok) {
      if (Evolu.AbortError.is(res.error)) {
        return Evolu.err(res.error);
      }
      return Evolu.err(res.error.lastError);
    }

    const resultObj = res.value.result as { readonly message_id?: unknown } | undefined;
    if (typeof resultObj?.message_id === "number") {
      messageIds.push(resultObj.message_id);
    }
  }

  return Evolu.ok({ chunksSent: payloads.length, messageIds });
};

export const extractDiscoveredChats = (updates: unknown): ReadonlyArray<DiscoveredChat> => {
  if (!Array.isArray(updates)) return [];
  const seen = new Map<string, DiscoveredChat>();

  for (const update of updates) {
    if (typeof update !== "object" || update === null) continue;
    const u = update as Record<string, unknown>;
    const msg = (u["message"] ?? u["channel_post"] ?? u["edited_message"]) as
      | Record<string, unknown>
      | undefined;
    if (!msg || typeof msg !== "object") continue;

    const chat = msg["chat"] as Record<string, unknown> | undefined;
    if (!chat || typeof chat !== "object" || chat["id"] === undefined) continue;

    const chatId = String(chat["id"]);
    const threadRaw = msg["message_thread_id"];
    const threadId = typeof threadRaw === "number" && Number.isInteger(threadRaw) && threadRaw > 0
      ? threadRaw
      : undefined;
    const key = `${chatId}:${threadId ?? ""}`;

    const type = typeof chat["type"] === "string" ? chat["type"] : "unknown";
    const title = typeof chat["title"] === "string"
      ? chat["title"]
      : [chat["first_name"], chat["last_name"]].filter((v) => typeof v === "string").join(" ") ||
        (typeof chat["username"] === "string" ? `@${chat["username"]}` : "(unnamed)");
    const fromObj = msg["from"] as Record<string, unknown> | undefined;
    const from = typeof fromObj?.["username"] === "string"
      ? `@${fromObj["username"]}`
      : typeof fromObj?.["first_name"] === "string"
      ? fromObj["first_name"]
      : "";
    const sampleText = typeof msg["text"] === "string" ? msg["text"].slice(0, 80) : "";

    seen.set(key, {
      chatId,
      type,
      title,
      ...(threadId !== undefined ? { threadId } : {}),
      from,
      sampleText,
    });
  }

  return Array.from(seen.values());
};

export const formatNotifyError = (error: NotifyError): string => error.message;

const parseFlagValue = (args: ReadonlyArray<string>, flag: string): string | undefined => {
  const idx = args.indexOf(flag);
  if (idx === -1) return undefined;
  return args[idx + 1];
};

const parseRepeatedFlagValues = (
  args: ReadonlyArray<string>,
  flag: string,
): ReadonlyArray<string> => {
  const values: Array<string> = [];
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === flag && i + 1 < args.length) {
      values.push(args[i + 1]!);
      i += 1;
    }
  }
  return values;
};

const readTextFile = (path: string, label: string): Evolu.Result<string, NotifyConfigError> =>
  Evolu.trySync(
    () => Deno.readTextFileSync(path),
    (cause): NotifyConfigError => ({
      type: "NotifyConfigError",
      message: cause instanceof Deno.errors.NotFound
        ? `${label} not found at ${path}`
        : `failed to read ${label} at ${path}: ${cause instanceof Error ? cause.message : String(cause)}`,
    }),
  );

const readToken = (
  env: Readonly<Record<string, string>>,
): Evolu.Result<Evolu.Redacted<string>, NotifyConfigError> => {
  const inline = env["NOTIFY_TELEGRAM_TOKEN"]?.trim();
  if (inline) return Evolu.ok(Evolu.createRedacted(inline));

  const tokenFile = env["NOTIFY_TELEGRAM_TOKEN_FILE"]?.trim() || "/root/.config/notify/telegram-token";
  const rawRes = readTextFile(tokenFile, "Telegram bot token");
  if (!rawRes.ok) return rawRes;

  const trimmed = rawRes.value.trim();
  if (!trimmed) {
    return Evolu.err({
      type: "NotifyConfigError",
      message: `Telegram bot token file is empty: ${tokenFile}`,
    });
  }
  return Evolu.ok(Evolu.createRedacted(trimmed));
};

const readStdinText = async (): Promise<string> => {
  const chunks: Array<Uint8Array> = [];
  const reader = Deno.stdin.readable.getReader();
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(combined);
};

const main = async (): Promise<number> => {
  const env = Deno.env.toObject();
  const args = Deno.args;
  const routesPath = parseFlagValue(args, "--routes") ??
    env["NOTIFY_ROUTES_FILE"] ??
    "/root/.config/notify/routes.json";

  if (args.includes("--list-routes")) {
    const rawRes = readTextFile(routesPath, "routes file");
    if (!rawRes.ok) {
      console.error(`notify: ${rawRes.error.message}`);
      return 1;
    }
    const routesRes = parseRoutesJson(rawRes.value);
    if (!routesRes.ok) {
      console.error(`notify: ${routesRes.error.message}`);
      return 1;
    }
    for (const [name, route] of Object.entries(routesRes.value).sort((a, b) => a[0].localeCompare(b[0]))) {
      const threadPart = route.threadId !== undefined ? ` threadId=${route.threadId}` : "";
      console.log(`${name.padEnd(16)} chatId=${route.chatId}${threadPart}`);
    }
    return 0;
  }

  if (args.includes("--discover")) {
    const tokenRes = readToken(env);
    if (!tokenRes.ok) {
      console.error(`notify: ${tokenRes.error.message}`);
      return 1;
    }
    const transport = createHttpTelegramTransport({ token: tokenRes.value });
    const res = await transport.call("getUpdates", { limit: 50 });
    if (!res.ok) {
      console.error(`notify: ${formatNotifyError(res.error)}`);
      return 1;
    }
    const chats = extractDiscoveredChats(res.value.result);
    if (chats.length === 0) {
      console.log("notify: no recent chats found (send a message to your bot or group/topic first)");
      return 0;
    }
    for (const c of chats) {
      const threadPart = c.threadId !== undefined ? ` threadId=${c.threadId}` : "";
      console.log(
        `chatId=${c.chatId}${threadPart} type=${c.type} title="${c.title}" from=${c.from || "-"} text="${c.sampleText}"`,
      );
    }
    return 0;
  }

  const routeName = parseFlagValue(args, "--route") ?? "default";
  const title = parseFlagValue(args, "--title");
  const html = args.includes("--html");
  const silent = args.includes("--silent");
  const skipEmpty = args.includes("--skip-empty");
  const dryRun = args.includes("--dry-run");
  const rawButtons = parseRepeatedFlagValues(args, "--button");

  const buttons: Array<InlineUrlButton> = [];
  for (const raw of rawButtons) {
    const parsed = parseButtonSpec(raw);
    if (!parsed.ok) {
      console.error(`notify: ${parsed.error.message}`);
      return 1;
    }
    buttons.push(parsed.value);
  }

  const messageArg = parseFlagValue(args, "--message");
  const message = messageArg !== undefined
    ? messageArg
    : args.includes("--stdin") || !Deno.stdin.isTerminal()
    ? await readStdinText()
    : "";

  if (!skipEmpty && !message.trim() && !title?.trim()) {
    console.error("notify: provide --message <text>, --title <text>, or pipe message via stdin");
    return 1;
  }

  const rawRoutesRes = readTextFile(routesPath, "routes file");
  if (!rawRoutesRes.ok) {
    console.error(`notify: ${rawRoutesRes.error.message}`);
    return 1;
  }
  const routesRes = parseRoutesJson(rawRoutesRes.value);
  if (!routesRes.ok) {
    console.error(`notify: ${routesRes.error.message}`);
    return 1;
  }
  const routeRes = resolveRoute(routesRes.value, routeName);
  if (!routeRes.ok) {
    console.error(`notify: ${routeRes.error.message}`);
    return 1;
  }

  if (skipEmpty && !message.trim()) {
    console.log(`notify: empty message for route=${routeName}, skipping`);
    return 0;
  }

  const input: NotificationInput = {
    route: routeRes.value,
    title,
    message,
    html,
    buttons,
    silent,
  };

  if (dryRun) {
    const payloads = buildTelegramPayloads(input);
    console.log(JSON.stringify({ route: routeName, payloads }, null, 2));
    return 0;
  }

  const tokenRes = readToken(env);
  if (!tokenRes.ok) {
    console.error(`notify: ${tokenRes.error.message}`);
    return 1;
  }

  const transport = createHttpTelegramTransport({ token: tokenRes.value });
  await using run = Evolu.createRun();
  const sendRes = await run(sendNotification({ transport, input }));
  if (!sendRes.ok) {
    console.error(`notify: ${formatNotifyError(sendRes.error)}`);
    return 1;
  }

  console.log(
    `notify: sent route=${routeName} chunks=${sendRes.value.chunksSent} messageIds=${sendRes.value.messageIds.join(",")}`,
  );
  return 0;
};

if (import.meta.main) {
  Deno.exit(await main());
}
