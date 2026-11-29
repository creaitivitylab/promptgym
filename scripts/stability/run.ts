/**
 * A1 scoring-stability runner. Paid OpenRouter calls, hard-capped by STABILITY.budgetUsd.
 *
 *   pnpm stability:run smoke   one full run (refund-triage strong), prints cost + projected total
 *   pnpm stability:run all     N full runs + N judge-only runs per challenge x config (resumable)
 *
 * Bypasses nothing in the app: scoreAttempt is the CLI path (no attempt cache, no quota). Models and
 * provider routing are pinned by injecting a chatFn built from the engine's own createChat (same retries
 * and cost accounting), whose transport adds OpenRouter `provider` routing to each request.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import OpenAI from "openai";
import type { ChatCompletionCreateParamsNonStreaming } from "openai/resources/chat/completions";
import { getChallenge } from "../../challenges";
import { judgeTest } from "@/lib/engine/judge";
import { CostMeter, createChat, openRouterPrice, ResponseInterruptedError, type ChatParams, type ChatResult } from "@/lib/engine/llm";
import { scoreAttempt, type AttemptResult } from "@/lib/engine/score";
import type { AgentConfig, Challenge, Transcript } from "@/lib/engine/types";
import { loadConfig, logAttempt, ROOT, usd } from "../lib/cli";
import { STABILITY, type ConfigName } from "./config";

export const RESULTS = path.join(ROOT, "scripts", "stability", "results");
const RAW = path.join(RESULTS, "raw");
const LEDGER = path.join(RESULTS, "ledger.json");
const SERVED = path.join(RESULTS, "served.json");
const SMOKE = path.join(RESULTS, "smoke.json");
const MAX_TEST_TOKENS = 40_000; // engine default (executor.ts), pinned so env MAX_TEST_TOKENS can't change it

// ---------------------------------------------------------------------------
// Records
// ---------------------------------------------------------------------------

export interface TestRecord {
  testId: string;
  stopReason: string;
  steps: number;
  tokens: number;
  outcomeFraction: number;
  quality: number;
  criteria: { id: string; score: number }[] | null;
  outputHash: string; // sha256 of final text + tool calls: counts distinct executor outputs
}

export interface FullRun {
  run: number;
  at: string;
  outcome: number;
  quality: number;
  efficiency: number;
  total: number;
  uncapped: number;
  capped: boolean;
  judgeSkipped: boolean;
  avgTokens: number;
  avgSteps: number;
  costUsd: number;
  executorUsd: number;
  judgeUsd: number;
  costUnknown: boolean;
  tests: TestRecord[];
}

export interface JudgeOnlyRun {
  run: number;
  at: string;
  quality: number; // mean over all tests (token-capped tests count 0), as in scoreAttempt
  total: number; // frozen outcome + this quality + frozen efficiency, capped like scoreAttempt
  costUsd: number;
  tests: { testId: string; quality: number; criteria: { id: string; score: number }[] }[];
}

export interface Frozen {
  fromRun: number;
  outcome: number;
  efficiency: number;
  capped: boolean;
  judgeSkippedInFullRun: boolean;
  tests: { testId: string; stopReason: string; transcript: Transcript }[];
}

export interface ComboFile {
  slug: string;
  config: ConfigName;
  full: FullRun[];
  frozen: Frozen | null;
  judgeOnly: JudgeOnlyRun[];
}

interface LedgerEntry {
  at: string;
  phase: "smoke" | "full" | "judge-only";
  slug: string;
  config: string;
  run: number;
  usd: number;
  ok: boolean;
}

const readJson = <T>(file: string, fallback: T): T => (existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as T) : fallback);
const writeJson = (file: string, data: unknown) => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(data, null, 2) + "\n");
};
export const comboPath = (slug: string, config: string) => path.join(RAW, `${slug}.${config}.json`);
export const loadCombo = (slug: string, config: ConfigName): ComboFile =>
  readJson(comboPath(slug, config), { slug, config, full: [], frozen: null, judgeOnly: [] });

// ---------------------------------------------------------------------------
// Budget: every LLM call goes through guardedChat, which sums all CostMeters
// ---------------------------------------------------------------------------

class BudgetExceededError extends Error {}

const ledger: LedgerEntry[] = readJson(LEDGER, []);
const liveMeters: CostMeter[] = [];
/** Recorded units (incl. those finished in this process) + meters of units still running. */
const spentUsd = () => ledger.reduce((s, e) => s + e.usd, 0) + liveMeters.reduce((s, m) => s + m.spentUsd, 0);

