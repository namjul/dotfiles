import * as Evolu from "@evolu/common";
import * as Path from "node:path";
import { createActor, SimulatedClock, waitFor } from "xstate";
import {
  applyOptimisticDismiss,
  buildAppUrl,
  createMailClientMachine,
  describeEmptyState,
  describeInboxPulse,
  formatListDate,
  type MailClientTransport,
  type MailToastPayload,
  type MailUrlSyncPayload,
  parseClassification,
  resolveVimKey,
  splitNavCategories,
} from "./client.tsx";
import { createMailStore, type MessageDetail, type MessageSummary } from "./store.ts";
import {
  createMailApp,
  type DismissApiResponse,
  loadOidcConfigFromEnv,
  type MailInitialPayload,
  type MessagesApiResponse,
  pickDefaultCategory,
} from "./web.ts";

Deno.test("loadOidcConfigFromEnv validates env with Evolu and redacts secrets", () => {
  Evolu.assert(loadOidcConfigFromEnv({}) === undefined, "empty env should yield undefined");

  const cfg = loadOidcConfigFromEnv({
    OIDC_ISSUER: "https://auth.homelab.xyz",
    OIDC_CLIENT_ID: "mail-client",
    OIDC_CLIENT_SECRET: "super-secret-value",
    OIDC_AUTH_SECRET: "0123456789abcdef0123456789abcdef",
    OIDC_REDIRECT_URI: "https://mail.homelab.xyz/callback",
    OIDC_AUTH_EXTERNAL_URL: "https://mail.homelab.xyz",
    MAIL_OIDC_ALLOWED_EMAILS: "Samuel@Example.com, other@example.com",
  });
  Evolu.assert(cfg !== undefined, "valid OIDC env should parse");
  Evolu.assert(cfg!.allowedEmails.has("samuel@example.com"), "allowedEmails should normalize to lowercase");
  Evolu.assert(
    !JSON.stringify(cfg).includes("super-secret-value"),
    "clientSecret must stay redacted in serialized objects",
  );
});

Deno.test("mail-web returns 503 when OIDC is unconfigured while /healthz, /tailwind.js, and /client.js stay 200", async () => {
  const tmp = Deno.makeTempDirSync();
  try {
    const store = createMailStore({
      maildirPath: Path.join(tmp, "maildir"),
      dbPath: Path.join(tmp, "index.sqlite"),
    });
    const app = createMailApp({ store });

    const healthRes = await app.request("/healthz");
    Evolu.assert(healthRes.status === 200, "healthz should be 200");
    const healthJson = await healthRes.json() as { readonly ok: boolean; readonly oidcConfigured: boolean };
    Evolu.assert(healthJson.ok === true && healthJson.oidcConfigured === false, "expected oidcConfigured=false");

    const twRes = await app.request("/tailwind.js");
    Evolu.assert(twRes.status === 200, "tailwind.js should be 200");

    const clientRes = await app.request("/client.js");
    Evolu.assert(clientRes.status === 200, "client.js should bundle and return 200");
    const clientJs = await clientRes.text();
    Evolu.assert(clientJs.length > 1000, "client.js bundle should be non-empty");

    const rootRes = await app.request("/");
    Evolu.assert(rootRes.status === 503, "unconfigured OIDC should return 503");
  } finally {
    Deno.removeSync(tmp, { recursive: true });
  }
});

