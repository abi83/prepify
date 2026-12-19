import { describe, expect, it, vi } from "vitest"

import { createInMemoryStore } from "@/core/inMemoryStore"
import type { ExecutionConfig, Job } from "@/core/job"
import type { Llm } from "@/core/ports"
import { MAX_QUESTION_ROUNDS } from "@/lib/jobs/execution"
import { DEFAULT_CONCURRENCY, DEFAULT_JOB_SETTINGS, planJobs, runGeneration, runJobs, runPages, untracked, type GenerationParams, type RunnerPorts, type RunSelection } from "@/lib/jobs/generation"
import { testCatalog } from "@/test/modelCatalog"
import type { PrepState } from "@/types/prepState"

const CONFIG: ExecutionConfig = { model: "m", tier: "flex", timeoutMs: 1000, maxRetries: 0 }
const TARGET = { questionCount: 1, flashcardCount: 0, enabledTypes: [ "single_choice" ], difficultyMix: { easy: 1, medium: 0, hard: 0 } } as GenerationParams["target"]
const concept = { id: "c1", name: "Mitosis", description: "Cell division process in eukaryotes", importance: 0.9, misconceptions: [], language: "en" as const }
const PENDING_PAGES: PrepState = { images: [ { id: "i1", processed: false } ], concepts: [], questionCount: 0, questionJobCount: 0, unfinishedJobCount: 0, conceptUsage: {} }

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
    const done: PrepState = { images: [ { id: "i1", processed: true } ], concepts: [ concept ], questionCount: 1, questionJobCount: 1, unfinishedJobCount: 0, conceptUsage: {} }
    const ports = root({ complete: () => { throw new Error("unused") } }, done)
    const unfinished = await ports.store.createJob("u1", "page", [ "i1" ], CONFIG)
    h.llmsSeen.length = 0

    await runGeneration({ ...ports, listUnfinishedJobs: async () => [ unfinished ] }, { ...params() })

    expect(await ports.store.getJob("u1", unfinished.id)).toMatchObject({ status: "executed" })
  })

  it("resumes unfinished question jobs without planning more to reach the target", async () => {
    const planned: PrepState = { images: [ { id: "i1", processed: true } ], concepts: [ concept ], questionCount: 0, questionJobCount: 1, unfinishedJobCount: 0, conceptUsage: {} }
    const ports = root({ complete: () => { throw new Error("unused") } }, planned)
    const unfinished = await ports.store.createJob("u1", "question", [ "c1" ], CONFIG, { questionType: "flashcard", difficulty: "easy" })
    const createJob = vi.spyOn(ports.store, "createJob")

    await runGeneration({ ...ports, listUnfinishedJobs: async () => [ unfinished ] }, { ...params(), target: { ...TARGET, questionCount: 10 } })

    expect(await ports.store.getJob("u1", unfinished.id)).toMatchObject({ status: "executed" })
    expect(createJob).not.toHaveBeenCalled()
  })

  it("retries a resumed question job that fails again in place", async () => {
    const planned: PrepState = { images: [ { id: "i1", processed: true } ], concepts: [ concept ], questionCount: 0, questionJobCount: 1, unfinishedJobCount: 0, conceptUsage: {} }
    const ports = root({ complete: () => { throw new Error("unused") } }, planned)
    const unfinished = await ports.store.createJob("u1", "question", [ "c1" ], CONFIG, { questionType: "flashcard", difficulty: "easy" })
    const createJob = vi.spyOn(ports.store, "createJob")
    h.questionFailures = 1

    const summary = await runGeneration({ ...ports, listUnfinishedJobs: async () => [ unfinished ] }, { ...params(), target: { ...TARGET, questionCount: 10 } })

    expect(await ports.store.getJob("u1", unfinished.id)).toMatchObject({ status: "executed" })
    expect(summary.failed).toEqual([])
    expect(createJob).not.toHaveBeenCalled()
  })

  it("reports a resumed question job still failing after its last round", async () => {
    const planned: PrepState = { images: [ { id: "i1", processed: true } ], concepts: [ concept ], questionCount: 0, questionJobCount: 1, unfinishedJobCount: 0, conceptUsage: {} }
    const ports = root({ complete: () => { throw new Error("unused") } }, planned)
    const unfinished = await ports.store.createJob("u1", "question", [ "c1" ], CONFIG, { questionType: "flashcard", difficulty: "easy" })
    h.questionFailures = MAX_QUESTION_ROUNDS

    const summary = await runGeneration({ ...ports, listUnfinishedJobs: async () => [ unfinished ] }, { ...params(), target: { ...TARGET, questionCount: 10 } })

    expect(await ports.store.getJob("u1", unfinished.id)).toMatchObject({ status: "failed", failureReason: expect.stringContaining("rejected") })
    expect(summary.failed).toEqual([ { jobId: unfinished.id, reason: expect.stringContaining("rejected") } ])
  })
})