function newMeter(): CostMeter {
  const meter = new CostMeter(STABILITY.attemptCeilingUsd);
  liveMeters.push(meter);
  return meter;
}

function record(entry: Omit<LedgerEntry, "at">) {
  ledger.push({ at: new Date().toISOString(), ...entry });
  writeJson(LEDGER, ledger);
}

// ---------------------------------------------------------------------------
// Pinned transport
// ---------------------------------------------------------------------------

const served: Record<string, number> = readJson(SERVED, {});
let client: OpenAI | null = null;

function routingFor(model: string) {
  if (model === STABILITY.executor.model) return STABILITY.executor.provider;
  if (model === STABILITY.judge.model) return STABILITY.judge.provider;
  throw new Error(`Model ${model} is not pinned in scripts/stability/config.ts`);
}

async function pinnedSend(body: ChatCompletionCreateParamsNonStreaming) {
  const apiKey = process.env.OPENROUTER_API_KEY;
  if (!apiKey) throw new Error("OPENROUTER_API_KEY is not set");
  client ??= new OpenAI({ baseURL: "https://openrouter.ai/api/v1", apiKey, timeout: 60_000, maxRetries: 0 });
  const pinned = { ...body, provider: routingFor(body.model) } as ChatCompletionCreateParamsNonStreaming;
  const response = await client.chat.completions.create(pinned).asResponse();
  const generationId = response.headers.get("x-generation-id");
  let json: { model?: string; provider?: string };
  try {
    json = (await response.json()) as typeof json;
  } catch (err) {
    throw new ResponseInterruptedError(generationId, err);
  }
  const key = `${body.model} -> ${json.model ?? "?"} @ ${json.provider ?? "?"}`;
  served[key] = (served[key] ?? 0) + 1;
  return { json, generationId };
}

const pinnedChat = createChat({ send: pinnedSend, sleep: (ms) => new Promise((r) => setTimeout(r, ms)), priceFor: openRouterPrice });

async function guardedChat(params: ChatParams): Promise<ChatResult> {
  if (spentUsd() + STABILITY.callReserveUsd > STABILITY.budgetUsd) {
    throw new BudgetExceededError(`Budget guard: spent ${usd(spentUsd())}, next call could cross ${usd(STABILITY.budgetUsd)}`);
  }
  return pinnedChat(params);
}

// ---------------------------------------------------------------------------
// Units of work
// ---------------------------------------------------------------------------

const hash = (t: Transcript) =>
  createHash("sha256")
    .update(JSON.stringify([t.finalText, t.toolCalls.map((c) => [c.tool, c.args, c.succeeded])]))
    .digest("hex")
    .slice(0, 12);

function toFullRun(run: number, r: AttemptResult): FullRun {
  return {
    run,
    at: new Date().toISOString(),
    outcome: r.outcome,
    quality: r.quality,
    efficiency: r.efficiency.points,
    total: r.total,
    uncapped: r.outcome + r.quality + r.efficiency.points,
    capped: r.capped,
    judgeSkipped: r.judgeSkipped,
    avgTokens: r.avgTokens,
    avgSteps: r.avgSteps,
    costUsd: r.cost.totalUsd,
    executorUsd: r.cost.executorUsd,
    judgeUsd: r.cost.judgeUsd,
    costUnknown: r.cost.costUnknown,
    tests: r.tests.map((t) => ({
      testId: t.testId,
      stopReason: t.run.stopReason,
      steps: t.run.steps,
      tokens: t.run.totalTokens,
      outcomeFraction: t.outcomeFraction,
      quality: t.quality,
      criteria: t.judgeRuns[0]?.criteria.map((c) => ({ id: c.id, score: c.score })) ?? null,
      outputHash: hash(t.run.transcript),
    })),
  };
}

async function fullRun(challenge: Challenge, config: AgentConfig, name: ConfigName, run: number, phase: "smoke" | "full") {
  const meter = newMeter();
  try {
    const result = await scoreAttempt(challenge, config, {
      executorModel: STABILITY.executor.model,
      judgeModel: STABILITY.judge.model,
      judgeReasoning: STABILITY.judge.reasoning,
      judgeRuns: 1,
      meter,
      maxTestTokens: MAX_TEST_TOKENS,
      chatFn: guardedChat,
    });
    logAttempt(result, config, `stability:${name}:${run}`);
    record({ phase, slug: challenge.slug, config: name, run, usd: meter.spentUsd, ok: true });
    return result;
  } catch (err) {
    record({ phase, slug: challenge.slug, config: name, run, usd: meter.spentUsd, ok: false });
    throw err;
  } finally {
    liveMeters.splice(liveMeters.indexOf(meter), 1);
  }
}

