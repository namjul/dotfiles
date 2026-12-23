import * as Evolu from "@evolu/common";
import * as Path from "node:path";
import { createMailReader, createMailStore } from "./store.ts";
import { createMailApp, loadOidcConfigFromEnv } from "./web.ts";

Deno.test("loadOidcConfigFromEnv validates env with Evolu and redacts secrets", () => {
  Evolu.assert(loadOidcConfigFromEnv({}) === undefined, "missing env returns undefined");
  const cfg = loadOidcConfigFromEnv({
    OIDC_ISSUER: "https://auth.homelab.xyz",
    OIDC_CLIENT_ID: "mail-client",
    OIDC_CLIENT_SECRET: "super-secret-value",
    OIDC_AUTH_SECRET: "0123456789abcdef0123456789abcdef",
    OIDC_REDIRECT_URI: "https://mail.homelab.xyz/callback",
    OIDC_AUTH_EXTERNAL_URL: "https://mail.homelab.xyz",
    MAIL_OIDC_ALLOWED_EMAILS: " Samuel@Example.com ",
  });
  Evolu.assert(cfg !== undefined, "valid env parses");
  Evolu.assert(cfg!.allowedEmails.has("samuel@example.com"), "allowed emails normalized");
  Evolu.assert(
    !JSON.stringify(cfg).includes("super-secret-value"),
    "redacted secret must not appear in JSON serialization",
  );
  Evolu.assert(
    Evolu.revealRedacted(cfg!.clientSecret) === "super-secret-value",
    "revealRedacted returns original secret",
  );
});

Deno.test("mail-web returns 503 when OIDC is unconfigured while /healthz and /tailwind.js stay 200", async () => {
  const tmp = Deno.makeTempDirSync();
  try {
    const reader = createMailReader({
      maildirPath: Path.join(tmp, "maildir"),
      dbPath: Path.join(tmp, "index.sqlite"),
    });
    const app = createMailApp({ reader, oidc: undefined });

    const health = await app.request("/healthz");
    Evolu.assert(health.status === 200, `expected 200 on /healthz, got ${health.status}`);
    const body = (await health.json()) as { readonly ok: boolean; readonly oidcConfigured: boolean };
    Evolu.assert(body.ok === true && body.oidcConfigured === false, "unexpected healthz payload");

    const tw = await app.request("/tailwind.js");
    Evolu.assert(tw.status === 200, `expected 200 on /tailwind.js, got ${tw.status}`);
    Evolu.assert(
      tw.headers.get("content-type")?.includes("text/javascript") === true,
      "tailwind.js should be text/javascript",
    );

    const root = await app.request("/");
    Evolu.assert(root.status === 503, `expected 503 when OIDC unconfigured, got ${root.status}`);
  } finally {
    Deno.removeSync(tmp, { recursive: true });
  }
});

Deno.test("mail-web renders list, search, category tabs, sandboxed HTML, and attachment download", async () => {
  const tmp = Deno.makeTempDirSync();
  try {
    await using run = Evolu.testCreateRun();
    const maildir = Path.join(tmp, "maildir");
    Deno.mkdirSync(Path.join(maildir, "new"), { recursive: true });
    const dbPath = Path.join(tmp, "index.sqlite");

    const attachmentContent = "PDF-TEST-PAYLOAD-123";
    Deno.writeTextFileSync(
      Path.join(maildir, "new", "msg1.eml"),
      [
        "From: Acme Corp <billing@acme.test>",
        "To: Samuel <samuel@example.com>",
        "Subject: Urgent Invoice <script>alert(1)</script>",
        "Date: Fri, 18 Dec 2026 12:00:00 +0000",
        "MIME-Version: 1.0",
        'Content-Type: multipart/mixed; boundary="B1"',
        "",
        "--B1",
        "Content-Type: text/html; charset=utf-8",
        "",
        "<html><body><p>Amount due: 99 EUR</p><script>evil()</script></body></html>",
        "--B1",
        'Content-Type: application/pdf; name="invoice.pdf"',
        'Content-Disposition: attachment; filename="invoice.pdf"',
        "Content-Transfer-Encoding: base64",
        "",
        btoa(attachmentContent),
        "--B1--",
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
          model: "tev1:0.8b",
          answers: {
            category: { choice: "personal", probabilities: { personal: 0.92, work: 0.08 } },
          },
        }),
      }),
    );

    const app = createMailApp({ reader: store, disableAuthForTesting: true });

    const listRes = await app.request("/");
    Evolu.assert(listRes.status === 200, "list should return 200");
    const listHtml = await listRes.text();
    Evolu.assert(
      listHtml.includes("Urgent Invoice &lt;script&gt;alert(1)&lt;/script&gt;"),
      "subject must be HTML-escaped",
    );
    Evolu.assert(listHtml.includes("Urgent") && listHtml.includes("Action"), "triage tabs should render");

    const searchRes = await app.request("/?q=99+EUR&cat=urgent");
    Evolu.assert(searchRes.status === 200, "search should return 200");
    Evolu.assert(
      (await searchRes.text()).includes("billing@acme.test"),
      "search should match body in urgent triage view",
    );

    const detailRes = await app.request("/m/1");
    Evolu.assert(detailRes.status === 200, "detail should return 200");
    const detailHtml = await detailRes.text();
    Evolu.assert(detailHtml.includes('sandbox=""'), "HTML iframe must have empty sandbox attribute");
    Evolu.assert(detailHtml.includes("/m/1/attachments/0"), "detail should link attachment");
    Evolu.assert(detailHtml.includes("Classification (tev1:0.8b)"), "detail should show classification breakdown");

    const htmlRes = await app.request("/m/1/html");
    Evolu.assert(htmlRes.status === 200, "html endpoint should return 200");
    Evolu.assert(
      htmlRes.headers.get("content-security-policy")?.includes("default-src 'none'"),
      "html endpoint must enforce strict CSP",
    );
    Evolu.assert((await htmlRes.text()).includes("Amount due: 99 EUR"), "html body should match");

    const attRes = await app.request("/m/1/attachments/0");
    Evolu.assert(attRes.status === 200, "attachment endpoint should return 200");
    Evolu.assert(attRes.headers.get("content-type") === "application/pdf", "attachment mime type mismatch");
    Evolu.assert(
      attRes.headers.get("content-disposition")?.includes('filename="invoice.pdf"'),
      "attachment filename header mismatch",
    );
    Evolu.assert((await attRes.text()) === attachmentContent, "attachment bytes mismatch");
  } finally {
    Deno.removeSync(tmp, { recursive: true });
  }
});
