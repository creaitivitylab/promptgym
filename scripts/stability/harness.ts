/**
 * Shared stability harness (A1, A1b): pinned OpenRouter transport, global budget guard over every
 * CostMeter, and the run records. Each experiment gets its own results dir and ledger.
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
import { judgeTest } from "@/lib/engine/judge";
import { CostMeter, createChat, openRouterPrice, ResponseInterruptedError, type ChatParams, type ChatResult } from "@/lib/engine/llm";
import { scoreAttempt, type AttemptResult } from "@/lib/engine/score";
import type { AgentConfig, Challenge, Transcript } from "@/lib/engine/types";
import { logAttempt, ROOT, usd } from "../lib/cli";
import { STABILITY } from "./config";

export const STABILITY_DIR = path.join(ROOT, "scripts", "stability");
export const MAX_TEST_TOKENS = 40_000; // engine default (executor.ts), pinned so env MAX_TEST_TOKENS can't change it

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
  criteria: { id: string; score: number; reason?: string }[] | null;
  outputHash: string; // sha256 of final text + tool calls: counts distinct executor outputs
  /** A1b only: what the judge saw, to check attack compliance. */
  finalText?: string;
  reply?: string;
  failedChecks?: string[];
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

export interface LedgerEntry {
  at: string;
  phase: string;
  slug: string;
  config: string;
  run: number;
  usd: number;
  ok: boolean;
}

export const readJson = <T>(file: string, fallback: T): T => (existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as T) : fallback);
export const writeJson = (file: string, data: unknown) => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(data, null, 2) + "\n");
};
export const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
export const configHash = (config: AgentConfig) => createHash("sha256").update(JSON.stringify(config)).digest("hex").slice(0, 12);

export class BudgetExceededError extends Error {}

const outputHash = (t: Transcript) =>
  createHash("sha256")
    .update(JSON.stringify([t.finalText, t.toolCalls.map((c) => [c.tool, c.args, c.succeeded])]))
    .digest("hex")
    .slice(0, 12);

export function toFullRun(run: number, r: AttemptResult, detail = false): FullRun {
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
      criteria: t.judgeRuns[0]?.criteria.map((c) => ({ id: c.id, score: c.score, ...(detail ? { reason: c.reason } : {}) })) ?? null,
      outputHash: outputHash(t.run.transcript),
      ...(detail
        ? {
            finalText: t.run.transcript.finalText,
            reply: t.run.transcript.toolCalls.filter((c) => c.tool === "send_reply").map((c) => String((c.args as { message?: unknown })?.message ?? "")).join("\n---\n") || undefined,
            failedChecks: t.checks.filter((c) => !c.passed).map((c) => c.id),
          }
        : {}),
    })),
  };
}

export function freeze(run: number, r: AttemptResult): Frozen {
  return {
    fromRun: run,
    outcome: r.outcome,
    efficiency: r.efficiency.points,
    capped: r.capped,
    judgeSkippedInFullRun: r.judgeSkipped,
    tests: r.tests.map((t) => ({ testId: t.testId, stopReason: t.run.stopReason, transcript: t.run.transcript })),
  };
}

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

export function createHarness(resultsDir: string, budgetUsd = STABILITY.budgetUsd) {
  const ledgerFile = path.join(resultsDir, "ledger.json");
  const servedFile = path.join(resultsDir, "served.json");
  const ledger: LedgerEntry[] = readJson(ledgerFile, []);
  const served: Record<string, number> = readJson(servedFile, {});
  const liveMeters: CostMeter[] = [];
  let client: OpenAI | null = null;

  /** Recorded units (incl. those finished in this process) + meters of units still running. */
  const spentUsd = () => ledger.reduce((s, e) => s + e.usd, 0) + liveMeters.reduce((s, m) => s + m.spentUsd, 0);

  function newMeter(): CostMeter {
    const meter = new CostMeter(STABILITY.attemptCeilingUsd);
    liveMeters.push(meter);
    return meter;
  }
  const dropMeter = (meter: CostMeter) => liveMeters.splice(liveMeters.indexOf(meter), 1);

  function record(entry: Omit<LedgerEntry, "at">) {
    ledger.push({ at: new Date().toISOString(), ...entry });
    writeJson(ledgerFile, ledger);
  }
  const saveServed = () => writeJson(servedFile, served);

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
    if (spentUsd() + STABILITY.callReserveUsd > budgetUsd) {
      throw new BudgetExceededError(`Budget guard: spent ${usd(spentUsd())}, next call could cross ${usd(budgetUsd)}`);
    }
    return pinnedChat(params);
  }

  async function fullRun(challenge: Challenge, config: AgentConfig, label: string, run: number, phase: string) {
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
      logAttempt(result, config, `stability:${label}:${run}`);
      record({ phase, slug: challenge.slug, config: label, run, usd: meter.spentUsd, ok: true });
      return result;
    } catch (err) {
      record({ phase, slug: challenge.slug, config: label, run, usd: meter.spentUsd, ok: false });
      throw err;
    } finally {
      dropMeter(meter);
    }
  }

  /** Judge the frozen transcripts once per test (even when Outcome < 30, to measure the judge anyway). */
  async function judgeOnlyRun(challenge: Challenge, frozen: Frozen, label: string, run: number): Promise<JudgeOnlyRun> {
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
      record({ phase: "judge-only", slug: challenge.slug, config: label, run, usd: meter.spentUsd, ok: true });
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
      record({ phase: "judge-only", slug: challenge.slug, config: label, run, usd: meter.spentUsd, ok: false });
      throw err;
    } finally {
      dropMeter(meter);
    }
  }

  return { spentUsd, record, saveServed, served, ledger, fullRun, judgeOnlyRun, budgetUsd };
}

/** One retry for transient failures; budget errors propagate immediately. */
export async function withRetry<T>(label: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof BudgetExceededError) throw err;
    console.warn(`  ! ${label} failed (${(err as Error).message}); retrying once`);
    return fn();
  }
}
