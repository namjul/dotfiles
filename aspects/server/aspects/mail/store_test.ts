import * as Evolu from "@evolu/common";
import * as Path from "node:path";
import { createMailReader, createMailStore } from "./store.ts";

const writeMail = (maildir: string, name: string, raw: string): void => {
  Deno.writeTextFileSync(Path.join(maildir, "new", name), raw);
};

Deno.test("MailReader reports not-ready cleanly before index exists", () => {
  const tmp = Deno.makeTempDirSync();
  try {
    const reader = createMailReader({
      maildirPath: Path.join(tmp, "maildir"),
      dbPath: Path.join(tmp, "index.sqlite"),
    });

    const statusRes = reader.getIndexStatus();
    Evolu.assertOk(statusRes);
    Evolu.assert(statusRes.value.ready === false && statusRes.value.indexed === 0, "expected not ready");

    const catsRes = reader.listCategories();
    Evolu.assertOk(catsRes);
    Evolu.assert(catsRes.value === undefined, "expected undefined categories before index");

    const listRes = reader.listMessages({ page: 1, pageSize: 20 });
    Evolu.assertOk(listRes);
    Evolu.assert(listRes.value === undefined, "expected undefined list before index");
  } finally {
    Deno.removeSync(tmp, { recursive: true });
  }
});

