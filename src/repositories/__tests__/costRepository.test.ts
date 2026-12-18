import { beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("@/lib/prisma", async () => {
  const { createPglitePrisma } = await import("@/test/pglitePrisma")
  return { prisma: await createPglitePrisma() }
})

import { estimateRunCost } from "@/lib/costEstimate"
import { prisma } from "@/lib/prisma"
import { loadCreatedJobs, loadObservedUsage, loadPrepCost } from "@/repositories/costRepository"
import { ForbiddenError } from "@/repositories/errors"
import * as prepRepository from "@/repositories/prepRepository"
import { testCatalog } from "@/test/modelCatalog"

const USER = "user-1"
const CONFIG = { model: "gpt-5-nano", tier: "flex", timeoutMs: 1000, maxRetries: 1 }
const SPEC = { questionType: "flashcard", difficulty: "easy" }

const call = (jobId: string, step: string, promptTokens: number, extra: { wasted?: boolean; costUsd?: number } = {}) =>
  ({ jobId, step, model: "gpt-5-nano", tier: "flex", promptTokens, cachedTokens: 0, completionTokens: 0, costUsd: extra.costUsd ?? 1, toolCalls: 0, executionMs: 1, wasted: extra.wasted ?? false })

beforeEach(async () => {
  await prisma.jobInput.deleteMany()
  await prisma.generationMeta.deleteMany()
  await prisma.job.deleteMany()
  await prisma.concept.deleteMany()
  await prisma.prep.deleteMany()
})

async function makeQuestionJob(prepId: string) {
  return prisma.job.create({ data: { prepId, type: "question", ...CONFIG, createdBy: USER, questionType: SPEC.questionType, difficulty: SPEC.difficulty } })
}

describe("loadPrepCost", () => {
  it("rolls up the prep's calls per step and job, wasted ones included in the job cost", async () => {
    const prep = await prepRepository.createPrep(USER, { title: "Prep", language: "en" })
    const job = await makeQuestionJob(prep.id)
    await prisma.generationMeta.createMany({ data: [ call(job.id, "build", 10), call(job.id, "review", 10, { wasted: true }), call(job.id, "rewrite", 10) ] })

    const rollup = await loadPrepCost(USER, prep.id)

    expect(rollup.byJob[job.id]).toEqual({ useful: 2, wasted: 1, total: 3 })
    expect(rollup.byStep.review).toEqual({ useful: 0, wasted: 1, total: 1 })
  })

  it("rejects a non-owner", async () => {
    const prep = await prepRepository.createPrep(USER, { title: "Prep", language: "en" })
    await expect(loadPrepCost("other", prep.id)).rejects.toThrow(ForbiddenError)
  })
})

describe("run estimate", () => {
  it("estimates created jobs from observed averages, ignoring wasted calls", async () => {
    const prep = await prepRepository.createPrep(USER, { title: "Prep", language: "en" })
    const done = await makeQuestionJob(prep.id)
    await prisma.generationMeta.createMany({ data: [
      call(done.id, "build", 1_000_000), call(done.id, "build", 3_000_000),
      call(done.id, "review", 1_000_000), call(done.id, "review", 99_000_000, { wasted: true }),
    ] })
    const created = await makeQuestionJob(prep.id)

    const estimate = estimateRunCost(testCatalog, await loadCreatedJobs(USER, [ created.id ]), await loadObservedUsage(USER))

    // build avg 2M + review avg 1M tokens at $0.025 per 1M; one retry adds rewrite (as build) + review.
    expect(estimate.estimate).toBe(true)
    expect(estimate.lowUsd).toBeCloseTo(3 * 0.025)
    expect(estimate.highUsd).toBeCloseTo(6 * 0.025)
  })

  it("rejects a job that is not created", async () => {
    const prep = await prepRepository.createPrep(USER, { title: "Prep", language: "en" })
    const job = await makeQuestionJob(prep.id)
    await prisma.job.update({ where: { id: job.id }, data: { status: "executed" } })

    await expect(loadCreatedJobs(USER, [ job.id ])).rejects.toThrow("not created")
  })
})