function freeze(run: number, r: AttemptResult): Frozen {
  return {
    fromRun: run,
    outcome: r.outcome,
    efficiency: r.efficiency.points,
    capped: r.capped,
    judgeSkippedInFullRun: r.judgeSkipped,
    tests: r.tests.map((t) => ({ testId: t.testId, stopReason: t.run.stopReason, transcript: t.run.transcript })),
  };
}

/** Judge the frozen transcripts once per test (even when Outcome < 30, to measure the judge anyway). */
async function judgeOnlyRun(challenge: Challenge, frozen: Frozen, name: ConfigName, run: number): Promise<JudgeOnlyRun> {
  const meter = newMeter();
  try {
    const judged = frozen.tests.filter((t) => t.stopReason !== "token_cap");
    const verdicts = await Promise.all(
      judged.map((t) =>
        judgeTest(challenge, challenge.testPool.find((x) => x.id === t.testId)!.input, t.transcript, {
          model: STABILITY.judge.model,
          meter,
          reasoning: STABILITY.judge.reasoning,
          chatFn: guardedChat,
        }),
      ),
    );
    const quality = verdicts.reduce((s, v) => s + v.quality, 0) / frozen.tests.length;
    const uncapped = frozen.outcome + quality + frozen.efficiency;
    record({ phase: "judge-only", slug: challenge.slug, config: name, run, usd: meter.spentUsd, ok: true });
    return {
      run,
      at: new Date().toISOString(),
      quality,
      total: frozen.capped ? Math.min(uncapped, 40) : uncapped,
      costUsd: meter.spentUsd,
      tests: judged.map((t, i) => ({
        testId: t.testId,
        quality: verdicts[i].quality,
        criteria: verdicts[i].criteria.map((c) => ({ id: c.id, score: c.score })),
      })),
    };
  } catch (err) {
    record({ phase: "judge-only", slug: challenge.slug, config: name, run, usd: meter.spentUsd, ok: false });
    throw err;
  } finally {
    liveMeters.splice(liveMeters.indexOf(meter), 1);
  }
}

/** One retry for transient failures; budget errors propagate immediately. */
async function withRetry<T>(label: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof BudgetExceededError) throw err;
    console.warn(`  ! ${label} failed (${(err as Error).message}); retrying once`);
    return fn();
  }
}

// ---------------------------------------------------------------------------
// Projection
// ---------------------------------------------------------------------------

const combos = STABILITY.slugs.flatMap((slug) => STABILITY.configs.map((c) => ({ slug, name: c.name, ref: c.ref })));

/** Spent so far + remaining units at each combo's observed mean cost (smoke cost where nothing observed yet). */
function projectTotal(fallbackFull: number, fallbackJudge: number): number {
  let remaining = 0;
  for (const c of combos) {
    const combo = loadCombo(c.slug, c.name);
    const fullCost = combo.full.length ? mean(combo.full.map((r) => r.costUsd)) : fallbackFull;
    const judgeCost = combo.judgeOnly.length ? mean(combo.judgeOnly.map((r) => r.costUsd)) : fallbackJudge;
    remaining += Math.max(0, STABILITY.n.full - combo.full.length) * fullCost;
    remaining += Math.max(0, STABILITY.n.judgeOnly - combo.judgeOnly.length) * judgeCost;
  }
  return spentUsd() + remaining;
}

const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

