import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Plan } from "@/lib/db";

export const FREE_DAILY_ATTEMPTS = 3;
const DAILY_ATTEMPTS: Record<Plan, number> = { free: FREE_DAILY_ATTEMPTS, pro: 50 }; // pro is defined in M5

export function dailyLimit(plan: Plan): number {
  return DAILY_ATTEMPTS[plan] ?? FREE_DAILY_ATTEMPTS;
}

/** Today's UTC date, the quota day used by reserve_attempt. */
export function utcDay(date = new Date()): string {
  return date.toISOString().slice(0, 10);
}

/** Plan, limit and attempts used today, read as the player (RLS). */
export async function quotaFor(supabase: SupabaseClient, userId: string) {
  const [{ data: profile }, { data: usage }] = await Promise.all([
    supabase.from("profiles").select("plan").eq("id", userId).maybeSingle(),
    supabase.from("usage_daily").select("attempts").eq("user_id", userId).eq("day", utcDay()).maybeSingle(),
  ]);
  const plan = ((profile?.plan as Plan | undefined) ?? "free") satisfies Plan;
  const limit = dailyLimit(plan);
  const used = (usage?.attempts as number | undefined) ?? 0;
  return { plan, limit, used, left: Math.max(0, limit - used) };
}
