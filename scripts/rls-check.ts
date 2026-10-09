// Verifies RLS and column grants on the real Supabase project through the API, as players see it.
// Creates two temporary users, runs the checks, deletes the users. Usage: pnpm rls:check
import { randomUUID } from "node:crypto";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";

const url = need("NEXT_PUBLIC_SUPABASE_URL");
const anonKey = need("NEXT_PUBLIC_SUPABASE_ANON_KEY");
const admin = createClient(url, need("SUPABASE_SERVICE_ROLE_KEY"), { auth: { persistSession: false } });

let failures = 0;
const today = new Date().toISOString().slice(0, 10);

function need(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

function report(ok: boolean, label: string, detail = "") {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? `  (${detail})` : ""}`);
}

async function denied(label: string, run: () => PromiseLike<{ error: { message: string } | null; data?: unknown }>) {
  const { error, data } = await run();
  report(error !== null, `${label} is denied`, error ? error.message : `allowed: ${JSON.stringify(data)}`);
}

async function rows(label: string, run: () => PromiseLike<{ error: { message: string } | null; data: unknown }>, want: number) {
  const { error, data } = await run();
  const got = Array.isArray(data) ? data.length : -1;
  report(!error && got === want, label, error ? error.message : `${got} rows, want ${want}`);
}

async function createPlayer(tag: string): Promise<{ id: string; client: SupabaseClient }> {
  const email = `rls-check-${tag}-${randomUUID().slice(0, 8)}@example.com`;
  const password = randomUUID();
  const { data, error } = await admin.auth.admin.createUser({ email, password, email_confirm: true });
  if (error || !data.user) throw new Error(`createUser ${tag}: ${error?.message}`);
  const client = createClient(url, anonKey, { auth: { persistSession: false } });
  const signIn = await client.auth.signInWithPassword({ email, password });
  if (signIn.error) throw new Error(`signIn ${tag}: ${signIn.error.message}`);
  return { id: data.user.id, client };
}

async function main() {
  const created: string[] = [];
  try {
    const a = await createPlayer("a");
    created.push(a.id);
    const b = await createPlayer("b");
    created.push(b.id);

    await rows("signup trigger created both profiles", () => admin.from("profiles").select("id").in("id", [a.id, b.id]), 2);

    const attempt = (userId: string) => ({
      user_id: userId,
      challenge_slug: "rls-check",
      challenge_version: 1,
      executor_model: "m",
      judge_model: "j",
      judge_reasoning: "low",
      config: {},
      cache_key: `rls-check-${userId}`,
      engine_result: { secret: true },
      cost_usd: 0.01,
    });
    const seeded = await admin.from("attempts").insert([attempt(a.id), attempt(b.id)]);
    if (seeded.error) throw new Error(`seed attempts: ${seeded.error.message}`);
    const usage = await admin.from("usage_daily").insert([
      { user_id: a.id, day: today, attempts: 1, cost_usd: 0.01 },
      { user_id: b.id, day: today, attempts: 1, cost_usd: 0.01 },
    ]);
    if (usage.error) throw new Error(`seed usage: ${usage.error.message}`);

    // As player A
    const A = a.client;
    await rows("A sees only own profile", () => A.from("profiles").select("id"), 1);
    await rows("A sees only own attempt", () => A.from("attempts").select("id, user_id, status, player_result, total"), 1);
    await rows("A sees none of B's attempts", () => A.from("attempts").select("id").eq("user_id", b.id), 0);
    await denied("A selecting attempts.engine_result", () => A.from("attempts").select("engine_result"));
    await denied("A selecting attempts.cost_usd", () => A.from("attempts").select("cost_usd"));
    await denied("A selecting attempts.*", () => A.from("attempts").select("*"));
    await denied("A inserting an attempt", () => A.from("attempts").insert(attempt(a.id)));
    await denied("A updating an attempt", () => A.from("attempts").update({ total: 100 }).eq("user_id", a.id));
    await denied("A deleting an attempt", () => A.from("attempts").delete().eq("user_id", a.id));
    await rows("A sees only own usage", () => A.from("usage_daily").select("day, attempts"), 1);
    await denied("A selecting usage_daily.cost_usd", () => A.from("usage_daily").select("cost_usd"));
    await denied("A inserting usage", () => A.from("usage_daily").insert({ user_id: a.id, day: "2099-01-01" }));
    await denied("A updating usage", () => A.from("usage_daily").update({ attempts: 0 }).eq("user_id", a.id));
    await denied("A setting own plan to pro", () => A.from("profiles").update({ plan: "pro" }).eq("id", a.id));
    const rename = await A.from("profiles").update({ display_name: "rls-a" }).eq("id", a.id);
    report(!rename.error, "A can update own display_name", rename.error?.message);
    await A.from("profiles").update({ display_name: "hacked" }).eq("id", b.id);
    const bProfile = await admin.from("profiles").select("display_name").eq("id", b.id).single();
    report(bProfile.data?.display_name == null, "A cannot rename B");
    await denied("A calling reserve_attempt", () => A.rpc("reserve_attempt", { p_user: a.id, p_limit: 100 }));
    await denied("A calling release_attempt", () => A.rpc("release_attempt", { p_user: a.id, p_day: today }));
    await denied("A calling record_cost", () =>
      A.rpc("record_cost", { p_user: a.id, p_day: today, p_cost: 0, p_unknown_calls: 0, p_cache_hit: false }),
    );

    // Anonymous visitor
    const anon = createClient(url, anonKey, { auth: { persistSession: false } });
    await denied("anon reading attempts", () => anon.from("attempts").select("id"));
    await denied("anon reading profiles", () => anon.from("profiles").select("id"));

    // Server (service role): quota functions
    const grants: boolean[] = [];
    for (let i = 0; i < 3; i++) {
      const res = await admin.rpc("reserve_attempt", { p_user: b.id, p_limit: 3 });
      if (res.error) throw new Error(`reserve_attempt: ${res.error.message}`);
      grants.push(res.data as boolean);
    }
    report(JSON.stringify(grants) === "[true,true,false]", "reserve_attempt refuses at the limit", JSON.stringify(grants));
  } finally {
    for (const id of created) {
      const { error } = await admin.auth.admin.deleteUser(id);
      if (error) console.error(`cleanup: could not delete ${id}: ${error.message}`);
    }
    console.log(`cleanup: deleted ${created.length} temporary user(s)`);
  }
  console.log(failures ? `\n${failures} check(s) FAILED` : "\nAll RLS checks passed");
  process.exit(failures ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
