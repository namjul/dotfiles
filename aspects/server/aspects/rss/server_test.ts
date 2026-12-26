import * as Evolu from "@evolu/common";
import * as Path from "node:path";
import { createActor, SimulatedClock, waitFor } from "xstate";
import {
  buildUrlFromFilter,
  createRssMachine,
  deriveView,
  parseFilterFromSearch,
  resolveRssVimKey,
  type RssApiClient,
  type RssToast,
} from "./client.tsx";
import {
  computePostsPerWeek,
  countWords,
  createRssApp,
  createRssStore,
  type DigestSnapshot,
  discoverAlternateFeedUrl,
  fetchFeed,
  parseDigestWindow,
  parseFeedCatalogJson,
  parseFeedXml,
  type ReadApiResponse,
  type RefreshApiResponse,
  type SnapshotPayload,
} from "./server.ts";

Deno.test("declarative feeds.json validates with Evolu schema", () => {
  const path = decodeURIComponent(new URL("./feeds.json", import.meta.url).pathname);
  const res = parseFeedCatalogJson(Deno.readTextFileSync(path));
  Evolu.assertOk(res);
  Evolu.assert(res.value.length >= 50, `expected >= 50 feeds, got ${res.value.length}`);
  Evolu.assert(res.value.every((f) => f.url === f.url.trim() && f.topics.length > 0), "invalid catalog row");
});

Deno.test("feed parser handles RSS 2.0, Atom (<published> only + media:description), HTML autodiscovery, and 304", async () => {
  const rss = `<?xml version="1.0"?>
  <rss version="2.0" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:content="http://purl.org/rss/1.0/modules/content/">
    <channel><title>Craft &amp; Code</title>
      <item>
        <guid>p1</guid><title>Hello &amp; World</title><link>https://a.test/p1</link>
        <dc:creator>Armin</dc:creator><pubDate>Sat, 26 Dec 2026 10:00:00 GMT</pubDate>
        <description><![CDATA[<p>Intro <script>evil()</script> here.</p>]]></description>
        <content:encoded><![CDATA[<p>One <b>two</b>!</p>]]></content:encoded>
      </item>
    </channel>
  </rss>`;

  const r = parseFeedXml(rss, "https://a.test/feed.xml");
  Evolu.assertOk(r);
  Evolu.assert(r.value.title === "Craft & Code", "title decode mismatch");
  Evolu.assert(!r.value.items[0]!.snippet.includes("evil()"), "script must be stripped");
  Evolu.assert(r.value.items[0]!.wordCount === 2, `word count mismatch: ${r.value.items[0]!.wordCount}`);
  Evolu.assert(countWords("<p>Hello <b>world</b>!</p>") === 2, "inline tag punctuation word count");

  const atom = `<?xml version="1.0"?>
  <feed xmlns="http://www.w3.org/2005/Atom" xmlns:media="http://search.yahoo.com/mrss/">
    <title>Veritasium</title>
    <entry>
      <id>yt:1</id><title>Gravity</title>
      <link rel="self" href="https://yt.test/self"/><link rel="alternate" href="https://yt.test/v1"/>
      <published>2026-12-26T09:00:00Z</published><updated>2026-12-26T12:00:00Z</updated>
      <media:group><media:description>Spacetime curvature.</media:description></media:group>
    </entry>
    <entry>
      <id>yt:2</id><title>No Published</title><link href="https://yt.test/v2"/>
      <updated>2026-12-26T11:00:00Z</updated>
    </entry>
  </feed>`;

  const a = parseFeedXml(atom, "https://yt.test/feed");
  Evolu.assertOk(a);
  Evolu.assert(a.value.items[0]!.link === "https://yt.test/v1", "should pick rel=alternate");
  Evolu.assert(a.value.items[0]!.snippet.includes("Spacetime"), "should use media:description");
  Evolu.assert(a.value.items[1]!.publishedAt === undefined, "Atom must ignore <updated>");

  const html = `<!doctype html><html><head><link rel="alternate" type="application/rss+xml" href="/rss.xml"></head></html>`;
  Evolu.assert(discoverAlternateFeedUrl(html, "https://vaughntan.org/") === "https://vaughntan.org/rss.xml", "autodiscovery");

  const mockFetch = (url: string, init?: RequestInit): Promise<Response> => {
    if (new Headers(init?.headers).get("if-none-match") === '"v1"') {
      return Promise.resolve(new Response(null, { status: 304, headers: { etag: '"v1"' } }));
    }
    if (url === "https://vaughntan.org/") {
      return Promise.resolve(new Response(html, { status: 200, headers: { "content-type": "text/html" } }));
    }
    return Promise.resolve(new Response(rss, { status: 200, headers: { etag: '"v1"' } }));
  };

  const disc = await fetchFeed({ url: "https://vaughntan.org/", fetchImpl: mockFetch });
  Evolu.assertOk(disc);
  Evolu.assert(disc.value.feed?.items.length === 1, "discovered feed should parse");

  const notMod = await fetchFeed({ url: "https://vaughntan.org/rss.xml", etag: '"v1"', fetchImpl: mockFetch });
  Evolu.assertOk(notMod);
  Evolu.assert(notMod.value.notModified === true, "304 should set notModified");

  Evolu.assert(!(await fetchFeed({ url: "javascript:alert(1)", fetchImpl: mockFetch })).ok, "reject bad scheme");
  Evolu.assert(computePostsPerWeek([0, 86_400_000, 2 * 86_400_000]) === 7, "velocity 1/day -> 7/w");
  Evolu.assert(parseDigestWindow("7d").ms === 7 * 86_400_000, "parseDigestWindow 7d");
});

