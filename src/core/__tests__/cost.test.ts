import { describe, expect, it } from "vitest"

import { rollupCost } from "@/core/cost"

describe("rollupCost", () => {
  it("sums per step, per job and overall, wasted separately", () => {
    const rollup = rollupCost([
      { jobId: "j1", step: "build", costUsd: 1, wasted: false },
      { jobId: "j1", step: "review", costUsd: 2, wasted: true },
      { jobId: "j2", step: "build", costUsd: 4, wasted: false },
    ])

    expect(rollup.byStep.build).toEqual({ useful: 5, wasted: 0, total: 5 })
    expect(rollup.byStep.review).toEqual({ useful: 0, wasted: 2, total: 2 })
    expect(rollup.byJob.j1).toEqual({ useful: 1, wasted: 2, total: 3 })
    expect(rollup.total).toEqual({ useful: 5, wasted: 2, total: 7 })
  })

  it("is empty for no rows", () => {
    expect(rollupCost([])).toEqual({ byStep: {}, byJob: {}, total: { useful: 0, wasted: 0, total: 0 } })
  })
})
