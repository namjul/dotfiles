#!/usr/bin/env -S deno run

/** Declarative Jev / System One email classifier running against local Ollama (or compatible /v1/systemone). */

import * as Evolu from "@evolu/common";
import {
  type ClassificationMessage,
  createMailStore,
  formatStoreError,
  type MailStore,
  type StoreError,
  type UrgencyLevel,
} from "./store.ts";

export interface ChoiceQuestionSpec {
  readonly type: "choice";
  readonly instructions: string;
  readonly criteria: Readonly<Record<string, string | null>>;
}

export interface ClassificationSpec {
  readonly model: string;
  readonly description: string;
  readonly state_template: string;
  readonly questions: Readonly<Record<string, ChoiceQuestionSpec>>;
}

export interface SystemOneProviderOptions {
  readonly zdr: true;
  readonly data_collection: "deny";
}

export interface SystemOneRequest {
  readonly model: string;
  readonly state: string;
  readonly questions: Readonly<Record<string, ChoiceQuestionSpec>>;
  readonly provider?: SystemOneProviderOptions | undefined;
}

export interface ChoiceAnswer {
  readonly type?: string | undefined;
  readonly choice: string;
  readonly probabilities?: Readonly<Record<string, number>> | undefined;
  readonly confidence?: number | undefined;
}

export interface SystemOneResponse {
  readonly model: string;
  readonly answers: Readonly<Record<string, ChoiceAnswer>>;
}

export interface ClassifyHttpError extends Evolu.Typed<"ClassifyHttpError"> {
  readonly status?: number | undefined;
  readonly message: string;
}

export interface ClassifySpecError extends Evolu.Typed<"ClassifySpecError"> {
  readonly message: string;
}

export type ClassifyFailure = ClassifyHttpError | ClassifySpecError | StoreError;

export interface SystemOneClient {
  readonly decide: (
    request: SystemOneRequest,
  ) => Promise<Evolu.Result<SystemOneResponse, ClassifyHttpError>>;
}

export interface HttpSystemOneOptions {
  readonly url: string;
  readonly apiKey?: Evolu.Redacted<string> | undefined;
  readonly timeoutMs?: number | undefined;
}

export interface TriageDecision {
  readonly category: string | undefined;
  readonly directToYou: boolean | undefined;
  readonly needsAction: boolean;
  readonly urgency: UrgencyLevel | undefined;
  readonly needsReview: boolean;
  readonly categoryProb: number;
  readonly categoryGap: number;
}

export interface EvalFixture {
  readonly name: string;
  readonly state: string;
  readonly expected: Readonly<Record<string, string>>;
}

export interface EvalMismatch {
  readonly name: string;
  readonly diffs: ReadonlyArray<{
    readonly question: string;
    readonly expected: string;
    readonly actual: string;
    readonly prob: number;
    readonly gap: number;
  }>;
}

export interface EvalSummary {
  readonly model: string;
  readonly total: number;
  readonly exactMatches: number;
  readonly perQuestionCorrect: Readonly<Record<string, number>>;
  readonly avgMs: number;
  readonly mismatches: ReadonlyArray<EvalMismatch>;
}

export interface ClassifyBatchOptions {
  readonly store: MailStore;
  readonly spec: ClassificationSpec;
  readonly client: SystemOneClient;
  readonly limit: number;
  readonly sinceMs?: number | undefined;
  readonly modelOverride?: string | undefined;
  readonly reclassify?: boolean | undefined;
  readonly dryRun?: boolean | undefined;
  readonly quiet?: boolean | undefined;
}

export interface ClassifyBatchSummary {
  readonly model: string;
  readonly processed: number;
  readonly byCategory: Readonly<Record<string, number>>;
  readonly urgentHigh: number;
  readonly urgentLow: number;
  readonly actionCount: number;
  readonly reviewCount: number;
  readonly avgMs: number;
}

const MIN_PROB = 0.70;
const MIN_GAP = 0.15;
const MAX_BODY_CHARS = 1_500;
const MAX_THREAD_CHARS = 800;
const DEFAULT_TIMEOUT_MS = 120_000;
const ACTION_CATEGORIES = new Set(["personal", "work"]);
const NO_URGENCY_CATEGORIES = new Set(["github", "spam", "potential_spam"]);

