import * as Evolu from "@evolu/common";
import * as Path from "node:path";
import {
  applyTriagePolicy,
  buildHttpRequestBody,
  buildStateText,
  type ChoiceAnswer,
  classifyBatch,
  loadClassificationSpec,
  loadEvalFixtures,
  runEval,
  type SystemOneClient,
  type SystemOneRequest,
} from "./classify.ts";
import { createMailStore } from "./store.ts";

const makeChoice = (choice: string, probabilities: Readonly<Record<string, number>>): ChoiceAnswer => ({
  type: "choice",
  choice,
  probabilities,
});

Deno.test("applyTriagePolicy enforces 0.70/0.15 review gate, action scope, and urgency suppression", () => {
  // Low confidence category -> review, no action or urgency applied.
  const lowConf = applyTriagePolicy({
    direct_to_you: makeChoice("yes", { yes: 0.9, no: 0.1 }),
    category: makeChoice("personal", { personal: 0.65, work: 0.35 }),
    needs_action: makeChoice("yes", { yes: 0.95, no: 0.05 }),
    urgency: makeChoice("high", { high: 0.92, low: 0.05, none: 0.03 }),
  });
  Evolu.assert(lowConf.needsReview === true, "prob < 0.70 must route to review");
  Evolu.assert(lowConf.category === undefined, "review item must omit category");
  Evolu.assert(lowConf.needsAction === false && lowConf.urgency === undefined, "review suppresses action/urgency");

  // Narrow top-two gap (< 0.15) -> review even when top >= 0.70? Check 0.56 vs 0.44 or 0.72 vs 0.60.
  const narrowGap = applyTriagePolicy({
    direct_to_you: makeChoice("no", { no: 0.9, yes: 0.1 }),
    category: makeChoice("newsletters", { newsletters: 0.71, potential_spam: 0.60 }),
    needs_action: makeChoice("no", { no: 0.99, yes: 0.01 }),
    urgency: makeChoice("none", { none: 0.99, low: 0.01, high: 0 }),
  });
  Evolu.assert(narrowGap.needsReview === true, "top-two gap < 0.15 must route to review");

  // Confident personal + urgent + action.
  const urgentPersonal = applyTriagePolicy({
    direct_to_you: makeChoice("yes", { yes: 0.95, no: 0.05 }),
    category: makeChoice("personal", { personal: 0.92, work: 0.06, spam: 0.02 }),
    needs_action: makeChoice("yes", { yes: 0.88, no: 0.12 }),
    urgency: makeChoice("high", { high: 0.84, low: 0.12, none: 0.04 }),
  });
  Evolu.assert(urgentPersonal.needsReview === false, "confident personal should not review");
  Evolu.assert(urgentPersonal.category === "personal", "expected personal");
  Evolu.assert(urgentPersonal.needsAction === true, "expected action=true");
  Evolu.assert(urgentPersonal.urgency === "high", "expected urgency=high");

  // GitHub suppresses both action and urgency regardless of model scores.
  const githubMsg = applyTriagePolicy({
    direct_to_you: makeChoice("no", { no: 0.9, yes: 0.1 }),
    category: makeChoice("github", { github: 0.96, work: 0.04 }),
    needs_action: makeChoice("yes", { yes: 0.9, no: 0.1 }),
    urgency: makeChoice("high", { high: 0.9, low: 0.05, none: 0.05 }),
  });
  Evolu.assert(githubMsg.category === "github" && githubMsg.needsReview === false, "expected github");
  Evolu.assert(githubMsg.needsAction === false && githubMsg.urgency === undefined, "github suppresses action/urgency");

  // Direct-to-you=yes contradicting non-personal/work category -> review.
  const directConflict = applyTriagePolicy({
    direct_to_you: makeChoice("yes", { yes: 0.9, no: 0.1 }),
    category: makeChoice("newsletters", { newsletters: 0.85, personal: 0.15 }),
    needs_action: makeChoice("no", { no: 0.9, yes: 0.1 }),
    urgency: makeChoice("none", { none: 0.9, low: 0.05, high: 0.05 }),
  });
  Evolu.assert(directConflict.needsReview === true, "direct_to_you=yes with newsletter must route to review");
});

