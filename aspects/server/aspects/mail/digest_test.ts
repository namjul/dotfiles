import * as Evolu from "@evolu/common";
import * as Path from "node:path";
import { buildMailDigest, formatMailDigestTelegramHtml } from "./digest.ts";
import { createMailReader, createMailStore } from "./store.ts";

const writeMail = (maildir: string, name: string, opts: {
  readonly from: string;
  readonly subject: string;
  readonly dateIso: string;
}): void => {
  const raw = [
    `From: ${opts.from}`,
    "To: Samuel <samuel@example.com>",
    `Subject: ${opts.subject}`,
    `Date: ${new Date(opts.dateIso).toUTCString()}`,
    `Message-ID: <${name}@example.com>`,
    "Content-Type: text/plain; charset=utf-8",
    "",
    `Body for ${opts.subject}`,
  ].join("\r\n");
  Deno.writeTextFileSync(Path.join(maildir, "new", name), raw);
};

Deno.test("buildMailDigest deduplicates urgent > action > review, excludes dismissed, and formats Telegram HTML", async () => {
  const tmp = Deno.makeTempDirSync();
  try {
    await using run = Evolu.testCreateRun();
    const maildir = Path.join(tmp, "maildir");
    Deno.mkdirSync(Path.join(maildir, "new"), { recursive: true });
    Deno.mkdirSync(Path.join(maildir, "cur"), { recursive: true });
    const dbPath = Path.join(tmp, "index.sqlite");
    const nowMs = Date.parse("2026-12-26T07:35:00Z");

    writeMail(maildir, "01-urgent-action.eml", {
      from: "Bank <alerts@bank.at>",
      subject: "Card <confirm> & verify",
      dateIso: "2026-12-26T04:35:00Z", // 3h ago
    });
    writeMail(maildir, "02-action.eml", {
      from: "Dr. Huber <office@huber.at>",
      subject: "Confirm appointment",
      dateIso: "2026-12-24T07:35:00Z", // 2d ago
    });
    writeMail(maildir, "03-review.eml", {
      from: "Broker <info@broker.example>",
      subject: "Updated terms",
      dateIso: "2026-12-26T01:35:00Z", // 6h ago
    });
    writeMail(maildir, "04-dismissed.eml", {
      from: "Already Done <done@example.com>",
      subject: "Should not appear",
      dateIso: "2026-12-26T05:35:00Z",
    });
    writeMail(maildir, "05-unclassified.eml", {
      from: "New Sender <new@example.com>",
      subject: "Pending classification",
      dateIso: "2026-12-26T06:35:00Z",
    });

    const store = createMailStore({ maildirPath: maildir, dbPath });
    const idxRes = await run(store.indexNew({ quiet: true }));
    Evolu.assertOk(idxRes);

    const listRes = store.listMessages({ page: 1, pageSize: 20 });
    Evolu.assertOk(listRes);
    const byFile = new Map(listRes.value!.items.map((m) => [Path.basename(m.filename), m.id]));

    // Message 1 is both urgent=high and needs_action=true; must appear only under Urgent.
    Evolu.assertOk(
      store.setClassification(byFile.get("01-urgent-action.eml")!, {
        category: "personal",
        directToYou: true,
        urgency: "high",
        needsAction: true,
        classifiedAt: nowMs,
      }),
    );
    Evolu.assertOk(
      store.setClassification(byFile.get("02-action.eml")!, {
        category: "personal",
        directToYou: true,
        needsAction: true,
        classifiedAt: nowMs,
      }),
    );
    Evolu.assertOk(
      store.setClassification(byFile.get("03-review.eml")!, {
        category: "personal",
        needsReview: true,
        classifiedAt: nowMs,
      }),
    );
    const dismissedId = byFile.get("04-dismissed.eml")!;
    Evolu.assertOk(
      store.setClassification(dismissedId, {
        category: "work",
        urgency: "high",
        needsAction: true,
        classifiedAt: nowMs,
      }),
    );
    Evolu.assertOk(store.setDismissed(dismissedId, true, nowMs));

    const reader = createMailReader({ maildirPath: maildir, dbPath });
    const digestRes = buildMailDigest(reader, { nowMs, limitPerSection: 8 });
    Evolu.assertOk(digestRes);
    Evolu.assert(digestRes.value !== undefined, "expected digest snapshot");

    const snap = digestRes.value!;
    Evolu.assert(snap.sections.length === 3, `expected 3 sections, got ${snap.sections.length}`);
    Evolu.assert(snap.sections[0]?.key === "urgent" && snap.sections[0].items.length === 1, "urgent mismatch");
    Evolu.assert(
      snap.sections[1]?.key === "action" && snap.sections[1].total === 1 && snap.sections[1].items.length === 1,
      "action should exclude message already listed in urgent",
    );
    Evolu.assert(snap.sections[2]?.key === "review" && snap.sections[2].items.length === 1, "review mismatch");
    Evolu.assert(snap.received24h === 4, `expected 4 messages in last 24h, got ${snap.received24h}`);
    Evolu.assert(snap.unclassified24h === 1, `expected 1 unclassified in last 24h, got ${snap.unclassified24h}`);

    const html = formatMailDigestTelegramHtml(snap, { appUrl: "https://mail.homelab.xyz/", nowMs });
    Evolu.assert(html.includes("<b>Urgent</b> (1)"), "missing Urgent header");
    Evolu.assert(html.includes("Card &lt;confirm&gt; &amp; verify"), "subject HTML escaping mismatch");
    Evolu.assert(html.includes("Bank · 3h"), "sender/age formatting mismatch");
    Evolu.assert(html.includes("Dr. Huber · 2d"), "2d age formatting mismatch");
    Evolu.assert(!html.includes("Should not appear"), "dismissed message leaked into digest");
    Evolu.assert(html.includes("1 unclassified in last 24h"), "unclassified notice missing");
    Evolu.assert(html.includes("https://mail.homelab.xyz/m/"), "missing deep link");

    // Empty digest returns empty string so notify --skip-empty skips delivery.
    const emptyHtml = formatMailDigestTelegramHtml({
      sections: [],
      received24h: 3,
      unclassified24h: 0,
      categoryCounts24h: [{ name: "spam", count: 3 }],
    });
    Evolu.assert(emptyHtml === "", "empty digest with no triage or unclassified items must format to empty string");
  } finally {
    Deno.removeSync(tmp, { recursive: true });
  }
});
