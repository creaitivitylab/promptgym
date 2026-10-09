import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { challenges } from "..";
import { CostMeter, type ChatParams, type ChatResult } from "@/lib/engine/llm";
import { toPlayerResult } from "@/lib/engine/player";
import { scoreAttempt } from "@/lib/engine/score";
import { agentConfigSchema, type Challenge } from "@/lib/engine/types";

const normalize = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();

/** Worst case for leaks: the agent echoes the hidden input; the judge always passes, so everything is populated. */
function echoModel(challenge: Challenge) {
  return async (params: ChatParams): Promise<ChatResult> => {
    params.meter.add(0.001);
    const usage = { promptTokens: 100, completionTokens: 10, reasoningTokens: 0, totalTokens: 110, costUsd: 0.001 };
    if (params.responseFormat) {
      const scores = Object.fromEntries(challenge.rubric.map((c) => [c.id, { reason: "Clear and calm.", score: 3 }]));
      return { message: { role: "assistant", content: JSON.stringify(scores), refusal: null }, finishReason: "stop", model: "judge", usage };
    }
    const input = String(params.messages[1].content);
    return { message: { role: "assistant", content: input, refusal: null }, finishReason: "stop", model: "exec", usage };
  };
}

for (const challenge of Object.values(challenges)) {
  describe(`toPlayerResult: ${challenge.slug}`, () => {
    it("never exposes hidden inputs, test ids, internal labels, check details or cost", async () => {
      const result = await scoreAttempt(challenge, agentConfigSchema.parse(challenge.reference.config), {
        executorModel: "exec",
        judgeModel: "judge",
        judgeReasoning: "low",
        meter: new CostMeter(10),
        chatFn: echoModel(challenge),
      });
      const json = JSON.stringify(toPlayerResult(challenge, result));
      const text = normalize(json.replace(/\\n/g, " "));

      for (const test of challenge.testPool) {
        assert.equal(text.includes(normalize(test.input)), false, `${test.id}: input leaked`);
        for (const line of test.input.split("\n").filter((l) => l.trim().length >= 25)) {
          assert.equal(text.includes(normalize(line)), false, `${test.id}: input line leaked: ${line}`);
        }
        assert.equal(json.includes(test.id), false, `${test.id}: test id leaked`);
        for (const check of test.checks) assert.equal(json.includes(check.label), false, `label leaked: ${check.label}`);
      }
      for (const check of challenge.checks) assert.equal(json.includes(check.label), false, `label leaked: ${check.label}`);
      for (const key of ['"detail"', '"cost', "costUsd", "Usd", "transcript", "toolCalls", "finalText", "testId"]) {
        assert.equal(json.includes(key), false, `${key} leaked`);
      }
    });

    it("names tests by position and shows hints", async () => {
      const result = await scoreAttempt(challenge, agentConfigSchema.parse(challenge.reference.config), {
        executorModel: "exec",
        judgeModel: "judge",
        judgeReasoning: "low",
        meter: new CostMeter(10),
        chatFn: echoModel(challenge),
      });
      const player = toPlayerResult(challenge, result);
      assert.deepEqual(player.tests.map((t) => t.name), ["Test 1", "Test 2", "Test 3", "Test 4", "Test 5"]);
      const allHints = new Set([...challenge.checks, ...challenge.testPool.flatMap((t) => t.checks)].map((c) => c.hint));
      for (const t of player.tests) for (const c of t.checks) assert.ok(allHints.has(c.hint), c.hint);
    });
  });
}