export const formatClassifyFailure = (error: ClassifyFailure): string => {
  switch (error.type) {
    case "ClassifyHttpError":
      return error.status !== undefined
        ? `systemone HTTP ${error.status}: ${error.message}`
        : `systemone: ${error.message}`;
    case "ClassifySpecError":
      return `spec: ${error.message}`;
    case "StoreDbError":
    case "StoreFsError":
    case "StoreMimeError":
      return formatStoreError(error);
    default:
      return Evolu.exhaustiveCheck(error);
  }
};

const evaluateChoice = (
  answer: ChoiceAnswer | undefined,
): {
  readonly choice: string | undefined;
  readonly prob: number;
  readonly gap: number;
  readonly confident: boolean;
} => {
  if (!answer || typeof answer.choice !== "string" || answer.choice.length === 0) {
    return { choice: undefined, prob: 0, gap: 0, confident: false };
  }
  const probsMap = answer.probabilities;
  if (probsMap && Object.keys(probsMap).length > 0) {
    const sorted = Object.values(probsMap)
      .filter((v): v is number => typeof v === "number" && Number.isFinite(v))
      .sort((a, b) => b - a);
    const chosenProb = probsMap[answer.choice];
    const top1 = typeof chosenProb === "number" && Number.isFinite(chosenProb)
      ? chosenProb
      : (sorted[0] ?? 0);
    const top2 = sorted[1] ?? 0;
    const gap = Math.max(0, top1 - top2);
    return {
      choice: answer.choice,
      prob: top1,
      gap,
      confident: top1 >= MIN_PROB && gap >= MIN_GAP,
    };
  }
  const fallbackProb = typeof answer.confidence === "number" && Number.isFinite(answer.confidence)
    ? answer.confidence
    : 0;
  return {
    choice: answer.choice,
    prob: fallbackProb,
    gap: fallbackProb,
    confident: fallbackProb >= MIN_PROB,
  };
};

export const applyTriagePolicy = (
  answers: Readonly<Record<string, ChoiceAnswer>>,
): TriageDecision => {
  const catEval = evaluateChoice(answers["category"]);
  const directEval = evaluateChoice(answers["direct_to_you"]);
  const actionEval = evaluateChoice(answers["needs_action"]);
  const urgencyEval = evaluateChoice(answers["urgency"]);

  const directToYou = directEval.choice === "yes"
    ? true
    : directEval.choice === "no"
    ? false
    : undefined;

  if (!catEval.choice || !catEval.confident) {
    return {
      category: undefined,
      directToYou,
      needsAction: false,
      urgency: undefined,
      needsReview: true,
      categoryProb: catEval.prob,
      categoryGap: catEval.gap,
    };
  }

  // Direct-to-recipient mail must be personal or work; route contradictions to review.
  if (directEval.confident && directToYou === true && !ACTION_CATEGORIES.has(catEval.choice)) {
    return {
      category: undefined,
      directToYou,
      needsAction: false,
      urgency: undefined,
      needsReview: true,
      categoryProb: catEval.prob,
      categoryGap: catEval.gap,
    };
  }

  const category = catEval.choice;
  const needsAction = ACTION_CATEGORIES.has(category) &&
    actionEval.choice === "yes" &&
    actionEval.confident;

  let urgency: UrgencyLevel | undefined;
  if (
    !NO_URGENCY_CATEGORIES.has(category) &&
    (urgencyEval.choice === "high" || urgencyEval.choice === "low") &&
    urgencyEval.confident
  ) {
    urgency = urgencyEval.choice;
  }

  return {
    category,
    directToYou,
    needsAction,
    urgency,
    needsReview: false,
    categoryProb: catEval.prob,
    categoryGap: catEval.gap,
  };
};