Deno.test("HTTP routes, SQLite WAL + EXPLAIN QUERY PLAN, read persistence, SSRF guard, live Deno.bundle, and /api/digest", async () => {
  const tmp = Deno.makeTempDirSync();
  const store = createRssStore(Path.join(tmp, "feeds.sqlite"));
  const nowMs = Date.parse("2026-12-26T12:00:00Z");

  try {
    Evolu.assertOk(
      store.syncCatalog([
        { url: "https://craft.test/feed.xml", author: "Armin", platform: "blog", topics: ["craft"] },
        { url: "https://firehose.test/rss", author: "Lobsters", platform: "lobsters", topics: ["craft", "technosphere"] },
      ]),
    );

    const craftXml = `<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/"><channel><title>Craft</title>
      <item><guid>c1</guid><title>Post &lt;script&gt;x&lt;/script&gt;</title><link>https://craft.test/1</link>
      <pubDate>Sat, 26 Dec 2026 10:00:00 GMT</pubDate><description>Craft summary.</description>
      <content:encoded>One two three four.</content:encoded></item></channel></rss>`;
    const firehoseXml = `<rss version="2.0"><channel><title>Lobsters</title>
      <item><guid>l1</guid><title>Link 1</title><link>https://lob.test/1</link><pubDate>Sat, 26 Dec 2026 11:00:00 GMT</pubDate></item>
      <item><guid>l2</guid><title>Link 2</title><link>https://lob.test/2</link><pubDate>Sat, 26 Dec 2026 10:00:00 GMT</pubDate></item>
    </channel></rss>`;

    const mockFetch = (url: string): Promise<Response> =>
      url === "https://craft.test/feed.xml"
        ? Promise.resolve(new Response(craftXml, { status: 200 }))
        : Promise.resolve(new Response(firehoseXml, { status: 200 }));

    const { app } = createRssApp({ store, appUrl: "https://rss.homelab.xyz/", fetchImpl: mockFetch, nowMs: () => nowMs });

    Evolu.assert((await app.request("/healthz")).status === 200, "healthz 200");
    Evolu.assert((await app.request("/tailwind.js")).status === 200, "tailwind.js 200");

    const clientRes = await app.request("/client.js");
    Evolu.assert(clientRes.status === 200 && (await clientRes.text()).length > 1000, "live Deno.bundle /client.js");

    // Empty digest returns 204 when requested.
    Evolu.assert((await app.request("/api/digest?empty=204")).status === 204, "empty=204 before refresh");

    // Refresh all feeds.
    const refRes = await app.request("/api/refresh", { method: "POST" });
    Evolu.assert(refRes.status === 200, "refresh 200");
    const refJson = await refRes.json() as RefreshApiResponse;
    Evolu.assert(refJson.summary.newItems === 3 && refJson.items.length === 3, "expected 3 items after refresh");

    // Root HTML escapes '<' in #initial-state JSON.
    const rootHtml = await (await app.request("/")).text();
    Evolu.assert(!rootHtml.includes("<script>x</script>"), "must escape '<' in initial-state");
    const snap = JSON.parse(rootHtml.match(/id="initial-state">([\s\S]*?)<\/script>/)![1]!) as SnapshotPayload;
    Evolu.assert(snap.feeds.length === 2 && snap.items.length === 3, "initial-state payload mismatch");

    // /api/digest respects topic/platform/author/maxVelocity/unread/format.
    const tgSlow = await app.request("/api/digest?since=24h&maxVelocity=7&topic=craft&author=Armin&platform=blog");
    Evolu.assert(tgSlow.status === 200 && tgSlow.headers.get("x-digest-count") === "1", "filtered digest count");
    const tgBody = await tgSlow.text();
    Evolu.assert(tgBody.includes("<b>craft</b> (1)") && tgBody.includes("https://craft.test/1"), "telegram HTML body");

    const jsonDigest = await (await app.request("/api/digest?since=24h&format=json&limit=2")).json() as DigestSnapshot;
    Evolu.assert(jsonDigest.totalMatched === 3 && jsonDigest.shownCount === 2, "json digest limit + totalMatched");

    // Mark read persists across re-refresh.
    const craftItem = snap.items.find((i) => i.itemKey === "c1")!;
    const readJson = await (await app.request(`/api/items/${craftItem.id}/read`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ read: true }),
    })).json() as ReadApiResponse;
    Evolu.assert(readJson.readAt === nowMs, "readAt persisted");

    await app.request("/api/refresh", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ urls: ["https://craft.test/feed.xml"], force: true }),
    });
    const afterReSync = await app.request("/api/digest?since=24h&author=Armin&unread=1&empty=204");
    Evolu.assert(afterReSync.status === 204, "read_at must survive re-refresh");

    // Reject undeclared feed URLs (SSRF guard).
    const ssrf = await app.request("/api/refresh", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ urls: ["http://169.254.169.254/latest"] }),
    });
    Evolu.assert(ssrf.status === 404, "undeclared URL must return 404");

    // Verify SQLite indexes via EXPLAIN QUERY PLAN.
    const planFeed = store.explainPlan("SELECT id FROM items WHERE feed_url = ? ORDER BY published_at DESC, id DESC LIMIT 20", ["https://craft.test/feed.xml"]);
    Evolu.assertOk(planFeed);
    Evolu.assert(planFeed.value.some((l) => l.includes("idx_items_feed_published")), `feed plan: ${planFeed.value.join(" | ")}`);

    const planUnread = store.explainPlan("SELECT id FROM items WHERE read_at IS NULL ORDER BY published_at DESC, id DESC LIMIT 20");
    Evolu.assertOk(planUnread);
    Evolu.assert(planUnread.value.some((l) => l.includes("idx_items_unread_published")), `unread plan: ${planUnread.value.join(" | ")}`);
  } finally {
    store.close();
    Deno.removeSync(tmp, { recursive: true });
  }
});

