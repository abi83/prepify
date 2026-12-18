import { beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("@/lib/prisma", async () => {
  const { createPglitePrisma } = await import("@/test/pglitePrisma")
  return { prisma: await createPglitePrisma() }
})

import type { ExecutionConfig, JobOutcome } from "@/core/job"
import { prisma } from "@/lib/prisma"
import { ForbiddenError, NotFoundError } from "@/repositories/errors"
import { createPrismaStore, listUnfinishedJobs } from "@/repositories/jobRepository"
import * as prepImageRepository from "@/repositories/prepImageRepository"
import * as prepRepository from "@/repositories/prepRepository"

const OWNER = "user-owner"
const OTHER = "user-other"

const CONFIG: ExecutionConfig = { model: "gpt-5-nano", tier: "flex", timeoutMs: 1000, maxRetries: 0 }

const META = { step: "ocr" as const, model: "gpt-5-nano", tier: "flex", temperature: 1, maxTokens: 32_000, promptTokens: 10, cachedTokens: 0, completionTokens: 5, totalTokens: 15, costUsd: 0.001, toolCalls: 0, executionMs: 123 }
const FAILED: JobOutcome<unknown> = { status: "failed", failureReason: "boom", wastedMetas: [] }

const PAGE_META = { title: "T", description: "D", grade: null, discipline: null }

function pageOutput(imageId: string, text: string, overrides: Record<string, unknown> = {}) {
  return { pages: [ { imageId, ocr: { title: "T", text, confidence: 0.9, visual_elements: [], language: "en" } } ], concepts: [], meta: PAGE_META, ...overrides }
}

function executedPage(imageId: string, text: string): Extract<JobOutcome<unknown>, { status: "executed" }> {
  return { status: "executed", output: pageOutput(imageId, text), metas: [ META ], wastedMetas: [] }
}

const store = createPrismaStore()

beforeEach(async () => {
  await prisma.asset.deleteMany()
  await prisma.question.deleteMany()
  await prisma.jobInput.deleteMany()
  await prisma.concept.deleteMany()
  await prisma.generationMeta.deleteMany()
  await prisma.job.deleteMany()
  await prisma.prepImage.deleteMany()
  await prisma.prep.deleteMany()
})

async function makeImage(userId: string) {
  const prep = await prepRepository.createPrep(userId, { title: "Prep", language: "en" })
  const image = await prepImageRepository.createImage(userId, prep.id, `prep-pages/${prep.id}/key`)
  return { prep, image }
}

async function makeConcept(userId: string) {
  const prep = await prepRepository.createPrep(userId, { title: "Prep", language: "en" })
  const conceptsJob = await prisma.job.create({
    data: {
      prepId: prep.id, type: "page", status: "executed",
      model: "gpt-5-nano", tier: "flex", timeoutMs: 1000, maxRetries: 0,
      createdBy: userId, output: [],
    },
  })
  const concept = await prisma.concept.create({
    data: { language: "en", name: "Mitosis", description: "Cell division process in eukaryotes", importance: 0.9, misconceptions: [], producedByJobId: conceptsJob.id },
  })
  return { prep, concept }
}

describe("createJob", () => {
  it("creates a job owned by the actor, with its inputs recorded", async () => {
    const { image } = await makeImage(OWNER)
    const job = await store.createJob(OWNER, "page", [ image.id ], CONFIG)

    expect(job).toMatchObject({ type: "page", status: "created", inputIds: [ image.id ], config: CONFIG, output: null, failureReason: null })
  })

  it("rejects an actor who doesn't own the input's Prep", async () => {
    const { image } = await makeImage(OWNER)
    await expect(store.createJob(OTHER, "page", [ image.id ], CONFIG)).rejects.toThrow(ForbiddenError)
  })

  it("rejects an input id that doesn't resolve to any known entity", async () => {
    await expect(store.createJob(OWNER, "page", [ "does-not-exist" ], CONFIG)).rejects.toThrow(NotFoundError)
  })

  it("resolves a Concept input via its producing job's Prep", async () => {
    const { concept } = await makeConcept(OWNER)
    const job = await store.createJob(OWNER, "page", [ concept.id ], CONFIG)

    expect(job).toMatchObject({ type: "page", status: "created", inputIds: [ concept.id ] })
  })

  it("rejects an actor who doesn't own a Concept input's Prep", async () => {
    const { concept } = await makeConcept(OWNER)
    await expect(store.createJob(OTHER, "page", [ concept.id ], CONFIG)).rejects.toThrow(ForbiddenError)
  })
})

describe("getJob", () => {
  it("returns null for a job that doesn't exist", async () => {
    expect(await store.getJob(OWNER, "does-not-exist")).toBeNull()
  })

  it("rejects a non-owner actor", async () => {
    const { image } = await makeImage(OWNER)
    const job = await store.createJob(OWNER, "page", [ image.id ], CONFIG)
    await expect(store.getJob(OTHER, job.id)).rejects.toThrow(ForbiddenError)
  })
})

describe("existingIds", () => {
  it("resolves only the ids that exist and are owned by the actor", async () => {
    const { image } = await makeImage(OWNER)
    const { image: otherImage } = await makeImage(OTHER)

    const resolved = await store.existingIds(OWNER, [ image.id, otherImage.id, "does-not-exist" ])
    expect(resolved).toEqual(new Set([ image.id ]))
  })

  it("resolves Concept ids alongside PrepImage ids, scoped to the actor", async () => {
    const { image } = await makeImage(OWNER)
    const { concept } = await makeConcept(OWNER)
    const { concept: otherConcept } = await makeConcept(OTHER)

    const resolved = await store.existingIds(OWNER, [ image.id, concept.id, otherConcept.id, "does-not-exist" ])
    expect(resolved).toEqual(new Set([ image.id, concept.id ]))
  })
})

describe("commitJob", () => {
  describe("question job", () => {
    const CONTENT = { front: "f", back: "b", back_explanation: "e", asset_hint: { needed: false, type: null, description: null } }
    const output = (overrides: Record<string, unknown> = {}) => ({ conceptIds: [], question: { type: "flashcard", content: CONTENT }, asset: null, ...overrides })
    const executedQuestion = (out: unknown): Extract<JobOutcome<unknown>, { status: "executed" }> =>
      ({ status: "executed", output: out, metas: [ META ], wastedMetas: [] })

    async function makeQuestionJob() {
      const { concept } = await makeConcept(OWNER)
      const job = await store.createJob(OWNER, "question", [ concept.id ], CONFIG, { questionType: "flashcard", difficulty: "easy" })
      return { concept, job }
    }

    it("persists the content unwrapped, without the type envelope or an asset", async () => {
      const { concept, job } = await makeQuestionJob()

      await store.commitJob(OWNER, job.id, "created", executedQuestion(output({ conceptIds: [ concept.id ] })))

      const question = await prisma.question.findFirstOrThrow({ where: { producedByJobId: job.id } })
      expect(question.content).toEqual(CONTENT)
      expect(await prisma.asset.count()).toBe(0)
    })

    it("writes the asset with the question, attributed to the question job", async () => {
      const { concept, job } = await makeQuestionJob()

      await store.commitJob(OWNER, job.id, "created", executedQuestion(output({ conceptIds: [ concept.id ], asset: { type: "formula", blob: "<svg></svg>" } })))

      const question = await prisma.question.findFirstOrThrow({ where: { producedByJobId: job.id } })
      expect(await prisma.asset.findMany()).toMatchObject([ { questionId: question.id, type: "formula", blob: "<svg></svg>", producedByJobId: job.id } ])
    })

    it("writes no asset for an empty blob", async () => {
      const { concept, job } = await makeQuestionJob()

      await store.commitJob(OWNER, job.id, "created", executedQuestion(output({ conceptIds: [ concept.id ], asset: { type: "table", blob: "" } })))

      expect(await prisma.asset.count()).toBe(0)
    })

    it("records the concept mix the question was built on as the job's inputs", async () => {
      const { concept, job } = await makeQuestionJob()
      const redrawn = await prisma.concept.create({ data: { name: "Meiosis", description: "Cell division producing gametes", importance: 0.5, misconceptions: [], language: "en", producedByJobId: concept.producedByJobId } })

      await store.commitJob(OWNER, job.id, "created", executedQuestion(output({ conceptIds: [ redrawn.id ] })))

      expect((await store.getJob(OWNER, job.id))?.inputIds).toEqual([ redrawn.id ])
    })
  })

  describe("output validation", () => {
    const executed = (output: unknown): Extract<JobOutcome<unknown>, { status: "executed" }> =>
      ({ status: "executed", output, metas: [ META ], wastedMetas: [] })

    it("strips extra prep-meta fields such as visibility and userId", async () => {
      const { prep, image } = await makeImage(OWNER)
      const job = await store.createJob(OWNER, "page", [ image.id ], CONFIG)
      const output = pageOutput(image.id, "hi", { meta: { ...PAGE_META, visibility: "public", userId: OTHER } })

      await store.commitJob(OWNER, job.id, "created", executed(output))

      expect(await prisma.prep.findUniqueOrThrow({ where: { id: prep.id } })).toMatchObject({ visibility: "private", userId: OWNER, title: "T" })
    })

    it("rejects prep-meta output that is out of range", async () => {
      const { image } = await makeImage(OWNER)
      const job = await store.createJob(OWNER, "page", [ image.id ], CONFIG)

      await expect(store.commitJob(OWNER, job.id, "created", executed(pageOutput(image.id, "hi", { meta: { ...PAGE_META, grade: 1.5, discipline: "Nope" } })))).rejects.toThrow()
      expect((await store.getJob(OWNER, job.id))?.status).toBe("created")
    })

    it("rejects a question whose content does not match its type", async () => {
      const { concept } = await makeConcept(OWNER)
      const job = await store.createJob(OWNER, "question", [ concept.id ], CONFIG, { questionType: "flashcard", difficulty: "easy" })

      await expect(store.commitJob(OWNER, job.id, "created", executed({ conceptIds: [ concept.id ], question: { type: "flashcard", content: { front: "<script>" } }, asset: null }))).rejects.toThrow()
      expect(await prisma.question.count()).toBe(0)
    })

    it("rejects page output without a supported language", async () => {
      const { image } = await makeImage(OWNER)
      const job = await store.createJob(OWNER, "page", [ image.id ], CONFIG)

      await expect(store.commitJob(OWNER, job.id, "created", executed({ pages: [ { imageId: image.id, ocr: { title: "T", text: "x", confidence: 0.9, visual_elements: [], language: "xx" } } ], concepts: [], meta: PAGE_META }))).rejects.toThrow()
    })

    it("rejects page output with malformed concepts", async () => {
      const { image } = await makeImage(OWNER)
      const job = await store.createJob(OWNER, "page", [ image.id ], CONFIG)

      await expect(store.commitJob(OWNER, job.id, "created", executed(pageOutput(image.id, "hi", { concepts: [ { name: "x", id: "forced" } ] })))).rejects.toThrow()
    })
  })

  it("retries a failed job: commits failed, then executed", async () => {
    const { image } = await makeImage(OWNER)
    const job = await store.createJob(OWNER, "page", [ image.id ], CONFIG)

    const failed = await store.commitJob(OWNER, job.id, "created", FAILED)
    expect(failed).toBe(true)
    expect(await store.getJob(OWNER, job.id)).toMatchObject({ status: "failed", failureReason: "boom", output: null })

    const executed = await store.commitJob(OWNER, job.id, "failed", executedPage(image.id, "hi"))
    expect(executed).toBe(true)
    expect(await store.getJob(OWNER, job.id)).toMatchObject({ status: "executed", output: { pages: [ { ocr: { text: "hi" } } ] }, failureReason: null })
  })

  it("marks the image done on an executed page job and failed (with error) when its failure names it rejected", async () => {
    const { image } = await makeImage(OWNER)
    const job = await store.createJob(OWNER, "page", [ image.id ], CONFIG)

    await store.commitJob(OWNER, job.id, "created", { ...FAILED, failureReason: `Page 1 [${image.id}]: ocr_text_too_short:5` })
    expect(await prisma.prepImage.findUniqueOrThrow({ where: { id: image.id } })).toMatchObject({ status: "failed", error: "ocr_text_too_short:5" })

    await store.commitJob(OWNER, job.id, "failed", executedPage(image.id, "hi"))
    expect(await prisma.prepImage.findUniqueOrThrow({ where: { id: image.id } })).toMatchObject({ status: "done", error: null })
  })

  it("leaves images untouched when a page job fails without rejecting any", async () => {
    const { image } = await makeImage(OWNER)
    const job = await store.createJob(OWNER, "page", [ image.id ], CONFIG)

    await store.commitJob(OWNER, job.id, "created", { ...FAILED, failureReason: "Page 1: token limit" })

    expect(await prisma.prepImage.findUniqueOrThrow({ where: { id: image.id } })).toMatchObject({ status: "pending", error: null })
  })

  it("writes pages, new concepts and the prep meta on an executed page job", async () => {
    const { prep, image } = await makeImage(OWNER)
    const job = await store.createJob(OWNER, "page", [ image.id ], CONFIG)
    const concept = { name: "Mitosis", description: "Cell division process in eukaryotes that yields two identical cells", importance: 0.9, misconceptions: [], language: "en" }

    await store.commitJob(OWNER, job.id, "created", { status: "executed", output: pageOutput(image.id, "hi", { concepts: [ concept ] }), metas: [ META ], wastedMetas: [] })

    expect(await prisma.prepImage.findUniqueOrThrow({ where: { id: image.id } })).toMatchObject({ status: "done", language: "en", producedByJobId: job.id })
    expect(await prisma.concept.findMany({ where: { producedByJobId: job.id } })).toMatchObject([ { name: "Mitosis" } ])
    expect(await prisma.prep.findUniqueOrThrow({ where: { id: prep.id } })).toMatchObject({ title: "T", description: "D", language: "en" })
  })

  it("commits only the winner of a concurrent race on the same job", async () => {
    const { image } = await makeImage(OWNER)
    const job = await store.createJob(OWNER, "page", [ image.id ], CONFIG)

    const [ first, second ] = await Promise.all([
      store.commitJob(OWNER, job.id, "created", executedPage(image.id, "A")),
      store.commitJob(OWNER, job.id, "created", executedPage(image.id, "B")),
    ])

    expect([ first, second ].filter(Boolean)).toHaveLength(1)
    expect([ first, second ].filter(c => !c)).toHaveLength(1)
    expect(await prisma.generationMeta.count({ where: { jobId: job.id } })).toBe(1)
  })

  it("writes no domain rows when it loses the commit race", async () => {
    const { image } = await makeImage(OWNER)
    const job = await store.createJob(OWNER, "page", [ image.id ], CONFIG)
    await store.commitJob(OWNER, job.id, "created", executedPage(image.id, "winner"))

    const lost = await store.commitJob(OWNER, job.id, "created", { ...executedPage(image.id, "loser"), wastedMetas: [ META ] })
    expect(lost).toBe(false)

    const reloaded = await prisma.prepImage.findUniqueOrThrow({ where: { id: image.id } })
    expect(reloaded.ocrResult).toEqual({ title: "T", text: "winner", visual_elements: [] })
    expect(await prisma.generationMeta.count({ where: { jobId: job.id } })).toBe(1)
  })

  it("leaves no partial domain rows when the commit fails", async () => {
    const { image } = await makeImage(OWNER)
    const job = await store.createJob(OWNER, "page", [ image.id ], CONFIG)

    // The OCR row is written, then the invalid meta fails the transaction.
    const invalidMeta = { ...META, promptTokens: "x" as unknown as number }
    await expect(
      store.commitJob(OWNER, job.id, "created", { ...executedPage(image.id, "doomed"), metas: [ invalidMeta ] })
    ).rejects.toThrow()

    expect(await store.getJob(OWNER, job.id)).toMatchObject({ status: "created" })
    const reloaded = await prisma.prepImage.findUniqueOrThrow({ where: { id: image.id } })
    expect(reloaded.ocrResult).toBeNull()
    expect(await prisma.generationMeta.count({ where: { jobId: job.id } })).toBe(0)
  })

  it("persists a failed outcome's wasted metas", async () => {
    const { image } = await makeImage(OWNER)
    const job = await store.createJob(OWNER, "page", [ image.id ], CONFIG)

    await store.commitJob(OWNER, job.id, "created", { ...FAILED, wastedMetas: [ META ] })

    const metas = await prisma.generationMeta.findMany({ where: { jobId: job.id } })
    expect(metas).toHaveLength(1)
    expect(metas[0].wasted).toBe(true)
  })

  it("lists a prep's created and failed jobs, not executed ones", async () => {
    const { prep, image } = await makeImage(OWNER)
    const created = await store.createJob(OWNER, "page", [ image.id ], CONFIG)
    const failed = await store.createJob(OWNER, "page", [ image.id ], CONFIG)
    await store.commitJob(OWNER, failed.id, "created", FAILED)
    const executed = await store.createJob(OWNER, "page", [ image.id ], CONFIG)
    await store.commitJob(OWNER, executed.id, "created", executedPage(image.id, "hi"))

    const jobs = await listUnfinishedJobs(OWNER, prep.id)
    expect(jobs.map(j => j.id).sort()).toEqual([ created.id, failed.id ].sort())
  })

  it("refuses to list a non-owner's unfinished jobs", async () => {
    const { prep } = await makeImage(OWNER)
    await expect(listUnfinishedJobs(OTHER, prep.id)).rejects.toThrow(ForbiddenError)
  })

  it("rejects a non-owner actor", async () => {
    const { image } = await makeImage(OWNER)
    const job = await store.createJob(OWNER, "page", [ image.id ], CONFIG)
    await expect(
      store.commitJob(OTHER, job.id, "created", executedPage(image.id, "hi"))
    ).rejects.toThrow(ForbiddenError)
  })
})
