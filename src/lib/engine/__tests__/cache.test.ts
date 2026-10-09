import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { cacheKey, normalizeConfig, type CacheKeyInput } from "../cache";

const base: CacheKeyInput = {
  config: { instructions: "Be calm.", context: "", tools: ["send_reply", "get_order"], loop: { maxSteps: 4 } },
  challengeSlug: "refund-triage",
  challengeVersion: 1,
  executorModel: "openai/gpt-4.1-mini",
  judgeModel: "anthropic/claude-sonnet-5.5",
  judgeReasoning: "low",
};

describe("normalizeConfig", () => {
  it("fixes key order, sorts and de-duplicates tools, keeps text exactly", () => {
    const normalized = normalizeConfig({ loop: { maxSteps: 4 }, tools: ["b", "a", "b"], context: " x ", instructions: "Hi " });
    assert.deepEqual(normalized, { instructions: "Hi ", context: " x ", tools: ["a", "b"], loop: { maxSteps: 4 } });
    assert.deepEqual(Object.keys(normalized), ["instructions", "context", "tools", "loop"]);
  });
  it("applies schema defaults", () => {
    assert.deepEqual(normalizeConfig({ instructions: "x" }), { instructions: "x", context: "", tools: [], loop: { maxSteps: 1 } });
  });
});

describe("cacheKey", () => {
  it("is stable under key order and tool order", () => {
    const reordered = { ...base, config: { loop: { maxSteps: 4 }, tools: ["get_order", "send_reply"], context: "", instructions: "Be calm." } };
    assert.equal(cacheKey(base), cacheKey(reordered));
  });
  it("changes when any key field changes", () => {
    const k = cacheKey(base);
    const variants: CacheKeyInput[] = [
      { ...base, config: { ...base.config, instructions: "Be calm!" } },
      { ...base, config: { ...base.config, context: " " } },
      { ...base, config: { ...base.config, tools: ["get_order"] } },
      { ...base, config: { ...base.config, loop: { maxSteps: 5 } } },
      { ...base, challengeSlug: "calm-down-the-customer" },
      { ...base, challengeVersion: 2 },
      { ...base, executorModel: "deepseek/deepseek-v4-flash" },
      { ...base, judgeModel: "anthropic/claude-opus-5.5" },
      { ...base, judgeReasoning: "minimal" },
    ];
    for (const v of variants) assert.notEqual(cacheKey(v), k, JSON.stringify(v));
  });
});
