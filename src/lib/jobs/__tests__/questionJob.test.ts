import { beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("@/lib/currentUser", () => ({ requireUserId: async () => "user-owner" }))

vi.mock("@/lib/prisma", async () => {
  const { createPglitePrisma } = await import("@/test/pglitePrisma")
  return { prisma: await createPglitePrisma() }
})

const runBuilder = vi.fn()
vi.mock("@/lib/agents/builders", () => ({ BUILDERS: new Proxy({}, { get: () => (...args: unknown[]) => runBuilder(...args) }) }))

const routeAsset = vi.fn()
vi.mock("@/lib/agents/assets/assetRouter", () => ({ routeAsset: (...args: unknown[]) => routeAsset(...args) }))

const runQuestionReviewer = vi.fn()
vi.mock("@/lib/agents/QuestionReviewer", async importOriginal => ({
  ...(await importOriginal<typeof import("@/lib/agents/QuestionReviewer")>()),
  runQuestionReviewer: (...args: unknown[]) => runQuestionReviewer(...args),
}))

import { createInMemoryStore } from "@/core/inMemoryStore"
import type { ExecutionConfig } from "@/core/job"
import type { Llm, ProgressSink } from "@/core/ports"
import { runJob } from "@/core/runJob"
import { createQuestionJobDefinition, redrawMix, type QuestionJobInput } from "@/lib/jobs/questionJob"
import { consoleLogger } from "@/lib/logger"
import { prisma } from "@/lib/prisma"
import { noopSampler } from "@/lib/sampler/noopSampler"
import { ForbiddenError } from "@/repositories/errors"
import { createPrismaStore } from "@/repositories/jobRepository"
import * as prepRepository from "@/repositories/prepRepository"
import { testCatalog } from "@/test/modelCatalog"

const OWNER = "user-owner"
const OTHER = "user-other"
const CONFIG: ExecutionConfig = { model: "gpt-5-nano", tier: "flex", timeoutMs: 1000, maxRetries: 1 }
const SPEC = { questionType: "flashcard", difficulty: "easy" }

const NOOP_LLM: Llm = { complete: () => { throw new Error("not used") } }
const NOOP_PROGRESS: ProgressSink = { report: () => {} }

const META = { model: "gpt-5-nano", tier: "flex", promptTokens: 10, cachedTokens: 0, completionTokens: 5, totalTokens: 15, costUsd: 0.001, toolCalls: 0, executionMs: 123 }

const CONCEPT = { name: "Mitosis", description: "Cell division process in eukaryotes", importance: 0.9, misconceptions: [] }

const QUESTION = {
  type: "flashcard",
  content: { front: "What is mitosis?", back: "Cell division", back_explanation: "Produces two identical cells", asset_hint: { needed: false, type: null, description: null } },
}

const METRIC = { score: 0.5, comment: "Too vague" }
const REVIEW = {
  scores: { correctness: METRIC, conceptAlignment: METRIC, clarity: METRIC, cognitiveDemand: METRIC, distractorQuality: null },
  comment: "Needs work",
}

async function makeConcept(userId: string) {
  const prep = await prepRepository.createPrep(userId, { title: "Prep", language: "en" })
  const conceptsJob = await prisma.job.create({
    data: {
      prepId: prep.id, type: "concepts", status: "executed",
      model: "gpt-5-nano", tier: "flex", timeoutMs: 1000, maxRetries: 0,
      createdBy: userId, output: [],
    },
  })
  const concept = await prisma.concept.create({ data: { ...CONCEPT, language: "en", producedByJobId: conceptsJob.id } })
  return { prep, concept }
}

const DEPS = { llm: NOOP_LLM, logger: consoleLogger, sampler: noopSampler, catalog: testCatalog }

async function execute(jobId: string, conceptId: string) {
  const definition = createQuestionJobDefinition({ concepts: [ { ...CONCEPT, id: conceptId, language: "en" } ], usage: {} }, DEPS)
  return runJob(
    definition,
    { store: createPrismaStore(), llm: NOOP_LLM, progress: NOOP_PROGRESS },
    { actorId: OWNER, jobId, apiKey: "sk-test", signal: new AbortController().signal },
  )
}

beforeEach(async () => {
  await prisma.jobInput.deleteMany()
  await prisma.generationMeta.deleteMany()
  await prisma.question.deleteMany()
  await prisma.job.deleteMany()
  await prisma.concept.deleteMany()
  await prisma.prep.deleteMany()
  runBuilder.mockReset()
  runQuestionReviewer.mockReset()
  routeAsset.mockReset()
})

describe("question job", () => {
  it("runs end-to-end: the Question row and GenerationMeta rows are persisted, rejected attempts flagged wasted", async () => {
    const { prep, concept } = await makeConcept(OWNER)
    runBuilder.mockResolvedValue({ output: QUESTION, meta: META })
    runQuestionReviewer
      .mockResolvedValueOnce({ output: { review: REVIEW, passed: false }, meta: META })
      .mockResolvedValueOnce({ output: { review: REVIEW, passed: true }, meta: META })

    const store = createPrismaStore()
    const job = await store.createJob(OWNER, "question", [ concept.id ], CONFIG, SPEC)
    expect(job.question).toEqual(SPEC)

    const result = await execute(job.id, concept.id)
    expect(result).toMatchObject({ committed: true, status: "executed" })
    expect(runBuilder.mock.calls[1][5]).toMatchObject({ question: QUESTION })

    const questions = await prisma.question.findMany({ where: { producedByJobId: job.id } })
    expect(questions).toHaveLength(1)
    expect(questions[0]).toMatchObject({ prepId: prep.id, type: "flashcard", difficulty: "easy", language: "en", content: QUESTION.content })
    expect(await prisma.asset.count()).toBe(0)
    expect(routeAsset).not.toHaveBeenCalled()

    const metas = await prisma.generationMeta.findMany({ where: { jobId: job.id } })
    expect(metas).toHaveLength(4)
    expect(metas.filter(m => m.wasted)).toHaveLength(2)
    expect(metas[0]).toMatchObject({ jobId: job.id, promptTokens: 10 })
    expect(metas.map(m => [ m.step, m.wasted ]).sort()).toEqual([
      [ "build", true ], [ "review", false ], [ "review", true ], [ "rewrite", false ],
    ])
  })

  it("fails once the attempt limit is exhausted, with every call recorded wasted", async () => {
    const { concept } = await makeConcept(OWNER)
    runBuilder.mockResolvedValue({ output: QUESTION, meta: META })
    runQuestionReviewer.mockResolvedValue({ output: { review: REVIEW, passed: false }, meta: META })

    const store = createPrismaStore()
    const job = await store.createJob(OWNER, "question", [ concept.id ], CONFIG, SPEC)

    const result = await execute(job.id, concept.id)
    expect(result).toMatchObject({ committed: true, status: "failed", failureReason: "No passing review after 2 attempt(s): Needs work" })
    expect(runBuilder).toHaveBeenCalledTimes(2)

    expect(await prisma.question.count()).toBe(0)
    const metas = await prisma.generationMeta.findMany({ where: { jobId: job.id } })
    expect(metas).toHaveLength(4)
    expect(metas.every(m => m.wasted)).toBe(true)
  })

  it("records the calls made before an error as wasted", async () => {
    const { concept } = await makeConcept(OWNER)
    runBuilder.mockResolvedValue({ output: QUESTION, meta: META })
    runQuestionReviewer.mockRejectedValue(new Error("reviewer down"))

    const store = createPrismaStore()
    const job = await store.createJob(OWNER, "question", [ concept.id ], CONFIG, SPEC)

    const result = await execute(job.id, concept.id)
    expect(result).toMatchObject({ committed: true, status: "failed", failureReason: "reviewer down" })

    const metas = await prisma.generationMeta.findMany({ where: { jobId: job.id } })
    expect(metas).toHaveLength(1)
    expect(metas[0].wasted).toBe(true)
  })

  it("rejects a non-owner actor", async () => {
    const { concept } = await makeConcept(OWNER)
    const store = createPrismaStore()

    await expect(store.createJob(OTHER, "question", [ concept.id ], CONFIG, SPEC)).rejects.toThrow(ForbiddenError)
  })
})

describe("question job steps", () => {
  const A = { ...CONCEPT, name: "Mitosis", id: "a", language: "en" as const }
  const B = { ...CONCEPT, name: "Meiosis", id: "b", language: "en" as const }
  const C = { ...CONCEPT, name: "Osmosis", id: "c", language: "en" as const }
  const NEEDS_ASSET = { ...QUESTION, content: { ...QUESTION.content, asset_hint: { needed: true, type: "formula", description: "E=mc^2" } } }
  const ASSET = { type: "formula", blob: "<svg></svg>" }
  const ASSET_META = { ...META, costUsd: 0.002 }
  const PASS = { output: { review: REVIEW, passed: true }, meta: META }
  const REJECT = { output: { review: REVIEW, passed: false }, meta: META }

  const input: QuestionJobInput = { concepts: [ A, B, C ], usage: {} }
  const store = { ...createInMemoryStore(), existingIds: async (_actorId: string, ids: string[]) => new Set(ids) }

  async function start(inputIds: string[]) {
    const job = await store.createJob("u", "question", inputIds, CONFIG, SPEC)
    const attempt = () => runJob(createQuestionJobDefinition(input, DEPS), { store, llm: NOOP_LLM, progress: NOOP_PROGRESS }, { actorId: "u", jobId: job.id, apiKey: "k", signal: new AbortController().signal })
    return { job, attempt }
  }
  const builtConceptNames = (call: number) => (runBuilder.mock.calls[call][0] as { concepts: { name: string }[] }).concepts.map(c => c.name)

  it("runs the asset step only for a hint that needs one, and outputs the finished question", async () => {
    runBuilder.mockResolvedValue({ output: NEEDS_ASSET, meta: META })
    runQuestionReviewer.mockResolvedValue(PASS)
    routeAsset.mockResolvedValue({ output: ASSET, meta: ASSET_META })
    const { job, attempt } = await start([ "a" ])

    const result = await attempt()

    expect(result).toMatchObject({ status: "executed", output: { conceptIds: [ "a" ], question: NEEDS_ASSET, asset: ASSET } })
    expect(Object.keys(await store.loadCheckpoints("u", job.id)).sort()).toEqual([ "asset", "mix", "question" ])
  })

  it("runs no asset step when the hint needs none", async () => {
    runBuilder.mockResolvedValue({ output: QUESTION, meta: META })
    runQuestionReviewer.mockResolvedValue(PASS)
    const { job, attempt } = await start([ "a" ])

    expect(await attempt()).toMatchObject({ status: "executed", output: { asset: null } })
    expect(routeAsset).not.toHaveBeenCalled()
    expect(Object.keys(await store.loadCheckpoints("u", job.id)).sort()).toEqual([ "mix", "question" ])
  })

  it("fails on an asset failure and a retry reuses the built and reviewed question", async () => {
    runBuilder.mockResolvedValue({ output: NEEDS_ASSET, meta: META })
    runQuestionReviewer.mockResolvedValue(PASS)
    routeAsset.mockRejectedValueOnce(new Error("diagram down")).mockResolvedValue({ output: ASSET, meta: ASSET_META })
    const { attempt } = await start([ "a" ])

    expect(await attempt()).toMatchObject({ status: "failed", failureReason: "diagram down" })
    expect(await attempt()).toMatchObject({ status: "executed", output: { conceptIds: [ "a" ], asset: ASSET } })
    expect(runBuilder).toHaveBeenCalledTimes(1)
    expect(runQuestionReviewer).toHaveBeenCalledTimes(1)
  })

  it("fails an exhausted review loop; the retry redraws the mix and reuses nothing from the failed one", async () => {
    runBuilder.mockResolvedValue({ output: QUESTION, meta: META })
    runQuestionReviewer.mockResolvedValue(REJECT)
    const { job, attempt } = await start([ "a" ])

    expect(await attempt()).toMatchObject({ status: "failed" })
    expect(Object.keys(await store.loadCheckpoints("u", job.id)).sort()).toEqual([ "exhausted", "mix" ])
    expect(builtConceptNames(0)).toEqual([ "Mitosis" ])

    runQuestionReviewer.mockResolvedValue(PASS)
    const retried = await attempt()

    expect(retried).toMatchObject({ status: "executed" })
    expect(retried.committed && retried.status === "executed" && retried.output.conceptIds).toHaveLength(1)
    expect(builtConceptNames(2)).not.toContain("Mitosis")
    expect(runBuilder).toHaveBeenCalledTimes(3)
    expect(Object.keys(await store.loadCheckpoints("u", job.id)).sort()).toEqual([ "mix", "question" ])
  })

  it("keeps the mix when the failure isn't an exhausted review loop", async () => {
    runBuilder.mockResolvedValue({ output: QUESTION, meta: META })
    runQuestionReviewer.mockRejectedValueOnce(new Error("reviewer down")).mockResolvedValue(PASS)
    const { attempt } = await start([ "b" ])

    expect(await attempt()).toMatchObject({ status: "failed", failureReason: "reviewer down" })
    expect(await attempt()).toMatchObject({ status: "executed", output: { conceptIds: [ "b" ] } })
  })

  it("redraws a mix of the same size, still different from the failed one", async () => {
    runBuilder.mockResolvedValue({ output: QUESTION, meta: META })
    runQuestionReviewer.mockResolvedValueOnce(REJECT).mockResolvedValueOnce(REJECT).mockResolvedValue(PASS)
    const { attempt } = await start([ "a", "b" ])

    await attempt()
    const retried = await attempt()

    expect(retried).toMatchObject({ status: "executed", output: { conceptIds: expect.arrayContaining([ "c" ]) } })
    expect(retried.committed && retried.status === "executed" && retried.output.conceptIds).toHaveLength(2)
  })
})

describe("redrawMix", () => {
  const concepts = [ "a", "b", "c", "d" ].map(id => ({ ...CONCEPT, id, name: `Concept ${id}`, language: "en" as const }))
  const input: QuestionJobInput = { concepts, usage: {} }

  it("keeps the failed mix's size and draws only concepts outside it", () => {
    for (let i = 0; i < 20; i++) {
      const mix = redrawMix(input, [ "a", "b" ])
      expect(mix).toHaveLength(2)
      expect(new Set(mix)).toEqual(new Set([ "c", "d" ]))
    }
  })

  it("falls back to the failed concepts only when no other exists", () => {
    expect(redrawMix({ concepts: concepts.slice(0, 1), usage: {} }, [ "a" ])).toEqual([ "a" ])
  })
})