describe("plan/run split", () => {
  const unusedLlm: Llm = { complete: () => { throw new Error("unused") } }
  const TWO_IMAGES: PrepState = { images: [ { id: "i1", processed: false }, { id: "i2", processed: false } ], concepts: [], questionCount: 0, questionJobCount: 0, unfinishedJobCount: 0, conceptUsage: {} }
  const PLANNABLE: PrepState = { images: [ { id: "i1", processed: true } ], concepts: [ concept ], questionCount: 0, questionJobCount: 0, unfinishedJobCount: 0, conceptUsage: {} }
  const planParams = { actorId: "u1", prepId: "p1", config: CONFIG, target: TARGET }
  const run = (selection: RunSelection) => ({ ...params(), selection })

  /** Ports whose `listUnfinishedJobs` reads the store like the real repository does. */
  function livePorts(state: PrepState): RunnerPorts {
    const ports = root(unusedLlm, state)
    const created: Job[] = []
    const createJob = ports.store.createJob.bind(ports.store)
    ports.store.createJob = async (...args) => {
      const job = await createJob(...args)
      created.push(job)
      return job as never
    }
    ports.listUnfinishedJobs = async () => {
      const jobs = await Promise.all(created.map(job => ports.store.getJob("u1", job.id)))
      return jobs.filter((job): job is Job => job !== null && job.status !== "executed")
    }
    return ports
  }

  it("planJobs persists created jobs carrying the config and runs nothing", async () => {
    const ports = livePorts(TWO_IMAGES)
    h.llmsSeen.length = 0

    const jobs = await planJobs(ports, planParams)

    expect(jobs).toMatchObject([ { type: "page", inputIds: [ "i1", "i2" ], status: "created", config: CONFIG } ])
    expect(h.llmsSeen).toEqual([])
  })

  it("planJobs creates every question job up front, without LLM calls", async () => {
    const ports = livePorts(PLANNABLE)

    const jobs = await planJobs(ports, { ...planParams, target: { ...TARGET, questionCount: 1000 } })

    expect(jobs).toHaveLength(1000)
    expect(jobs.every(job => job.type === "question" && job.status === "created")).toBe(true)
  })

  it("planJobs is idempotent: unfinished jobs are returned, not duplicated", async () => {
    const ports = livePorts(TWO_IMAGES)
    const first = await planJobs(ports, planParams)
    const createJob = vi.spyOn(ports.store, "createJob")

    const again = await planJobs(ports, planParams)

    expect(again.map(job => job.id)).toEqual(first.map(job => job.id))
    expect(createJob).not.toHaveBeenCalled()
  })

  it("runJobs with ids executes only those and leaves the rest created", async () => {
    const ports = livePorts(PLANNABLE)
    const jobs = await planJobs(ports, { ...planParams, target: { ...TARGET, questionCount: 10 } })
    const chosen = jobs.slice(0, 7).map(job => job.id)

    const summary = await runJobs(ports, run({ ids: chosen }))

    expect(summary.results.map(result => result.jobId).sort()).toEqual([ ...chosen ].sort())
    expect(summary.results.every(result => result.status === "executed")).toBe(true)
    for (const job of jobs.slice(7)) expect(await ports.store.getJob("u1", job.id)).toMatchObject({ status: "created" })
  })

  it("runJobs with a limit runs the first N and reports the rest as skipped", async () => {
    const ports = livePorts(PLANNABLE)
    const jobs = await planJobs(ports, { ...planParams, target: { ...TARGET, questionCount: 5 } })

    const summary = await runJobs(ports, run({ limit: 2 }))

    expect(summary.results.map(result => result.jobId).sort()).toEqual(jobs.slice(0, 2).map(job => job.id).sort())
    expect(summary.skipped).toEqual(jobs.slice(2).map(job => job.id))
  })

  it("runJobs reports a failed job without throwing", async () => {
    const ports = livePorts(PLANNABLE)
    const [ job ] = await planJobs(ports, planParams)
    h.questionFailures = 1

    const summary = await runJobs(ports, run({ ids: [ job.id ] }))

    expect(summary.results).toEqual([ { jobId: job.id, status: "failed", reason: expect.stringContaining("rejected") } ])
  })

  it("runJobs throws on unknown and already executed ids", async () => {
    const ports = livePorts(TWO_IMAGES)
    const [ first ] = await planJobs(ports, planParams)
    await runJobs(ports, run({ ids: [ first.id ] }))

    await expect(runJobs(ports, run({ ids: [ "job-999" ] }))).rejects.toThrow("Unknown job")
    await expect(runJobs(ports, run({ ids: [ first.id ] }))).rejects.toThrow("executed")
  })
})
