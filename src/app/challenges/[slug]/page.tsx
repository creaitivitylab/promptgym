import Link from "next/link";
import { notFound } from "next/navigation";
import { challenges } from "@challenges";
import { PLAYER_ATTEMPT_COLUMNS, type PlayerAttemptRow } from "@/lib/db";
import { toPublicChallenge } from "@/lib/engine/public";
import { agentConfigSchema, type AgentConfig } from "@/lib/engine/types";
import { quotaFor } from "@/lib/limits";
import { createClient } from "@/lib/supabase/server";
import { ConfigEditor } from "./config-editor";

export const dynamic = "force-dynamic";

export default async function ChallengePage({ params, searchParams }: { params: { slug: string }; searchParams: { from?: string } }) {
  const challenge = challenges[params.slug];
  if (!challenge) notFound();
  const pub = toPublicChallenge(challenge);

  const supabase = createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  const [{ data: attempts }, quota] = await Promise.all([
    supabase
      .from("attempts")
      .select(PLAYER_ATTEMPT_COLUMNS)
      .eq("challenge_slug", pub.slug)
      .order("created_at", { ascending: false })
      .limit(10),
    quotaFor(supabase, user!.id),
  ]);
  const past = (attempts ?? []) as PlayerAttemptRow[];

  // "Edit this config": start from one of your earlier attempts.
  const from = searchParams.from ? past.find((a) => a.id === searchParams.from) : undefined;
  const initial: AgentConfig = from ? agentConfigSchema.parse(from.config) : { instructions: "", context: "", tools: [], loop: { maxSteps: 1 } };

  return (
    <main className="mx-auto flex max-w-3xl flex-col gap-6 p-6">
      <section>
        <h1 className="text-xl font-semibold">{pub.title}</h1>
        <p className="mt-2">{pub.brief.situation}</p>
        <p className="mt-2">
          <strong>Goal:</strong> {pub.brief.goal}
        </p>
        <h2 className="mt-3 font-semibold">Rules</h2>
        <ul className="list-disc pl-6">
          {pub.brief.constraints.map((c) => (
            <li key={c}>{c}</li>
          ))}
        </ul>
      </section>

      <section>
        <h2 className="font-semibold">Examples</h2>
        {pub.visibleExamples.map((ex, i) => (
          <div key={i} className="mt-2 border p-3">
            <p className="text-sm font-medium">Input</p>
            <pre className="whitespace-pre-wrap text-sm">{ex.input}</pre>
            {ex.goodOutput && (
              <>
                <p className="mt-2 text-sm font-medium">A good result</p>
                <pre className="whitespace-pre-wrap text-sm">{ex.goodOutput}</pre>
              </>
            )}
          </div>
        ))}
      </section>

      {pub.sourceDocs?.map((doc) => (
        <details key={doc.title} className="border p-3">
          <summary className="cursor-pointer font-semibold">Source document: {doc.title}</summary>
          <pre className="mt-2 whitespace-pre-wrap text-sm">{doc.body}</pre>
        </details>
      ))}

      <section>
        <h2 className="font-semibold">Your agent</h2>
        <p className="text-sm">
          Attempts left today: {quota.left} of {quota.limit}. Running an identical config again returns the stored result and is free.
        </p>
        <ConfigEditor
          slug={pub.slug}
          tools={pub.tools}
          contextBudgetTokens={pub.contextBudgetTokens ?? null}
          initial={initial}
        />
      </section>

      <section>
        <h2 className="font-semibold">Your attempts</h2>
        {past.length === 0 ? (
          <p className="text-sm">None yet.</p>
        ) : (
          <ul className="text-sm">
            {past.map((a) => (
              <li key={a.id}>
                <Link href={`/attempts/${a.id}`} className="underline">
                  {new Date(a.created_at).toLocaleString("en-GB", { timeZone: "UTC" })} UTC
                </Link>{" "}
                {a.status === "done" ? `${Number(a.total).toFixed(1)}${a.cached_from ? " (cached)" : ""}` : a.status}{" "}
                <Link href={`/challenges/${pub.slug}?from=${a.id}`} className="underline">
                  edit this config
                </Link>
              </li>
            ))}
          </ul>
        )}
      </section>
    </main>
  );
}
