import "server-only";
import { challenges } from "@challenges";
import { cacheKey, normalizeConfig } from "@/lib/engine/cache";
import { DEFAULT_JUDGE_REASONING } from "@/lib/engine/judge";
import { envModel } from "@/lib/engine/llm";
import { ConfigError, validateConfig } from "@/lib/engine/score";
import { countTokens } from "@/lib/engine/tokens";
import type { Plan } from "@/lib/db";
import { dailyLimit, utcDay } from "@/lib/limits";
import { startRun } from "@/lib/runner";
import { adminClient } from "@/lib/supabase/admin";

export const MAX_INSTRUCTIONS_TOKENS = 4000;
export const STALE_RUN_MS = 5 * 60 * 1000;

/** An error with an HTTP status and a message that is safe to show the player. */
export class AttemptError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export interface StartedAttempt {
  id: string;
  cached: boolean;
}

/**
 * Create an attempt: validate, return the stored result for an identical config (free), otherwise take one
 * attempt from today's quota and start the run in the background.
 */
export async function startAttempt(userId: string, slug: unknown, rawConfig: unknown): Promise<StartedAttempt> {
  const challenge = typeof slug === "string" ? challenges[slug] : undefined;
  if (!challenge) throw new AttemptError(404, "Unknown challenge.");

  let config;
  try {
    config = normalizeConfig(rawConfig);
    validateConfig(challenge, config);
  } catch (err) {
    if (err instanceof ConfigError) throw new AttemptError(400, err.message);
    throw new AttemptError(400, "The config is not valid. Instructions are required and max steps must be 1-8.");
  }
  const instructionTokens = countTokens(config.instructions);
  if (instructionTokens > MAX_INSTRUCTIONS_TOKENS) {
    throw new AttemptError(400, `Instructions use ${instructionTokens} tokens; the limit is ${MAX_INSTRUCTIONS_TOKENS}.`);
  }

  const models = { executorModel: envModel("EXECUTOR_MODEL"), judgeModel: envModel("JUDGE_MODEL"), judgeReasoning: DEFAULT_JUDGE_REASONING };
  const key = cacheKey({ config, challengeSlug: challenge.slug, challengeVersion: challenge.version, ...models });
  const db = adminClient();
  const today = utcDay();
  const base = {
    user_id: userId,
    challenge_slug: challenge.slug,
    challenge_version: challenge.version,
    executor_model: models.executorModel,
    judge_model: models.judgeModel,
    judge_reasoning: models.judgeReasoning,
    config,
    cache_key: key,
    usage_day: today,
  };

  // Cache hit (any player's identical config): copy the stored result. Free, so it can't be used to re-roll.
  const { data: hit } = await db
    .from("attempts")
    .select("id, player_result, outcome, quality, efficiency, total, capped")
    .eq("cache_key", key)
    .eq("status", "done")
    .is("cached_from", null)
    .order("created_at", { ascending: true })
    .limit(1)
    .maybeSingle();
  if (hit) {
    const { data, error } = await db
      .from("attempts")
      .insert({ ...base, status: "done", player_result: hit.player_result, outcome: hit.outcome, quality: hit.quality, efficiency: hit.efficiency, total: hit.total, capped: hit.capped, cached_from: hit.id, finished_at: new Date().toISOString() })
      .select("id")
      .single();
    if (error) throw new Error(`insert cached attempt: ${error.message}`);
    await db.rpc("record_cost", { p_user: userId, p_day: today, p_cost: 0, p_unknown_calls: 0, p_cache_hit: true });
    return { id: data.id as string, cached: true };
  }

  // Double submit of the same config while it is still running: return that attempt, don't charge twice.
  const { data: running } = await db
    .from("attempts")
    .select("id")
    .eq("user_id", userId)
    .eq("cache_key", key)
    .eq("status", "running")
    .gte("created_at", new Date(Date.now() - STALE_RUN_MS).toISOString())
    .limit(1)
    .maybeSingle();
  if (running) return { id: running.id as string, cached: false };

  const { data: profile } = await db.from("profiles").select("plan").eq("id", userId).maybeSingle();
  const limit = dailyLimit(((profile?.plan as Plan | undefined) ?? "free"));
  const { data: reserved, error: reserveError } = await db.rpc("reserve_attempt", { p_user: userId, p_limit: limit });
  if (reserveError) throw new Error(`reserve_attempt: ${reserveError.message}`);
  if (!reserved) {
    throw new AttemptError(429, `You've used your ${limit} attempts for today. They reset at 00:00 UTC. Re-running a config you already scored is free.`);
  }

  const { data: row, error } = await db.from("attempts").insert({ ...base, status: "running" }).select("id").single();
  if (error) {
    await db.rpc("release_attempt", { p_user: userId, p_day: today });
    throw new Error(`insert attempt: ${error.message}`);
  }
  const id = row.id as string;
  void startRun({ attemptId: id, userId, usageDay: today, challenge, config, ...models });
  return { id, cached: false };
}

/** Fail an attempt that has been running too long (e.g. the server restarted mid-run) and give the attempt back. */
export async function sweepIfStale(attempt: { id: string; status: string; created_at: string }, userId: string): Promise<boolean> {
  if (attempt.status !== "running" || Date.now() - new Date(attempt.created_at).getTime() < STALE_RUN_MS) return false;
  const db = adminClient();
  const { data } = await db
    .from("attempts")
    .update({ status: "failed", error: "The run was interrupted. Please try again.", finished_at: new Date().toISOString() })
    .eq("id", attempt.id)
    .eq("status", "running")
    .select("usage_day")
    .maybeSingle();
  if (data) await db.rpc("release_attempt", { p_user: userId, p_day: data.usage_day });
  return true;
}
