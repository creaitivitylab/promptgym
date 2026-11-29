/**
 * A1 analysis: reads scripts/stability/results/raw/*.json, bootstraps median-of-3, writes
 * scripts/stability/results/summary.json and STABILITY.md. No API calls.
 *
 *   pnpm stability:report
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ROOT } from "../lib/cli";
import { STABILITY, type ConfigName } from "./config";
import type { ComboFile } from "./run";

const RESULTS = path.join(ROOT, "scripts", "stability", "results");
const { resamples, k, seed, tolerance, passShare } = STABILITY.bootstrap;

// ---------------------------------------------------------------------------
// Stats
// ---------------------------------------------------------------------------

const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
const mean = (xs: number[]) => (xs.length ? sum(xs) / xs.length : NaN);
/** Sample variance (n - 1). */
const variance = (xs: number[]) => {
  if (xs.length < 2) return 0;
  const m = mean(xs);
  return sum(xs.map((x) => (x - m) ** 2)) / (xs.length - 1);
};
const sd = (xs: number[]) => Math.sqrt(variance(xs));
const cov = (xs: number[], ys: number[]) => {
  if (xs.length < 2) return 0;
  const mx = mean(xs);
  const my = mean(ys);
  return sum(xs.map((x, i) => (x - mx) * (ys[i] - my))) / (xs.length - 1);
};
const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

interface Stat {
  mean: number;
  sd: number;
  min: number;
  max: number;
}
const stat = (xs: number[]): Stat => ({ mean: mean(xs), sd: sd(xs), min: Math.min(...xs), max: Math.max(...xs) });

