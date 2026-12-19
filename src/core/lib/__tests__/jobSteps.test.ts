import { describe, expect, it } from "vitest"

import { jobSteps, type StepsInput } from "@/core/lib/jobSteps"

const page = (over: Partial<StepsInput>): StepsInput => ({ type: "page", status: "failed", inputCount: 2, checkpointKeys: [], calls: [], ...over })
const question = (over: Partial<StepsInput>): StepsInput => ({ type: "question", status: "failed", inputCount: 2, checkpointKeys: [], calls: [], ...over })

describe("jobSteps", () => {
  it("marks a partly-failed page job: finished steps done, the first unfinished one failed, the rest pending", () => {
    const steps = jobSteps(page({ checkpointKeys: [ "ocr:a", "ocr:b", "extract:a" ] }))

    expect(steps.map(s => [ s.key, s.done, s.total, s.status ])).toEqual([
      [ "ocr", 2, 2, "done" ],
      [ "extract", 1, 2, "failed" ],
      [ "merge", 0, 2, "pending" ],
      [ "meta", 0, 1, "pending" ],
    ])
  })

  it("marks the first unfinished step running while the job runs", () => {
    expect(jobSteps(page({ status: "running" })).map(s => s.status)).toEqual([ "running", "pending", "pending", "pending" ])
  })

  it("settles the merge total at the merges that ran once the job got past it", () => {
    const steps = jobSteps(page({ status: "executed", checkpointKeys: [ "ocr:a", "ocr:b", "extract:a", "extract:b", "merge:a", "meta" ] }))

    expect(steps.every(s => s.status === "done")).toBe(true)
    expect(steps[2]).toMatchObject({ done: 1, total: 1 })
  })

  it("sums cost per step, folding build, review and rewrite into the question step, and splits out wasted", () => {
    const steps = jobSteps(question({ checkpointKeys: [ "mix" ], calls: [
      { step: "build", costUsd: 0.01, wasted: true },
      { step: "review", costUsd: 0.02, wasted: false },
      { step: "rewrite", costUsd: 0.04, wasted: false },
    ] }))

    expect(steps.find(s => s.key === "question")).toMatchObject({ status: "failed", costUsd: 0.07, wastedUsd: 0.01 })
    expect(steps.find(s => s.key === "mix")).toMatchObject({ status: "done", costUsd: 0 })
  })

  it("shows the asset step as failed when a question job stopped after the question", () => {
    const steps = jobSteps(question({ checkpointKeys: [ "mix", "question" ] }))

    expect(steps.map(s => [ s.key, s.status ])).toEqual([ [ "mix", "done" ], [ "question", "done" ], [ "asset", "failed" ] ])
  })

  it("omits the asset step of an executed question without one", () => {
    expect(jobSteps(question({ status: "executed", checkpointKeys: [ "mix", "question" ] })).map(s => s.key)).toEqual([ "mix", "question" ])
  })

  it("throws on an unknown job type or cost step", () => {
    expect(() => jobSteps(page({ type: "x" }))).toThrow("Unknown job type")
    expect(() => jobSteps(page({ calls: [ { step: "unknown", costUsd: 1, wasted: false } ] }))).toThrow("Unknown cost step")
  })
})
