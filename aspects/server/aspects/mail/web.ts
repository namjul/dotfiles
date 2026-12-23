#!/usr/bin/env -S deno run

/** Hono web server + Deno.bundle client host for the homelab Maildir archive, authenticated via Pocket ID OIDC. */

import * as Evolu from "@evolu/common";
import {
  getAuth,
  initOidcAuthMiddleware,
  oidcAuthMiddleware,
  processOAuthCallback,
  revokeSession,
} from "@hono/oidc-auth";
import tailwindScript from "@tailwindcss/browser" with { type: "text" };
import { type Context, Hono } from "hono";
import { html, raw } from "hono/html";
import {
  type CategoryCount,
  createMailStore,
  formatStoreError,
  type ListMessagesResult,
  type MailWebStore,
  type MessageDetail,
} from "./store.ts";

export type RecencyWindow = "7d" | "30d" | "all";

export interface OidcConfig {
  readonly issuer: Evolu.NonEmptyTrimmedString;
  readonly clientId: Evolu.NonEmptyTrimmedString;
  readonly clientSecret: Evolu.Redacted<string>;
  readonly authSecret: Evolu.Redacted<string>;
  readonly redirectUri: Evolu.NonEmptyTrimmedString;
  readonly externalUrl: Evolu.NonEmptyTrimmedString;
  readonly scopes: Evolu.NonEmptyTrimmedString;
  readonly allowedEmails: ReadonlySet<string>;
}

export interface MailWebOptions {
  readonly store: MailWebStore;
  readonly oidc?: OidcConfig | undefined;
  readonly disableAuthForTesting?: boolean | undefined;
}

export interface MailInitialPayload {
  readonly userEmail: string | undefined;
  readonly indexReady: boolean;
  readonly categories: ReadonlyArray<CategoryCount>;
  readonly list: ListMessagesResult;
  readonly activeCategory: string;
  readonly query: string;
  readonly window: RecencyWindow;
  readonly selectedMessage: MessageDetail | undefined;
}

export interface MessagesApiResponse {
  readonly indexReady: boolean;
  readonly categories: ReadonlyArray<CategoryCount>;
  readonly list: ListMessagesResult;
}

export interface DismissApiResponse {
  readonly id: number;
  readonly dismissedAt: number | undefined;
  readonly categories: ReadonlyArray<CategoryCount>;
}

const OidcEnvSchema = Evolu.object({
  OIDC_ISSUER: Evolu.NonEmptyTrimmedString,
  OIDC_CLIENT_ID: Evolu.NonEmptyTrimmedString,
  OIDC_CLIENT_SECRET: Evolu.NonEmptyTrimmedString,
  OIDC_AUTH_SECRET: Evolu.NonEmptyTrimmedString,
  OIDC_REDIRECT_URI: Evolu.NonEmptyTrimmedString,
  OIDC_AUTH_EXTERNAL_URL: Evolu.NonEmptyTrimmedString,
});

const DismissBodySchema = Evolu.object({
  dismissed: Evolu.Boolean,
});

const PAGE_SIZE = 50;

const EMPTY_LIST: ListMessagesResult = {
  items: [],
  total: 0,
  page: 1,
  pageSize: PAGE_SIZE,
  totalPages: 1,
};

const safeJsonForScript = (value: unknown): string =>
  JSON.stringify(value).replaceAll("<", "\\u003c");

const renderAppShell = (initial: MailInitialPayload): ReturnType<typeof html> => html`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>mail · homelab</title>
  <script src="/tailwind.js"></script>
</head>
<body class="bg-white text-neutral-900 dark:bg-neutral-950 dark:text-neutral-100 antialiased">
<script type="application/json" id="initial-state">${raw(safeJsonForScript(initial))}</script>
<div id="root"></div>
<script type="module" src="/client.js"></script>
</body>
</html>`;

