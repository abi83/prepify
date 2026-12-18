import { describe, expect, it, vi } from "vitest"

import { createInMemoryStore } from "@/core/inMemoryStore"
import type { ExecutionConfig } from "@/core/job"
import type { Llm } from "@/core/ports"
import { DEFAULT_CONCURRENCY, DEFAULT_JOB_SETTINGS, createNextJobs, runCreatedJobs, runGeneration, runPages, untracked, type GenerationParams, type RunnerPorts } from "@/lib/jobs/generation"
import { testCatalog } from "@/test/modelCatalog"
import type { PrepState } from "@/types/prepState"

const CONFIG: ExecutionConfig = { model: "m", tier: "flex", timeoutMs: 1000, maxRetries: 0 }
const TARGET = { questionCount: 1, flashcardCount: 0, enabledTypes: [ "single_choice" ], difficultyMix: { easy: 1, medium: 0, hard: 0 } } as GenerationParams["target"]
const concept = { id: "c1", name: "Mitosis", description: "Cell division process in eukaryotes", importance: 0.9, misconceptions: [], language: "en" as const }
const PENDING_PAGES: PrepState = { images: [ { id: "i1", processed: false } ], concepts: [], questionCount: 0, questionJobCount: 0, unfinishedJobCount: 0, conceptUsage: {}, assetQuestionIds: [] }

const h = vi.hoisted(() => ({ llmsSeen: [] as unknown[], questionFailures: 0 }))

vi.mock("../pageJob", () => ({
  createLlmConceptMerger: () => ({}),
  createPageJobDefinition: (_input: unknown, deps: { llm: unknown }) => ({
    type: "page",
    run: async () => { h.llmsSeen.push(deps.llm); return { output: {}, metas: [], wastedMetas: [] } },
  }),
}))

vi.mock("../questionJob", () => ({
  createQuestionJobDefinition: () => ({
    type: "question",
    run: async () => {
      if (h.questionFailures-- > 0) throw new Error("rejected")
      return { output: {}, metas: [], wastedMetas: [] }
    },
  }),
}))

function params(): GenerationParams {
  return {
    actorId: "u1", prepId: "p1", apiKey: "sk", config: { model: "m", tier: "flex", ...DEFAULT_JOB_SETTINGS }, concurrency: DEFAULT_CONCURRENCY, target: TARGET,
    signal: new AbortController().signal,
    onProgress: () => {},
  }
}

/** A "root" differs from another only in the ports it builds. */
function root(llm: Llm, state: PrepState = PENDING_PAGES): RunnerPorts {
  return {
    store: { ...createInMemoryStore(), existingIds: async (_actorId, ids) => new Set(ids) },
    llm,
    logger: { info() {}, warn() {}, error() {} } as unknown as RunnerPorts["logger"],
    sampler: {} as RunnerPorts["sampler"],
    catalog: testCatalog,
    data: {
      loadState: async () => state,
      listImages: async () => [ { id: "i1", gcsKey: "k", ocrResult: null, language: null } ],
      loadQuestion: async (_prepId, questionId) => ({ id: questionId, content: {} }),
      downloadImage: async () => ({ base64: "eA==", mimeType: "image/png" }),
    },
    listUnfinishedJobs: async () => [],
    trackRun: untracked,
  }
}

describe("generation with swapped roots", () => {
  it("runs the same page definition against whichever Store/Llm the root supplies", async () => {
    const llmA: Llm = { complete: () => { throw new Error("unused") } }
    const llmB: Llm = { complete: () => { throw new Error("unused") } }

    await runPages(root(llmA), params())
    await runPages(root(llmB), params())

    expect(h.llmsSeen).toEqual([ llmA, llmB ])
  })

  it("resumes the jobs the root's listUnfinishedJobs port returns", async () => {
    const done: PrepState = { images: [ { id: "i1", processed: true } ], concepts: [ concept ], questionCount: 1, questionJobCount: 1, unfinishedJobCount: 0, conceptUsage: {}, assetQuestionIds: [] }
    const ports = root({ complete: () => { throw new Error("unused") } }, done)
    const unfinished = await ports.store.createJob("u1", "page", [ "i1" ], CONFIG)
    h.llmsSeen.length = 0

    await runGeneration({ ...ports, listUnfinishedJobs: async () => [ unfinished ] }, { ...params() })

    expect(await ports.store.getJob("u1", unfinished.id)).toMatchObject({ status: "executed" })
  })

  it("resumes unfinished question jobs without planning more to reach the target", async () => {
    const planned: PrepState = { images: [ { id: "i1", processed: true } ], concepts: [ concept ], questionCount: 0, questionJobCount: 1, unfinishedJobCount: 0, conceptUsage: {}, assetQuestionIds: [] }
    const ports = root({ complete: () => { throw new Error("unused") } }, planned)
    const unfinished = await ports.store.createJob("u1", "question", [ "c1" ], CONFIG, { questionType: "flashcard", difficulty: "easy" })
    const createJob = vi.spyOn(ports.store, "createJob")

    await runGeneration({ ...ports, listUnfinishedJobs: async () => [ unfinished ] }, { ...params(), target: { ...TARGET, questionCount: 10 } })

    expect(await ports.store.getJob("u1", unfinished.id)).toMatchObject({ status: "executed" })
    expect(createJob).not.toHaveBeenCalled()
  })

  it("replaces a resumed question job that fails again, superseding it", async () => {
    const planned: PrepState = { images: [ { id: "i1", processed: true } ], concepts: [ concept ], questionCount: 0, questionJobCount: 1, unfinishedJobCount: 0, conceptUsage: {}, assetQuestionIds: [] }
    const ports = root({ complete: () => { throw new Error("unused") } }, planned)
    const unfinished = await ports.store.createJob("u1", "question", [ "c1" ], CONFIG, { questionType: "flashcard", difficulty: "easy" })
    const createJob = vi.spyOn(ports.store, "createJob")
    h.questionFailures = 1

    await runGeneration({ ...ports, listUnfinishedJobs: async () => [ unfinished ] }, { ...params(), target: { ...TARGET, questionCount: 10 } })

    expect(await ports.store.getJob("u1", unfinished.id)).toMatchObject({ status: "superseded", failureReason: expect.stringContaining("rejected") })
    expect(createJob).toHaveBeenCalledTimes(1)
    expect(createJob).toHaveBeenCalledWith("u1", "question", [ "c1" ], expect.anything(), { questionType: "flashcard", difficulty: "easy" })
  })
})

