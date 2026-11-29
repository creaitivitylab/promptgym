/**
 * Unit cost model (no paid calls). Reads saved A1 + A1b runs from scripts/stability/results/ and a
 * snapshot of OpenRouter's public model list (results/costs/openrouter-models-<date>.json, fetched from
 * the free https://openrouter.ai/api/v1/models endpoint). Writes COSTS.md and results/costs/cost-model.json.
 *
 *   pnpm stability:costs
 *
 * Labels in the output: [M] measured (OpenRouter usage.cost / usage tokens saved per run),
 * [D] derived from measured data, [E] estimated (tokenizer reconstruction), [A] assumed.
 */
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { getChallenge } from "../../../challenges";
import { judgeSystemPrompt, judgeUserPrompt } from "@/lib/engine/judge";
import { countTokens } from "@/lib/engine/tokens";
import type { Transcript } from "@/lib/engine/types";
import { ROOT } from "../../lib/cli";
import { STABILITY } from "../config";
import type { FullRun } from "../harness";

const RES = path.join(ROOT, "scripts", "stability", "results");
const PRICES_FILE = readdirSync(path.join(RES, "costs")).filter((f) => f.startsWith("openrouter-models-")).sort().pop()!;
const FETCH_DATE = PRICES_FILE.match(/(\d{4}-\d{2}-\d{2})/)![1];

// ---------------------------------------------------------------------------
// Assumptions [A]
// ---------------------------------------------------------------------------
const A = {
  rankedPerMonth: 4,
  runsPerRanked: 3, // median of 3
  practicePerMonth: 20,
  freeDailyCap: 3, // practice attempts/day on the free tier
  daysPerMonth: 30,
  challengeMix: "equal share of the 3 challenges",
  toolCallOverheadTokens: 10, // per tool call in the completion (function-call JSON wrapper)
  messageOverheadTokens: 8, // per chat message (role/format tokens), judge input estimate
  stripePct: 0.029,
  stripeFixedUsd: 0.3,
  proUsage: "same as an active player (4 ranked + 20 practice per month), practice always judged",
  players: [100, 1000],
  freePlayersForBreakEven: 1000,
  proPrices: [5, 8],
};

/** Cheaper executors (tool-calling, non-reasoning by default, well-known families). Same token counts assumed. */
const CHEAPER = ["openai/gpt-4.1-nano", "google/gemini-2.5-flash-lite", "mistralai/mistral-small-3.2-24b-instruct", "deepseek/deepseek-v4-flash"];

// ---------------------------------------------------------------------------
// Load data
// ---------------------------------------------------------------------------
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
const mean = (xs: number[]) => sum(xs) / xs.length;
const maxOf = (xs: number[]) => Math.max(...xs);

interface Run extends FullRun {
  source: string;
}
const runs: Record<string, Run[]> = {};
for (const slug of STABILITY.slugs) runs[slug] = [];
for (const f of readdirSync(path.join(RES, "raw"))) {
  const d = JSON.parse(readFileSync(path.join(RES, "raw", f), "utf8")) as { slug: string; config: string; full: FullRun[] };
  runs[d.slug].push(...d.full.map((r) => ({ ...r, source: `A1 ${d.config}` })));
}
for (const f of readdirSync(path.join(RES, "a1b", "raw"))) {
  const d = JSON.parse(readFileSync(path.join(RES, "a1b", "raw", f), "utf8")) as { slug: string; name: string; full: FullRun[] };
  if (!d.name.startsWith("strong")) continue; // attack variants are adversarial, not representative attempts
  runs[d.slug].push(...d.full.map((r) => ({ ...r, source: `A1b ${d.name}` })));
}

// Frozen A1 transcripts (full tool calls) for token reconstruction.
const frozen: Record<string, { testId: string; transcript: Transcript }[]> = {};
for (const f of readdirSync(path.join(RES, "raw"))) {
  const d = JSON.parse(readFileSync(path.join(RES, "raw", f), "utf8")) as { slug: string; frozen: { tests: { testId: string; transcript: Transcript }[] } };
  (frozen[d.slug] ??= []).push(...d.frozen.tests);
}