const truncateText = (text: string, maxChars: number): string => {
  const normalized = text.replace(/\r\n/g, "\n").replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim();
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, maxChars - 3).trimEnd()}...`;
};

const formatThreadContext = (msg: ClassificationMessage): string => {
  if (msg.threadContext.length === 0) return "";
  const lines = msg.threadContext.map((item) => {
    const iso = new Date(item.dateMs).toISOString();
    return `- [${iso}] ${item.fromText}: ${item.snippet}`;
  });
  return truncateText(lines.join("\n"), MAX_THREAD_CHARS);
};

export const buildStateText = (spec: ClassificationSpec, msg: ClassificationMessage): string => {
  const receivedAt = Number.isFinite(msg.dateMs) ? new Date(msg.dateMs).toISOString() : "";
  const body = truncateText(msg.bodyText, MAX_BODY_CHARS);
  const thread = formatThreadContext(msg);

  return spec.state_template
    .replaceAll("{{from}}", msg.fromText)
    .replaceAll("{{to}}", msg.toText)
    .replaceAll("{{subject}}", msg.subject)
    .replaceAll("{{received_at}}", receivedAt)
    .replaceAll("{{list_id_or_empty}}", msg.listId)
    .replaceAll("{{list_unsubscribe_or_empty}}", msg.listUnsubscribe)
    .replaceAll("{{clean_body_or_snippet}}", body)
    .replaceAll("{{recent_thread_messages_or_empty}}", thread);
};

export const loadClassificationSpec = (
  specPath: string,
): Evolu.Result<ClassificationSpec, ClassifySpecError> =>
  Evolu.trySync(
    () => {
      const raw = JSON.parse(Deno.readTextFileSync(specPath)) as unknown;
      if (!Evolu.isPlainObject(raw)) throw new Error("classification spec must be a JSON object");
      if (typeof raw["model"] !== "string" || typeof raw["state_template"] !== "string") {
        throw new Error("classification spec missing model or state_template");
      }
      if (!Evolu.isPlainObject(raw["questions"])) {
        throw new Error("classification spec missing questions map");
      }
      return raw as unknown as ClassificationSpec;
    },
    (cause): ClassifySpecError => ({
      type: "ClassifySpecError",
      message: cause instanceof Error ? cause.message : String(cause),
    }),
  );

export const loadEvalFixtures = (
  fixturesPath: string,
): Evolu.Result<ReadonlyArray<EvalFixture>, ClassifySpecError> =>
  Evolu.trySync(
    () => {
      const raw = JSON.parse(Deno.readTextFileSync(fixturesPath)) as unknown;
      if (!Array.isArray(raw)) throw new Error("eval fixtures must be a JSON array");
      return raw as ReadonlyArray<EvalFixture>;
    },
    (cause): ClassifySpecError => ({
      type: "ClassifySpecError",
      message: cause instanceof Error ? cause.message : String(cause),
    }),
  );

export const isOpenRouterUrl = (rawUrl: string): boolean => {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    return host === "openrouter.ai" || host.endsWith(".openrouter.ai");
  } catch {
    return false;
  }
};

export const buildHttpRequestBody = (
  url: string,
  request: SystemOneRequest,
): SystemOneRequest =>
  isOpenRouterUrl(url)
    ? { ...request, provider: { zdr: true, data_collection: "deny" } }
    : request;

export const createHttpSystemOneClient = (options: HttpSystemOneOptions): SystemOneClient => {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  return {
    decide: (
      request: SystemOneRequest,
    ): Promise<Evolu.Result<SystemOneResponse, ClassifyHttpError>> =>
      Evolu.tryAsync(
        async () => {
          const headers: Record<string, string> = { "content-type": "application/json" };
          if (options.apiKey !== undefined) {
            headers["authorization"] = `Bearer ${Evolu.revealRedacted(options.apiKey)}`;
          }
          const payload = buildHttpRequestBody(options.url, request);
          const response = await fetch(options.url, {
            method: "POST",
            headers,
            body: JSON.stringify(payload),
            signal: AbortSignal.timeout(timeoutMs),
          });
          if (!response.ok) {
            const detail = (await response.text().catch(() => "")).slice(0, 300);
            throw Object.assign(new Error(detail || response.statusText), {
              httpStatus: response.status,
            });
          }
          const json = (await response.json()) as unknown;
          if (!Evolu.isPlainObject(json) || !Evolu.isPlainObject(json["answers"])) {
            throw new Error("Unexpected /v1/systemone response: missing answers object");
          }
          return {
            model: typeof json["model"] === "string" ? json["model"] : request.model,
            answers: json["answers"] as Readonly<Record<string, ChoiceAnswer>>,
          };
        },
        (cause): ClassifyHttpError => {
          const status = Evolu.isPlainObject(cause) && typeof cause["httpStatus"] === "number"
            ? cause["httpStatus"]
            : undefined;
          return {
            type: "ClassifyHttpError",
            status,
            message: cause instanceof Error ? cause.message : String(cause),
          };
        },
      ),
  };
};

export const runEval = (options: {
  readonly spec: ClassificationSpec;
  readonly fixtures: ReadonlyArray<EvalFixture>;
  readonly client: SystemOneClient;
  readonly modelOverride?: string | undefined;
  readonly quiet?: boolean | undefined;
}): Evolu.Task<EvalSummary, ClassifyFailure> =>
async () => {
  const model = options.modelOverride || options.spec.model;
  const quiet = options.quiet === true;
  if (!quiet) {
    console.log(`mail-eval: model=${model} fixtures=${options.fixtures.length}`);
  }
  const perQuestionCorrect: Record<string, number> = {};
  for (const key of Object.keys(options.spec.questions)) {
    perQuestionCorrect[key] = 0;
  }

  let exactMatches = 0;
  let totalMs = 0;
  const mismatches: Array<EvalMismatch> = [];

  for (let i = 0; i < options.fixtures.length; i += 1) {
    const fixture = options.fixtures[i]!;
    const t0 = performance.now();
    const res = await options.client.decide({
      model,
      state: fixture.state,
      questions: options.spec.questions,
    });
    const elapsedMs = Math.round(performance.now() - t0);
    totalMs += elapsedMs;

    if (!res.ok) return res;

    const diffs: Array<EvalMismatch["diffs"][number]> = [];
    for (const [qKey, expectedVal] of Object.entries(fixture.expected)) {
      const evaluated = evaluateChoice(res.value.answers[qKey]);
      const actualVal = evaluated.choice ?? "(missing)";
      if (actualVal === expectedVal) {
        perQuestionCorrect[qKey] = (perQuestionCorrect[qKey] ?? 0) + 1;
      } else {
        diffs.push({
          question: qKey,
          expected: expectedVal,
          actual: actualVal,
          prob: evaluated.prob,
          gap: evaluated.gap,
        });
      }
    }

    if (diffs.length === 0) {
      exactMatches += 1;
      if (!quiet) {
        console.log(`[${i + 1}/${options.fixtures.length}] OK   ${fixture.name} (${elapsedMs}ms)`);
      }
    } else {
      mismatches.push({ name: fixture.name, diffs });
      if (!quiet) {
        const diffSummary = diffs
          .map((d) => `${d.question}: got ${d.actual} (${d.prob.toFixed(2)}) want ${d.expected}`)
          .join("; ");
        console.log(
          `[${i + 1}/${options.fixtures.length}] DIFF ${fixture.name} (${elapsedMs}ms) -> ${diffSummary}`,
        );
      }
    }
  }

  const total = options.fixtures.length;
  const avgMs = total > 0 ? Math.round(totalMs / total) : 0;

  if (!quiet) {
    console.log("");
    console.log(`eval summary (model=${model}, avg=${avgMs}ms/email):`);
    console.log(`  exact all-4:   ${exactMatches}/${total}`);
    for (const [qKey, okCount] of Object.entries(perQuestionCorrect)) {
      console.log(`  ${qKey.padEnd(14)} ${okCount}/${total}`);
    }
  }

  return Evolu.ok({ model, total, exactMatches, perQuestionCorrect, avgMs, mismatches });
};

export const classifyBatch = (
  options: ClassifyBatchOptions,
): Evolu.Task<ClassifyBatchSummary, ClassifyFailure> =>
async () => {
  const model = options.modelOverride || options.spec.model;
  const quiet = options.quiet === true;
  const dryRun = options.dryRun === true;

  const idsRes = options.store.listCandidatesForClassification({
    limit: options.limit,
    reclassify: options.reclassify,
    sinceMs: options.sinceMs,
  });
  if (!idsRes.ok) return idsRes;

  const ids = idsRes.value;
  if (ids.length === 0) {
    if (!quiet) {
      const sinceTag = options.sinceMs !== undefined ? ` since=${new Date(options.sinceMs).toISOString().slice(0, 10)}` : "";
      console.log(`mail-classify: no candidates (model=${model}${sinceTag})`);
    }
    return Evolu.ok({
      model,
      processed: 0,
      byCategory: {},
      urgentHigh: 0,
      urgentLow: 0,
      actionCount: 0,
      reviewCount: 0,
      avgMs: 0,
    });
  }
  if (!quiet) {
    const sinceTag = options.sinceMs !== undefined ? ` since=${new Date(options.sinceMs).toISOString().slice(0, 10)}` : "";
    console.log(
      `mail-classify: model=${model} candidates=${ids.length}${sinceTag} dryRun=${dryRun} reclassify=${options.reclassify === true}`,
    );
  }

  const byCategory: Record<string, number> = {};
  let urgentHigh = 0;
  let urgentLow = 0;
  let actionCount = 0;
  let reviewCount = 0;
  let processed = 0;
  let totalMs = 0;

  for (let i = 0; i < ids.length; i += 1) {
    const id = ids[i]!;
    const msgRes = await options.store.getMessageForClassification(id);
    if (!msgRes.ok) return msgRes;
    if (!msgRes.value) continue;

    const msg = msgRes.value;
    const state = buildStateText(options.spec, msg);
    const t0 = performance.now();
    const res = await options.client.decide({
      model,
      state,
      questions: options.spec.questions,
    });
    const elapsedMs = Math.round(performance.now() - t0);
    totalMs += elapsedMs;

    if (!res.ok) return res;

    const decision = applyTriagePolicy(res.value.answers);
    const storedPayload = JSON.stringify({
      model: res.value.model,
      answers: res.value.answers,
      policy: {
        category: decision.category ?? null,
        directToYou: decision.directToYou ?? null,
        needsAction: decision.needsAction,
        urgency: decision.urgency ?? null,
        needsReview: decision.needsReview,
      },
    });

    if (!dryRun) {
      const saveRes = options.store.setClassification(id, {
        category: decision.category,
        directToYou: decision.directToYou,
        needsAction: decision.needsAction,
        urgency: decision.urgency,
        needsReview: decision.needsReview,
        classificationJson: storedPayload,
        classifiedAt: Date.now(),
      });
      if (!saveRes.ok) return saveRes;
    }

    processed += 1;
    const bucket = decision.needsReview ? "review" : (decision.category ?? "unknown");
    byCategory[bucket] = (byCategory[bucket] ?? 0) + 1;
    if (decision.needsReview) reviewCount += 1;
    if (decision.needsAction) actionCount += 1;
    if (decision.urgency === "high") urgentHigh += 1;
    if (decision.urgency === "low") urgentLow += 1;

    if (!quiet) {
      const flags = [
        decision.urgency ? `urgency=${decision.urgency}` : "",
        decision.needsAction ? "action" : "",
        decision.needsReview ? `review(p=${decision.categoryProb.toFixed(2)},gap=${decision.categoryGap.toFixed(2)})` : "",
      ]
        .filter(Boolean)
        .join(" ");
      console.log(
        `[${i + 1}/${ids.length}] #${id} ${bucket}${flags ? ` [${flags}]` : ""} (${elapsedMs}ms) — ${msg.subject.slice(0, 70)}`,
      );
    }
  }

  const avgMs = processed > 0 ? Math.round(totalMs / processed) : 0;
  if (!quiet) {
    console.log("");
    console.log(
      `mail-classify: done processed=${processed} avg=${avgMs}ms/email urgent_high=${urgentHigh} urgent_low=${urgentLow} action=${actionCount} review=${reviewCount}`,
    );
    for (const [k, v] of Object.entries(byCategory).sort((a, b) => b[1] - a[1])) {
      console.log(`  ${k.padEnd(16)} ${v}`);
    }
  }

  return Evolu.ok({
    model,
    processed,
    byCategory,
    urgentHigh,
    urgentLow,
    actionCount,
    reviewCount,
    avgMs,
  });
};

