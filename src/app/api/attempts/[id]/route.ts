import { NextResponse } from "next/server";
import { sweepIfStale } from "@/lib/attempts";
import { PLAYER_ATTEMPT_COLUMNS, type AttemptStatus, type PlayerAttemptRow } from "@/lib/db";
import { createClient } from "@/lib/supabase/server";

/** Attempt status for polling. Read as the player, so RLS limits it to their own attempts. */
export async function GET(_request: Request, { params }: { params: { id: string } }) {
  const supabase = createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "Not signed in" }, { status: 401 });

  const load = () => supabase.from("attempts").select(PLAYER_ATTEMPT_COLUMNS).eq("id", params.id).maybeSingle();
  let { data } = await load();
  if (!data) return NextResponse.json({ error: "Not found" }, { status: 404 });
  if (await sweepIfStale(data as PlayerAttemptRow & { status: string }, user.id)) ({ data } = await load());

  const row = data as PlayerAttemptRow;
  const status: AttemptStatus = { id: row.id, status: row.status, result: row.player_result, error: row.error, cached: row.cached_from !== null };
  return NextResponse.json(status, { headers: { "Cache-Control": "no-store" } });
}