const renderNoticePage = (title: string, bodyHtml: ReturnType<typeof html>): ReturnType<typeof html> => html`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${title}</title>
  <script src="/tailwind.js"></script>
</head>
<body class="bg-white text-neutral-900 dark:bg-neutral-950 dark:text-neutral-100 antialiased">
<main class="max-w-3xl mx-auto p-6 grid gap-5">
  <header class="pb-3 border-b border-neutral-300 dark:border-neutral-800">
    <a href="/" class="text-2xl font-semibold tracking-tight no-underline text-inherit">mail</a>
  </header>
  <div class="rounded-xl border border-neutral-300 dark:border-neutral-800 bg-neutral-50 dark:bg-neutral-900 p-4">
    ${bodyHtml}
  </div>
</main>
</body>
</html>`;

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
      if (!result.success) {
        throw new Error(result.errors.map((e) => e.text).join("; "));
      }
      const output = result.outputFiles?.[0];
      if (output === undefined) {
        throw new Error("Client bundle produced no output");
      }
      return output.text();
    },
    (cause) => (cause instanceof Error ? cause.message : String(cause)),
  ).then((res) => {
    if (!res.ok) cachedClientBundle = undefined;
    return res;
  });
  cachedClientBundle = pending;
  return pending;
};

const parsePositiveIntParam = (rawVal: string | undefined): number | undefined => {
  if (!rawVal || !/^\d+$/.test(rawVal)) return undefined;
  const parsed = Evolu.PositiveInt.fromUnknown(Number.parseInt(rawVal, 10));
  return parsed.ok ? parsed.value : undefined;
};

const parseNonNegativeIntParam = (rawVal: string | undefined): number | undefined => {
  if (!rawVal || !/^\d+$/.test(rawVal)) return undefined;
  const parsed = Evolu.NonNegativeInt.fromUnknown(Number.parseInt(rawVal, 10));
  return parsed.ok ? parsed.value : undefined;
};

export const parseRecencyWindow = (rawVal: string | undefined): RecencyWindow =>
  rawVal === "7d" || rawVal === "30d" ? rawVal : "all";

const windowToSinceDays = (win: RecencyWindow): number | undefined =>
  win === "7d" ? 7 : win === "30d" ? 30 : undefined;

