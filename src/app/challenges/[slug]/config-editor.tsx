"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import type { AgentConfig, PublicChallenge } from "@/lib/engine/types";

const MAX_STEPS = 8;

interface Props {
  slug: string;
  tools: PublicChallenge["tools"];
  contextBudgetTokens: number | null;
  initial: AgentConfig;
}

export function ConfigEditor({ slug, tools, contextBudgetTokens, initial }: Props) {
  const router = useRouter();
  const [instructions, setInstructions] = useState(initial.instructions);
  const [context, setContext] = useState(initial.context);
  const [enabled, setEnabled] = useState<string[]>(initial.tools);
  const [maxSteps, setMaxSteps] = useState(initial.loop.maxSteps);
  const [contextTokens, setContextTokens] = useState<number | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");

  // Server-side o200k count (same as the engine), debounced.
  useEffect(() => {
    const timer = setTimeout(async () => {
      const res = await fetch("/api/tokens", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text: context }) });
      if (res.ok) setContextTokens(((await res.json()) as { tokens: number }).tokens);
    }, 300);
    return () => clearTimeout(timer);
  }, [context]);

  const overBudget = contextBudgetTokens !== null && contextTokens !== null && contextTokens > contextBudgetTokens;

  async function run(event: React.FormEvent) {
    event.preventDefault();
    setSubmitting(true);
    setError("");
    const config: AgentConfig = { instructions, context, tools: enabled, loop: { maxSteps } };
    const res = await fetch("/api/attempts", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ slug, config }) });
    const body = (await res.json().catch(() => ({}))) as { id?: string; error?: string };
    if (res.ok && body.id) {
      router.push(`/attempts/${body.id}`);
    } else {
      setError(body.error ?? `Something went wrong (${res.status}).`);
      setSubmitting(false);
    }
  }

  const toggle = (name: string) => setEnabled((cur) => (cur.includes(name) ? cur.filter((t) => t !== name) : [...cur, name]));

  return (
    <form onSubmit={run} className="mt-3 flex flex-col gap-4">
      <label className="flex flex-col gap-1">
        <span className="font-medium">Instructions</span>
        <textarea value={instructions} onChange={(e) => setInstructions(e.target.value)} rows={10} className="border p-2 font-mono text-sm" required />
      </label>

      <label className="flex flex-col gap-1">
        <span className="font-medium">Context</span>
        <textarea value={context} onChange={(e) => setContext(e.target.value)} rows={8} className="border p-2 font-mono text-sm" />
        <span className={`text-sm ${overBudget ? "text-red-700" : ""}`}>
          {contextTokens === null ? "Counting tokens…" : `${contextTokens} tokens`}
          {contextBudgetTokens !== null && ` / ${contextBudgetTokens} budget`}
          {overBudget && " (over budget)"}
        </span>
      </label>

      {tools.length > 0 && (
        <fieldset className="flex flex-col gap-1">
          <legend className="font-medium">Tools</legend>
          {tools.map((t) => (
            <label key={t.name} className="flex items-start gap-2 text-sm">
              <input type="checkbox" checked={enabled.includes(t.name)} onChange={() => toggle(t.name)} className="mt-1" />
              <span>
                <code>{t.name}</code> ({t.kind === "action" ? "takes an action" : "reads data"}): {t.description}
              </span>
            </label>
          ))}
        </fieldset>
      )}

      <label className="flex items-center gap-2">
        <span className="font-medium">Max steps</span>
        <input type="number" min={1} max={MAX_STEPS} value={maxSteps} onChange={(e) => setMaxSteps(Math.min(MAX_STEPS, Math.max(1, Number(e.target.value) || 1)))} className="w-20 border p-1" />
        <span className="text-sm">How many model calls the agent may make per case (1-{MAX_STEPS}).</span>
      </label>

      <button type="submit" disabled={submitting || overBudget} className="self-start border px-4 py-2">
        {submitting ? "Starting…" : "Run agent"}
      </button>
      {error && <p className="text-red-700">{error}</p>}
    </form>
  );
}
