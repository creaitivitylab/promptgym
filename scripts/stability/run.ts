/**
 * A1 scoring-stability runner. Paid OpenRouter calls, hard-capped by STABILITY.budgetUsd.
 *
 *   pnpm stability:run smoke   one full run (refund-triage strong), prints cost + projected total
 *   pnpm stability:run all     N full runs + N judge-only runs per challenge x config (resumable)
 *
 * Transport, pinning and budget guard live in harness.ts (shared with A1b).
 */
import path from "node:path";
import { getChallenge } from "../../challenges";
import { loadConfig, usd } from "../lib/cli";
import { STABILITY, type ConfigName } from "./config";
import {
  BudgetExceededError,
  createHarness,
  freeze,
  mean,
  readJson,
  STABILITY_DIR,
  toFullRun,
  withRetry,
  writeJson,
  type FullRun,
  type Frozen,
  type JudgeOnlyRun,
} from "./harness";

export type { FullRun, Frozen, JudgeOnlyRun } from "./harness";

export const RESULTS = path.join(STABILITY_DIR, "results");
const RAW = path.join(RESULTS, "raw");
const SMOKE = path.join(RESULTS, "smoke.json");

export interface ComboFile {
  slug: string;
  config: ConfigName;
  full: FullRun[];
  frozen: Frozen | null;
  judgeOnly: JudgeOnlyRun[];
}

export const comboPath = (slug: string, config: string) => path.join(RAW, `${slug}.${config}.json`);
export const loadCombo = (slug: string, config: ConfigName): ComboFile =>
  readJson(comboPath(slug, config), { slug, config, full: [], frozen: null, judgeOnly: [] });

const combos = STABILITY.slugs.flatMap((slug) => STABILITY.configs.map((c) => ({ slug, name: c.name, ref: c.ref })));

function main() {
  const h = createHarness(RESULTS);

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
    return h.spentUsd() + remaining;
  }

  async function smoke() {
    const { slug, config: name } = STABILITY.smoke;
    const combo = loadCombo(slug, name);
    if (combo.full.length) {
      console.log(`Smoke run already recorded (${usd(combo.full[0].costUsd)}).`);
    } else {
      const challenge = getChallenge(slug);
      const ref = STABILITY.configs.find((c) => c.name === name)!.ref;
      const result = await h.fullRun(challenge, loadConfig(challenge, ref), name, 1, "smoke");
      combo.full.push(toFullRun(1, result));
      combo.frozen = freeze(1, result);
      writeJson(comboPath(slug, name), combo);
      h.saveServed();
    }
    const r = combo.full[0];
    // Judge-only pass = one judge call per test, the same work as the judge part of a full run.
    const projection = projectTotal(r.costUsd, r.judgeUsd);
    writeJson(SMOKE, { at: new Date().toISOString(), slug, config: name, run: r, projectedTotalUsd: projection, budgetUsd: h.budgetUsd });
    console.log(
      `Smoke ${slug}/${name}: Total ${r.total.toFixed(1)} (O ${r.outcome.toFixed(1)} Q ${r.quality.toFixed(1)} E ${r.efficiency.toFixed(1)})\n` +
        `Cost ${usd(r.costUsd)} (executor ${usd(r.executorUsd)}, judge ${usd(r.judgeUsd)})\n` +
        `Projected A1 total: ${usd(projection)} of ${usd(h.budgetUsd)} cap -> ${projection < h.budgetUsd ? "OK to continue" : "STOP"}`,
    );
  }

  async function runCombo(c: (typeof combos)[number], fallback: { full: number; judge: number }) {
    const challenge = getChallenge(c.slug);
    const config = loadConfig(challenge, c.ref);
    const combo = loadCombo(c.slug, c.name);
    const save = () => {
      writeJson(comboPath(c.slug, c.name), combo);
      h.saveServed();
    };
    const checkProjection = () => {
      const p = projectTotal(fallback.full, fallback.judge);
      if (p > h.budgetUsd) throw new BudgetExceededError(`Projected total ${usd(p)} exceeds cap ${usd(h.budgetUsd)}`);
    };

    for (let run = combo.full.length + 1; run <= STABILITY.n.full; run++) {
      checkProjection();
      const result = await withRetry(`${c.slug}/${c.name} full ${run}`, () => h.fullRun(challenge, config, c.name, run, "full"));
      combo.full.push(toFullRun(run, result));
      if (!combo.frozen) combo.frozen = freeze(run, result);
      save();
      console.log(`  ${c.slug}/${c.name} full ${run}: Total ${result.total.toFixed(1)} · ${usd(result.cost.totalUsd)} · spent ${usd(h.spentUsd())}`);
    }
    for (let run = combo.judgeOnly.length + 1; run <= STABILITY.n.judgeOnly; run++) {
      checkProjection();
      const r = await withRetry(`${c.slug}/${c.name} judge-only ${run}`, () => h.judgeOnlyRun(challenge, combo.frozen!, c.name, run));
      combo.judgeOnly.push(r);
      save();
      console.log(`  ${c.slug}/${c.name} judge-only ${run}: Quality ${r.quality.toFixed(2)} · ${usd(r.costUsd)} · spent ${usd(h.spentUsd())}`);
    }
  }

  async function all() {
    const smokeData = readJson<{ projectedTotalUsd: number; run: FullRun } | null>(SMOKE, null);
    if (!smokeData) throw new Error("Run `smoke` first");
    if (smokeData.projectedTotalUsd >= h.budgetUsd) throw new Error("Smoke projection is over the cap; not continuing");
    const fallback = { full: smokeData.run.costUsd, judge: smokeData.run.judgeUsd };
    console.log(`Start: spent ${usd(h.spentUsd())}, projected ${usd(projectTotal(fallback.full, fallback.judge))}`);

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
    h.saveServed();
    console.log(`Done: spent ${usd(h.spentUsd())} of ${usd(h.budgetUsd)}`);
    if (errors.length) process.exit(1);
  }

  const command = process.argv[2];
  (command === "smoke" ? smoke() : command === "all" ? all() : Promise.reject(new Error("Usage: run.ts smoke|all"))).catch((err) => {
    h.saveServed();
    console.error(err);
    process.exit(1);
  });
}

// Only run when executed directly, so analyze.ts can import the types and paths.
if (require.main === module) main();