Deno.test("mail-web serves initial payload, JSON APIs, local Done/Undo, HTML CSP, and attachments", async () => {
  const tmp = Deno.makeTempDirSync();
  try {
    await using run = Evolu.testCreateRun();
    const maildir = Path.join(tmp, "maildir");
    Deno.mkdirSync(Path.join(maildir, "new"), { recursive: true });
    const dbPath = Path.join(tmp, "index.sqlite");

    const noteBytes = "hello attachment";
    Deno.writeTextFileSync(
      Path.join(maildir, "new", "msg1.eml"),
      [
        "From: Billing <billing@acme.test>",
        "To: Samuel <samuel@example.com>",
        "Subject: Urgent Invoice <script>alert(1)</script>",
        "Date: Fri, 18 Dec 2026 10:00:00 +0000",
        "Message-ID: <m1@acme.test>",
        "MIME-Version: 1.0",
        'Content-Type: multipart/mixed; boundary="B"',
        "",
        "--B",
        "Content-Type: text/html; charset=utf-8",
        "",
        "<html><body><p>Amount due: 99 EUR</p></body></html>",
        "--B",
        'Content-Type: text/plain; name="note.txt"',
        'Content-Disposition: attachment; filename="note.txt"',
        "Content-Transfer-Encoding: base64",
        "",
        btoa(noteBytes),
        "--B--",
      ].join("\r\n"),
    );

    const store = createMailStore({ maildirPath: maildir, dbPath });
    Evolu.assertOk(await run(store.indexNew({ quiet: true })));
    Evolu.assertOk(
      store.setClassification(1, {
        category: "personal",
        directToYou: true,
        needsAction: true,
        urgency: "high",
        needsReview: false,
        classificationJson: JSON.stringify({
          model: "typesafe/jev-1.16",
          answers: {
            category: { choice: "personal", probabilities: { personal: 0.92, work: 0.08 } },
          },
        }),
      }),
    );

    const app = createMailApp({ store, disableAuthForTesting: true });

    // Root with no ?cat= lands on the highest-signal non-empty triage view (urgent here).
    const defaultRootRes = await app.request("/");
    Evolu.assert(defaultRootRes.status === 200, "default root should return 200");
    const defaultMatch = (await defaultRootRes.text()).match(
      /<script type="application\/json" id="initial-state">([\s\S]*?)<\/script>/,
    );
    Evolu.assert(defaultMatch !== null, "default initial-state script missing");
    const defaultInitial = JSON.parse(defaultMatch![1]!) as MailInitialPayload;
    Evolu.assert(defaultInitial.activeCategory === "urgent", "root should default to urgent when urgent items exist");

    // Root renders HTML shell with safe #initial-state JSON and client.js script.
    const rootRes = await app.request("/?cat=urgent&m=1");
    Evolu.assert(rootRes.status === 200, "root should return 200");
    const rootHtml = await rootRes.text();
    Evolu.assert(rootHtml.includes('<script type="module" src="/client.js"></script>'), "should load /client.js");
    Evolu.assert(!rootHtml.includes("<script>alert(1)</script>"), "raw script tag must be escaped in JSON");
    const match = rootHtml.match(/<script type="application\/json" id="initial-state">([\s\S]*?)<\/script>/);
    Evolu.assert(match !== null, "initial-state script missing");
    const initial = JSON.parse(match![1]!) as MailInitialPayload;
    Evolu.assert(initial.activeCategory === "urgent", "activeCategory should preserve query param");
    Evolu.assert(initial.selectedMessage?.id === 1, "selectedMessage should preload ?m=1");

    // /api/messages supports search + triage filter.
    const apiListRes = await app.request("/api/messages?q=99+EUR&cat=urgent");
    Evolu.assert(apiListRes.status === 200, "api/messages should return 200");
    const apiList = await apiListRes.json() as MessagesApiResponse;
    Evolu.assert(apiList.list.total === 1 && apiList.list.items[0]?.id === 1, "api/messages search mismatch");

    // /api/messages/:id returns detail.
    const detailRes = await app.request("/api/messages/1");
    Evolu.assert(detailRes.status === 200, "api/messages/1 should return 200");
    const detail = await detailRes.json() as { readonly subject: string; readonly attachments: ReadonlyArray<unknown> };
    Evolu.assert(detail.subject.includes("Urgent Invoice"), "detail subject mismatch");
    Evolu.assert(detail.attachments.length === 1, "expected 1 attachment");

    // POST /api/messages/:id/dismiss persists Done state and updates category counts, then undoes cleanly.
    const dismissRes = await app.request("/api/messages/1/dismiss", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ dismissed: true }),
    });
    Evolu.assert(dismissRes.status === 200, "dismiss should return 200");
    const dismissJson = await dismissRes.json() as DismissApiResponse;
    Evolu.assert(dismissJson.dismissedAt !== undefined, "dismissedAt should be populated");
    Evolu.assert(
      dismissJson.categories.some((c) => c.name === "done" && c.count === 1),
      "done count should increment",
    );
    Evolu.assert(
      !dismissJson.categories.some((c) => c.name === "urgent"),
      "urgent count should drop to 0 after dismiss",
    );

    const undoRes = await app.request("/api/messages/1/dismiss", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ dismissed: false }),
    });
    Evolu.assert(undoRes.status === 200, "undo should return 200");
    const undoJson = await undoRes.json() as DismissApiResponse;
    Evolu.assert(undoJson.dismissedAt === undefined, "dismissedAt should clear on undo");
    Evolu.assert(
      undoJson.categories.some((c) => c.name === "urgent" && c.count === 1),
      "urgent count should return after undo",
    );

    // Sandboxed HTML and attachment routes stay intact.
    const htmlRes = await app.request("/m/1/html");
    Evolu.assert(htmlRes.status === 200, "html endpoint should return 200");
    Evolu.assert(
      htmlRes.headers.get("content-security-policy")?.includes("default-src 'none'") === true,
      "html endpoint must enforce strict CSP",
    );

    const attRes = await app.request("/m/1/attachments/0");
    Evolu.assert(attRes.status === 200, "attachment should return 200");
    Evolu.assert((await attRes.text()) === noteBytes, "attachment payload mismatch");
  } finally {
    Deno.removeSync(tmp, { recursive: true });
  }
});

