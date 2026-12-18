import { beforeEach, describe, expect, it, vi } from "vitest"

const agents = vi.hoisted(() => ({
  ocr: vi.fn(),
  extract: vi.fn(),
  meta: vi.fn(),
  merge: vi.fn(),
}))
vi.mock("@/lib/agents/OcrAgent", async importActual => ({ ...await importActual<typeof import("@/lib/agents/OcrAgent")>(), runOcrAgent: agents.ocr }))
vi.mock("@/lib/agents/ConceptExtractor", () => ({ runConceptExtractor: agents.extract }))
vi.mock("@/lib/agents/PrepMeta", () => ({ runPrepMeta: agents.meta }))
vi.mock("@/lib/agents/ConceptMerger", () => ({ runConceptMerger: agents.merge }))

import { createInMemoryStore } from "@/core/inMemoryStore"
import type { ExecutionConfig } from "@/core/job"
import { parseRejectedPages } from "@/core/lib/pageFailures"
import type { Llm, PrepImageRef, ProgressSink } from "@/core/ports"
import { runJob } from "@/core/runJob"
import { OcrRejectedError } from "@/lib/agents/OcrAgent"
import { createLlmConceptMerger, createPageJobDefinition, type ConceptMerger, type PageJobInput } from "@/lib/jobs/pageJob"
import { consoleLogger } from "@/lib/logger"
import { noopSampler } from "@/lib/sampler/noopSampler"
import { testCatalog } from "@/test/modelCatalog"
import type { StoredConcept } from "@/types/pipeline"

const CONFIG: ExecutionConfig = { model: "gpt-5-nano", tier: "flex", timeoutMs: 1000, maxRetries: 0 }
const NOOP_LLM: Llm = { complete: () => { throw new Error("not used") } }
const PROGRESS: ProgressSink = { report: () => {} }
const DEPS = { llm: NOOP_LLM, logger: consoleLogger, sampler: noopSampler, catalog: testCatalog }
const META = { model: "gpt-5-nano", tier: "flex", temperature: 1, maxTokens: 1000, promptTokens: 10, cachedTokens: 0, completionTokens: 5, totalTokens: 15, costUsd: 0.001, toolCalls: 0, executionMs: 1 }

const concept = (name: string, language: "en" | "de" = "en"): StoredConcept => ({
  name, description: "Cell division process in eukaryotes that yields two identical cells", importance: 0.9, misconceptions: [], language,
})
const image = (id: string): PrepImageRef => ({ id, gcsKey: `key-${id}`, ocrResult: null, language: null })
const ocrOutput = (id: string) => ({ title: `T${id}`, text: `text of ${id}`, confidence: 0.9, language: "en", visual_elements: [] })

/** Merger that keeps every incoming concept whose name isn't stored yet. */
const dedupingMerger: ConceptMerger = {
  merge: async (incoming, stored) => ({ added: incoming.filter(c => !stored.some(s => s.name === c.name)), metas: [] }),
}

function makeInput(images: PrepImageRef[], overrides: Partial<PageJobInput> = {}): PageJobInput {
  return { images, stored: [], download: async () => ({ base64: "eA==", mimeType: "image/png" }), merger: dedupingMerger, ...overrides }
}

async function run(input: PageJobInput, store = { ...createInMemoryStore(), existingIds: async (_actorId: string, ids: string[]) => new Set(ids) }, inputIds = input.images.map(i => i.id), progress: ProgressSink = PROGRESS) {
  const job = await store.createJob("u", "page", inputIds, CONFIG)
  const attempt = () => runJob(createPageJobDefinition(input, DEPS), { store, llm: NOOP_LLM, progress }, { actorId: "u", jobId: job.id, apiKey: "k", signal: new AbortController().signal })
  return { store, job, attempt }
}

beforeEach(() => {
  Object.values(agents).forEach(mock => mock.mockReset())
  agents.ocr.mockImplementation(async (images: { base64: string }[]) => ({ output: ocrOutput("x"), meta: META, images }))
  agents.extract.mockImplementation(async (page: { title: string }) => ({ output: { status: "found", concepts: [ concept(`Concept ${page.title}`) ] }, meta: META }))
  agents.meta.mockResolvedValue({ output: { title: "Biology", description: "Cells", grade: 9, discipline: "Biology" }, meta: META })
})

