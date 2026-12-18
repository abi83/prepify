import { describe, expect, it } from "vitest"

import { nextJobs, type PlanTarget } from "@/core/lib/planner"
import type { PrepState } from "@/types/prepState"

const TARGET: PlanTarget = {
  questionCount: 5,
  flashcardCount: 0,
  enabledTypes: [ "single_choice", "sorting" ],
  difficultyMix: { easy: 1, medium: 1, hard: 1 },
}

const concept = (id: string, importance: number) => ({
  id,
  name: `Concept ${id}`,
  description: "A description that is long enough to be a realistic concept",
  importance,
  misconceptions: [],
  language: "en" as const,
})

const CONCEPTS = [ concept("c1", 0.9), concept("c2", 0.7), concept("c3", 0.5) ]

function state(overrides: Partial<PrepState> = {}): PrepState {
  return {
    images: [ { id: "i1", processed: true } ],
    concepts: CONCEPTS,
    questionCount: 0,
    questionJobCount: 0,
    unfinishedJobCount: 0,
    conceptUsage: {},
    assetQuestionIds: [],
    ...overrides,
  }
}

describe("nextJobs", () => {
  it("plans one page job over the whole image set on a new prep", () => {
    const images = [ { id: "i1", processed: false }, { id: "i2", processed: false } ]
    expect(nextJobs(state({ images, concepts: [] }), TARGET)).toEqual([ { type: "page", inputIds: [ "i1", "i2" ], question: null } ])
  })

  it("plans the page job over only the images not yet processed", () => {
    const images = [ { id: "i1", processed: true }, { id: "i2", processed: false } ]
    expect(nextJobs(state({ images }), TARGET)).toEqual([ { type: "page", inputIds: [ "i2" ], question: null } ])
  })

  it("plans the page job before anything else, even when questions exist", () => {
    const images = [ { id: "i1", processed: true }, { id: "i2", processed: false } ]
    const specs = nextJobs(state({ images, questionCount: 5, questionJobCount: 5, assetQuestionIds: [ "q1" ] }), TARGET)
    expect(specs.map(spec => spec.type)).toEqual([ "page" ])
  })

  it("plans nothing for a prep with no images", () => {
    expect(nextJobs(state({ images: [], concepts: [] }), TARGET)).toEqual([])
  })

  it("plans nothing once the pages are processed but no concepts were stored", () => {
    expect(nextJobs(state({ concepts: [] }), TARGET)).toEqual([])
  })

  it("plans one question job per missing question, carrying type and difficulty", () => {
    const specs = nextJobs(state(), TARGET)
    expect(specs).toHaveLength(5)
    for (const spec of specs) {
      expect(spec.type).toBe("question")
      expect(spec.inputIds.length).toBeGreaterThan(0)
      expect(spec.inputIds.every(id => CONCEPTS.some(c => c.id === id))).toBe(true)
      expect(spec.question).toEqual({ questionType: expect.stringMatching(/^(single_choice|sorting)$/), difficulty: expect.stringMatching(/^(easy|medium|hard)$/) })
    }
  })

  it("plans nothing once question jobs exist, even with fewer questions than the target", () => {
    expect(nextJobs(state({ questionCount: 2, questionJobCount: 5 }), { ...TARGET, questionCount: 10 })).toEqual([])
  })

  describe("flashcards", () => {
    const withConcepts = state()

    it("plans flashcardCount flashcard jobs besides questionCount quiz jobs", () => {
      const types = nextJobs(withConcepts, { ...TARGET, flashcardCount: 2 }).map(spec => spec.question?.questionType)
      expect(types.filter(t => t === "flashcard")).toHaveLength(2)
      expect(types.filter(t => t !== "flashcard")).toHaveLength(5)
    })

    it("plans no flashcards when flashcardCount is 0", () => {
      const types = nextJobs(withConcepts, { ...TARGET, flashcardCount: 0 }).map(spec => spec.question?.questionType)
      expect(types).not.toContain("flashcard")
      expect(types).toHaveLength(5)
    })
  })

  describe("additionalQuestions", () => {
    const EXISTING = { questionCount: 5, questionJobCount: 5 }

    it("plans that many new question jobs on a prep that already has questions", () => {
      const specs = nextJobs(state(EXISTING), { ...TARGET, additionalQuestions: 5 })
      expect(specs).toHaveLength(5)
      expect(specs.every(spec => spec.type === "question")).toBe(true)
    })

    it("applies the config's types to the new questions", () => {
      const specs = nextJobs(state(EXISTING), { ...TARGET, enabledTypes: [ "sorting" ], additionalQuestions: 3 })
      expect(specs.map(spec => spec.question?.questionType)).toEqual([ "sorting", "sorting", "sorting" ])
    })

    it("plans only assets while jobs are unfinished", () => {
      const specs = nextJobs(state({ ...EXISTING, unfinishedJobCount: 1, assetQuestionIds: [ "q1" ] }), { ...TARGET, additionalQuestions: 5 })
      expect(specs).toEqual([ { type: "asset", inputIds: [ "q1" ], question: null } ])
    })

    it("favours concepts the existing questions don't cover", () => {
      const skewed = state({ ...EXISTING, conceptUsage: { c1: 40 } })
      const uses = { c1: 0, other: 0 }
      for (let run = 0; run < 50; run++) {
        for (const spec of nextJobs(skewed, { ...TARGET, additionalQuestions: 5 })) {
          for (const id of spec.inputIds) uses[id === "c1" ? "c1" : "other"]++
        }
      }
      expect(uses.other).toBeGreaterThan(uses.c1 * 3)
    })
  })

  it("plans one asset job per question needing an asset once question jobs exist", () => {
    const specs = nextJobs(state({ questionCount: 3, questionJobCount: 3, assetQuestionIds: [ "q1", "q3" ] }), TARGET)
    expect(specs).toEqual([
      { type: "asset", inputIds: [ "q1" ], question: null },
      { type: "asset", inputIds: [ "q3" ], question: null },
    ])
  })
})