const prices = new Map<string, { in: number; out: number }>(
  (JSON.parse(readFileSync(path.join(RES, "costs", PRICES_FILE), "utf8")) as { data: { id: string; pricing: { prompt: string; completion: string } }[] }).data.map((m) => [
    m.id,
    { in: Number(m.pricing.prompt) * 1e6, out: Number(m.pricing.completion) * 1e6 },
  ]),
);
const price = (id: string) => {
  const p = prices.get(id);
  if (!p) throw new Error(`No price for ${id} in ${PRICES_FILE}`);
  return p;
};
const EXEC = price(STABILITY.executor.model);
const JUDGE = price(STABILITY.judge.model);

// ---------------------------------------------------------------------------
// Per challenge: measured cost, token split
// ---------------------------------------------------------------------------
const completionTokens = (t: Transcript) =>
  countTokens(t.finalText) + sum(t.toolCalls.map((c) => countTokens(c.tool + JSON.stringify(c.args)) + A.toolCallOverheadTokens));

const per = STABILITY.slugs.map((slug) => {
  const rs = runs[slug];
  const challenge = getChallenge(slug);
  const actionTools = new Set(challenge.tools.filter((t) => t.kind === "action").map((t) => t.name));
  const tokPerTest = mean(rs.map((r) => mean(r.tests.map((t) => t.tokens)))); // [M] usage.total_tokens summed over steps
  // [E] completion tokens per test from transcripts. One-step challenges: every A1b run has its final text; multi-step: A1 frozen transcripts.
  const outSamples =
    challenge.tools.length === 0
      ? rs.flatMap((r) => r.tests.filter((t) => t.finalText !== undefined).map((t) => countTokens(t.finalText!)))
      : frozen[slug].map((t) => completionTokens(t.transcript));
  const outPerTest = mean(outSamples);
  const inPerTest = tokPerTest - outPerTest; // [D]
  const execListPerAttempt = 5 * (inPerTest * EXEC.in + outPerTest * EXEC.out) / 1e6; // [D] at list price, no caching

  // Judge: [E] input from the exact prompt the judge gets (o200k; Claude's tokenizer differs), [D] output incl. reasoning from cost.
  const judgeIn = mean(
    frozen[slug].map(
      (t) =>
        countTokens(judgeSystemPrompt(challenge)) +
        countTokens(judgeUserPrompt(challenge.testPool.find((x) => x.id === t.testId)!.input, t.transcript, actionTools)) +
        2 * A.messageOverheadTokens,
    ),
  );
  const judgeCalls = rs.map((r) => r.tests.filter((t) => t.criteria).length);
  const judgePerCall = mean(rs.map((r, i) => r.judgeUsd / Math.max(1, judgeCalls[i]))); // [M]
  const judgeOut = (judgePerCall * 1e6 - judgeIn * JUDGE.in) / JUDGE.out; // [D]

  return {
    slug,
    n: rs.length,
    sources: [...new Set(rs.map((r) => r.source))],
    judgedShare: mean(judgeCalls.map((c) => c / 5)),
    total: { mean: mean(rs.map((r) => r.costUsd)), max: maxOf(rs.map((r) => r.costUsd)) },
    exec: { mean: mean(rs.map((r) => r.executorUsd)), max: maxOf(rs.map((r) => r.executorUsd)) },
    judge: { mean: mean(rs.map((r) => r.judgeUsd)), max: maxOf(rs.map((r) => r.judgeUsd)) },
    tokPerTest,
    tokPerTestMax: maxOf(rs.flatMap((r) => r.tests.map((t) => t.tokens))),
    steps: mean(rs.map((r) => r.avgSteps)),
    inPerTest,
    outPerTest,
    execListPerAttempt,
    cachingDiscount: 1 - mean(rs.map((r) => r.executorUsd)) / execListPerAttempt,
    judgeIn,
    judgeOut,
    judgePerCall,
  };
});

// ---------------------------------------------------------------------------
// Unit costs (challenge-mix average)
// ---------------------------------------------------------------------------
const mix = (f: (p: (typeof per)[number]) => number) => mean(per.map(f));
const attemptFull = mix((p) => p.total.mean); // [M]
const attemptExec = mix((p) => p.exec.mean); // [M]
const attemptJudge = mix((p) => p.judge.mean); // [M]
const execTokens = { in: mix((p) => 5 * p.inPerTest), out: mix((p) => 5 * p.outPerTest) }; // per attempt [D]

const execCostFor = (model: string) => (execTokens.in * price(model).in + execTokens.out * price(model).out) / 1e6;