describe("page job", () => {
  it("OCRs, extracts, merges and names a prep from its whole image set", async () => {
    agents.ocr.mockImplementation(async (_images: unknown, ..._rest: unknown[]) => ({ output: ocrOutput("a"), meta: META }))
    const { attempt } = await run(makeInput([ image("a"), image("b") ]))

    const result = await attempt()

    expect(result).toMatchObject({ committed: true, status: "executed" })
    if (!result.committed || result.status !== "executed") throw new Error("not executed")
    expect(result.output.pages.map(page => page.imageId)).toEqual([ "a", "b" ])
    expect(result.output.concepts).toHaveLength(1)
    expect(result.output.meta).toMatchObject({ title: "Biology", discipline: "Biology" })
    expect(agents.ocr).toHaveBeenCalledTimes(2)
    expect(agents.meta).toHaveBeenCalledOnce()
  })

  it("merges pages in upload order, each against the concepts the earlier ones added", async () => {
    const seen: string[][] = []
    const merger: ConceptMerger = { merge: async (incoming, stored) => { seen.push(stored.map(s => s.name)); return { added: incoming, metas: [] } } }
    agents.ocr.mockImplementation(async (images: { base64: string }[]) => ({ output: ocrOutput("p"), meta: META, images }))
    agents.extract.mockImplementation(async (page: { page: number }) => ({ output: { status: "found", concepts: [ concept(`C${page.page}`) ] }, meta: META }))
    const { attempt } = await run(makeInput([ image("a"), image("b"), image("c") ], { stored: [ { ...concept("Old"), id: "old" } ], merger }))

    await attempt()

    expect(seen).toEqual([ [ "Old" ], [ "Old", "C1" ], [ "Old", "C1", "C2" ] ])
  })

  it("never reads more than the concurrency bound of images at once", async () => {
    let inFlight = 0
    let peak = 0
    agents.ocr.mockImplementation(async () => {
      peak = Math.max(peak, ++inFlight)
      await new Promise(resolve => setTimeout(resolve, 2))
      inFlight--
      return { output: ocrOutput("a"), meta: META }
    })
    const { attempt } = await run(makeInput(Array.from({ length: 12 }, (_, i) => image(`i${i}`))))

    await attempt()

    expect(peak).toBe(5)
  })

  it("fails naming every failed page, reuses finished steps on retry and reruns only the failed images", async () => {
    const failing = new Set([ "b", "d" ])
    agents.ocr.mockImplementation(async (images: { base64: string }[]) => {
      const id = images[0].base64
      if (failing.has(id)) throw new Error("token limit")
      return { output: ocrOutput(id), meta: META }
    })
    const input = makeInput([ image("a"), image("b"), image("c"), image("d") ], { download: async gcsKey => ({ base64: gcsKey.replace("key-", ""), mimeType: "image/png" }) })
    const { store, job, attempt } = await run(input)

    const first = await attempt()

    expect(first).toMatchObject({ committed: true, status: "failed" })
    expect(await store.getJob("u", job.id)).toMatchObject({ status: "failed", failureReason: "Page 2: token limit\nPage 4: token limit" })
    expect(agents.ocr).toHaveBeenCalledTimes(4)
    expect(agents.meta).not.toHaveBeenCalled()

    failing.clear()
    const second = await attempt()

    expect(second).toMatchObject({ committed: true, status: "executed" })
    expect(agents.ocr).toHaveBeenCalledTimes(6)
    expect(agents.extract).toHaveBeenCalledTimes(4)
  })

  it("names OCR-rejected pages by image id and bills their calls as wasted", async () => {
    agents.ocr.mockImplementation(async (images: { base64: string }[]) => {
      if (images[0].base64 === "b") throw new OcrRejectedError(META, new Error("low_confidence:0.2"))
      return { output: ocrOutput("a"), meta: META }
    })
    const input = makeInput([ image("a"), image("b") ], { download: async gcsKey => ({ base64: gcsKey.replace("key-", ""), mimeType: "image/png" }) })
    const { store, job, attempt } = await run(input)

    await attempt()

    const failed = await store.getJob("u", job.id)
    if (failed?.status !== "failed") throw new Error("not failed")
    expect(failed.failureReason).toBe("Page 2 [b]: low_confidence:0.2")
    expect(parseRejectedPages(failed.failureReason)).toEqual([ { imageId: "b", error: "low_confidence:0.2" } ])
  })

  it("fails when no page yields concepts and none are stored, naming the reasons", async () => {
    agents.extract.mockResolvedValue({ output: { status: "empty", reason: "not_educational" }, meta: META })
    const { store, job, attempt } = await run(makeInput([ image("a") ]))

    await attempt()

    expect(await store.getJob("u", job.id)).toMatchObject({ status: "failed", failureReason: "No concepts found in any page (not_educational)" })
    expect(agents.meta).not.toHaveBeenCalled()
  })

  it("passes when pages add no new concepts to a prep that already has some", async () => {
    agents.extract.mockResolvedValue({ output: { status: "empty", reason: "not_educational" }, meta: META })
    const { attempt } = await run(makeInput([ image("a") ], { stored: [ { ...concept("Old"), id: "old" } ] }))

    expect(await attempt()).toMatchObject({ committed: true, status: "executed", output: { concepts: [] } })
  })

  it("fails on concepts of mixed languages", async () => {
    agents.extract.mockResolvedValue({ output: { status: "found", concepts: [ concept("Zelle", "de") ] }, meta: META })
    const { store, job, attempt } = await run(makeInput([ image("a") ], { stored: [ { ...concept("Cell"), id: "old" } ] }))

    await attempt()

    expect(await store.getJob("u", job.id)).toMatchObject({ status: "failed", failureReason: expect.stringContaining("more than one language") })
  })

  it("names the prep from the new pages plus those already processed, in upload order", async () => {
    const done: PrepImageRef = { id: "a", gcsKey: "key-a", ocrResult: { title: "T", text: "old page", visual_elements: [] }, language: "en" }
    agents.ocr.mockResolvedValue({ output: ocrOutput("b"), meta: META })
    const { attempt } = await run(makeInput([ done, image("b") ]), undefined, [ "b" ])

    await attempt()

    expect(agents.meta.mock.calls[0][0]).toEqual([ "old page", "text of b" ])
  })

  it("reports pages finished against the job's image count", async () => {
    const report = vi.fn()
    const { attempt } = await run(makeInput([ image("a"), image("b") ]), undefined, undefined, { report })

    await attempt()

    expect(report.mock.calls.map(([ update ]) => update)).toEqual([ { stage: "page", done: 1, total: 2 }, { stage: "page", done: 2, total: 2 } ])
  })
})

describe("LLM concept merger", () => {
  const ctx = { job: { config: CONFIG }, signal: new AbortController().signal } as unknown as Parameters<ConceptMerger["merge"]>[2]

  it("keeps everything without calling the LLM when nothing is stored", async () => {
    const incoming = [ concept("A") ]
    expect(await createLlmConceptMerger(DEPS).merge(incoming, [], ctx)).toEqual({ added: incoming, metas: [] })
    expect(agents.merge).not.toHaveBeenCalled()
  })

  it("adds only the concepts the LLM didn't mark as duplicates, labelled as a merge call", async () => {
    agents.merge.mockResolvedValue({ output: [ { concept: concept("A"), duplicateOfId: "s1" }, { concept: concept("B"), duplicateOfId: null } ], meta: META })

    const { added, metas } = await createLlmConceptMerger(DEPS).merge([ concept("A"), concept("B") ], [ { ...concept("A"), id: "s1" } ], ctx)

    expect(added.map(c => c.name)).toEqual([ "B" ])
    expect(metas).toMatchObject([ { step: "merge" } ])
  })
})