Deno.test("client.tsx pure helpers handle Vim chords, input guards, tab splitting, and optimistic dismiss", () => {
  const split = splitNavCategories([
    { name: "all", count: 10 },
    { name: "urgent", count: 2 },
    { name: "action", count: 3 },
    { name: "done", count: 1 },
    { name: "personal", count: 4 },
    { name: "unclassified", count: 5 },
  ]);
  Evolu.assert(
    split.triage.map((c) => c.name).join(",") === "urgent,action,done",
    "triage tabs should preserve priority order",
  );
  Evolu.assert(
    split.archive.map((c) => c.name).join(",") === "all,personal,unclassified",
    "archive tabs should hold non-triage categories",
  );

  // Vim single-key & g-chord transitions.
  const baseKey = {
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    isEditable: false,
    hasOpenDialog: false,
    pendingG: false,
  };
  Evolu.assert(resolveVimKey({ ...baseKey, key: "j" }).command?.type === "next", "j -> next");
  Evolu.assert(resolveVimKey({ ...baseKey, key: "k" }).command?.type === "prev", "k -> prev");
  Evolu.assert(
    resolveVimKey({ ...baseKey, key: "d", ctrlKey: true }).command?.type === "half_page_down",
    "Ctrl-d -> half_page_down",
  );
  Evolu.assert(
    resolveVimKey({ ...baseKey, key: "u", ctrlKey: true }).command?.type === "half_page_up",
    "Ctrl-u -> half_page_up",
  );
  Evolu.assert(
    resolveVimKey({ ...baseKey, key: "L" }).command?.type === "next_page",
    "L -> next_page",
  );
  Evolu.assert(
    resolveVimKey({ ...baseKey, key: "H" }).command?.type === "prev_page",
    "H -> prev_page",
  );
  Evolu.assert(
    resolveVimKey({ ...baseKey, key: "]", altKey: true, altGraph: true }).command?.type === "next_page",
    "AltGr ] -> next_page on German/EU keyboards",
  );
  Evolu.assert(resolveVimKey({ ...baseKey, key: "e" }).command?.type === "toggle_done", "e -> toggle_done");
  Evolu.assert(resolveVimKey({ ...baseKey, key: "1" }).command?.type === "set_window", "1 -> 7d window");
  const startG = resolveVimKey({ ...baseKey, key: "g" });
  Evolu.assert(startG.nextPendingG === true && startG.command === undefined, "g starts chord");
  const gg = resolveVimKey({ ...baseKey, key: "g", pendingG: true });
  Evolu.assert(gg.nextPendingG === false && gg.command?.type === "first", "gg -> first");
  const gu = resolveVimKey({ ...baseKey, key: "u", pendingG: true });
  Evolu.assert(
    gu.command?.type === "goto_tab" && gu.command.tab === "urgent",
    "gu -> urgent tab",
  );

  // Guard: typing in search input suppresses Vim keys except Escape.
  Evolu.assert(
    resolveVimKey({ ...baseKey, key: "j", isEditable: true }).command === undefined,
    "j must not fire inside editable input",
  );
  Evolu.assert(
    resolveVimKey({ ...baseKey, key: "Escape", isEditable: true }).command?.type === "escape",
    "Escape blurs editable input",
  );
  Evolu.assert(
    resolveVimKey({ ...baseKey, key: "j", ctrlKey: true }).command === undefined,
    "modifier keys must not trigger Vim bindings",
  );

  // Optimistic dismiss removes from Urgent and advances selection to next item.
  const makeMsg = (id: number): MessageSummary => ({
    id,
    filename: `new/${id}.eml`,
    fromName: "Alice",
    fromAddress: "a@example.test",
    toText: "",
    subject: `Msg ${id}`,
    dateMs: 1700000000000,
    snippet: "",
    hasHtml: false,
    attachmentCount: 0,
    sizeBytes: 100,
    category: "personal",
    directToYou: true,
    needsAction: true,
    urgency: "high",
    needsReview: false,
    dismissedAt: undefined,
  });
  const dismissedUrgent = applyOptimisticDismiss([makeMsg(1), makeMsg(2)], "urgent", 1, true, 1234);
  Evolu.assert(
    dismissedUrgent.removedFromList && dismissedUrgent.items.length === 1 && dismissedUrgent.nextSelectedId === 2,
    "dismissing in urgent should remove row and advance to next item",
  );
  const dismissedAll = applyOptimisticDismiss([makeMsg(1), makeMsg(2)], "all", 1, true, 1234);
  Evolu.assert(
    !dismissedAll.removedFromList && dismissedAll.items[0]?.dismissedAt === 1234,
    "dismissing in all should keep row and stamp dismissedAt",
  );

  Evolu.assert(
    buildAppUrl({ cat: "urgent", q: "invoice", win: "30d", page: 2, m: 42 }) ===
      "/?q=invoice&cat=urgent&win=30d&page=2&m=42",
    "buildAppUrl mismatch",
  );
  const parsedCls = parseClassification(
    JSON.stringify({ model: "typesafe/jev-1.16", answers: { category: { choice: "work", probabilities: { work: 0.9 } } } }),
  );
  Evolu.assert(parsedCls?.model === "typesafe/jev-1.16" && parsedCls.rows.length === 1, "parseClassification mismatch");

  // Delightful defaults: smart landing tab, inbox pulse, relative list dates, and contextual empty states.
  Evolu.assert(
    pickDefaultCategory([{ name: "all", count: 5 }, { name: "action", count: 2 }]) === "action",
    "should land on action when urgent is empty",
  );
  Evolu.assert(
    pickDefaultCategory([{ name: "all", count: 5 }]) === "all",
    "should fall back to all when no triage or personal items exist",
  );
  const pulseBusy = describeInboxPulse([{ name: "urgent", count: 2 }, { name: "action", count: 3 }]);
  Evolu.assert(pulseBusy.tone === "urgent" && pulseBusy.label === "2 urgent · 3 action", "busy pulse mismatch");
  const pulseClear = describeInboxPulse([{ name: "all", count: 10 }]);
  Evolu.assert(pulseClear.tone === "clear" && pulseClear.label === "All clear", "clear pulse mismatch");

  const refNow = new Date(2026, 11, 24, 15, 0).getTime();
  const sameDay = new Date(2026, 11, 24, 9, 5).getTime();
  const prevDay = new Date(2026, 11, 23, 18, 0).getTime();
  const earlierYear = new Date(2026, 5, 10, 12, 0).getTime();
  const oldYear = new Date(2024, 2, 4, 12, 0).getTime();
  Evolu.assert(formatListDate(sameDay, refNow) === "Today 09:05", "same-day date mismatch");
  Evolu.assert(formatListDate(prevDay, refNow) === "Yesterday", "yesterday date mismatch");
  Evolu.assert(formatListDate(earlierYear, refNow) === "Jun 10", "same-year date mismatch");
  Evolu.assert(formatListDate(oldYear, refNow) === "2024-03-04", "old-year date mismatch");

  const emptyUrgent = describeEmptyState({
    activeCategory: "urgent",
    query: "",
    window: "all",
    categories: [{ name: "all", count: 10 }, { name: "action", count: 2 }],
  });
  Evolu.assert(emptyUrgent.actionKind === "goto_action", "empty urgent should link to action when available");
  const emptyWindow = describeEmptyState({
    activeCategory: "all",
    query: "",
    window: "7d",
    categories: [{ name: "all", count: 0 }],
  });
  Evolu.assert(emptyWindow.actionKind === "all_time", "empty 7d window should offer Show All time");
});

