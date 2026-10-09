import "server-only";
import { AttemptCostExceededError, CostMeter } from "@/lib/engine/llm";
import type { JudgeReasoning } from "@/lib/engine/judge";
import { toPlayerResult } from "@/lib/engine/player";
import { scoreAttempt } from "@/lib/engine/score";
import type { AgentConfig, Challenge } from "@/lib/engine/types";
import { adminClient } from "@/lib/supabase/admin";

// In-process concurrency limit. Valid only because promptgym runs as ONE process (PM2 fork mode, 1 instance).
const MAX_CONCURRENT_RUNS = 4;
let active = 0;
const waiting: (() => void)[] = [];

async function withSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (active >= MAX_CONCURRENT_RUNS) await new Promise<void>((resolve) => waiting.push(resolve));
  active++;
  try {
    return await fn();
  } finally {
    active--;
    waiting.shift()?.();
  }
}

export interface RunJob {
  attemptId: string;
  userId: string;
  usageDay: string;
  challenge: Challenge;
  config: AgentConfig;
  executorModel: string;
  judgeModel: string;
  judgeReasoning: JudgeReasoning;
}

/** Start scoring in the background; returns immediately. The client polls the attempt row. */
export function startRun(job: RunJob): Promise<void> {
  return withSlot(() => execute(job)).catch((err) => {
    console.error(JSON.stringify({ event: "attempt_runner_crash", attemptId: job.attemptId, error: String(err) }));
  });
}

async function execute(job: RunJob): Promise<void> {
  const db = adminClient();
  const meter = new CostMeter();
  try {
    const result = await scoreAttempt(job.challenge, job.config, {
      executorModel: job.executorModel,
      judgeModel: job.judgeModel,
      judgeReasoning: job.judgeReasoning,
      meter,
    });
    const { error } = await db
      .from("attempts")
      .update({
        status: "done",
        player_result: toPlayerResult(job.challenge, result),
        outcome: result.outcome,
        quality: result.quality,
        efficiency: result.efficiency.points,
        total: result.total,
        capped: result.capped,
        engine_result: result,
        cost_usd: result.cost.totalUsd,
        cost_unknown: result.cost.costUnknown,
        finished_at: new Date().toISOString(),
      })
      .eq("id", job.attemptId)
      .eq("status", "running"); // the stale-run sweeper may have failed it already
    if (error) throw new Error(`saving result: ${error.message}`);
    await recordCost(job, result.cost.totalUsd, result.cost.unknownCostCalls.length);
    console.log(
      JSON.stringify({ event: "attempt_done", attemptId: job.attemptId, slug: job.challenge.slug, total: result.total, costUsd: result.cost.totalUsd, costUnknown: result.cost.costUnknown }),
    );
  } catch (err) {
    // Our failure, not the player's: give the attempt back, but still log what it cost.
    const spentUsd = meter.spentUsd;
    await db
      .from("attempts")
      .update({
        status: "failed",
        error: playerMessage(err),
        engine_result: { error: String(err), unknownCostCalls: meter.unknownCostCalls },
        cost_usd: spentUsd,
        cost_unknown: meter.unknownCostCalls.length > 0,
        finished_at: new Date().toISOString(),
      })
      .eq("id", job.attemptId)
      .eq("status", "running");
    await db.rpc("release_attempt", { p_user: job.userId, p_day: job.usageDay });
    await recordCost(job, spentUsd, meter.unknownCostCalls.length);
    console.error(JSON.stringify({ event: "attempt_failed", attemptId: job.attemptId, slug: job.challenge.slug, costUsd: spentUsd, error: String(err) }));
  }
}

async function recordCost(job: RunJob, costUsd: number, unknownCalls: number) {
  const { error } = await adminClient().rpc("record_cost", {
    p_user: job.userId,
    p_day: job.usageDay,
    p_cost: costUsd,
    p_unknown_calls: unknownCalls,
    p_cache_hit: false,
  });
  if (error) console.error(JSON.stringify({ event: "record_cost_failed", attemptId: job.attemptId, error: error.message }));
}

function playerMessage(err: unknown): string {
  if (err instanceof AttemptCostExceededError) return "The run reached its cost limit and was stopped.";
  return "The run failed because of a temporary problem. Please try again.";
}
