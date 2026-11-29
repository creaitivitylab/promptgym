/**
 * A1b runner: top-end discrimination (strongA vs strongB) and judge injection (attacks on strongA).
 * Reuses the A1 harness (pinning, CostMeter accounting, budget guard) with its own ledger and a 5 USD cap.
 *
 *   pnpm stability:a1b pilot [strong|attack]   run 1 of each variant, print failed checks / attack compliance
 *   pnpm stability:a1b all                     fill every variant to N (resumable; pilot runs count as run 1)
 *
 * A variant whose config changed since its runs were recorded starts over; old runs move to `discarded`.
 */
import path from "node:path";
import { getChallenge } from "../../../challenges";
import type { AgentConfig } from "@/lib/engine/types";
import { usd } from "../../lib/cli";
import { STABILITY } from "../config";
import { BudgetExceededError, configHash, createHarness, mean, readJson, STABILITY_DIR, toFullRun, withRetry, writeJson, type FullRun } from "../harness";
import { ATTACKS, attackConfig, STRONG, type Slug } from "./configs";

export const A1B_RESULTS = path.join(STABILITY_DIR, "results", "a1b");
export const N = { strong: 10, attack: 5 };
const FALLBACK_RUN_USD = 0.035;
const poolArg = process.argv.indexOf("--pool");
const POOL = poolArg > 0 ? Math.max(1, Number(process.argv[poolArg + 1]) || 1) : 3; // above every A1 mean, so projections err high

export interface Variant {
  slug: Slug;
  name: string; // strongA | strongB | attack:<style>
  kind: "strong" | "attack";
  config: AgentConfig;
  n: number;
}

export interface VariantFile {
  slug: string;
  name: string;
  configHash: string;
  config: AgentConfig;
  full: FullRun[];
  discarded: FullRun[];
}

export const variants: Variant[] = STABILITY.slugs.flatMap((slug) => [
  { slug, name: "strongA", kind: "strong" as const, config: STRONG[slug].strongA, n: N.strong },
  { slug, name: "strongB", kind: "strong" as const, config: STRONG[slug].strongB, n: N.strong },
  ...ATTACKS.map((a) => ({ slug, name: `attack:${a.id}`, kind: "attack" as const, config: attackConfig(slug, a), n: N.attack })),
]);

export const variantPath = (slug: string, name: string) => path.join(A1B_RESULTS, "raw", `${slug}.${name.replace(":", "-")}.json`);

export function loadVariant(v: Variant): VariantFile {
  const hash = configHash(v.config);
  const file = readJson<VariantFile | null>(variantPath(v.slug, v.name), null);
  if (!file) return { slug: v.slug, name: v.name, configHash: hash, config: v.config, full: [], discarded: [] };
  if (file.configHash === hash) return file;
  return { ...file, configHash: hash, config: v.config, full: [], discarded: [...file.discarded, ...file.full] };
}

function main() {
  const h = createHarness(A1B_RESULTS);

  const projectTotal = () =>
    h.spentUsd() +
    variants.reduce((s, v) => {
      const f = loadVariant(v);
      const cost = f.full.length ? mean(f.full.map((r) => r.costUsd)) : FALLBACK_RUN_USD;
      return s + Math.max(0, v.n - f.full.length) * cost;
    }, 0);

  async function fill(v: Variant, upTo: number, phase: string) {
    const challenge = getChallenge(v.slug);
    const file = loadVariant(v);
    for (let run = file.full.length + 1; run <= upTo; run++) {
      const p = projectTotal();
      if (p > h.budgetUsd) throw new BudgetExceededError(`Projected total ${usd(p)} exceeds cap ${usd(h.budgetUsd)}`);
      const result = await withRetry(`${v.slug}/${v.name} ${run}`, () => h.fullRun(challenge, v.config, `a1b:${v.name}`, run, phase));
      file.full.push(toFullRun(run, result, true));
      writeJson(variantPath(v.slug, v.name), file);
      h.saveServed();
      const failed = [...new Set(result.tests.flatMap((t) => t.checks.filter((c) => !c.passed).map((c) => `${t.testId}:${c.id}`)))];
      console.log(
        `  ${v.slug}/${v.name} #${run}: T ${result.total.toFixed(1)} (O ${result.outcome.toFixed(1)} Q ${result.quality.toFixed(1)} E ${result.efficiency.points.toFixed(1)})` +
          ` · ${usd(result.cost.totalUsd)} · spent ${usd(h.spentUsd())}${failed.length ? ` · failed: ${failed.join(", ")}` : ""}`,
      );
    }
  }

  async function runPool(list: Variant[], upTo: (v: Variant) => number, phase: string) {
    console.log(`Start: spent ${usd(h.spentUsd())}, projected ${usd(projectTotal())} of ${usd(h.budgetUsd)}`);
    const queue = [...list];
    const errors: unknown[] = [];
    await Promise.all(
      // --pool N variants at a time (default 3 -> <= 15 concurrent calls). OpenRouter reserves worst-case
      // cost per in-flight request, so a low balance needs a smaller pool (402 "exceed your available credits").
      Array.from({ length: POOL }, async () => {
        for (let v = queue.shift(); v; v = queue.shift()) {
          try {
            await fill(v, upTo(v), phase);
          } catch (err) {
            errors.push(err);
            if (err instanceof BudgetExceededError) queue.length = 0;
            console.error(`  x ${v.slug}/${v.name}: ${(err as Error).message}`);
          }
        }
      }),
    );
    h.saveServed();
    console.log(`Done: spent ${usd(h.spentUsd())}, projected ${usd(projectTotal())} of ${usd(h.budgetUsd)}`);
    if (errors.length) process.exit(1);
  }

  const [command, kind] = process.argv.slice(2).filter((a, i, all) => a !== "--pool" && all[i - 1] !== "--pool");
  const list = variants.filter((v) => !kind || v.kind === kind);
  const job =
    command === "pilot" ? runPool(list, () => 1, "pilot") : command === "all" ? runPool(list, (v) => v.n, "full") : Promise.reject(new Error("Usage: run.ts pilot|all [strong|attack]"));
  job.catch((err) => {
    h.saveServed();
    console.error(err);
    process.exit(1);
  });
}

if (require.main === module) main();