Deno.test("MailStore indexes, searches, reads HTML/attachments, classifies, and survives atomic rebuild", async () => {
  const tmp = Deno.makeTempDirSync();
  try {
    await using run = Evolu.testCreateRun();
    const maildir = Path.join(tmp, "maildir");
    Deno.mkdirSync(Path.join(maildir, "new"), { recursive: true });
    Deno.mkdirSync(Path.join(maildir, "cur"), { recursive: true });
    const dbPath = Path.join(tmp, "index.sqlite");

    writeMail(
      maildir,
      "001.eml",
      [
        "From: Alice Example <alice@example.com>",
        "To: Samuel <samuel@example.com>",
        "Subject: Invoice foo-bar 2026",
        "Date: Fri, 18 Dec 2026 10:00:00 +0000",
        "Message-ID: <msg-1@example.com>",
        "Content-Type: text/plain; charset=utf-8",
        "",
        "Please find your April invoice attached.",
      ].join("\r\n"),
    );

    const pdfBytes = "hello pdf bytes";
    writeMail(
      maildir,
      "002.eml",
      [
        "From: Billing <billing@vendor.io>",
        "To: Samuel <samuel@example.com>",
        "Subject: Receipt with PDF",
        "Date: Fri, 18 Dec 2026 12:00:00 +0000",
        "Message-ID: <msg-2@vendor.io>",
        "MIME-Version: 1.0",
        'Content-Type: multipart/mixed; boundary="BOUND"',
        "",
        "--BOUND",
        "Content-Type: text/html; charset=utf-8",
        "",
        "<html><head><style>p{color:red}</style><script>secretScriptToken()</script></head><body><h1>Receipt</h1><p>Total: 42 EUR &amp; paid</p></body></html>",
        "--BOUND",
        'Content-Type: application/pdf; name="receipt.pdf"',
        'Content-Disposition: attachment; filename="receipt.pdf"',
        "Content-Transfer-Encoding: base64",
        "",
        btoa(pdfBytes),
        "--BOUND--",
      ].join("\r\n"),
    );

    const store = createMailStore({ maildirPath: maildir, dbPath });
    const reader = createMailReader({ maildirPath: maildir, dbPath });

    const firstRes = await run(store.indexNew({ quiet: true }));
    Evolu.assertOk(firstRes);
    Evolu.assert(
      firstRes.value.indexed === 2 && firstRes.value.total === 2 && firstRes.value.failed === 0,
      "first index stats mismatch",
    );

    // Incremental re-run is a no-op.
    const secondRes = await run(store.indexNew({ quiet: true }));
    Evolu.assertOk(secondRes);
    Evolu.assert(secondRes.value.indexed === 0 && secondRes.value.total === 2, "second index should skip existing");

    const allRes = reader.listMessages({ page: 1, pageSize: 20 });
    Evolu.assertOk(allRes);
    Evolu.assert(allRes.value !== undefined && allRes.value.total === 2, "expected 2 messages");
    const newest = allRes.value!.items[0]!;
    Evolu.assert(newest.subject === "Receipt with PDF", "expected newest message first");
    Evolu.assert(newest.attachmentCount === 1 && newest.hasHtml === true, "expected attachment and html flags");

    // FTS5 safely handles punctuation, email addresses, and stripped HTML (excluding <script>).
    const searchPunct = reader.listMessages({ query: 'foo-bar "alice@example.com"', page: 1, pageSize: 20 });
    Evolu.assertOk(searchPunct);
    Evolu.assert(searchPunct.value?.total === 1, "FTS should match hyphenated token and sender email");

    const searchHtml = reader.listMessages({ query: "42 EUR", page: 1, pageSize: 20 });
    Evolu.assertOk(searchHtml);
    Evolu.assert(searchHtml.value?.total === 1, "FTS should match stripped HTML text");

    const searchScript = reader.listMessages({ query: "secretScriptToken", page: 1, pageSize: 20 });
    Evolu.assertOk(searchScript);
    Evolu.assert(searchScript.value?.total === 0, "script contents should be stripped before indexing");

    // On-demand HTML and attachment reading.
    const htmlRes = await reader.getHtmlBody(newest.id);
    Evolu.assertOk(htmlRes);
    Evolu.assert(htmlRes.value?.includes("Total: 42 EUR") === true, "expected raw HTML body");

    const attRes = await reader.getAttachment(newest.id, 0);
    Evolu.assertOk(attRes);
    Evolu.assert(attRes.value !== undefined, "expected attachment 0");
    Evolu.assert(attRes.value!.filename === "receipt.pdf", "expected receipt.pdf");
    Evolu.assert(attRes.value!.mimeType === "application/pdf", "expected application/pdf");
    Evolu.assert(new TextDecoder().decode(attRes.value!.bytes) === pdfBytes, "attachment bytes mismatch");

    const missingAtt = await reader.getAttachment(newest.id, 99);
    Evolu.assertOk(missingAtt);
    Evolu.assert(missingAtt.value === undefined, "out-of-range attachment should be undefined");

    // Classification writes update category/triage counts and filtering without raw SQL.
    const clsRes = store.setClassification(newest.id, {
      category: "personal",
      directToYou: true,
      needsAction: true,
      urgency: "high",
      needsReview: false,
      classificationJson: '{"category":{"choice":"personal"}}',
      classifiedAt: 1700000000000,
    });
    Evolu.assertOk(clsRes);
    Evolu.assert(clsRes.value === true, "classification should update existing message");

    const catsRes = reader.listCategories();
    Evolu.assertOk(catsRes);
    const catMap = new Map(catsRes.value!.map((c) => [c.name, c.count]));
    Evolu.assert(catMap.get("all") === 2, "all count should be 2");
    Evolu.assert(catMap.get("urgent") === 1, "urgent count should be 1");
    Evolu.assert(catMap.get("action") === 1, "action count should be 1");
    Evolu.assert(catMap.get("personal") === 1, "personal count should be 1");
    Evolu.assert(catMap.get("unclassified") === 1, "unclassified count should be 1");

    const urgentRes = reader.listMessages({ category: "urgent", page: 1, pageSize: 20 });
    Evolu.assertOk(urgentRes);
    Evolu.assert(urgentRes.value?.total === 1 && urgentRes.value.items[0]?.id === newest.id, "urgent filter mismatch");
    Evolu.assert(urgentRes.value.items[0]?.urgency === "high", "urgency field mismatch");
    Evolu.assert(urgentRes.value.items[0]?.needsAction === true, "needsAction field mismatch");

    const candidatesRes = store.listCandidatesForClassification({ limit: 10 });
    Evolu.assertOk(candidatesRes);
    Evolu.assert(candidatesRes.value.length === 1, "only 1 unclassified candidate should remain");

    const dec18NoonMs = Date.parse("2026-12-18T12:00:00Z");
    const recentCandidatesRes = store.listCandidatesForClassification({
      limit: 10,
      sinceMs: Date.parse("2026-12-18T00:00:00Z"),
    });
    Evolu.assertOk(recentCandidatesRes);
    Evolu.assert(recentCandidatesRes.value.length === 1, "Dec 18 unclassified message should be within sinceMs");

    const afterWindowCandidatesRes = store.listCandidatesForClassification({
      limit: 10,
      sinceMs: dec18NoonMs,
    });
    Evolu.assertOk(afterWindowCandidatesRes);
    Evolu.assert(afterWindowCandidatesRes.value.length === 0, "older unclassified message must be excluded by sinceMs");

    const reclassifyWindowRes = store.listCandidatesForClassification({
      limit: 10,
      reclassify: true,
      sinceMs: dec18NoonMs,
    });
    Evolu.assertOk(reclassifyWindowRes);
    Evolu.assert(
      reclassifyWindowRes.value.length === 1 && reclassifyWindowRes.value[0] === newest.id,
      "reclassify with sinceMs should return only messages inside the window",
    );

    const forClsRes = await store.getMessageForClassification(newest.id);
    Evolu.assertOk(forClsRes);
    Evolu.assert(forClsRes.value?.subject === "Receipt with PDF", "classification payload mismatch");

    const detailRes = reader.getMessage(newest.id);
    Evolu.assertOk(detailRes);
    Evolu.assert(detailRes.value?.classificationJson === '{"category":{"choice":"personal"}}', "classificationJson mismatch");

    // Recency window filters both counts and message lists.
    const dec20Ms = Date.parse("2026-12-20T00:00:00Z");
    const jan2027Ms = Date.parse("2027-01-25T00:00:00Z");
    const recent7 = reader.listMessages({ sinceDays: 7, nowMs: dec20Ms, page: 1, pageSize: 20 });
    Evolu.assertOk(recent7);
    Evolu.assert(recent7.value?.total === 2, "both Dec 18 messages should fall within 7d of Dec 20");
    const stale30 = reader.listMessages({ sinceDays: 30, nowMs: jan2027Ms, page: 1, pageSize: 20 });
    Evolu.assertOk(stale30);
    Evolu.assert(stale30.value?.total === 0, "Dec 18 messages should fall outside 30d of Jan 25");
    const staleCats = reader.listCategories({ sinceDays: 30, nowMs: jan2027Ms });
    Evolu.assertOk(staleCats);
    Evolu.assert(
      staleCats.value?.find((c) => c.name === "all")?.count === 0,
      "category counts should respect sinceDays",
    );

    // Local Done/dismiss removes message from Urgent/Action, surfaces in Done, and remains in All/Personal.
    const dismissRes = store.setDismissed(newest.id, true, 1700000005000);
    Evolu.assertOk(dismissRes);
    Evolu.assert(dismissRes.value.found && dismissRes.value.dismissedAt === 1700000005000, "dismiss should return timestamp");

    const catsAfterDismiss = reader.listCategories();
    Evolu.assertOk(catsAfterDismiss);
    const dimMap = new Map(catsAfterDismiss.value!.map((c) => [c.name, c.count]));
    Evolu.assert(!dimMap.has("urgent") && !dimMap.has("action"), "dismissed item must leave Urgent and Action");
    Evolu.assert(dimMap.get("done") === 1, "dismissed item must appear in Done");
    Evolu.assert(dimMap.get("personal") === 1 && dimMap.get("all") === 2, "dismissed item stays in archive categories");

    const doneList = reader.listMessages({ category: "done", page: 1, pageSize: 20 });
    Evolu.assertOk(doneList);
    Evolu.assert(doneList.value?.total === 1 && doneList.value.items[0]?.dismissedAt === 1700000005000, "done list mismatch");

    // Atomic rebuild preserves both dismissed_at and classification fields across the swap.
    const rebuiltRes = await run(store.rebuildIndex({ quiet: true }));
    Evolu.assertOk(rebuiltRes);
    Evolu.assert(rebuiltRes.value.indexed === 2 && rebuiltRes.value.total === 2, "rebuild count mismatch");

    const afterRebuild = reader.getIndexStatus();
    Evolu.assertOk(afterRebuild);
    Evolu.assert(afterRebuild.value.ready === true && afterRebuild.value.indexed === 2, "reader should survive rebuild");

    const rebuiltDone = reader.listMessages({ category: "done", page: 1, pageSize: 20 });
    Evolu.assertOk(rebuiltDone);
    Evolu.assert(
      rebuiltDone.value?.total === 1 &&
        rebuiltDone.value.items[0]?.category === "personal" &&
        rebuiltDone.value.items[0]?.dismissedAt === 1700000005000,
      "rebuild must preserve dismissed_at and classifications",
    );

    // Undo dismiss restores message back into Urgent/Action.
    const rebuiltId = rebuiltDone.value.items[0]!.id;
    const undoRes = store.setDismissed(rebuiltId, false);
    Evolu.assertOk(undoRes);
    Evolu.assert(undoRes.value.found && undoRes.value.dismissedAt === undefined, "undo should clear dismissedAt");

    const urgentRestored = reader.listMessages({ category: "urgent", page: 1, pageSize: 20 });
    Evolu.assertOk(urgentRestored);
    Evolu.assert(urgentRestored.value?.total === 1, "undone message must return to Urgent");
  } finally {
    Deno.removeSync(tmp, { recursive: true });
  }
});