describe("create/run split", () => {
  const TWO_IMAGES: PrepState = { images: [ { id: "i1", processed: false }, { id: "i2", processed: false } ], concepts: [], questionCount: 0, questionJobCount: 0, unfinishedJobCount: 0, conceptUsage: {}, assetQuestionIds: [] }
  const unusedLlm: Llm = { complete: () => { throw new Error("unused") } }

  function twoImageRoot() {
    const ports = root(unusedLlm, TWO_IMAGES)
    ports.data.listImages = async () => [ { id: "i1", gcsKey: "k1", ocrResult: null, language: null }, { id: "i2", gcsKey: "k2", ocrResult: null, language: null } ]
    return ports
  }
  const runParams = (jobIds: string[]) => ({ ...params(), jobIds })

  it("createNextJobs persists created jobs carrying the config and runs nothing", async () => {
    const ports = twoImageRoot()
    h.llmsSeen.length = 0

    const jobs = await createNextJobs(ports, { actorId: "u1", prepId: "p1", config: CONFIG, target: TARGET })

    expect(jobs).toMatchObject([ { type: "page", inputIds: [ "i1", "i2" ], status: "created", config: CONFIG } ])
    expect(await ports.store.getJob("u1", jobs[0].id)).toMatchObject({ status: "created", config: CONFIG })
    expect(h.llmsSeen).toEqual([])
  })

  it("createNextJobs throws while unfinished jobs exist", async () => {
    const ports = twoImageRoot()
    const unfinished = await ports.store.createJob("u1", "page", [ "i1" ], CONFIG)

    await expect(createNextJobs({ ...ports, listUnfinishedJobs: async () => [ unfinished ] }, { actorId: "u1", prepId: "p1", config: CONFIG, target: TARGET }))
      .rejects.toThrow(unfinished.id)
  })

  it("runCreatedJobs executes only the given ids", async () => {
    const ports = twoImageRoot()
    const [ first ] = await createNextJobs(ports, { actorId: "u1", prepId: "p1", config: CONFIG, target: TARGET })
    const second = await ports.store.createJob("u1", "page", [ "i2" ], CONFIG)

    await runCreatedJobs(ports, runParams([ first.id ]))

    expect(await ports.store.getJob("u1", first.id)).toMatchObject({ status: "executed" })
    expect(await ports.store.getJob("u1", second.id)).toMatchObject({ status: "created" })
  })

  it("runCreatedJobs without ids executes every unfinished job", async () => {
    const ports = twoImageRoot()
    const created = await createNextJobs(ports, { actorId: "u1", prepId: "p1", config: CONFIG, target: TARGET })

    await runCreatedJobs({ ...ports, listUnfinishedJobs: async () => created }, runParams([]))

    for (const job of created) expect(await ports.store.getJob("u1", job.id)).toMatchObject({ status: "executed" })
  })

  it("runCreatedJobs throws on unknown and already executed ids", async () => {
    const ports = twoImageRoot()
    const [ first ] = await createNextJobs(ports, { actorId: "u1", prepId: "p1", config: CONFIG, target: TARGET })
    await runCreatedJobs(ports, runParams([ first.id ]))

    await expect(runCreatedJobs(ports, runParams([ "job-999" ]))).rejects.toThrow("Unknown job")
    await expect(runCreatedJobs(ports, runParams([ first.id ]))).rejects.toThrow("already executed")
  })
})