Deno.test("createMailClientMachine coordinates chords, async loads, optimistic dismiss + rollback, and undo via XState", async () => {
  const makeSummary = (id: number, hasHtml = true): MessageSummary => ({
    id,
    filename: `new/${id}.eml`,
    fromName: `Sender ${id}`,
    fromAddress: `s${id}@example.test`,
    toText: "me@example.test",
    subject: `Subject ${id}`,
    dateMs: 1700000000000 + id * 1000,
    snippet: `Snippet ${id}`,
    hasHtml,
    attachmentCount: 0,
    sizeBytes: 512,
    category: "personal",
    directToYou: true,
    needsAction: true,
    urgency: "high",
    needsReview: false,
    dismissedAt: undefined,
  });
  const makeDetail = (id: number, hasHtml = true): MessageDetail => ({
    ...makeSummary(id, hasHtml),
    messageId: `<${id}@example.test>`,
    inReplyTo: undefined,
    referencesHdr: undefined,
    listId: "",
    listUnsubscribe: "",
    bodyText: `Body ${id}`,
    classificationJson: undefined,
    classifiedAt: 1700000000000,
    attachments: [],
  });

  let failNextDismiss = false;
  const dismissedCalls: Array<{ readonly id: number; readonly dismissed: boolean }> = [];
  const transport: MailClientTransport = {
    fetchMessages: ({ cat, page }) =>
      Promise.resolve({
        indexReady: true,
        categories: [
          { name: "all", count: 2 },
          { name: "urgent", count: 2 },
        ],
        list: {
          items: cat === "urgent" ? [makeSummary(1), makeSummary(2)] : [makeSummary(1)],
          total: cat === "urgent" ? 2 : 1,
          page,
          pageSize: 50,
          totalPages: 1,
        },
      }),
    fetchMessageDetail: ({ id }) => Promise.resolve(makeDetail(id)),
    dismissMessage: ({ id, dismissed }) => {
      dismissedCalls.push({ id, dismissed });
      if (failNextDismiss) {
        failNextDismiss = false;
        return Promise.reject(new Error("boom"));
      }
      return Promise.resolve({
        id,
        dismissedAt: dismissed ? 1700000099000 : undefined,
        categories: dismissed
          ? [{ name: "all", count: 2 }, { name: "urgent", count: 1 }, { name: "done", count: 1 }]
          : [{ name: "all", count: 2 }, { name: "urgent", count: 2 }],
      });
    },
  };

  const initial: MailInitialPayload = {
    userEmail: "me@example.test",
    indexReady: true,
    categories: [{ name: "all", count: 2 }, { name: "urgent", count: 2 }],
    list: {
      items: [makeSummary(1), makeSummary(2)],
      total: 2,
      page: 1,
      pageSize: 50,
      totalPages: 1,
    },
    activeCategory: "urgent",
    query: "",
    window: "all",
    selectedMessage: makeDetail(1),
  };

  const clock = new SimulatedClock();
  const machine = createMailClientMachine({
    initial,
    transport,
    isDesktop: () => true,
    nowMs: () => 1700000099000,
  });
  const actor = createActor(machine, { clock });
  const urls: Array<MailUrlSyncPayload> = [];
  const toasts: Array<MailToastPayload> = [];
  actor.on("urlSync", (e) => urls.push(e));
  actor.on("toast", (e) => toasts.push(e));
  actor.start();

  // 1. Chord region uses XState's native 800ms timer (no manual setTimeout).
  actor.send({ type: "START_G" });
  Evolu.assert(actor.getSnapshot().matches({ chord: "pendingG" }), "START_G should enter pendingG");
  clock.increment(800);
  Evolu.assert(actor.getSnapshot().matches({ chord: "idle" }), "pendingG should expire after 800ms");

  // 2. Overlay & viewMode regions transition cleanly and reset viewMode on selection change.
  actor.send({ type: "TOGGLE_HELP" });
  Evolu.assert(actor.getSnapshot().matches({ overlay: "help" }), "TOGGLE_HELP opens help");
  actor.send({ type: "ESCAPE" });
  Evolu.assert(actor.getSnapshot().matches({ overlay: "closed" }), "ESCAPE closes help");

  actor.send({ type: "TOGGLE_VIEW_MODE" });
  Evolu.assert(actor.getSnapshot().matches({ viewMode: "text" }), "TOGGLE_VIEW_MODE enters text");
  actor.send({ type: "SELECT_MESSAGE", id: 2 });
  Evolu.assert(actor.getSnapshot().matches({ viewMode: "html" }), "SELECT_MESSAGE resets viewMode to html");
  await waitFor(actor, (s) => s.matches({ detail: "idle" }));
  Evolu.assert(actor.getSnapshot().context.selectedDetail?.id === 2, "detail actor should load message 2");

  // 3. Optimistic dismiss fails -> automatic rollback + error toast.
  failNextDismiss = true;
  actor.send({ type: "TOGGLE_DONE_SELECTED" });
  Evolu.assert(actor.getSnapshot().context.list.items.length === 1, "optimistic dismiss removes item immediately");
  await waitFor(actor, (s) => s.matches({ triage: "idle" }));
  Evolu.assert(actor.getSnapshot().context.list.items.length === 2, "failed dismiss must roll back list items");
  Evolu.assert(actor.getSnapshot().context.selectedId === 2, "failed dismiss must restore selectedId");
  Evolu.assert(toasts.at(-1)?.level === "error", "failed dismiss should emit error toast");

  // 4. Optimistic dismiss succeeds -> advances selection, updates categories, emits undo toast, and UNDO_LAST restores.
  actor.send({ type: "TOGGLE_DONE_SELECTED" });
  await waitFor(actor, (s) => s.matches({ triage: "idle", detail: "idle" }));
  Evolu.assert(actor.getSnapshot().context.selectedId === 1, "dismissing msg 2 should advance to msg 1");
  Evolu.assert(toasts.at(-1)?.undo?.id === 2, "successful dismiss should emit undoable toast");

  actor.send({ type: "UNDO_LAST" });
  await waitFor(actor, (s) => s.matches({ triage: "idle", list: "idle", detail: "idle" }));
  Evolu.assert(
    dismissedCalls.at(-1)?.id === 2 && dismissedCalls.at(-1)?.dismissed === false,
    "UNDO_LAST should send dismissed=false for message 2",
  );
  Evolu.assert(actor.getSnapshot().context.selectedId === 2, "UNDO_LAST should reload and preserve msg 2");
  Evolu.assert(urls.length > 0, "urlSync should be emitted on navigation");

  actor.stop();
});
