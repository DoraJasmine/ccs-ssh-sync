"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  INPUT_TOKEN_SEMANTICS_FRESH,
  INPUT_TOKEN_SEMANTICS_TOTAL,
  PricingCatalog,
  modelPricingCandidates,
} = require("../src/pricing");

const SAMPLE_ROWS = [
  {
    model_id: "claude-opus-4-6-20260206",
    input_cost_per_million: "5",
    output_cost_per_million: "25",
    cache_read_cost_per_million: "0.50",
    cache_creation_cost_per_million: "6.25",
  },
  {
    model_id: "claude-sonnet-4-5-20250929",
    input_cost_per_million: "3",
    output_cost_per_million: "15",
    cache_read_cost_per_million: "0.30",
    cache_creation_cost_per_million: "3.75",
  },
  {
    model_id: "gpt-6.2-sol",
    input_cost_per_million: "1.75",
    output_cost_per_million: "14",
    cache_read_cost_per_million: "0.175",
    cache_creation_cost_per_million: "0",
  },
  {
    model_id: "gemini-4-hydrogen",
    input_cost_per_million: "0.50",
    output_cost_per_million: "3",
    cache_read_cost_per_million: "0.05",
    cache_creation_cost_per_million: "0",
  },
  {
    model_id: "gemini-3.8-flash",
    input_cost_per_million: "0.25",
    output_cost_per_million: "1.5",
    cache_read_cost_per_million: "0.025",
    cache_creation_cost_per_million: "0",
  },
  {
    model_id: "gemini-3.8-flash-lite",
    input_cost_per_million: "0.05",
    output_cost_per_million: "0.2",
    cache_read_cost_per_million: "0.005",
    cache_creation_cost_per_million: "0",
  },
  {
    model_id: "k3.1-pro",
    input_cost_per_million: "0.60",
    output_cost_per_million: "3",
    cache_read_cost_per_million: "0.10",
    cache_creation_cost_per_million: "0",
  },
];

test("modelPricingCandidates strips namespaces, effort, dates, thinking & tiered safely", () => {
  const catalog = new PricingCatalog(SAMPLE_ROWS);

  assert.equal(catalog.find("claude-opus-4-6")?.modelId, "claude-opus-4-6-20260206");
  assert.equal(catalog.find("anthropic/claude-sonnet-4.5[1m]")?.modelId, "claude-sonnet-4-5-20250929");
  assert.equal(catalog.find("claude-opus-4.6-thinking")?.modelId, "claude-opus-4-6-20260206");
  assert.equal(catalog.find("gemini-4-hydrogen-tiered-xhigh")?.modelId, "gemini-4-hydrogen");
  assert.equal(catalog.find("gemini-4-hydrogen-orchestrator")?.modelId, "gemini-4-hydrogen");
  assert.equal(catalog.find("gemini-flash-worker-agy")?.modelId, "gemini-4-hydrogen");
  assert.equal(catalog.find("kimi-code/k3.1-pro")?.modelId, "k3.1-pro");
  assert.equal(catalog.find("openai/gpt-6.2-sol-2026-10-01")?.modelId, "gpt-6.2-sol");

  // Ensure tiered fallback never prefix-matches sibling flash-lite
  const catalogNoFlashBase = new PricingCatalog(
    SAMPLE_ROWS.filter((r) => r.model_id !== "gemini-3.8-flash")
  );
  assert.equal(catalogNoFlashBase.find("gemini-3.8-flash-tiered"), null);

  assert.deepEqual(modelPricingCandidates("unknown"), []);
});

test("PricingCatalog computes fixed-point decimal costs for fresh, total, and 1h cache writes", () => {
  const catalog = new PricingCatalog(SAMPLE_ROWS);

  // Anthropic fresh semantics + 1h cache write (1.6x of 6.25 = 10/M)
  const claudeCost = catalog.calculateCostColumns({
    appType: "claude",
    model: "claude-opus-4-6",
    inputTokens: 2,
    outputTokens: 1,
    cacheReadTokens: 0,
    cacheCreationTokens: 1000,
    cacheCreation1hTokens: 600,
    inputTokenSemantics: INPUT_TOKEN_SEMANTICS_FRESH,
  });
  // 400*6.25/1M + 600*10/1M = 0.0085; input: 2*5/1M = 0.00001; output: 1*25/1M = 0.000025
  assert.equal(claudeCost.cacheCreationCostUsd, "0.008500");
  assert.equal(claudeCost.inputCostUsd, "0.000010");
  assert.equal(claudeCost.outputCostUsd, "0.000025");
  assert.equal(claudeCost.totalCostUsd, "0.008535");

  // Codex cache-inclusive TOTAL semantics: 1000 input includes 800 cacheRead => 200 billable input
  const codexCost = catalog.calculateCostColumns({
    appType: "codex",
    model: "gpt-6.2-sol",
    inputTokens: 1000,
    outputTokens: 100,
    cacheReadTokens: 800,
    cacheCreationTokens: 0,
    inputTokenSemantics: INPUT_TOKEN_SEMANTICS_TOTAL,
  });
  // billable input: 200*1.75/1M = 0.00035; output: 100*14/1M = 0.0014; cache: 800*0.175/1M = 0.00014
  assert.equal(codexCost.inputCostUsd, "0.000350");
  assert.equal(codexCost.outputCostUsd, "0.001400");
  assert.equal(codexCost.cacheReadCostUsd, "0.000140");
  assert.equal(codexCost.totalCostUsd, "0.001890");
});