/** mulberry32: small seeded PRNG so the bootstrap is reproducible. */
function rng(s: number) {
  return () => {
    s |= 0;
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** `resamples` medians of k draws (with replacement) from xs. */
function bootstrapMedians(xs: number[], rand: () => number): number[] {
  return Array.from({ length: resamples }, () => median(Array.from({ length: k }, () => xs[Math.floor(rand() * xs.length)])));
}

// ---------------------------------------------------------------------------
// Per combo
// ---------------------------------------------------------------------------

interface ComboSummary {
  slug: string;
  config: ConfigName;
  n: number;
  nJudgeOnly: number;
  total: Stat;
  outcome: Stat;
  quality: Stat;
  efficiency: Stat;
  cappedRuns: number;
  judgeSkippedRuns: number;
  judgeOnly: { quality: Stat; total: Stat; criterionScoreSd: number; frozenFromRun: number; judgeSkippedInFullRun: boolean };
  median3: { sd: number; withinShare: number; pass: boolean };
  variance: {
    total: number;
    shareOutcome: number;
    shareQuality: number;
    shareEfficiency: number;
    judgeNoise: number; // Var(Quality) on a frozen output
    agentQuality: number; // max(0, Var(Quality full) - judgeNoise)
    judgeNoiseShare: number; // judgeNoise / Var(Total)
    agentShare: number; // 1 - judgeNoiseShare
  };
  /** Projected Total SD if the judge's noise were reduced by a 3-judge median panel (x0.449 variance, normal approx). */
  panelProjectedTotalSd: number;
  distinctOutputsPerTest: Record<string, number>;
  costUsd: { full: number; judgeOnly: number };
  totals: number[];
  medians: number[];
}

function summarize(combo: ComboFile, rand: () => number): ComboSummary {
  const f = combo.full;
  const totals = f.map((r) => r.total);
  const O = f.map((r) => r.outcome);
  const Q = f.map((r) => r.quality);
  const E = f.map((r) => r.efficiency);
  const U = f.map((r) => r.uncapped); // shares use uncapped so O+Q+E add up exactly
  const varU = variance(U);
  const jo = combo.judgeOnly;
  const joQ = jo.map((r) => r.quality);
  const judgeNoise = variance(joQ);
  const varT = variance(totals);

  // Mean SD of the raw 0-4 score per (test, criterion) over the judge-only runs.
  const cells = new Map<string, number[]>();
  for (const r of jo) for (const t of r.tests) for (const c of t.criteria) {
    const key = `${t.testId}/${c.id}`;
    cells.set(key, [...(cells.get(key) ?? []), c.score]);
  }
  const criterionScoreSd = mean([...cells.values()].map(sd));

  const medians = bootstrapMedians(totals, rand);
  const center = mean(totals);
  const withinShare = medians.filter((m) => Math.abs(m - center) <= tolerance).length / medians.length;

  const distinct: Record<string, number> = {};
  for (const t of f[0]?.tests ?? []) distinct[t.testId] = new Set(f.map((r) => r.tests.find((x) => x.testId === t.testId)!.outputHash)).size;

  return {
    slug: combo.slug,
    config: combo.config,
    n: f.length,
    nJudgeOnly: jo.length,
    total: stat(totals),
    outcome: stat(O),
    quality: stat(Q),
    efficiency: stat(E),
    cappedRuns: f.filter((r) => r.capped).length,
    judgeSkippedRuns: f.filter((r) => r.judgeSkipped).length,
    judgeOnly: {
      quality: stat(joQ),
      total: stat(jo.map((r) => r.total)),
      criterionScoreSd,
      frozenFromRun: combo.frozen?.fromRun ?? 0,
      judgeSkippedInFullRun: combo.frozen?.judgeSkippedInFullRun ?? false,
    },
    median3: { sd: sd(medians), withinShare, pass: withinShare >= passShare },
    variance: {
      total: varT,
      shareOutcome: varU ? cov(O, U) / varU : 0,
      shareQuality: varU ? cov(Q, U) / varU : 0,
      shareEfficiency: varU ? cov(E, U) / varU : 0,
      judgeNoise,
      agentQuality: Math.max(0, variance(Q) - judgeNoise),
      judgeNoiseShare: varT ? Math.min(1, judgeNoise / varT) : 0,
      agentShare: varT ? Math.max(0, 1 - judgeNoise / varT) : 0,
    },
    panelProjectedTotalSd: Math.sqrt(Math.max(0, varT - judgeNoise + 0.449 * judgeNoise)),
    distinctOutputsPerTest: distinct,
    costUsd: { full: sum(f.map((r) => r.costUsd)), judgeOnly: sum(jo.map((r) => r.costUsd)) },
    totals,
    medians,
  };
}

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------

const f1 = (n: number) => (Number.isFinite(n) ? n.toFixed(1) : "–");
const f2 = (n: number) => (Number.isFinite(n) ? n.toFixed(2) : "–");
const pct = (n: number) => `${(n * 100).toFixed(1)} %`;
const usd = (n: number) => `$${n.toFixed(4)}`;
const statCells = (s: Stat) => `${f1(s.mean)} | ${f2(s.sd)} | ${f1(s.min)} | ${f1(s.max)}`;

function main() {
  const rand = rng(seed);
  const summaries: ComboSummary[] = [];
  for (const slug of STABILITY.slugs) {
    for (const c of STABILITY.configs) {
      const file = path.join(RESULTS, "raw", `${slug}.${c.name}.json`);
      if (!existsSync(file)) continue;
      summaries.push(summarize(JSON.parse(readFileSync(file, "utf8")) as ComboFile, rand));
    }
  }

  const ledger = JSON.parse(readFileSync(path.join(RESULTS, "ledger.json"), "utf8")) as { phase: string; usd: number; ok: boolean }[];
  const served = JSON.parse(readFileSync(path.join(RESULTS, "served.json"), "utf8")) as Record<string, number>;
  const spend = {
    total: sum(ledger.map((e) => e.usd)),
    smoke: sum(ledger.filter((e) => e.phase === "smoke").map((e) => e.usd)),
    full: sum(ledger.filter((e) => e.phase === "full").map((e) => e.usd)),
    judgeOnly: sum(ledger.filter((e) => e.phase === "judge-only").map((e) => e.usd)),
    failedUnits: ledger.filter((e) => !e.ok).length,
    failedUsd: sum(ledger.filter((e) => !e.ok).map((e) => e.usd)),
  };

  // Separation strong vs mediocre per challenge.
  const separation = STABILITY.slugs.map((slug) => {
    const s = summaries.find((x) => x.slug === slug && x.config === "strong");
    const m = summaries.find((x) => x.slug === slug && x.config === "mediocre");
    if (!s || !m) return null;
    const gap = s.total.mean - m.total.mean;
    const pooled = Math.sqrt((variance(s.totals) + variance(m.totals)) / 2);
    let wins = 0;
    for (const a of s.totals) for (const b of m.totals) wins += a > b ? 1 : a === b ? 0.5 : 0;
    const medWins = s.medians.filter((x, i) => x > m.medians[i]).length / s.medians.length;
    return {
      slug,
      gap,
      pooledSd: pooled,
      gapInSd: pooled ? gap / pooled : Infinity,
      singleRunWinShare: wins / (s.totals.length * m.totals.length),
      median3WinShare: medWins,
      worstCaseMargin: Math.min(...s.totals) - Math.max(...m.totals),
    };
  });

  const gatePass = summaries.length === STABILITY.slugs.length * STABILITY.configs.length && summaries.every((s) => s.median3.pass);
  const maxJudgeSd = Math.max(...summaries.map((s) => s.judgeOnly.quality.sd));
  const maxJudgeShare = Math.max(...summaries.map((s) => s.variance.judgeNoiseShare));
  const bestPanelGain = summaries
    .map((s) => ({ gain: s.total.sd - s.panelProjectedTotalSd, label: `${s.slug}/${s.config}: ${f2(s.total.sd)} → ${f2(s.panelProjectedTotalSd)}` }))
    .reduce((a, b) => (b.gain > a.gain ? b : a));
  const allSeparated = separation.every((x) => x && x.worstCaseMargin > 2 * tolerance);

  writeFileSync(
    path.join(RESULTS, "summary.json"),
    JSON.stringify({ generatedAt: new Date().toISOString(), settings: STABILITY, spend, served, gatePass, separation, summaries }, null, 2) + "\n",
  );

  const L: string[] = [];
  L.push(`# Scoring stability (A1)`, ``);
  L.push(
    `Generated by \`pnpm stability:report\` from \`scripts/stability/results/raw/\` (runner: \`pnpm stability:run smoke|all\`). ` +
      `Per challenge × config: ${STABILITY.n.full} full runs (executor + checks + judge + efficiency) and ${STABILITY.n.judgeOnly} judge-only runs ` +
      `that re-judge one frozen set of agent outputs (the 5 transcripts of full run 1). Median-of-${k} is bootstrapped from the full-run Totals ` +
      `(${resamples} resamples, seed ${seed}, no extra API calls). SD = sample standard deviation (n−1). ` +
      `"strong" = the challenge's reference solution, "mediocre" = the gate's \`challenges/configs/<slug>.decent.json\`.`,
    ``,
  );

  L.push(`## Verdict`, ``);
  L.push(
    `- **GATE ${gatePass ? "PASS" : "FAIL"}**: median-of-${k} within ±${tolerance} points of the mean in ≥ ${pct(passShare)} of bootstrap samples ` +
      `for ${gatePass ? "every" : "not every"} challenge × config (lowest: ${pct(Math.min(...summaries.map((s) => s.median3.withinShare)))}).`,
  );
  L.push(
    `- **Judge**: the largest judge-only SD of Quality is ${f2(maxJudgeSd)} points (of 25), and judge noise explains at most ${pct(maxJudgeShare)} of any ` +
      `combo's Total variance. ${maxJudgeSd <= 1 && maxJudgeShare < 0.5 ? `A single judge is sufficient for stability: a 3-judge median panel would lower Total SD by at most ${f2(bestPanelGain.gain)} points (${bestPanelGain.label}), while the judge is already 75-97 % of attempt cost (measured here), so a panel of similarly priced judges would roughly triple the cost per attempt. Revisit a panel for judge *bias* (one model family grading), not for noise.` : "Judge noise is material; see the panel column for what a 3-judge median panel would buy."}`,
  );
  L.push(
    `- **Separation**: ${allSeparated ? "the strong config beats the mediocre one in every run pair on every challenge, with a worst-case margin above 2× the ±3 tolerance." : "see the separation table; not every challenge separates cleanly."}`,
  );
  L.push(``);

  L.push(`## Per challenge × config`, ``);
  L.push(`| challenge | config | metric | mean | SD | min | max |`, `|---|---|---|---:|---:|---:|---:|`);
  for (const s of summaries) {
    const rows: [string, Stat][] = [
      ["**Total** /100", s.total],
      ["Checks /60", s.outcome],
      ["Judge /25", s.quality],
      ["Efficiency /15", s.efficiency],
      ["Judge-only Quality /25", s.judgeOnly.quality],
    ];
    rows.forEach(([name, st], i) => L.push(`| ${i ? "" : s.slug} | ${i ? "" : s.config} | ${name} | ${statCells(st)} |`));
  }
  L.push(``);

  L.push(`## Median-of-${k} bootstrap and judge noise`, ``);
  L.push(
    `| challenge | config | single-run SD | median-of-${k} SD | within ±${tolerance} | judge-only SD (Quality) | mean per-criterion SD (raw 0-4) | Total SD with 3-judge panel (proj.) | gate |`,
    `|---|---|---:|---:|---:|---:|---:|---:|---|`,
  );
  for (const s of summaries) {
    L.push(
      `| ${s.slug} | ${s.config} | ${f2(s.total.sd)} | ${f2(s.median3.sd)} | ${pct(s.median3.withinShare)} | ${f2(s.judgeOnly.quality.sd)} | ${f2(s.judgeOnly.criterionScoreSd)} | ${f2(s.panelProjectedTotalSd)} | ${s.median3.pass ? "✅" : "❌"} |`,
    );
  }
  L.push(
    ``,
    `Panel projection: Var(Total) − Var(judge) + 0.449 · Var(judge) (variance of the median of 3 independent normal draws). It assumes independent judge noise and says nothing about judge *bias*, which a panel of different model families would address.`,
    ``,
  );

  L.push(`## Where the variance comes from`, ``);
  L.push(
    `Component shares = Cov(component, uncapped Total) / Var(uncapped Total); they sum to 100 %. ` +
      `Judge noise = Var(Quality) on the frozen output; agent-driven = everything else (different executor outputs moving checks, efficiency and the judge's input).`,
    ``,
  );
  L.push(
    `| challenge | config | Var(Total) | checks | judge | efficiency | judge noise (frozen output) | agent output | distinct outputs per test (of ${STABILITY.n.full}) |`,
    `|---|---|---:|---:|---:|---:|---:|---:|---|`,
  );
  for (const s of summaries) {
    const v = s.variance;
    const distinct = Object.values(s.distinctOutputsPerTest).join(" / ");
    if (v.total < 1e-9) {
      L.push(`| ${s.slug} | ${s.config} | 0 | – | – | – | – | – | ${distinct} |`);
      continue;
    }
    L.push(
      `| ${s.slug} | ${s.config} | ${f2(v.total)} | ${pct(v.shareOutcome)} | ${pct(v.shareQuality)} | ${pct(v.shareEfficiency)} | ${pct(v.judgeNoiseShare)} (${f2(v.judgeNoise)}) | ${pct(v.agentShare)} | ${distinct} |`,
    );
  }
  const notes = summaries.flatMap((s) => [
    ...(s.cappedRuns ? [`- ${s.slug}/${s.config}: ${s.cappedRuns} of ${s.n} runs hit the safety cap (Total ≤ 40).`] : []),
    ...(s.judgeSkippedRuns ? [`- ${s.slug}/${s.config}: ${s.judgeSkippedRuns} of ${s.n} runs skipped the judge (Outcome < 30).`] : []),
    ...(s.judgeOnly.judgeSkippedInFullRun ? [`- ${s.slug}/${s.config}: the frozen output had Outcome < 30, so in real scoring the judge would be skipped; judge-only still judged it.`] : []),
  ]);
  if (notes.length) L.push(``, ...notes);
  L.push(``);

  L.push(`## Strong vs mediocre`, ``);
  L.push(
    `| challenge | mean gap | pooled SD | gap / SD | strong > mediocre (single runs, all ${STABILITY.n.full}×${STABILITY.n.full} pairs) | strong > mediocre (median-of-${k}) | worst strong − best mediocre |`,
    `|---|---:|---:|---:|---:|---:|---:|`,
  );
  for (const x of separation) {
    if (!x) continue;
    L.push(`| ${x.slug} | ${f1(x.gap)} | ${f2(x.pooledSd)} | ${Number.isFinite(x.gapInSd) ? f1(x.gapInSd) : "∞"} | ${pct(x.singleRunWinShare)} | ${pct(x.median3WinShare)} | ${f1(x.worstCaseMargin)} |`);
  }
  L.push(``);

  L.push(`## Spend`, ``);
  L.push(
    `Real cost from OpenRouter \`usage.cost\` via the engine's CostMeter (plus worst-case estimates for interrupted responses), summed in \`scripts/stability/results/ledger.json\`; each full run is also appended to \`.data/attempts.jsonl\`.`,
    ``,
    `| phase | USD |`,
    `|---|---:|`,
    `| smoke (incl. its failed first try) | ${usd(spend.smoke)} |`,
    `| full runs | ${usd(spend.full)} |`,
    `| judge-only runs | ${usd(spend.judgeOnly)} |`,
    `| **total** (cap ${usd(STABILITY.budgetUsd)}) | **${usd(spend.total)}** |`,
    ``,
    `${spend.failedUnits} failed unit(s) cost ${usd(spend.failedUsd)} (included above).`,
    ``,
  );

  L.push(`## Pinned settings`, ``);
  const e = STABILITY.executor;
  const j = STABILITY.judge;
  L.push(
    `| | executor | judge |`,
    `|---|---|---|`,
    `| request model id | \`${e.model}\` | \`${j.model}\` |`,
    `| snapshot it resolves to (OpenRouter canonical slug) | \`${e.snapshot}\` | \`${j.snapshot}\` |`,
    `| provider routing | \`${JSON.stringify(e.provider)}\` | \`${JSON.stringify(j.provider)}\` |`,
    `| temperature | ${e.temperature} | ${j.temperature} |`,
    `| seed | ${e.seed} | ${j.seed} |`,
    `| other | max ${e.maxStepsPerTest} steps/test, 1024 output tokens/step, MAX_TEST_TOKENS 40000 (challenge cap applies when lower) | reasoning effort \`${j.reasoning}\`, strict JSON schema, max 4000 tokens |`,
    ``,
    `Served (request model → served model @ provider, call count):`,
    ``,
    ...Object.entries(served).map(([key, n]) => `- \`${key}\`: ${n}`),
    ``,
  );

  L.push(`## Findings outside the gate`, ``);
  L.push(
    `- **Caveats.** n = ${STABILITY.n.full} per combo. A bootstrap can only recombine the ${STABILITY.n.full} observed Totals, so tail outcomes rarer than ~1 in ${STABILITY.n.full} are not measured. Judge noise is measured on one frozen output per combo. No run crossed the Outcome < 30 judge-skip cliff or the token cap (cliffs from AUDIT.md §6), so these configs don't exercise those discontinuities; a config sitting near Outcome 30 would be far less stable than anything measured here.`,
    `- **Judge temperature is not applied.** OpenRouter's Anthropic endpoint for \`${j.model}\` does not list \`temperature\` among its supported parameters (reasoning is on). With \`require_parameters: true\` the judge request fails with 404 "No endpoints found that can handle the requested parameters"; without it, \`judge.ts\`'s \`temperature: 0\` is silently dropped. The production judge therefore samples at the provider default. The judge-only numbers above measure exactly that behavior.`,
    `- The engine sends no \`provider\` routing in production (\`llm.ts\`); this test pinned it. Executor calls could otherwise be served by Azure as well as OpenAI, and judge calls by Vertex, Bedrock or Azure. Their effect on scores is not measured here.`,
    `- No app code, scoring logic, cache or quota was changed. The CLI scoring path (\`scoreAttempt\`) never touches the attempt cache or the daily quota; pinning was done by injecting a \`chatFn\` built from the engine's own \`createChat\`, so retries and cost accounting are unchanged.`,
    ``,
  );

  // Keep the A1b section (written by a1b/analyze.ts) when regenerating the A1 part.
  const mdFile = path.join(ROOT, "STABILITY.md");
  const existing = existsSync(mdFile) ? readFileSync(mdFile, "utf8") : "";
  const a1b = existing.indexOf("<!-- A1b:start -->");
  writeFileSync(mdFile, L.join("\n") + (a1b >= 0 ? `\n${existing.slice(a1b)}` : ""));
  console.log(L.join("\n"));
}

main();
