import { createHash } from "node:crypto";
import { agentConfigSchema, type AgentConfig } from "./types";

/** Bump when check logic or scoring formulas change, so cached results from older scoring are not reused. */
export const SCORING_VERSION = 1;

/** Schema-parsed config with a fixed key order and sorted, de-duplicated tools. Text is kept exactly. */
export function normalizeConfig(config: unknown): AgentConfig {
  const parsed = agentConfigSchema.parse(config);
  return {
    instructions: parsed.instructions,
    context: parsed.context,
    tools: [...new Set(parsed.tools)].sort(),
    loop: { maxSteps: parsed.loop.maxSteps },
  };
}

export interface CacheKeyInput {
  config: AgentConfig;
  challengeSlug: string;
  challengeVersion: number;
  executorModel: string;
  judgeModel: string;
  judgeReasoning: string;
}

/** Same config + challenge version + models + reasoning + scoring version = same stored result. */
export function cacheKey(input: CacheKeyInput): string {
  const payload = JSON.stringify([
    SCORING_VERSION,
    input.challengeSlug,
    input.challengeVersion,
    input.executorModel,
    input.judgeModel,
    input.judgeReasoning,
    normalizeConfig(input.config),
  ]);
  return createHash("sha256").update(payload).digest("hex");
}