const sanitizeDispositionFilename = (name: string): string =>
  name.replace(/[\r\n"\\]/g, "_").trim() || "attachment";

const getUserEmail = async (c: Context, disableAuth: boolean): Promise<string | undefined> => {
  if (disableAuth) return "test@homelab.local";
  const auth = await getAuth(c);
  if (!auth) return undefined;
  if (typeof auth.email === "string" && auth.email.length > 0) return auth.email;
  if (typeof auth.preferred_username === "string" && auth.preferred_username.length > 0) {
    return auth.preferred_username;
  }
  return typeof auth.sub === "string" ? auth.sub : undefined;
};

export const loadOidcConfigFromEnv = (
  env: Readonly<Record<string, string | undefined>> = Deno.env.toObject(),
): OidcConfig | undefined => {
  const parsed = OidcEnvSchema.fromUnknown({
    OIDC_ISSUER: env["OIDC_ISSUER"],
    OIDC_CLIENT_ID: env["OIDC_CLIENT_ID"],
    OIDC_CLIENT_SECRET: env["OIDC_CLIENT_SECRET"],
    OIDC_AUTH_SECRET: env["OIDC_AUTH_SECRET"],
    OIDC_REDIRECT_URI: env["OIDC_REDIRECT_URI"],
    OIDC_AUTH_EXTERNAL_URL: env["OIDC_AUTH_EXTERNAL_URL"],
  });
  if (!parsed.ok) return undefined;

  const scopesRes = Evolu.NonEmptyTrimmedString.fromUnknown(
    env["OIDC_SCOPES"] ?? "openid profile email",
  );
  const scopes = scopesRes.ok
    ? scopesRes.value
    : Evolu.getOrThrow(Evolu.NonEmptyTrimmedString.fromUnknown("openid profile email"));

  const allowedRaw = env["MAIL_OIDC_ALLOWED_EMAILS"] ?? "";
  const allowedEmails = new Set(
    allowedRaw
      .split(",")
      .map((e) => e.trim().toLowerCase())
      .filter((e) => e.length > 0),
  );

  return {
    issuer: parsed.value.OIDC_ISSUER,
    clientId: parsed.value.OIDC_CLIENT_ID,
    clientSecret: Evolu.createRedacted(parsed.value.OIDC_CLIENT_SECRET),
    authSecret: Evolu.createRedacted(parsed.value.OIDC_AUTH_SECRET),
    redirectUri: parsed.value.OIDC_REDIRECT_URI,
    externalUrl: parsed.value.OIDC_AUTH_EXTERNAL_URL,
    scopes,
    allowedEmails,
  };
};

export const pickDefaultCategory = (
  categories: ReadonlyArray<CategoryCount>,
): string => {
  const counts = new Map(categories.map((c) => [c.name, c.count]));
  for (const preferred of ["urgent", "action", "review", "personal"]) {
    if ((counts.get(preferred) ?? 0) > 0) return preferred;
  }
  return "all";
};

const queryViewData = (
  store: MailWebStore,
  params: {
    readonly query: string;
    readonly category: string | undefined;
    readonly window: RecencyWindow;
    readonly page: number;
  },
): Evolu.Result<MessagesApiResponse & { readonly resolvedCategory: string }, string> => {
  const sinceDays = windowToSinceDays(params.window);
  const catsRes = store.listCategories({ sinceDays });
  if (!catsRes.ok) return Evolu.err(formatStoreError(catsRes.error));
  if (!catsRes.value) {
    return Evolu.ok({
      indexReady: false,
      categories: [],
      list: EMPTY_LIST,
      resolvedCategory: params.category ?? "all",
    });
  }

  const resolvedCategory = params.category ??
    (params.query.trim().length > 0 ? "all" : pickDefaultCategory(catsRes.value));

  const listRes = store.listMessages({
    query: params.query || undefined,
    category: resolvedCategory,
    sinceDays,
    page: params.page,
    pageSize: PAGE_SIZE,
  });
  if (!listRes.ok) return Evolu.err(formatStoreError(listRes.error));
  if (!listRes.value) {
    return Evolu.ok({
      indexReady: false,
      categories: [],
      list: EMPTY_LIST,
      resolvedCategory,
    });
  }

  return Evolu.ok({
    indexReady: true,
    categories: catsRes.value,
    list: listRes.value,
    resolvedCategory,
  });
};

export const createMailApp = (options: MailWebOptions): Hono => {
  const app = new Hono();
  const { store } = options;
  const disableAuth = options.disableAuthForTesting === true;

  app.get("/healthz", (c) => {
    const statusRes = store.getIndexStatus();
    if (!statusRes.ok) {
      return c.json({ ok: false, error: formatStoreError(statusRes.error) }, 500);
    }
    return c.json({
      ok: true,
      indexed: statusRes.value.indexed,
      indexReady: statusRes.value.ready,
      oidcConfigured: disableAuth || options.oidc !== undefined,
    });
  });

  app.get("/tailwind.js", (c) =>
    c.body(tailwindScript, 200, {
      "content-type": "text/javascript; charset=utf-8",
      "cache-control": "public, max-age=86400",
    }));

  app.get("/client.js", async (c) => {
    const bundled = await bundleClientJs();
    if (!bundled.ok) {
      return c.text(`Failed to bundle client.tsx: ${bundled.error}`, 500);
    }
    return c.body(bundled.value, 200, {
      "content-type": "text/javascript; charset=utf-8",
      "cache-control": "no-cache",
    });
  });

  if (!disableAuth) {
    const oidc = options.oidc;
    if (!oidc) {
      app.all("*", (c) =>
        c.html(
          renderNoticePage(
            "mail · OIDC not configured",
            html`<p class="text-sm m-0"><strong>OIDC not configured.</strong> Register the <code class="font-mono">mail</code> client in Pocket ID, write <code class="font-mono">OIDC_CLIENT_ID</code>, <code class="font-mono">OIDC_CLIENT_SECRET</code>, and <code class="font-mono">OIDC_AUTH_SECRET</code> to host-local <code class="font-mono">/root/.config/mail/oidc.env</code> (<code class="font-mono">0600</code>), and restart <code class="font-mono">mail-web.service</code>.</p>`,
          ),
          503,
        ));
      return app;
    }

    app.use(
      "*",
      initOidcAuthMiddleware({
        OIDC_ISSUER: oidc.issuer,
        OIDC_CLIENT_ID: oidc.clientId,
        OIDC_CLIENT_SECRET: Evolu.revealRedacted(oidc.clientSecret),
        OIDC_AUTH_SECRET: Evolu.revealRedacted(oidc.authSecret),
        OIDC_REDIRECT_URI: oidc.redirectUri,
        OIDC_AUTH_EXTERNAL_URL: oidc.externalUrl,
        OIDC_SCOPES: oidc.scopes,
      }),
    );

    // Explicit callback route before middleware so Caddy TLS termination (http upstream vs https external) matches cleanly.
    app.get("/callback", (c) => processOAuthCallback(c));

    app.get("/logout", async (c) => {
      await revokeSession(c);
      return c.redirect("/");
    });

    app.use("*", oidcAuthMiddleware());

    if (oidc.allowedEmails.size > 0) {
      app.use("*", async (c, next) => {
        const email = (await getUserEmail(c, false))?.toLowerCase();
        if (!email || !oidc.allowedEmails.has(email)) {
          return c.text("Forbidden", 403);
        }
        await next();
        return;
      });
    }
  }

  const serveApp = async (c: Context, explicitMessageId?: number): Promise<Response> => {
    const userEmail = await getUserEmail(c, disableAuth);
    const query = c.req.query("q") ?? "";
    const explicitCategory = c.req.query("cat")?.trim() || undefined;
    const window = parseRecencyWindow(c.req.query("win"));
    const page = parsePositiveIntParam(c.req.query("page")) ?? 1;
    const selectedId = explicitMessageId ?? parsePositiveIntParam(c.req.query("m"));

    const viewRes = queryViewData(store, {
      query,
      category: explicitCategory,
      window,
      page,
    });
    if (!viewRes.ok) return c.text(`Store error: ${viewRes.error}`, 500);

    let selectedMessage: MessageDetail | undefined;
    if (selectedId !== undefined && viewRes.value.indexReady) {
      const msgRes = store.getMessage(selectedId);
      if (!msgRes.ok) return c.text(`Store error: ${formatStoreError(msgRes.error)}`, 500);
      selectedMessage = msgRes.value;
    }

    return c.html(
      renderAppShell({
        userEmail,
        indexReady: viewRes.value.indexReady,
        categories: viewRes.value.categories,
        list: viewRes.value.list,
        activeCategory: viewRes.value.resolvedCategory,
        query,
        window,
        selectedMessage,
      }),
    );
  };

  app.get("/", (c) => serveApp(c));

  app.get("/m/:id", (c) => {
    const id = parsePositiveIntParam(c.req.param("id"));
    if (id === undefined) return c.text("Not found", 404);
    return serveApp(c, id);
  });

  app.get("/api/messages", (c) => {
    const query = c.req.query("q") ?? "";
    const category = c.req.query("cat") || "all";
    const window = parseRecencyWindow(c.req.query("win"));
    const page = parsePositiveIntParam(c.req.query("page")) ?? 1;

    const viewRes = queryViewData(store, { query, category, window, page });
    if (!viewRes.ok) return c.json({ error: viewRes.error }, 500);
    return c.json({
      indexReady: viewRes.value.indexReady,
      categories: viewRes.value.categories,
      list: viewRes.value.list,
    });
  });

  app.get("/api/messages/:id", (c) => {
    const id = parsePositiveIntParam(c.req.param("id"));
    if (id === undefined) return c.json({ error: "Not found" }, 404);

    const msgRes = store.getMessage(id);
    if (!msgRes.ok) return c.json({ error: formatStoreError(msgRes.error) }, 500);
    if (!msgRes.value) return c.json({ error: "Not found" }, 404);
    return c.json(msgRes.value);
  });

  app.post("/api/messages/:id/dismiss", async (c) => {
    const id = parsePositiveIntParam(c.req.param("id"));
    if (id === undefined) return c.json({ error: "Not found" }, 404);

    const bodyRes = await Evolu.tryAsync(
      () => c.req.json() as Promise<unknown>,
      () => "Invalid JSON body",
    );
    if (!bodyRes.ok) return c.json({ error: bodyRes.error }, 400);

    const parsed = DismissBodySchema.fromUnknown(bodyRes.value);
    if (!parsed.ok) return c.json({ error: "Expected { dismissed: boolean }" }, 400);

    const updateRes = store.setDismissed(id, parsed.value.dismissed);
    if (!updateRes.ok) return c.json({ error: formatStoreError(updateRes.error) }, 500);
    if (!updateRes.value.found) return c.json({ error: "Not found" }, 404);

    const window = parseRecencyWindow(c.req.query("win"));
    const catsRes = store.listCategories({ sinceDays: windowToSinceDays(window) });
    if (!catsRes.ok) return c.json({ error: formatStoreError(catsRes.error) }, 500);

    const payload: DismissApiResponse = {
      id,
      dismissedAt: updateRes.value.dismissedAt,
      categories: catsRes.value ?? [],
    };
    return c.json(payload);
  });

  app.get("/m/:id/html", async (c) => {
    const id = parsePositiveIntParam(c.req.param("id"));
    if (id === undefined) return c.text("Not found", 404);

    const htmlRes = await store.getHtmlBody(id);
    if (!htmlRes.ok) return c.text(`Store error: ${formatStoreError(htmlRes.error)}`, 500);
    if (!htmlRes.value) return c.text("No HTML body", 404);

    return new Response(htmlRes.value, {
      status: 200,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy": "default-src 'none'; img-src data:; style-src 'unsafe-inline'",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
      },
    });
  });

  app.get("/m/:id/attachments/:partIndex", async (c) => {
    const id = parsePositiveIntParam(c.req.param("id"));
    const partIndex = parseNonNegativeIntParam(c.req.param("partIndex"));
    if (id === undefined || partIndex === undefined) return c.text("Not found", 404);

    const attRes = await store.getAttachment(id, partIndex);
    if (!attRes.ok) return c.text(`Store error: ${formatStoreError(attRes.error)}`, 500);
    if (!attRes.value) return c.text("Attachment not found", 404);

    const asciiName = sanitizeDispositionFilename(attRes.value.filename).replace(/[^\x20-\x7e]/g, "_");
    const encodedName = encodeURIComponent(attRes.value.filename);

    return new Response(attRes.value.bytes.buffer as ArrayBuffer, {
      status: 200,
      headers: {
        "Content-Type": attRes.value.mimeType,
        "Content-Disposition": `attachment; filename="${asciiName}"; filename*=UTF-8''${encodedName}`,
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'",
      },
    });
  });

  return app;
};

if (import.meta.main) {
  const port = parsePositiveIntParam(Deno.env.get("PORT")) ?? 8095;
  const hostname = Deno.env.get("HOST") ?? "127.0.0.1";
  const maildirPath = Deno.env.get("MAIL_DIR") ?? "/root/.local/share/mail/maildir";
  const dbPath = Deno.env.get("MAIL_INDEX_DB") ?? "/root/.local/share/mail/index/index.sqlite";
  const store = createMailStore({ maildirPath, dbPath });
  const migrateRes = store.ensureIndexes();
  if (!migrateRes.ok) {
    console.error(`mail-web: index migration warning: ${formatStoreError(migrateRes.error)}`);
  }
  const oidc = loadOidcConfigFromEnv();

  const app = createMailApp({ store, oidc });
  console.log(
    `mail-web: listening on http://${hostname}:${port} (oidc=${oidc ? "enabled" : "unconfigured"})`,
  );
  Deno.serve({ hostname, port }, app.fetch);
}
