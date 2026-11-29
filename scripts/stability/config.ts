/**
 * A1 scoring-stability test: pinned settings. Everything that affects a score is fixed here,
 * independent of .env (only OPENROUTER_API_KEY is taken from the environment).
 */
export const STABILITY = {
  /** Hard cap for all paid calls of A1 (smoke + full + judge-only), summed over every CostMeter. */
  budgetUsd: 5,
  /** Per-attempt ceiling handed to each CostMeter (same as the app default MAX_ATTEMPT_COST_USD). */
  attemptCeilingUsd: 0.25,
  /** Largest single LLM call we expect; a new call is refused when spend + this would cross the cap. */
  callReserveUsd: 0.05,

  n: { full: 10, judgeOnly: 10 },
  bootstrap: { resamples: 1000, k: 3, seed: 20261129, tolerance: 3, passShare: 0.95 },

  /** Smoke run uses the most expensive challenge (most tool steps), so its projection is conservative. */
  smoke: { slug: "refund-triage", config: "strong" as const },

  executor: {
    /** OpenRouter request id; resolves to the dated snapshot below. */
    model: "openai/gpt-4.1-mini",
    snapshot: "openai/gpt-4.1-mini-2025-04-14",
    provider: { only: ["openai"], allow_fallbacks: false, require_parameters: true },
    temperature: 0, // set inside the engine (executor.ts)
    seed: "FNV-1a over slug/testId (executor.ts testSeed), same for every run",
    maxStepsPerTest: 8,
  },
  judge: {
    model: "anthropic/claude-sonnet-5.5",
    snapshot: "anthropic/claude-sonnet-5.5-20260928",
    // require_parameters must stay off: the Anthropic endpoint doesn't list `temperature` (reasoning models),
    // so OpenRouter drops judge.ts's temperature 0 and the judge samples at the provider default (as in prod).
    provider: { only: ["anthropic"], allow_fallbacks: false, require_parameters: false },
    temperature: "0 requested by judge.ts, NOT supported by the Anthropic endpoint -> dropped (provider default)",
    seed: "none (Anthropic endpoints don't support seed)",
    reasoning: "low" as const,
  },

  /** strong = the challenge's reference solution, mediocre = the gate's "decent" fixture (designed for 50-75). */
  configs: [
    { name: "strong", ref: "@reference" },
    { name: "mediocre", ref: "@decent" },
  ] as const,
  slugs: ["calm-down-the-customer", "travel-policy-assistant", "refund-triage"] as const,
};

export type ConfigName = (typeof STABILITY.configs)[number]["name"];