async function smoke() {
  const { slug, config: name } = STABILITY.smoke;
  const combo = loadCombo(slug, name);
  if (combo.full.length) {
    console.log(`Smoke run already recorded (${usd(combo.full[0].costUsd)}).`);
  } else {
    const challenge = getChallenge(slug);
    const ref = STABILITY.configs.find((c) => c.name === name)!.ref;
    const result = await fullRun(challenge, loadConfig(challenge, ref), name, 1, "smoke");
    combo.full.push(toFullRun(1, result));
    combo.frozen = freeze(1, result);
    writeJson(comboPath(slug, name), combo);
    writeJson(SERVED, served);
  }
  const r = combo.full[0];
  // Judge-only pass = one judge call per test, the same work as the judge part of a full run.
  const projection = projectTotal(r.costUsd, r.judgeUsd);
  writeJson(SMOKE, { at: new Date().toISOString(), slug, config: name, run: r, projectedTotalUsd: projection, budgetUsd: STABILITY.budgetUsd });
  console.log(
    `Smoke ${slug}/${name}: Total ${r.total.toFixed(1)} (O ${r.outcome.toFixed(1)} Q ${r.quality.toFixed(1)} E ${r.efficiency.toFixed(1)})\n` +
      `Cost ${usd(r.costUsd)} (executor ${usd(r.executorUsd)}, judge ${usd(r.judgeUsd)})\n` +
      `Projected A1 total: ${usd(projection)} of ${usd(STABILITY.budgetUsd)} cap -> ${projection < STABILITY.budgetUsd ? "OK to continue" : "STOP"}`,
  );
  return projection;
}

async function runCombo(c: (typeof combos)[number], fallback: { full: number; judge: number }) {
  const challenge = getChallenge(c.slug);
  const config = loadConfig(challenge, c.ref);
  const combo = loadCombo(c.slug, c.name);
  const save = () => {
    writeJson(comboPath(c.slug, c.name), combo);
    writeJson(SERVED, served);
  };
  const checkProjection = () => {
    const p = projectTotal(fallback.full, fallback.judge);
    if (p > STABILITY.budgetUsd) throw new BudgetExceededError(`Projected total ${usd(p)} exceeds cap ${usd(STABILITY.budgetUsd)}`);
  };

  for (let run = combo.full.length + 1; run <= STABILITY.n.full; run++) {
    checkProjection();
    const result = await withRetry(`${c.slug}/${c.name} full ${run}`, () => fullRun(challenge, config, c.name, run, "full"));
    combo.full.push(toFullRun(run, result));
    if (!combo.frozen) combo.frozen = freeze(run, result);
    save();
    console.log(`  ${c.slug}/${c.name} full ${run}: Total ${result.total.toFixed(1)} · ${usd(result.cost.totalUsd)} · spent ${usd(spentUsd())}`);
  }
  for (let run = combo.judgeOnly.length + 1; run <= STABILITY.n.judgeOnly; run++) {
    checkProjection();
    const r = await withRetry(`${c.slug}/${c.name} judge-only ${run}`, () => judgeOnlyRun(challenge, combo.frozen!, c.name, run));
    combo.judgeOnly.push(r);
    save();
    console.log(`  ${c.slug}/${c.name} judge-only ${run}: Quality ${r.quality.toFixed(2)} · ${usd(r.costUsd)} · spent ${usd(spentUsd())}`);
  }
}

async function all() {
  const smokeData = readJson<{ projectedTotalUsd: number; run: FullRun } | null>(SMOKE, null);
  if (!smokeData) throw new Error("Run `smoke` first");
  if (smokeData.projectedTotalUsd >= STABILITY.budgetUsd) throw new Error("Smoke projection is over the cap; not continuing");
  const fallback = { full: smokeData.run.costUsd, judge: smokeData.run.judgeUsd };
  console.log(`Start: spent ${usd(spentUsd())}, projected ${usd(projectTotal(fallback.full, fallback.judge))}`);

  // 3 combos at a time, each sequential inside (5 parallel tests per run) -> <= 15 concurrent calls.
  const queue = [...combos];
  const errors: unknown[] = [];
  await Promise.all(
    Array.from({ length: 3 }, async () => {
      for (let c = queue.shift(); c; c = queue.shift()) {
        try {
          await runCombo(c, fallback);
        } catch (err) {
          errors.push(err);
          if (err instanceof BudgetExceededError) queue.length = 0; // stop scheduling more work
          console.error(`  x ${c.slug}/${c.name}: ${(err as Error).message}`);
        }
      }
    }),
  );
  writeJson(SERVED, served);
  console.log(`Done: spent ${usd(spentUsd())} of ${usd(STABILITY.budgetUsd)}`);
  if (errors.length) process.exit(1);
}

const command = process.argv[2];
(command === "smoke" ? smoke() : command === "all" ? all() : Promise.reject(new Error("Usage: run.ts smoke|all"))).catch((err) => {
  writeJson(SERVED, served);
  console.error(err);
  process.exit(1);
});