Deno.test("client.tsx pure deriveView, Vim chords, URL sync, and XState v6 machine with SimulatedClock", async () => {
  const nowMs = Date.parse("2026-12-26T12:00:00Z");
  const initial: SnapshotPayload = {
    feeds: [
      {
        url: "https://a.test/rss",
        title: "Alpha",
        author: "Alice",
        platform: "blog",
        topics: ["craft"],
        active: true,
        etag: undefined,
        lastModified: undefined,
        lastFetchedAt: nowMs,
        lastOkAt: nowMs,
        lastError: undefined,
        latestPublishedAt: nowMs - 3_600_000,
        postsPerWeek: 1,
        itemCount: 1,
      },
      {
        url: "https://f.test/rss",
        title: "Firehose",
        author: "Firehose",
        platform: "lobsters",
        topics: ["craft"],
        active: true,
        etag: undefined,
        lastModified: undefined,
        lastFetchedAt: nowMs,
        lastOkAt: nowMs,
        lastError: undefined,
        latestPublishedAt: nowMs - 20 * 86_400_000,
        postsPerWeek: 50,
        itemCount: 1,
      },
    ],
    items: [
      {
        id: 1,
        feedUrl: "https://a.test/rss",
        feedTitle: "Alpha",
        feedAuthor: "Alice",
        platform: "blog",
        topics: ["craft"],
        itemKey: "k1",
        title: "Fresh Craft Essay",
        link: "https://a.test/1",
        author: "Alice",
        publishedAt: nowMs - 3_600_000,
        firstSeenAt: nowMs,
        snippet: "Deep modules.",
        wordCount: 1200,
        readAt: undefined,
      },
      {
        id: 2,
        feedUrl: "https://f.test/rss",
        feedTitle: "Firehose",
        feedAuthor: "Firehose",
        platform: "lobsters",
        topics: ["craft"],
        itemKey: "k2",
        title: "Old Firehose Link",
        link: "https://f.test/2",
        author: undefined,
        publishedAt: nowMs - 20 * 86_400_000,
        firstSeenAt: nowMs,
        snippet: "Old link.",
        wordCount: undefined,
        readAt: undefined,
      },
    ],
  };

  // Age & velocity filtering in deriveView.
  const fAge = parseFilterFromSearch("?tab=author&mode=age&age=1d");
  const vAge = deriveView(initial.feeds, initial.items, fAge, nowMs);
  Evolu.assert(vAge.items.length === 1 && vAge.categories.length === 1, "age=1d should hide 20d feed");
  Evolu.assert(buildUrlFromFilter(fAge) === "/?age=1d", "URL serialization mismatch");

  const fVel = parseFilterFromSearch("?mode=velocity&vel=2");
  const vVel = deriveView(initial.feeds, initial.items, fVel, nowMs);
  Evolu.assert(vVel.items.length === 1 && vVel.items[0]!.id === 1, "velocity=2/w should hide 50/w feed");

  // Vim resolver + AltGr & editable guards.
  const baseKey = { ctrlKey: false, metaKey: false, altKey: false, isEditable: false, hasOpenDialog: false, pendingG: false };
  Evolu.assert(resolveRssVimKey({ ...baseKey, key: "d", ctrlKey: true }).command?.type === "half_page_down", "Ctrl-d");
  Evolu.assert(resolveRssVimKey({ ...baseKey, key: "t", pendingG: true }).command?.type === "goto_tab", "gt");
  Evolu.assert(resolveRssVimKey({ ...baseKey, key: "j", isEditable: true }).command === undefined, "ignore editable");

  // XState v6 machine transitions.
  const toasts: Array<RssToast> = [];
  const api: RssApiClient = {
    refresh: () =>
      Promise.resolve({
        summary: { attempted: 2, succeeded: 2, notModified: 1, failed: 0, newItems: 1, errors: [] },
        ...initial,
      }),
    setItemRead: (id, read) => Promise.resolve({ id, readAt: read ? nowMs : undefined }),
  };

  const clock = new SimulatedClock();
  const actor = createActor(createRssMachine({ initial, initialFilter: parseFilterFromSearch(""), api, nowMs: () => nowMs }), { clock });
  actor.on("toast", (t) => toasts.push(t));
  actor.start();

  actor.send({ type: "START_G" });
  Evolu.assert(actor.getSnapshot().matches({ chord: "awaitingG" }), "enter awaitingG");
  clock.increment(1000);
  Evolu.assert(actor.getSnapshot().matches({ chord: "idle" }), "chord expires at 1000ms");

  actor.send({ type: "SET_ITEM_READ", id: 1, title: "Fresh Craft Essay", read: true, showUndoToast: true });
  Evolu.assert(actor.getSnapshot().context.items[0]!.readAt === nowMs, "optimistic read");
  actor.send({ type: "UNDO_LAST_READ" });
  Evolu.assert(actor.getSnapshot().context.items[0]!.readAt === undefined, "undo restores unread");

  actor.send({ type: "REFRESH", key: "all" });
  await waitFor(actor, (s) => s.matches({ refresh: "idle" }));
  Evolu.assert(toasts.some((t) => t.title === "1 new item"), "refresh toast emitted");

  actor.stop();
});
