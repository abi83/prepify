import { beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("@/lib/prisma", async () => {
  const { createPglitePrisma } = await import("@/test/pglitePrisma")
  return { prisma: await createPglitePrisma() }
})

import { prisma } from "@/lib/prisma"
import { forceRetryJob, createPrismaStore, retryJob } from "@/repositories/jobRepository"
import * as prepImageRepository from "@/repositories/prepImageRepository"
import * as prepRepository from "@/repositories/prepRepository"

const USER = "user-1"
const CONFIG = { model: "gpt-5-nano", tier: "flex", timeoutMs: 1000, maxRetries: 0 }
const META = { step: "ocr" as const, model: "gpt-5-nano", tier: "flex", temperature: 1, maxTokens: 32_000, promptTokens: 10, cachedTokens: 0, completionTokens: 5, totalTokens: 15, costUsd: 0.001, toolCalls: 0, executionMs: 123 }
const store = createPrismaStore()

beforeEach(async () => {
  await prisma.jobInput.deleteMany()
  await prisma.generationMeta.deleteMany()
  await prisma.job.deleteMany()
  await prisma.prepImage.deleteMany()
  await prisma.prep.deleteMany()
})

async function makeJob() {
  const prep = await prepRepository.createPrep(USER, { title: "Prep", language: "en" })
  const image = await prepImageRepository.createImage(USER, prep.id, `prep-pages/${prep.id}/key`)
  return { ...await store.createJob(USER, "page", [ image.id ], CONFIG), imageId: image.id }
}

const metas = (jobId: string) => prisma.generationMeta.findMany({ where: { jobId } })

describe("checkpoints", () => {
  it("saves a step with its metas as not wasted, once per key", async () => {
    const job = await makeJob()

    expect(await store.saveCheckpoint(USER, job.id, "a", { n: 1 }, [ META ])).toBe(true)
    expect(await store.saveCheckpoint(USER, job.id, "a", { n: 2 }, [ META ])).toBe(false)

    expect(await store.loadCheckpoints(USER, job.id)).toEqual({ a: { n: 1 } })
    const rows = await metas(job.id)
    expect(rows.filter(m => !m.wasted && m.checkpointId !== null)).toHaveLength(1)
    expect(rows.filter(m => m.wasted && m.checkpointId === null)).toHaveLength(1)
  })

  it("lets exactly one of two concurrent saves of a key win", async () => {
    const job = await makeJob()
    const results = await Promise.all([
      store.saveCheckpoint(USER, job.id, "a", 1, [ META ]),
      store.saveCheckpoint(USER, job.id, "a", 2, [ META ]),
    ])
    expect(results.filter(Boolean)).toHaveLength(1)
    expect(await prisma.jobCheckpoint.count({ where: { jobId: job.id } })).toBe(1)
  })

  it("survives a failed commit; retry keeps checkpoints and their metas as useful", async () => {
    const job = await makeJob()
    await store.saveCheckpoint(USER, job.id, "a", 1, [ META ])
    await store.commitJob(USER, job.id, "created", { status: "failed", failureReason: "boom", wastedMetas: [] })

    await retryJob(USER, job.id)

    expect(await store.loadCheckpoints(USER, job.id)).toEqual({ a: 1 })
    expect((await metas(job.id)).every(m => !m.wasted)).toBe(true)
  })

  it("force-retry drops checkpoints and flags their metas wasted", async () => {
    const job = await makeJob()
    await store.saveCheckpoint(USER, job.id, "a", 1, [ META ])
    await store.commitJob(USER, job.id, "created", { status: "failed", failureReason: "boom", wastedMetas: [] })

    await forceRetryJob(USER, job.id)

    expect(await store.loadCheckpoints(USER, job.id)).toEqual({})
    expect(await metas(job.id)).toMatchObject([ { wasted: true, checkpointId: null } ])
    expect(await store.getJob(USER, job.id)).toMatchObject({ status: "interrupted" })
  })

  it("refuses saves and clears on an executed job, and by a non-owner", async () => {
    const job = await makeJob()
    await expect(store.saveCheckpoint("other", job.id, "a", 1, [])).rejects.toThrow()

    await store.commitJob(USER, job.id, "created", { status: "executed", output: { pages: [ { imageId: job.imageId, ocr: { title: "T", text: "x", confidence: 0.9, visual_elements: [], language: "en" } } ], concepts: [], meta: { title: "T", description: "D", grade: null, discipline: null } }, metas: [], wastedMetas: [] })

    expect(await store.saveCheckpoint(USER, job.id, "a", 1, [ META ])).toBe(false)
    await expect(store.clearCheckpoints(USER, job.id)).rejects.toThrow()
  })
})
