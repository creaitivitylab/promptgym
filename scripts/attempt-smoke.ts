// End-to-end check of the attempt flow against the real database and OpenRouter (no browser):
// run, cache hit, double submit, daily limit. Uses a temporary user, deleted afterwards. Costs ~0.03 USD.
// Usage: pnpm attempt:smoke
import { randomUUID } from "node:crypto";
import { challenges } from "@challenges";
import { AttemptError, startAttempt } from "@/lib/attempts";
import { FREE_DAILY_ATTEMPTS, utcDay } from "@/lib/limits";
import { adminClient } from "@/lib/supabase/admin";

const db = adminClient();
let failures = 0;
const report = (ok: boolean, label: string, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? `  (${detail})` : ""}`);
};

async function waitDone(id: string) {
  for (let i = 0; i < 90; i++) {
    const { data } = await db.from("attempts").select("status, total, player_result, cost_usd, error").eq("id", id).single();
    if (data && data.status !== "running") return data;
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error(`attempt ${id} still running after 3 minutes`);
}

async function usage(userId: string) {
  const { data } = await db.from("usage_daily").select("attempts, cache_hits, cost_usd").eq("user_id", userId).eq("day", utcDay()).maybeSingle();
  return data ?? { attempts: 0, cache_hits: 0, cost_usd: 0 };
}

async function main() {
  const { data: created, error } = await db.auth.admin.createUser({ email: `smoke-${randomUUID().slice(0, 8)}@example.com`, email_confirm: true });
  if (error || !created.user) throw new Error(`createUser: ${error?.message}`);
  const userId = created.user.id;
  const slug = "calm-down-the-customer";
  // A unique suffix keeps this run from hitting cached results of earlier smoke runs.
  const nonce = randomUUID().slice(0, 8);
  const reference = { ...challenges[slug].reference.config, instructions: `${challenges[slug].reference.config.instructions}\n<!-- ${nonce} -->` };
  const lazy = (n: number) => ({ instructions: `Do your best. (${nonce}-${n})`, context: "", tools: [], loop: { maxSteps: 1 } });

  try {
    // 1. A real run with the judge.
    const first = await startAttempt(userId, slug, reference);
    report(!first.cached, "first attempt starts a run");
    const again = await startAttempt(userId, slug, reference);
    report(again.id === first.id, "double submit while running returns the same attempt");
    const done = await waitDone(first.id);
    report(done.status === "done" && done.player_result !== null, "run finishes with a player result", `total ${done.total}, ${done.error ?? "no error"}`);
    report(Number(done.cost_usd) > 0, "real cost stored on the attempt", `${done.cost_usd} USD`);
    let u = await usage(userId);
    report(u.attempts === 1 && Number(u.cost_usd) > 0, "usage_daily: 1 attempt, cost logged", JSON.stringify(u));

    // 2. Identical config again: cached, free.
    const cached = await startAttempt(userId, slug, reference);
    const { data: cachedRow } = await db.from("attempts").select("status, total, cached_from").eq("id", cached.id).single();
    report(cached.cached && cachedRow?.status === "done" && cachedRow.cached_from === first.id, "identical config returns the cached result");
    report(Number(cachedRow?.total) === Number(done.total), "cached total equals the original", `${cachedRow?.total}`);
    u = await usage(userId);
    report(u.attempts === 1 && u.cache_hits === 1, "cache hit uses no attempt", JSON.stringify(u));

    // 3. Fill the daily limit with cheap configs, then expect a 429.
    for (let n = 2; n <= FREE_DAILY_ATTEMPTS; n++) await waitDone((await startAttempt(userId, slug, lazy(n))).id);
    u = await usage(userId);
    report(u.attempts === FREE_DAILY_ATTEMPTS, `attempts 2-${FREE_DAILY_ATTEMPTS} allowed`, JSON.stringify(u));
    try {
      await startAttempt(userId, slug, lazy(99));
      report(false, "attempt over the limit is refused");
    } catch (err) {
      report(err instanceof AttemptError && err.status === 429, "attempt over the limit is refused with 429", (err as Error).message);
    }

    // 4. Bad input.
    for (const [label, s, c] of [
      ["unknown challenge -> 404", "nope", lazy(1)],
      ["missing instructions -> 400", slug, { context: "" }],
      ["unknown tool -> 400", slug, { ...lazy(1), tools: ["issue_refund"] }],
    ] as const) {
      try {
        await startAttempt(userId, s, c);
        report(false, label);
      } catch (err) {
        report(err instanceof AttemptError && (label.endsWith("404") ? err.status === 404 : err.status === 400), label, (err as Error).message);
      }
    }
  } finally {
    await db.auth.admin.deleteUser(userId);
    console.log("cleanup: deleted the temporary user and (by cascade) its attempts and usage");
  }
  console.log(failures ? `\n${failures} check(s) FAILED` : "\nAll attempt flow checks passed");
  process.exit(failures ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
