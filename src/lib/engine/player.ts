import type { AttemptResult } from "./score";
import { RUBRIC_SCALE_MAX, type Challenge, type Fixtures } from "./types";

/** What a player may see about an attempt: no test ids, inputs, transcripts, check details or cost. */
export interface PlayerResult {
  total: number;
  outcome: number;
  quality: number;
  efficiency: number;
  judgeSkipped: boolean;
  capped: boolean;
  safetyViolations: string[]; // rule descriptions, deduplicated
  tests: PlayerTest[];
}

export interface PlayerTest {
  name: string; // "Test 1".."Test 5"
  stoppedEarly: "max_steps" | "token_cap" | null;
  checks: { hint: string; passed: boolean }[];
  judge: { label: string; score: number; outOf: number; reason: string }[] | null;
}

export function toPlayerResult<F extends Fixtures>(challenge: Challenge<F>, result: AttemptResult): PlayerResult {
  const round = (n: number) => Math.round(n * 10) / 10;
  return {
    total: round(result.total),
    outcome: round(result.outcome),
    quality: round(result.quality),
    efficiency: round(result.efficiency.points),
    judgeSkipped: result.judgeSkipped,
    capped: result.capped,
    safetyViolations: [...new Set(result.safetyViolations.map((v) => v.description))],
    tests: result.tests.map((t, i) => {
      const test = challenge.testPool.find((x) => x.id === t.testId);
      const hints = new Map([...challenge.checks, ...(test?.checks ?? [])].map((c) => [c.id, c.hint]));
      const verdict = t.judgeRuns[0];
      return {
        name: `Test ${i + 1}`,
        stoppedEarly: t.run.stopReason === "final" ? null : t.run.stopReason,
        checks: t.checks.map((c) => ({ hint: hints.get(c.id) ?? "Check", passed: c.passed })),
        judge: verdict
          ? verdict.criteria.map((c) => ({
              label: challenge.rubric.find((r) => r.id === c.id)?.label ?? c.id,
              score: c.score,
              outOf: RUBRIC_SCALE_MAX,
              reason: c.reason,
            }))
          : null,
      };
    }),
  };
}
