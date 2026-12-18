import { describe, expect, it } from "vitest"

import type { ObservedUsage } from "@/core/cost"
import { estimateRunCost } from "@/lib/costEstimate"
import { computeCost } from "@/lib/pricing"
import { testCatalog } from "@/test/modelCatalog"

const usage = { promptTokens: 1_000_000, cachedTokens: 0, completionTokens: 0 }
const OBSERVED: ObservedUsage = { build: usage, review: usage, rewrite: usage, ocr: usage, extract: usage, merge: usage, meta: usage }
// gpt-5-nano at flex: $0.05 * 0.5 per 1M input tokens.
const CALL = computeCost(testCatalog, usage, "gpt-5-nano", "flex")
const job = (type: string, maxRetries: number, inputCount = 1) => ({ type, inputCount, config: { model: "gpt-5-nano", tier: "flex", maxRetries } })

describe("estimateRunCost", () => {
  it("ranges a question job from build + review to the full retry budget", () => {
    const estimate = estimateRunCost(testCatalog, [ job("question", 2) ], OBSERVED)

    expect(estimate.estimate).toBe(true)
    expect(estimate.lowUsd).toBeCloseTo(2 * CALL)
    expect(estimate.highUsd).toBeCloseTo(6 * CALL)
  })

  it("sums over jobs and prices each at its own model", () => {
    const pricey = { type: "page", inputCount: 1, config: { model: "gpt-5-mini", tier: "flex", maxRetries: 0 } }
    const estimate = estimateRunCost(testCatalog, [ job("question", 0), job("question", 0), pricey ], OBSERVED)

    expect(estimate.lowUsd).toBeCloseTo(4 * CALL + 4 * computeCost(testCatalog, usage, "gpt-5-mini", "flex"))
    expect(estimate.highUsd).toBeCloseTo(estimate.lowUsd)
  })

  it("prices a page job per image plus one meta call", () => {
    const estimate = estimateRunCost(testCatalog, [ job("page", 0, 3) ], OBSERVED)

    expect(estimate.lowUsd).toBeCloseTo((3 * 3 + 1) * CALL)
    expect(estimate.highUsd).toBeCloseTo(estimate.lowUsd)
  })

  it("prices a rewrite like a build when none was observed", () => {
    const { rewrite: _, ...noRewrite } = OBSERVED
    expect(estimateRunCost(testCatalog, [ job("question", 1) ], noRewrite).highUsd).toBeCloseTo(4 * CALL)
  })

  it("adds an observed asset call to a question job's upper bound only", () => {
    const estimate = estimateRunCost(testCatalog, [ job("question", 0) ], { ...OBSERVED, asset: usage })

    expect(estimate.lowUsd).toBeCloseTo(2 * CALL)
    expect(estimate.highUsd).toBeCloseTo(3 * CALL)
  })

  it("rejects the removed asset job type", () => {
    expect(() => estimateRunCost(testCatalog, [ job("asset", 0) ], { ...OBSERVED, asset: usage })).toThrow("Unknown job type \"asset\"")
  })

  it("throws when a needed step was never observed", () => {
    const { build: _, ...noBuild } = OBSERVED
    expect(() => estimateRunCost(testCatalog, [ job("question", 0) ], noBuild)).toThrow("No observed usage for step \"build\"")
  })
})
