#!/usr/bin/env -S deno run

/** Read-only Hono web UI for the homelab Maildir archive, authenticated via Pocket ID OIDC. */

import * as Evolu from "@evolu/common";
import {
  getAuth,
  initOidcAuthMiddleware,
  oidcAuthMiddleware,
  processOAuthCallback,
  revokeSession,
} from "@hono/oidc-auth";
import tailwindScript from "@tailwindcss/browser" with { type: "text" };
import { type Context, Hono, type MiddlewareHandler } from "hono";
import { html, raw } from "hono/html";
import {
  type AttachmentRecord,
  type CategoryCount,
  createMailReader,
  formatStoreError,
  type MailReader,
  type MessageDetail,
  type MessageSummary,
} from "./store.ts";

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
  readonly reader: MailReader;
  readonly oidc?: OidcConfig | undefined;
  readonly disableAuthForTesting?: boolean | undefined;
}

const OidcEnvSchema = Evolu.object({
  OIDC_ISSUER: Evolu.NonEmptyTrimmedString,
  OIDC_CLIENT_ID: Evolu.NonEmptyTrimmedString,
  OIDC_CLIENT_SECRET: Evolu.NonEmptyTrimmedString,
  OIDC_AUTH_SECRET: Evolu.NonEmptyTrimmedString,
  OIDC_REDIRECT_URI: Evolu.NonEmptyTrimmedString,
  OIDC_AUTH_EXTERNAL_URL: Evolu.NonEmptyTrimmedString,
});

const PAGE_SIZE = 50;

type Html = ReturnType<typeof html>;

const TW_CARD =
  "rounded-xl border border-neutral-300 dark:border-neutral-800 bg-neutral-50 dark:bg-neutral-900 p-4 grid gap-3 content-start";
const TW_PILL =
  "inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-xs border border-neutral-300 dark:border-neutral-700";
const TW_PILL_ON =
  "inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-xs border border-amber-600 dark:border-amber-400 bg-amber-500/20 font-semibold";
const TW_PILL_URGENT =
  "inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-xs border border-red-600 dark:border-red-400 bg-red-500/15 text-red-700 dark:text-red-300 font-semibold";
const TW_BTN =
  "px-3 py-1.5 rounded-md border border-neutral-300 dark:border-neutral-700 text-sm cursor-pointer no-underline hover:bg-neutral-100 dark:hover:bg-neutral-800";
const TW_BTN_PRIMARY =
  "px-3 py-1.5 rounded-md border border-amber-600 dark:border-amber-400 bg-amber-500/15 font-semibold text-sm cursor-pointer hover:bg-amber-500/25";
const TW_INPUT =
  "flex-1 px-3 py-2 rounded-md border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-900 text-sm";

