import { beforeEach, describe, expect, it, vi } from "vitest"

import type { ExecutionConfig, Job, JobOutcome } from "@/core/job"
import { runGeneration, runPages, type GenerationParams, type GenerationProgress } from "@/lib/jobs/client/clientExecution"
import type { PrepState } from "@/types/prepState"

const CONFIG: ExecutionConfig = { model: "m", tier: "flex", timeoutMs: 1000, maxRetries: 0 }
const TARGET = { questionCount: 1, flashcardCount: 0, enabledTypes: [ "single_choice" ], difficultyMix: { easy: 1, medium: 0, hard: 0 } } as GenerationParams["target"]
const concept = { id: "c1", name: "Mitosis", description: "Cell division process in eukaryotes", importance: 0.9, misconceptions: [], language: "en" as const }

const DONE_STATE: PrepState = { images: [ { id: "i1", processed: true } ], concepts: [ concept ], questionCount: 1, questionJobCount: 1, unfinishedJobCount: 0, conceptUsage: {}, assetQuestionIds: [] }

const h = vi.hoisted(() => ({
  jobs: new Map<string, unknown>(),
  unfinished: [] as unknown[],
  state: null as unknown,
  ran: [] as string[],
  nextId: 0,
}))

vi.mock("@/actions/modelCatalog", async () => ({ getModelCatalog: async () => (await import("@/test/modelCatalog")).testCatalog }))
vi.mock("@/actions/jobs", () => ({
  createJob: async (type: string, inputIds: string[], config: unknown, question?: unknown) => {
    const job = { id: `new-${h.nextId++}`, type, status: "created", inputIds, config, question: question ?? null, output: null, failureReason: null }
    h.jobs.set(job.id, job)
    return job
  },
  getJob: async (id: string) => h.jobs.get(id) ?? null,
  existingIds: async (ids: string[]) => ids,
  commitJob: async (id: string, _from: string, outcome: JobOutcome<unknown>) => {
    h.jobs.set(id, { ...(h.jobs.get(id) as object), ...outcome })
    return true
  },
  loadCheckpoints: async () => ({}),
  saveCheckpoint: async () => true,
  listUnfinishedJobs: async () => h.unfinished,
}))
vi.mock("@/actions/prepImages", () => ({
  listMyPrepImages: async () => [ { id: "i1", gcsKey: "k", ocrResult: { title: "T", text: "t", visual_elements: [] }, language: "en" } ],
}))
vi.mock("@/actions/prepState", () => ({ loadMyPrepState: async () => h.state }))
vi.mock("@/actions/questions", () => ({ loadMyQuestion: async () => { throw new Error("not used") } }))
vi.mock("@/actions/uploads", () => ({ getReadSignedUrl: async () => "https://example.test/img" }))

function fakeDefinition(type: string, output: unknown) {
  return () => ({ type, run: async () => { h.ran.push(type); return { output, metas: [], wastedMetas: [] } } })
}
vi.mock("@/lib/jobs/pageJob", () => ({ createPageJobDefinition: fakeDefinition("page", null), createLlmConceptMerger: () => ({}) }))
vi.mock("@/lib/jobs/questionJob", () => ({ createQuestionJobDefinition: fakeDefinition("question", null) }))

function job(id: string, type: string, status: "created" | "failed"): Job {
  const base = { id, type, inputIds: type === "page" ? [ "i1" ] : [ "c1" ], config: CONFIG, question: null }
  return status === "created"
    ? { ...base, status, output: null, failureReason: null }
    : { ...base, status, output: null, failureReason: "boom", terminal: false }
}

function params(events: GenerationProgress[] = []): GenerationParams {
  return {
    actorId: "u1", prepId: "p1", apiKey: "sk", model: "m", tier: "flex", target: TARGET,
    signal: new AbortController().signal,
    logger: { info() {}, warn() {}, error() {} } as unknown as GenerationParams["logger"],
    sampler: {} as GenerationParams["sampler"],
    onProgress: e => events.push(e),
  }
}

beforeEach(() => {
  h.jobs.clear()
  h.unfinished = []
  h.state = DONE_STATE
  h.ran = []
  h.nextId = 0
  vi.stubGlobal("fetch", async () => ({ blob: async () => new Blob([ "x" ], { type: "image/png" }) }))
  vi.stubGlobal("FileReader", class {
    result = "data:image/png;base64,eA=="
    onload: () => void = () => {}
    readAsDataURL() { queueMicrotask(() => this.onload()) }
  })
})

describe("runGeneration", () => {
  it("re-executes unfinished jobs in stage order, regardless of listing order", async () => {
    const unfinished = [ job("q1", "question", "created"), job("p1", "page", "failed") ]
    h.unfinished = unfinished
    unfinished.forEach(j => h.jobs.set(j.id, j))

    await runGeneration(params())

    expect(h.ran).toEqual([ "page", "question" ])
  })

  it("runs nothing when no jobs are unfinished and the target is met", async () => {
    await runGeneration(params())
    expect(h.ran).toEqual([])
  })

  it("emits per-stage done/total progress and ends with done", async () => {
    const unfinished = [ job("p1", "page", "created"), job("p2", "page", "failed"), job("q1", "question", "created") ]
    h.unfinished = unfinished
    unfinished.forEach(j => h.jobs.set(j.id, j))
    const events: GenerationProgress[] = []

    await runGeneration(params(events))

    expect(events).toEqual([
      { stage: "page", done: 0, total: 2 },
      { stage: "page", done: 1, total: 2 },
      { stage: "page", done: 2, total: 2 },
      { stage: "questions", done: 0, total: 1 },
      { stage: "questions", done: 1, total: 1 },
      { stage: "done" },
    ])
  })
})

describe("runPages", () => {
  it("runs nothing when there is nothing to do", async () => {
    await runPages(params())
    expect(h.ran).toEqual([])
  })

  it("processes pending images", async () => {
    h.state = { ...DONE_STATE, images: [ { id: "i1", processed: false } ] }

    await runPages(params())
    expect(h.ran).toEqual([ "page" ])
  })

  it("re-executes unfinished page jobs only", async () => {
    const unfinished = [ job("p1", "page", "failed"), job("q1", "question", "created") ]
    h.unfinished = unfinished
    unfinished.forEach(j => h.jobs.set(j.id, j))

    await runPages(params())
    expect(h.ran).toEqual([ "page" ])
  })
})
