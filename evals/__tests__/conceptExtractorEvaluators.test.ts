import { describe, expect, it } from "vitest"

import { getEvaluator } from "@evals/evaluators"
import { conceptCoverageEvaluator, conceptMisconceptionsEvaluator, conceptPrecisionEvaluator } from "@evals/evaluators/conceptExtractor"

import { makeSample } from "./fixtures"

const concept = (name: string, importance: number) => ({ name, description: `about ${name}`, importance, misconceptions: [ `${name} is wrong` ] })
const sample = makeSample(1, {
  agent: "ConceptExtractor",
  input: { textContent: "=== Page 1 ===\nPhotosynthesis", images: [] },
  output: { concepts: [ concept("Kept", 0.8), concept("Dropped", 0.3) ], emptyReason: null },
})

describe("ConceptExtractor evaluators", () => {
  it("are registered per metric", () => {
    expect(getEvaluator("ConceptExtractor", "coverage")).toBe(conceptCoverageEvaluator)
    expect(getEvaluator("ConceptExtractor", "precision")).toBe(conceptPrecisionEvaluator)
    expect(getEvaluator("ConceptExtractor", "misconceptions")).toBe(conceptMisconceptionsEvaluator)
  })

  it("show the judge the page and drop concepts the extractor filters out", () => {
    for (const evaluator of [ conceptCoverageEvaluator, conceptPrecisionEvaluator, conceptMisconceptionsEvaluator ]) {
      const { textContent } = evaluator.buildJudgeInput(sample)
      expect(textContent).toContain("=== Page 1 ===\nPhotosynthesis")
      expect(textContent).toContain("Kept")
      expect(textContent).not.toContain("Dropped")
    }
  })

  it("show each judge only its own slice of a concept", () => {
    const coverage = conceptCoverageEvaluator.buildJudgeInput(sample).textContent
    expect(coverage).toContain("about Kept")
    expect(coverage).not.toContain("Kept is wrong")

    const misconceptions = conceptMisconceptionsEvaluator.buildJudgeInput(sample).textContent
    expect(misconceptions).toContain("Kept is wrong")
    expect(misconceptions).not.toContain("about Kept")
  })

  it("pass the empty reason through", () => {
    const empty = makeSample(2, { input: { textContent: "page", images: [] }, output: { concepts: [], emptyReason: "no_assessable_content" } })
    expect(conceptPrecisionEvaluator.buildJudgeInput(empty).textContent).toContain("no_assessable_content")
  })

  it("fail fast on malformed output", () => {
    expect(() => conceptCoverageEvaluator.buildJudgeInput(makeSample(3, { output: { concepts: "x" } }))).toThrow()
  })
})
