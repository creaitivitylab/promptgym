import Link from "next/link";
import { notFound } from "next/navigation";
import { challenges } from "@challenges";
import { PLAYER_ATTEMPT_COLUMNS, type AttemptStatus, type PlayerAttemptRow } from "@/lib/db";
import { createClient } from "@/lib/supabase/server";
import { AttemptView } from "./attempt-view";

export const dynamic = "force-dynamic";

export default async function AttemptPage({ params }: { params: { id: string } }) {
  // RLS: players only ever see their own attempts.
  const { data } = await createClient().from("attempts").select(PLAYER_ATTEMPT_COLUMNS).eq("id", params.id).maybeSingle();
  if (!data) notFound();
  const row = data as PlayerAttemptRow;
  const title = challenges[row.challenge_slug]?.title ?? row.challenge_slug;
  const initial: AttemptStatus = { id: row.id, status: row.status, result: row.player_result, error: row.error, cached: row.cached_from !== null };

  return (
    <main className="mx-auto max-w-3xl p-6">
      <p className="text-sm">
        <Link href={`/challenges/${row.challenge_slug}`} className="underline">
          {title}
        </Link>{" "}
        · {new Date(row.created_at).toLocaleString("en-GB", { timeZone: "UTC" })} UTC ·{" "}
        <Link href={`/challenges/${row.challenge_slug}?from=${row.id}`} className="underline">
          edit this config
        </Link>
      </p>
      <AttemptView initial={initial} />
    </main>
  );
}