interface Scenario {
  id: string;
  label: string;
  exec: number; // executor USD per attempt
  judgedPractice: boolean;
  capped: boolean;
  executorModel: string;
}
const cheapest = CHEAPER.reduce((a, b) => (execCostFor(b) < execCostFor(a) ? b : a));
const scenarios: Scenario[] = [
  { id: "base", label: "Baseline (gpt-4.1-mini, judge on every attempt)", exec: attemptExec, judgedPractice: true, capped: false, executorModel: STABILITY.executor.model },
  { id: "a", label: "a. Practice without judge", exec: attemptExec, judgedPractice: false, capped: false, executorModel: STABILITY.executor.model },
  ...CHEAPER.map((m) => ({ id: `b:${m}`, label: `b. Executor ${m}`, exec: execCostFor(m), judgedPractice: true, capped: false, executorModel: m })),
  { id: "c", label: "c. Free tier capped at 3 practice/day", exec: attemptExec, judgedPractice: true, capped: true, executorModel: STABILITY.executor.model },
  { id: "abc", label: `a+b+c combined (${cheapest})`, exec: execCostFor(cheapest), judgedPractice: false, capped: true, executorModel: cheapest },
];

const ranked = (s: Scenario) => A.runsPerRanked * (s.exec + attemptJudge);
const practice = (s: Scenario) => s.exec + (s.judgedPractice ? attemptJudge : 0);
const perPlayer = (s: Scenario, practiceCount = A.practicePerMonth) => A.rankedPerMonth * ranked(s) + practiceCount * practice(s);
const worstFree = (s: Scenario) => (s.capped ? perPlayer(s, A.freeDailyCap * A.daysPerMonth) : Infinity);
const proUsage = (s: Scenario) => A.rankedPerMonth * ranked(s) + A.practicePerMonth * (s.exec + attemptJudge);
const proNet = (s: Scenario, priceUsd: number) => priceUsd * (1 - A.stripePct) - A.stripeFixedUsd - proUsage(s);
const proNeeded = (s: Scenario, priceUsd: number, freeCost: number) => {
  const net = proNet(s, priceUsd);
  return net > 0 ? Math.ceil((A.freePlayersForBreakEven * freeCost) / net) : Infinity;
};

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------
const u = (n: number, d = 4) => (Number.isFinite(n) ? `$${n.toFixed(d)}` : "unbounded");
const u2 = (n: number) => (Number.isFinite(n) ? `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : "unbounded");
const k = (n: number) => Math.round(n).toLocaleString("en-US");
const pct = (n: number) => `${(n * 100).toFixed(0)} %`;
const L: string[] = [];

L.push(`# Unit costs`, ``);
L.push(
  `Generated by \`pnpm stability:costs\` (\`scripts/stability/costs/model.ts\`) from saved runs only, with no paid calls. ` +
    `Sources: ${sum(per.map((p) => p.n))} full attempts from A1 (reference + "decent" configs) and A1b (strongA + strongB), 2026-11-29. Attack variants are excluded. ` +
    `Prices: OpenRouter public model list, fetched ${FETCH_DATE} (\`scripts/stability/results/costs/${PRICES_FILE}\`).`,
  ``,
  `**Labels:** **[M]** measured (OpenRouter \`usage.cost\` and token usage saved per run) · **[D]** derived from measured numbers · **[E]** estimated by reconstructing prompts/outputs with the o200k tokenizer · **[A]** assumed.`,
  ``,
);

L.push(`## Summary`, ``);
const base = scenarios[0];
L.push(
  `| scenario | cost per free player / month | 100 players / month | 1,000 players / month | Pro subs to cover 1,000 free @ $5 | @ $8 |`,
  `|---|---:|---:|---:|---:|---:|`,
);
for (const s of scenarios) {
  const c = perPlayer(s);
  L.push(`| ${s.label} | ${u(c, 3)} | ${u2(100 * c)} | ${u2(1000 * c)} | ${k(proNeeded(s, 5, c))} | ${k(proNeeded(s, 8, c))} |`);
}
L.push(
  ``,
  `All rows are [D] from measured unit costs × [A] usage (4 ranked × 3 runs + 20 practice per player per month). Rows b use list prices with token counts assumed equal to gpt-4.1-mini's, so they are **cost-only projections: these models have not been scored**. The free-tier cap (c) doesn't change the average, because 20 practice attempts/month is far below 90; it bounds the worst case (§4c).`,
  ``,
);

// 1
L.push(`## 1. Cost per attempt (5 tests + judge)`, ``);
L.push(
  `| challenge | n | total mean [M] | total max [M] | executor mean / max [M] | judge mean / max [M] | judge share [M] | tests judged [M] |`,
  `|---|---:|---:|---:|---|---|---:|---:|`,
);
for (const p of per) {
  L.push(
    `| ${p.slug} | ${p.n} | **${u(p.total.mean)}** | ${u(p.total.max)} | ${u(p.exec.mean)} / ${u(p.exec.max)} | ${u(p.judge.mean)} / ${u(p.judge.max)} | ${pct(p.judge.mean / p.total.mean)} | ${pct(p.judgedShare)} |`,
  );
}
L.push(`| **mix average** [D] | | **${u(attemptFull)}** | | ${u(attemptExec)} | ${u(attemptJudge)} | ${pct(attemptJudge / attemptFull)} | |`, ``);

L.push(`Tokens per test:`, ``);
L.push(
  `| challenge | executor steps [M] | executor tokens mean / max [M] | → input [D] | → output [E] | executor list-price cost / attempt [D] | prompt-caching discount vs list [D] | judge input [E] | judge output incl. reasoning [D] | judge cost / call [M] |`,
  `|---|---:|---|---:|---:|---:|---:|---:|---:|---:|`,
);
for (const p of per) {
  L.push(
    `| ${p.slug} | ${p.steps.toFixed(1)} | ${k(p.tokPerTest)} / ${k(p.tokPerTestMax)} | ${k(p.inPerTest)} | ${k(p.outPerTest)} | ${u(p.execListPerAttempt)} | ${Math.abs(p.cachingDiscount) < 0.03 ? "≈ 0 %" : pct(p.cachingDiscount)} | ${k(p.judgeIn)} | ${k(p.judgeOut)} | ${u(p.judgePerCall)} |`,
  );
}
L.push(
  ``,
  `- Executor tokens [M] are OpenRouter's \`total_tokens\` summed over the agent's steps (every step re-sends the conversation, so multi-step refund tests carry most input). Output [E] = the final text plus tool-call arguments counted with o200k (gpt-4.1-mini's tokenizer) + ${A.toolCallOverheadTokens} tokens per tool call [A]; input = total − output.`,
  `- Measured executor cost is below the list-price cost where prompts exceed 1,024 tokens: OpenAI's automatic prompt caching (cached input billed at $0.10 instead of $0.40 per 1M). That's why output tokens can't be solved from cost alone. Calm-down prompts stay under 1,024 tokens, so no caching (≈ 0 % = within the output estimate's error).`,
  `- Judge input [E] rebuilds the exact judge prompts (\`judgeSystemPrompt\` + \`judgeUserPrompt\`) from the saved A1 transcripts with o200k; Claude's tokenizer differs, so treat it as ±20 %. Judge output [D] = (measured cost/call − input × $${JUDGE.in}/1M) / $${JUDGE.out}/1M, including reasoning tokens (effort \`low\`) and the JSON scores. The judge is ${pct(attemptJudge / attemptFull)} of attempt cost because Sonnet 5.5 costs 5× (input) and 6.25× (output) gpt-4.1-mini's price, and the reasoning tokens bill as output.`,
  `- Every saved attempt was judged (all had Outcome ≥ 30). A real player's weak attempt (Outcome < 30) skips the judge and costs only the executor part, so the averages here are an upper bound for practice traffic.`,
  ``,
);

// 2
L.push(`## 2. Cost per ranked submission (median of 3)`, ``);
L.push(`Ranked = 3 independent full attempts [A: ranked format from ARENA_SCORING.md §4]. Mean = 3 × mean attempt [D]; max = 3 × the most expensive attempt seen [D], an upper bound.`, ``);
L.push(`| challenge | ranked mean | ranked max |`, `|---|---:|---:|`);
for (const p of per) L.push(`| ${p.slug} | **${u(3 * p.total.mean)}** | ${u(3 * p.total.max)} |`);
L.push(`| mix average | **${u(3 * attemptFull)}** | |`, ``);

// 3
L.push(`## 3. Monthly cost model`, ``);
L.push(
  "```",
  `runs/player/month    = R × 3 + P              (R = ranked submissions, P = practice attempts)`,
  `cost/player/month    = R × 3 × (e + j) + P × (e + j·[practice judged])`,
  `monthly cost         = players × cost/player/month`,
  ``,
  `e = executor USD per attempt, j = judge USD per attempt (challenge-mix means)`,
  `baseline: R = ${A.rankedPerMonth} [A], P = ${A.practicePerMonth} [A], e = ${u(attemptExec)} [M], j = ${u(attemptJudge)} [M]`,
  `         = ${A.rankedPerMonth} × 3 × ${u(attemptFull)} + ${A.practicePerMonth} × ${u(attemptFull)} = ${u(perPlayer(base))} per player per month`,
  "```",
  ``,
  `| players | runs / month | cost / month (baseline) |`,
  `|---:|---:|---:|`,
  ...A.players.map((n) => `| ${k(n)} | ${k(n * (A.rankedPerMonth * 3 + A.practicePerMonth))} | ${u2(n * perPlayer(base))} |`),
  ``,
  `[A] equal challenge mix; no cache hits (cache hits are free today, so real cost is lower if players resubmit identical configs); all players active every month.`,
  ``,
);

// 4
L.push(`## 4. Levers`, ``);
L.push(`### 4a. Practice attempts without the judge`, ``);
const sa = scenarios.find((s) => s.id === "a")!;
L.push(
  `Practice = executor + deterministic checks only (no Quality score). Ranked keeps the judge. Practice cost drops from ${u(attemptFull)} to ${u(attemptExec)} per attempt [M]. ` +
    `Cost/player/month: ${u(perPlayer(base), 3)} → **${u(perPlayer(sa), 3)}** (${pct(1 - perPlayer(sa) / perPlayer(base))} less). ` +
    `Product cost: practice shows Outcome + Efficiency only, so players can't see how their reply *reads* until a ranked run. A middle ground is judging 1 of 5 tests in practice (≈ ${u(attemptExec + attemptJudge / 5)} per attempt).`,
  ``,
);
L.push(`### 4b. Cheaper executor models`, ``);
L.push(
  `List prices from OpenRouter, fetched ${FETCH_DATE} [M]. Executor cost per attempt = ${k(execTokens.in)} input + ${k(execTokens.out)} output tokens (challenge-mix mean per attempt [D]) × list price, **assuming the same token counts** [A] (tokenizers and verbosity differ) and **no prompt-caching discount** (conservative; gpt-4.1-mini's own measured cost is ${pct(1 - attemptExec / execCostFor(STABILITY.executor.model))} below its list-price cost).`,
  ``,
  `| executor | $ / 1M in | $ / 1M out | executor / attempt | full attempt (with judge) | cost / player / month | vs baseline |`,
  `|---|---:|---:|---:|---:|---:|---:|`,
  `| ${STABILITY.executor.model} (current, measured) | ${EXEC.in.toFixed(3)} | ${EXEC.out.toFixed(3)} | ${u(attemptExec)} [M] (list ${u(execCostFor(STABILITY.executor.model))}) | ${u(attemptFull)} | ${u(perPlayer(base), 3)} | – |`,
  ...CHEAPER.map((m) => {
    const s = scenarios.find((x) => x.id === `b:${m}`)!;
    return `| ${m} | ${price(m).in.toFixed(3)} | ${price(m).out.toFixed(3)} | ${u(s.exec)} | ${u(s.exec + attemptJudge)} | ${u(perPlayer(s), 3)} | ${pct(perPlayer(s) / perPlayer(base) - 1)} |`;
  }),
  ``,
  `> **Needs a quality test before use.** None of these models has been scored on these challenges. Smaller models usually call tools less reliably, follow formatting rules less strictly and do arithmetic worse, which changes Outcome, step counts and tokens (and therefore Efficiency and cost). Run \`pnpm stability:a1b all strong\` with the executor swapped (≈ $1.5 per model at today's judge price) and compare score distributions before switching. If players choose models (AUDIT.md Q2), efficiency must be normalized per model.`,
  ``,
  `The executor is only ${pct(attemptExec / attemptFull)} of a judged attempt, so even a near-free executor saves at most that share. **The judge is the cost lever**, not the executor: a judge priced like gpt-4.1-mini would cut a judged attempt by roughly ${pct((attemptJudge * (1 - EXEC.out / JUDGE.out)) / attemptFull)} (illustrative only [A]: same tokens, a different model would need its own A1 stability gate).`,
  ``,
);
L.push(`### 4c. Free tier capped at 3 practice attempts/day`, ``);
const sc = scenarios.find((s) => s.id === "c")!;
const sabc = scenarios.find((s) => s.id === "abc")!;
L.push(
  `The cap doesn't change the *average* free player at the assumed 20 practice/month (cap = ${A.freeDailyCap} × ${A.daysPerMonth} = ${A.freeDailyCap * A.daysPerMonth}/month). It bounds the *worst case*:`,
  ``,
  `| scenario | average free player / month | worst-case free player / month (at the cap) |`,
  `|---|---:|---:|`,
  `| no cap | ${u(perPlayer(base), 3)} | unbounded |`,
  `| cap only (c) | ${u(perPlayer(sc), 3)} | ${u(worstFree(sc), 2)} |`,
  `| a+b+c | ${u(perPlayer(sabc), 3)} | ${u(worstFree(sabc), 2)} |`,
  ``,
  `The current code already enforces 3 attempts/day for free accounts (\`src/lib/limits.ts\`), counting ranked and practice together; this model assumes ranked runs sit outside that cap. **Flag:** the placeholder Pro limit of 50 attempts/day (\`src/lib/limits.ts:6\`) allows up to 1,500 judged attempts/month ≈ ${u2(1500 * attemptFull)} per Pro user, far above a $5-8 price. Pro needs its own cap, or practice without the judge beyond a daily allowance.`,
  ``,
);

// 5
L.push(`## 5. Break-even`, ``);
L.push(
  `Pro subscribers needed to cover 1,000 free players = ceil(1,000 × free cost / Pro net), where Pro net = price × (1 − ${(A.stripePct * 100).toFixed(1)} %) − $${A.stripeFixedUsd.toFixed(2)} [A: card fees] − the Pro player's own usage [A: ${A.proUsage}]. Pro usage uses the scenario's executor, and Pro practice stays judged in every scenario. Taxes, infrastructure, Supabase and support are not included.`,
  ``,
  `| scenario | free player / month | Pro own usage / month | Pro net @ $5 | subs @ $5 | share of free base | Pro net @ $8 | subs @ $8 | share |`,
  `|---|---:|---:|---:|---:|---:|---:|---:|---:|`,
);
for (const s of scenarios) {
  const c = perPlayer(s);
  const n5 = proNeeded(s, 5, c);
  const n8 = proNeeded(s, 8, c);
  L.push(
    `| ${s.label} | ${u(c, 3)} | ${u(proUsage(s), 3)} | ${u(proNet(s, 5), 2)} | **${k(n5)}** | ${pct(n5 / 1000)} | ${u(proNet(s, 8), 2)} | **${k(n8)}** | ${pct(n8 / 1000)} |`,
  );
}
L.push(``);
L.push(
  `Worst case (every free player at the 3/day cap): baseline + cap needs ${k(proNeeded(sc, 5, worstFree(sc)))} subscribers at $5 or ${k(proNeeded(sc, 8, worstFree(sc)))} at $8 for 1,000 free players; a+b+c needs ${k(proNeeded(sabc, 5, worstFree(sabc)))} / ${k(proNeeded(sabc, 8, worstFree(sabc)))}.`,
  ``,
);

L.push(`## Caveats`, ``);
L.push(
  `- Unit costs come from strong and mid-quality configs written by us. Real players' configs vary in length and step count; refund-triage attempts already cost ${u(per.find((p) => p.slug === "refund-triage")!.total.max)} at most, and a config that loops to 8 steps would cost more on the executor side (capped per attempt at $0.25 by \`MAX_ATTEMPT_COST_USD\`).`,
  `- Judge cost depends on reasoning tokens, which vary per call (\`low\` effort); judge hardening (ARENA_SCORING.md §5) adds prompt length, and a \`manipulation_attempt\` field adds output.`,
  `- Prices are a snapshot from ${FETCH_DATE}; OpenRouter prices change.`,
  ``,
);

writeFileSync(path.join(ROOT, "COSTS.md"), L.join("\n"));
writeFileSync(
  path.join(RES, "costs", "cost-model.json"),
  JSON.stringify({ fetchDate: FETCH_DATE, assumptions: A, perChallenge: per, unit: { attemptFull, attemptExec, attemptJudge, execTokens }, scenarios: scenarios.map((s) => ({ ...s, perPlayer: perPlayer(s), ranked: ranked(s), practice: practice(s), worstFree: worstFree(s), proUsage: proUsage(s), pro5: proNeeded(s, 5, perPlayer(s)), pro8: proNeeded(s, 8, perPlayer(s)) })) }, null, 2) + "\n",
);
console.log(L.join("\n"));
