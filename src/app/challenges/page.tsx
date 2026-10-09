import Link from "next/link";
import { challenges } from "@challenges";
import { toPublicChallenge } from "@/lib/engine/public";
import { createClient } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";

const LAYER_LABEL = { prompt: "Prompt", context: "Context", delegation: "Delegation" } as const;

export default async function ChallengesPage() {
  const supabase = createClient();
  const { data } = await supabase.from("attempts").select("challenge_slug, total").eq("status", "done");
  const best = new Map<string, number>();
  for (const row of data ?? []) {
    if (row.total !== null) best.set(row.challenge_slug, Math.max(best.get(row.challenge_slug) ?? 0, Number(row.total)));
  }

  return (
    <main className="mx-auto max-w-3xl p-6">
      <h1 className="mb-4 text-xl font-semibold">Challenges</h1>
      <ul className="flex flex-col gap-3">
        {Object.values(challenges).map((c) => {
          const pub = toPublicChallenge(c);
          return (
            <li key={pub.slug} className="border p-3">
              <Link href={`/challenges/${pub.slug}`} className="font-medium underline">
                {pub.title}
              </Link>
              <span className="ml-2 text-sm">({LAYER_LABEL[pub.layer]} layer)</span>
              <p className="text-sm">{pub.brief.goal}</p>
              <p className="text-sm">Best score: {best.has(pub.slug) ? best.get(pub.slug)!.toFixed(1) : "not played yet"}</p>
            </li>
          );
        })}
      </ul>
    </main>
  );
}