Deno.test("classify.json and classify_eval.json load cleanly and run through classifyBatch/runEval", async () => {
  const specRes = loadClassificationSpec("classify.json");
  Evolu.assertOk(specRes);
  const fixturesRes = loadEvalFixtures("classify_eval.json");
  Evolu.assertOk(fixturesRes);
  Evolu.assert(fixturesRes.value.length === 37, `expected 37 fixtures, got ${fixturesRes.value.length}`);

  const tmp = Deno.makeTempDirSync();
  try {
    await using run = Evolu.testCreateRun();
    const maildir = Path.join(tmp, "maildir");
    Deno.mkdirSync(Path.join(maildir, "new"), { recursive: true });
    const dbPath = Path.join(tmp, "index.sqlite");

    Deno.writeTextFileSync(
      Path.join(maildir, "new", "001.eml"),
      [
        "From: Friend <friend@example.test>",
        "To: Samuel <samuel@example.com>",
        "Subject: Dinner tonight?",
        "Date: Fri, 18 Dec 2026 10:00:00 +0000",
        "List-ID: ",
        "Content-Type: text/plain; charset=utf-8",
        "",
        "Can you let me know before 6pm?",
      ].join("\r\n"),
    );

    const store = createMailStore({ maildirPath: maildir, dbPath });
    Evolu.assertOk(await run(store.indexNew({ quiet: true })));

    const msgRes = await store.getMessageForClassification(1);
    Evolu.assertOk(msgRes);
    const renderedState = buildStateText(specRes.value, msgRes.value!);
    Evolu.assert(renderedState.includes("Subject: Dinner tonight?"), "state should render subject");

    const requests: Array<SystemOneRequest> = [];
    const fakeClient: SystemOneClient = {
      decide: (req) => {
        requests.push(req);
        return Promise.resolve(
          Evolu.ok({
            model: req.model,
            answers: {
              direct_to_you: makeChoice("yes", { yes: 0.94, no: 0.06 }),
              category: makeChoice("personal", { personal: 0.91, work: 0.05, spam: 0.04 }),
              needs_action: makeChoice("yes", { yes: 0.89, no: 0.11 }),
              urgency: makeChoice("high", { high: 0.85, low: 0.10, none: 0.05 }),
            },
          }),
        );
      },
    };

    const batchRes = await run(
      classifyBatch({
        store,
        spec: specRes.value,
        client: fakeClient,
        limit: 10,
        sinceMs: Date.parse("2026-12-19T00:00:00Z"),
        modelOverride: "tev1:0.8b",
        quiet: true,
      }),
    );
    Evolu.assertOk(batchRes);
    Evolu.assert(
      batchRes.value.processed === 0 && requests.length === 0,
      "sinceMs cutoff must skip older emails without calling SystemOneClient",
    );

    const activeBatchRes = await run(
      classifyBatch({
        store,
        spec: specRes.value,
        client: fakeClient,
        limit: 10,
        sinceMs: Date.parse("2026-12-18T00:00:00Z"),
        modelOverride: "tev1:0.8b",
        quiet: true,
      }),
    );
    Evolu.assertOk(activeBatchRes);
    Evolu.assert(activeBatchRes.value.processed === 1 && activeBatchRes.value.urgentHigh === 1, "batch stats mismatch");
    Evolu.assert(requests[0]?.model === "tev1:0.8b", "model override should be sent to SystemOneClient");

    const detailRes = store.getMessage(1);
    Evolu.assertOk(detailRes);
    Evolu.assert(detailRes.value?.category === "personal", "stored category mismatch");
    Evolu.assert(detailRes.value?.urgency === "high", "stored urgency mismatch");
    Evolu.assert(detailRes.value?.needsAction === true, "stored needsAction mismatch");

    // Eval runner against first fixture.
    const evalRes = await run(
      runEval({
        spec: specRes.value,
        fixtures: [fixturesRes.value[0]!],
        client: fakeClient,
        modelOverride: "tev1:0.8b",
        quiet: true,
      }),
    );
    Evolu.assertOk(evalRes);
    Evolu.assert(evalRes.value.exactMatches === 1, "expected exact match on fixture 0");
  } finally {
    Deno.removeSync(tmp, { recursive: true });
  }
});

Deno.test("buildHttpRequestBody enforces OpenRouter ZDR and omits provider for local Ollama", () => {
  const baseReq: SystemOneRequest = {
    model: "typesafe/jev-1.16",
    state: "Subject: Test",
    questions: {},
  };

  const openRouterBody = buildHttpRequestBody("https://openrouter.ai/api/v1/systemone", baseReq);
  Evolu.assert(
    openRouterBody.provider?.zdr === true && openRouterBody.provider.data_collection === "deny",
    "OpenRouter requests must enforce ZDR and deny data collection",
  );

  const localBody = buildHttpRequestBody("http://127.0.0.1:11434/v1/systemone", baseReq);
  Evolu.assert(localBody.provider === undefined, "Local Ollama requests should not include OpenRouter provider");
});