const formatDate = (ms: number): string => {
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return "";
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const min = String(d.getMinutes()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd} ${hh}:${min}`;
};

const formatBytes = (bytes: number): string => {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
};

const formatSender = (msg: MessageSummary): string => {
  if (msg.fromName && msg.fromAddress) return `${msg.fromName} <${msg.fromAddress}>`;
  return msg.fromName || msg.fromAddress || "(unknown sender)";
};

const buildListHref = (params: {
  readonly q?: string | undefined;
  readonly cat?: string | undefined;
  readonly page?: number | undefined;
}): string => {
  const sp = new URLSearchParams();
  if (params.q && params.q.trim().length > 0) sp.set("q", params.q.trim());
  if (params.cat && params.cat !== "all") sp.set("cat", params.cat);
  if (params.page && params.page > 1) sp.set("page", String(params.page));
  const qs = sp.toString();
  return qs ? `/?${qs}` : "/";
};

// Hono renderer middleware owns the HTML document shell and vendored Tailwind script.
const pageLayout: MiddlewareHandler = async (c, next): Promise<void> => {
  c.setRenderer((content) =>
    c.html(html`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>mail · homelab</title>
  <script src="/tailwind.js"></script>
</head>
<body class="bg-white text-neutral-900 dark:bg-neutral-950 dark:text-neutral-100 antialiased">
${raw(typeof content === "string" ? content : String(content))}
</body>
</html>`)
  );
  await next();
};

const renderShell = (userEmail: string | undefined, content: Html): Html => html`
<main class="max-w-5xl mx-auto p-4 sm:p-6 grid gap-5">
  <header class="flex flex-wrap justify-between items-baseline gap-3 pb-3 border-b border-neutral-300 dark:border-neutral-800">
    <a href="/" class="text-2xl font-semibold tracking-tight no-underline text-inherit">mail</a>
    ${userEmail
      ? html`<div class="font-mono text-xs opacity-70 flex items-center gap-3">
          <span>${userEmail}</span>
          <a href="/logout" class="underline">sign out</a>
        </div>`
      : ""}
  </header>
  ${content}
</main>
`;

const formatCategoryLabel = (name: string): string => {
  switch (name) {
    case "all":
      return "All";
    case "urgent":
      return "Urgent";
    case "action":
      return "Action";
    case "review":
      return "Review";
    case "unclassified":
      return "Unclassified";
    case "email_lists":
      return "Email Lists";
    case "potential_spam":
      return "Potential Spam";
    default:
      return name.charAt(0).toUpperCase() + name.slice(1);
  }
};

const renderTriagePills = (msg: MessageSummary): Html => html`
  ${msg.urgency === "high" ? html`<span class="${TW_PILL_URGENT}">urgent</span>` : ""}
  ${msg.urgency === "low" ? html`<span class="${TW_PILL_ON}">soon</span>` : ""}
  ${msg.needsAction ? html`<span class="${TW_PILL_ON}">action</span>` : ""}
  ${msg.needsReview ? html`<span class="${TW_PILL}">review</span>` : ""}
  ${msg.category ? html`<span class="${TW_PILL}">${formatCategoryLabel(msg.category)}</span>` : ""}
`;

const renderClassificationDetails = (rawJson: string | undefined): Html => {
  if (!rawJson) return html``;
  const parsed = Evolu.trySync(() => JSON.parse(rawJson) as unknown, () => undefined);
  if (!parsed.ok || !Evolu.isPlainObject(parsed.value)) return html``;
  const model = typeof parsed.value["model"] === "string" ? parsed.value["model"] : "unknown";
  const answers = Evolu.isPlainObject(parsed.value["answers"])
    ? (parsed.value["answers"] as Readonly<Record<string, unknown>>)
    : undefined;
  if (!answers) return html``;

  const rows = Object.entries(answers).map(([qKey, rawAns]) => {
    if (!Evolu.isPlainObject(rawAns)) return html``;
    const choice = typeof rawAns["choice"] === "string" ? rawAns["choice"] : "-";
    const probs = Evolu.isPlainObject(rawAns["probabilities"])
      ? Object.entries(rawAns["probabilities"] as Record<string, unknown>)
        .filter((e): e is [string, number] => typeof e[1] === "number")
        .sort((a, b) => b[1] - a[1])
        .slice(0, 3)
        .map(([k, v]) => `${k} ${Math.round(v * 100)}%`)
        .join(" · ")
      : "";
    return html`
      <dt class="font-mono text-xs opacity-65">${qKey}</dt>
      <dd class="m-0 font-mono text-xs"><strong>${choice}</strong>${probs ? html` <span class="opacity-65">(${probs})</span>` : ""}</dd>
    `;
  });

  return html`
    <details class="pt-3 border-t border-neutral-200 dark:border-neutral-800">
      <summary class="cursor-pointer text-xs opacity-70">Classification (${model})</summary>
      <dl class="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 mt-2 m-0">${rows}</dl>
    </details>
  `;
};

const renderTabs = (
  categories: ReadonlyArray<CategoryCount>,
  activeCategory: string,
  query: string,
): Html => html`
  <nav class="flex gap-2 overflow-x-auto pb-1" aria-label="Categories">
    ${categories.map((cat) => {
      const label = formatCategoryLabel(cat.name);
      const isActive = cat.name === activeCategory;
      const href = buildListHref({ q: query, cat: cat.name });
      return html`
        <a href="${href}" class="${isActive ? TW_PILL_ON : TW_PILL} whitespace-nowrap no-underline text-inherit">
          <span>${label}</span>
          <span class="opacity-60 font-mono">${cat.count}</span>
        </a>
      `;
    })}
  </nav>
`;

const renderListView = (params: {
  readonly userEmail: string | undefined;
  readonly categories: ReadonlyArray<CategoryCount>;
  readonly activeCategory: string;
  readonly query: string;
  readonly items: ReadonlyArray<MessageSummary>;
  readonly total: number;
  readonly page: number;
  readonly totalPages: number;
}): Html => {
  const returnHref = buildListHref({
    q: params.query,
    cat: params.activeCategory,
    page: params.page,
  });

  return renderShell(
    params.userEmail,
    html`
      <form class="flex gap-2" method="get" action="/">
        ${params.activeCategory !== "all"
          ? html`<input type="hidden" name="cat" value="${params.activeCategory}">`
          : ""}
        <input type="search" name="q" value="${params.query}" placeholder="Search subject, sender, body..." class="${TW_INPUT}">
        <button type="submit" class="${TW_BTN_PRIMARY}">Search</button>
      </form>

      ${renderTabs(params.categories, params.activeCategory, params.query)}

      <div class="flex justify-between items-center font-mono text-xs opacity-65">
        <span>${params.total} message${params.total === 1 ? "" : "s"}</span>
        <span>page ${params.page} / ${params.totalPages}</span>
      </div>

      ${params.items.length === 0
        ? html`<div class="${TW_CARD}"><p class="text-sm opacity-70 m-0">No messages match this view.</p></div>`
        : html`<div class="rounded-xl border border-neutral-300 dark:border-neutral-800 bg-neutral-50 dark:bg-neutral-900 divide-y divide-neutral-200 dark:divide-neutral-800 overflow-hidden">
            ${params.items.map((msg) => {
              const detailHref = `/m/${msg.id}?back=${encodeURIComponent(returnHref)}`;
              return html`
                <a href="${detailHref}" class="block px-4 py-3 no-underline text-inherit hover:bg-amber-500/10">
                  <div class="flex justify-between items-baseline gap-3">
                    <span class="font-semibold text-sm truncate">${formatSender(msg)}</span>
                    <span class="font-mono text-xs opacity-60 whitespace-nowrap">${formatDate(msg.dateMs)}</span>
                  </div>
                  <div class="flex flex-wrap items-center gap-1.5 mt-0.5">
                    <span class="text-sm font-medium">${msg.subject}</span>
                    ${renderTriagePills(msg)}
                    ${msg.attachmentCount > 0
                      ? html`<span class="${TW_PILL}">${msg.attachmentCount} att${msg.attachmentCount === 1 ? "" : "s"}</span>`
                      : ""}
                  </div>
                  ${msg.snippet ? html`<p class="text-xs opacity-65 truncate mt-0.5 m-0">${msg.snippet}</p>` : ""}
                </a>
              `;
            })}
          </div>`}

      <div class="flex justify-between items-center text-sm">
        ${params.page > 1
          ? html`<a class="${TW_BTN}" href="${buildListHref({ q: params.query, cat: params.activeCategory, page: params.page - 1 })}">&larr; Newer</a>`
          : html`<span></span>`}
        ${params.page < params.totalPages
          ? html`<a class="${TW_BTN}" href="${buildListHref({ q: params.query, cat: params.activeCategory, page: params.page + 1 })}">Older &rarr;</a>`
          : html`<span></span>`}
      </div>
    `,
  );
};

const renderAttachmentBar = (msgId: number, attachments: ReadonlyArray<AttachmentRecord>): Html => {
  if (attachments.length === 0) return html``;
  return html`
    <div class="flex flex-wrap gap-2 pt-3 border-t border-neutral-200 dark:border-neutral-800">
      ${attachments.map((att) => html`
        <a href="/m/${msgId}/attachments/${att.partIndex}" class="${TW_BTN} inline-flex items-center gap-2 text-xs">
          <span>${att.filename}</span>
          <span class="font-mono opacity-60">${formatBytes(att.sizeBytes)}</span>
        </a>
      `)}
    </div>
  `;
};

const renderDetailView = (params: {
  readonly userEmail: string | undefined;
  readonly msg: MessageDetail;
  readonly backHref: string;
  readonly forceText: boolean;
}): Html => {
  const { msg, backHref, forceText } = params;
  const showHtml = msg.hasHtml && !forceText;

  return renderShell(
    params.userEmail,
    html`
      <div class="flex justify-between items-center text-sm">
        <a href="${backHref}" class="${TW_BTN}">&larr; Back</a>
        <span class="font-mono text-xs opacity-60">${formatBytes(msg.sizeBytes)}</span>
      </div>

      <section class="${TW_CARD}">
        <h1 class="text-lg font-semibold tracking-tight m-0">${msg.subject}</h1>
        <dl class="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-sm m-0">
          <dt class="opacity-60 font-medium">From</dt>
          <dd class="m-0 break-words">${formatSender(msg)}</dd>
          ${msg.toText
            ? html`<dt class="opacity-60 font-medium">To</dt><dd class="m-0 break-words">${msg.toText}</dd>`
            : ""}
          <dt class="opacity-60 font-medium">Date</dt>
          <dd class="m-0 font-mono text-xs self-center">${formatDate(msg.dateMs)}</dd>
          ${msg.category || msg.urgency || msg.needsAction || msg.needsReview
            ? html`<dt class="opacity-60 font-medium">Triage</dt><dd class="m-0 flex flex-wrap gap-1.5">${renderTriagePills(msg)}</dd>`
            : ""}
        </dl>
        ${renderAttachmentBar(msg.id, msg.attachments)}
        ${renderClassificationDetails(msg.classificationJson)}
      </section>

      <section class="${TW_CARD}">
        ${msg.hasHtml
          ? html`<div class="flex flex-wrap items-center justify-between gap-2 text-xs opacity-70">
              <span>${showHtml ? "HTML view (remote images & scripts blocked)" : "Plain text view"}</span>
              ${showHtml
                ? html`<a class="underline" href="/m/${msg.id}?view=text&back=${encodeURIComponent(backHref)}">Switch to plain text</a>`
                : html`<a class="underline" href="/m/${msg.id}?back=${encodeURIComponent(backHref)}">Switch to HTML</a>`}
            </div>`
          : ""}
        ${showHtml
          ? html`<iframe class="w-full min-h-[70vh] rounded-lg border border-neutral-300 dark:border-neutral-700 bg-white" sandbox="" referrerpolicy="no-referrer" src="/m/${msg.id}/html"></iframe>`
          : html`<pre class="m-0 whitespace-pre-wrap break-words font-mono text-xs leading-relaxed">${msg.bodyText || "(empty message body)"}</pre>`}
      </section>
    `,
  );
};

const parsePositiveIntParam = (raw: string | undefined): Evolu.PositiveInt | undefined => {
  if (!raw || !/^\d+$/.test(raw)) return undefined;
  const parsed = Evolu.PositiveInt.fromUnknown(Number.parseInt(raw, 10));
  return parsed.ok ? parsed.value : undefined;
};

const parseNonNegativeIntParam = (raw: string | undefined): Evolu.NonNegativeInt | undefined => {
  if (!raw || !/^\d+$/.test(raw)) return undefined;
  const parsed = Evolu.NonNegativeInt.fromUnknown(Number.parseInt(raw, 10));
  return parsed.ok ? parsed.value : undefined;
};

const safeBackHref = (raw: string | undefined): string => {
  if (!raw || !raw.startsWith("/") || raw.startsWith("//")) return "/";
  return raw;
};

const sanitizeDispositionFilename = (name: string): string =>
  name.replace(/[\r\n"\\]/g, "_").trim() || "attachment";

const getUserEmail = async (
  c: Context,
  disableAuthForTesting: boolean,
): Promise<string | undefined> => {
  if (disableAuthForTesting) return "test@homelab.xyz";
  const auth = await getAuth(c);
  if (!auth) return undefined;
  const email = auth["email"];
  if (typeof email === "string" && email.length > 0) return email;
  const preferred = auth["preferred_username"];
  if (typeof preferred === "string" && preferred.length > 0) return preferred;
  const sub = auth["sub"];
  return typeof sub === "string" ? sub : undefined;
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

export const createMailApp = (options: MailWebOptions): Hono => {
  const app = new Hono();
  const { reader } = options;
  const disableAuth = options.disableAuthForTesting === true;

  app.get("/healthz", (c) => {
    const statusRes = reader.getIndexStatus();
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

  app.use("*", pageLayout);

  if (!disableAuth) {
    const oidc = options.oidc;
    if (!oidc) {
      app.all("*", (c) => {
        c.status(503);
        return c.render(
          renderShell(
            undefined,
            html`<div class="${TW_CARD}">
              <p class="text-sm m-0"><strong>OIDC not configured.</strong> Register the <code class="font-mono">mail</code> client in Pocket ID, write <code class="font-mono">OIDC_CLIENT_ID</code>, <code class="font-mono">OIDC_CLIENT_SECRET</code>, and <code class="font-mono">OIDC_AUTH_SECRET</code> to host-local <code class="font-mono">/root/.config/mail/oidc.env</code> (<code class="font-mono">0600</code>), and restart <code class="font-mono">mail-web.service</code>.</p>
            </div>`,
          ),
        );
      });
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

  app.get("/", async (c) => {
    const userEmail = await getUserEmail(c, disableAuth);
    const query = c.req.query("q") ?? "";
    const activeCategory = c.req.query("cat") || "all";
    const page = parsePositiveIntParam(c.req.query("page")) ?? 1;

    const catsRes = reader.listCategories();
    if (!catsRes.ok) return c.text(`Store error: ${formatStoreError(catsRes.error)}`, 500);
    if (!catsRes.value) {
      return c.render(
        renderShell(
          userEmail,
          html`<div class="${TW_CARD}">
            <p class="text-sm m-0"><strong>Mail index not built yet.</strong> Run <code class="font-mono">mise run mail:index</code> or wait for the next hourly sync.</p>
          </div>`,
        ),
      );
    }

    const listRes = reader.listMessages({
      query: query || undefined,
      category: activeCategory,
      page,
      pageSize: PAGE_SIZE,
    });
    if (!listRes.ok) return c.text(`Store error: ${formatStoreError(listRes.error)}`, 500);
    if (!listRes.value) {
      return c.render(
        renderShell(
          userEmail,
          html`<div class="${TW_CARD}">
            <p class="text-sm m-0"><strong>Mail index not built yet.</strong> Run <code class="font-mono">mise run mail:index</code> or wait for the next hourly sync.</p>
          </div>`,
        ),
      );
    }

    return c.render(
      renderListView({
        userEmail,
        categories: catsRes.value,
        activeCategory,
        query,
        items: listRes.value.items,
        total: listRes.value.total,
        page: listRes.value.page,
        totalPages: listRes.value.totalPages,
      }),
    );
  });

  app.get("/m/:id", async (c) => {
    const id = parsePositiveIntParam(c.req.param("id"));
    if (id === undefined) return c.text("Not found", 404);

    const userEmail = await getUserEmail(c, disableAuth);
    const msgRes = reader.getMessage(id);
    if (!msgRes.ok) return c.text(`Store error: ${formatStoreError(msgRes.error)}`, 500);
    if (!msgRes.value) return c.text("Not found", 404);

    const backHref = safeBackHref(c.req.query("back"));
    const forceText = c.req.query("view") === "text";
    return c.render(renderDetailView({ userEmail, msg: msgRes.value, backHref, forceText }));
  });

  app.get("/m/:id/html", async (c) => {
    const id = parsePositiveIntParam(c.req.param("id"));
    if (id === undefined) return c.text("Not found", 404);

    const htmlRes = await reader.getHtmlBody(id);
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

    const attRes = await reader.getAttachment(id, partIndex);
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
  const reader = createMailReader({ maildirPath, dbPath });
  const oidc = loadOidcConfigFromEnv();

  const app = createMailApp({ reader, oidc });
  console.log(
    `mail-web: listening on http://${hostname}:${port} (oidc=${oidc ? "enabled" : "unconfigured"})`,
  );
  Deno.serve({ hostname, port }, app.fetch);
}