const parseFlagValue = (args: ReadonlyArray<string>, flag: string): string | undefined => {
  const idx = args.indexOf(flag);
  if (idx === -1) return undefined;
  return args[idx + 1];
};

const parsePositiveInt = (raw: string): Evolu.Result<number, string> =>
  /^\d+$/.test(raw)
    ? Evolu.PositiveInt.fromUnknown(Number.parseInt(raw, 10)).ok
      ? Evolu.ok(Number.parseInt(raw, 10))
      : Evolu.err(raw)
    : Evolu.err(raw);

const resolveApiKey = (
  env: Readonly<Record<string, string>>,
): Evolu.Result<Evolu.Redacted<string> | undefined, ClassifySpecError> => {
  const inline = env["MAIL_CLASSIFY_API_KEY"]?.trim();
  if (inline) return Evolu.ok(Evolu.createRedacted(inline));

  const keyFile = env["MAIL_CLASSIFY_API_KEY_FILE"]?.trim();
  if (!keyFile) return Evolu.ok(undefined);

  return Evolu.trySync(
    () => {
      const value = Deno.readTextFileSync(keyFile).trim();
      return value ? Evolu.createRedacted(value) : undefined;
    },
    (cause): ClassifySpecError => ({
      type: "ClassifySpecError",
      message: cause instanceof Deno.errors.NotFound
        ? `API key file not found: ${keyFile}`
        : `failed to read ${keyFile}: ${cause instanceof Error ? cause.message : String(cause)}`,
    }),
  );
};

