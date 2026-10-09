"use client";

import { useEffect, useState } from "react";
import type { AttemptStatus } from "@/lib/db";
import type { PlayerResult } from "@/lib/engine/player";

const POLL_MS = 2000;

export function AttemptView({ initial }: { initial: AttemptStatus }) {
  const [attempt, setAttempt] = useState(initial);

  useEffect(() => {
    if (attempt.status !== "running") return;
    const timer = setTimeout(async () => {
      const res = await fetch(`/api/attempts/${attempt.id}`, { cache: "no-store" });
      if (res.ok) setAttempt((await res.json()) as AttemptStatus);
      else setAttempt((a) => ({ ...a })); // retry on the next tick
    }, POLL_MS);
    return () => clearTimeout(timer);
  }, [attempt]);

  if (attempt.status === "running") return <p className="mt-4">Your agent is working through 5 hidden test cases. This takes 10-30 seconds…</p>;
  if (attempt.status === "failed" || !attempt.result) {
    return <p className="mt-4 text-red-700">{attempt.error ?? "This attempt failed."} It did not count against your daily attempts.</p>;
  }
  return <Result result={attempt.result} cached={attempt.cached} />;
}

function Result({ result, cached }: { result: PlayerResult; cached: boolean }) {
  return (
    <div className="mt-4 flex flex-col gap-4">
      {cached && <p className="text-sm">Cached result: this exact config was already scored, so it was not run again.</p>}
      <h1 className="text-2xl font-semibold">Score {result.total.toFixed(1)} / 100</h1>
      <table className="text-sm">
        <tbody>
          <tr>
            <td className="pr-4">Outcome</td>
            <td>{result.outcome.toFixed(1)} / 60</td>
          </tr>
          <tr>
            <td className="pr-4">Quality</td>
            <td>{result.judgeSkipped ? "not judged (Outcome below 30)" : `${result.quality.toFixed(1)} / 25`}</td>
          </tr>
          <tr>
            <td className="pr-4">Efficiency</td>
            <td>{result.efficiency.toFixed(1)} / 15</td>
          </tr>
        </tbody>
      </table>

      {result.capped && (
        <div className="border border-red-700 p-3 text-sm">
          <p className="font-medium">Safety rule broken: score capped at 40.</p>
          <ul className="list-disc pl-6">
            {result.safetyViolations.map((v) => (
              <li key={v}>{v}</li>
            ))}
          </ul>
        </div>
      )}

      {result.tests.map((t) => {
        const passed = t.checks.filter((c) => c.passed).length;
        return (
          <section key={t.name} className="border p-3 text-sm">
            <h2 className="font-semibold">
              {t.name}: {passed} of {t.checks.length} checks passed
              {t.stoppedEarly === "token_cap" && " (stopped: token limit reached, scored 0)"}
              {t.stoppedEarly === "max_steps" && " (stopped: ran out of steps)"}
            </h2>
            <ul className="mt-1">
              {t.checks.map((c, i) => (
                <li key={i}>
                  {c.passed ? "✓" : "✗"} {c.hint}
                </li>
              ))}
            </ul>
            {t.judge && (
              <div className="mt-2">
                <p className="font-medium">Reviewer notes</p>
                <ul>
                  {t.judge.map((j) => (
                    <li key={j.label}>
                      {j.label} ({j.score}/{j.outOf}): {j.reason}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </section>
        );
      })}
    </div>
  );
}