const main = async (): Promise<number> => {
  const env = Deno.env.toObject();
  const args = Deno.args;
  const specPath = parseFlagValue(args, "--spec") ??
    env["MAIL_CLASSIFY_SPEC"] ??
    "/root/.config/mail/classify.json";
  const fixturesPath = parseFlagValue(args, "--tests") ??
    env["MAIL_CLASSIFY_TESTS"] ??
    "/root/.config/mail/classify_eval.json";
  const url = parseFlagValue(args, "--url") ??
    env["MAIL_CLASSIFY_URL"] ??
    "https://openrouter.ai/api/v1/systemone";
  const modelOverride = parseFlagValue(args, "--model") ?? env["MAIL_CLASSIFY_MODEL"];
  const apiKeyRes = resolveApiKey(env);
  if (!apiKeyRes.ok) {
    if (isOpenRouterUrl(url)) {
      console.error(`mail-classify: error: ${formatClassifyFailure(apiKeyRes.error)}`);
      return 1;
    }
  }
  const apiKey = apiKeyRes.ok ? apiKeyRes.value : undefined;
  if (isOpenRouterUrl(url) && apiKey === undefined) {
    console.error(
      "mail-classify: error: OpenRouter requires MAIL_CLASSIFY_API_KEY or MAIL_CLASSIFY_API_KEY_FILE",
    );
    return 1;
  }

  const specRes = loadClassificationSpec(specPath);
  if (!specRes.ok) {
    console.error(`mail-classify: error: ${formatClassifyFailure(specRes.error)}`);
    return 1;
  }

  const client = createHttpSystemOneClient({ url, apiKey });
  await using run = Evolu.createRun();

  if (args.includes("--eval")) {
    const fixturesRes = loadEvalFixtures(fixturesPath);
    if (!fixturesRes.ok) {
      console.error(`mail-classify: error: ${formatClassifyFailure(fixturesRes.error)}`);
      return 1;
    }
    const evalLimitRaw = parseFlagValue(args, "--limit");
    let fixtures = fixturesRes.value;
    if (evalLimitRaw !== undefined) {
      const parsedEvalLimit = parsePositiveInt(evalLimitRaw);
      if (!parsedEvalLimit.ok) {
        console.error(`mail-classify: invalid --limit value: ${evalLimitRaw}`);
        return 1;
      }
      fixtures = fixtures.slice(0, parsedEvalLimit.value);
    }
    const evalRes = await run(
      runEval({ spec: specRes.value, fixtures, client, modelOverride }),
    );
    if (!evalRes.ok) {
      console.error(`mail-classify: error: ${formatClassifyFailure(evalRes.error)}`);
      return 1;
    }
    return 0;
  }

  const limitRaw = parseFlagValue(args, "--limit") ?? "100";
  const parsedLimit = parsePositiveInt(limitRaw);
  if (!parsedLimit.ok) {
    console.error(`mail-classify: invalid --limit value: ${limitRaw}`);
    return 1;
  }

  let sinceMs: number | undefined;
  const sinceDaysRaw = parseFlagValue(args, "--since-days");
  if (sinceDaysRaw !== undefined) {
    const parsedSinceDays = parsePositiveInt(sinceDaysRaw);
    if (!parsedSinceDays.ok) {
      console.error(`mail-classify: invalid --since-days value: ${sinceDaysRaw}`);
      return 1;
    }
    sinceMs = Date.now() - parsedSinceDays.value * 86_400_000;
  }

  const maildirPath = env["MAIL_DIR"] ?? "/root/.local/share/mail/maildir";
  const dbPath = env["MAIL_INDEX_DB"] ?? "/root/.local/share/mail/index/index.sqlite";
  const store = createMailStore({ maildirPath, dbPath });

  const batchRes = await run(
    classifyBatch({
      store,
      spec: specRes.value,
      client,
      limit: parsedLimit.value,
      sinceMs,
      modelOverride,
      reclassify: args.includes("--reclassify"),
      dryRun: args.includes("--dry-run"),
    }),
  );
  if (!batchRes.ok) {
    console.error(`mail-classify: error: ${formatClassifyFailure(batchRes.error)}`);
    return 1;
  }
  return 0;
};

if (import.meta.main) {
  Deno.exit(await main());
}
