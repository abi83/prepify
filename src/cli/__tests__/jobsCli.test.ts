import { mkdir, mkdtemp, writeFile } from "fs/promises"
import { tmpdir } from "os"
import path from "path"

import { describe, expect, it } from "vitest"

import { selectWithinBudget } from "@/cli/budget"
import { resolveCliConfig } from "@/cli/config"
import { createFilePrep } from "@/cli/filePrep"
import { cliStatus, createCliJobs, retryCliJob, runCliJobs, selectCliJobsWithinBudget } from "@/cli/root"
import { observedUsageOf, type StepMeta } from "@/core/cost"
import { NonRetryableLlmError, type Llm, type LlmRequest } from "@/core/ports"
import { estimateRunCost } from "@/lib/costEstimate"
import { loadModelCatalog } from "@/lib/modelCatalogFile"

const PNG_1X1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg=="
const METRIC = { score: 1, comment: "ok" }
const RESPONSES: Record<string, unknown> = {
  ocr: { title: "Cells", text: "Mitosis is the division of a cell nucleus into two identical nuclei.", confidence: 0.9, language: "en", visual_elements: [] },
  ConceptExtractor: { concepts: [ { name: "Mitosis", description: "Division of a cell nucleus into two identical daughter nuclei.", importance: 0.9, misconceptions: [] } ], emptyReason: null },
  PrepMeta: { title: "Mitosis Basics", description: "Covers mitosis, the process by which a cell nucleus divides into two identical daughter nuclei.", grade: 9, discipline: "Biology" },
  FlashcardBuilder: { content: { front: "Which process splits a nucleus into two identical nuclei?", back: "Mitosis", back_explanation: "Mitosis yields identical daughter nuclei.", asset_hint: { needed: false, type: null, description: null } } },
  QuestionReviewer: { scores: { correctness: METRIC, conceptAlignment: METRIC, clarity: METRIC, cognitiveDemand: METRIC, distractorQuality: null }, comment: "ok" },
}

function fakeLlm(calls: string[] = [], failing?: string): Llm {
  return {
    async complete(request: LlmRequest) {
      const { name } = request.responseFormat
      calls.push(name)
      if (name === failing) throw new NonRetryableLlmError("token limit")
      return { content: JSON.stringify(RESPONSES[name]), promptTokens: 1000, cachedTokens: 0, completionTokens: 500, temperature: 1, maxTokens: 32_000 }
    },
  }
}

const FLASHCARDS = 3
const config = resolveCliConfig({ llm: { model: "gpt-5-nano" }, target: { questionCount: 0, flashcardCount: FLASHCARDS, enabledTypes: [ "single_choice" ] } })

async function makePrep(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "prepify-cli-jobs-"))
  await mkdir(path.join(dir, "images"))
  await writeFile(path.join(dir, "images", "page-1.png"), Buffer.from(PNG_1X1, "base64"))
  return dir
}

const opts = (prepDir: string, llm: Llm) => ({ prepDir, samplesRoot: `${prepDir}-samples`, apiKey: "unused", llm, config })

/** A prep whose page job is executed and whose question jobs are planned. */
async function plannedQuestions(llm: Llm = fakeLlm()): Promise<string> {
  const dir = await makePrep()
  const [ page ] = await createCliJobs(opts(dir, llm))
  await runCliJobs({ ...opts(dir, llm), selection: { ids: [ page.id ] } })
  await createCliJobs(opts(dir, llm))
  return dir
}

describe("run selection", () => {
  it("--limit executes exactly that many of the planned jobs", async () => {
    const dir = await plannedQuestions()
    const llm = fakeLlm()

    const { results, skipped } = await runCliJobs({ ...opts(dir, llm), selection: { limit: 2 } })

    expect(results.map(result => result.status)).toEqual([ "executed", "executed" ])
    expect(skipped).toHaveLength(FLASHCARDS - 2)
    expect(await createFilePrep(dir).listUnfinishedJobs("cli", "p")).toHaveLength(1)
  })

  it("--budget picks the jobs whose cumulative high estimate fits", async () => {
    const dir = await plannedQuestions()
    await runCliJobs({ ...opts(dir, fakeLlm()), selection: { limit: 1 } })
    const catalog = await loadModelCatalog()
    const prep = createFilePrep(dir)
    const observed = observedUsageOf((await prep.readStoredJobs()).flatMap(({ checkpoints }) => Object.values(checkpoints).flatMap(c => c.metas)))
    const remaining = await prep.listUnfinishedJobs("cli", "p")
    const one = estimateRunCost(catalog, [ { type: "question", inputCount: 0, config: remaining[0].config } ], observed).highUsd

    expect(one).toBeGreaterThan(0)
    expect(selectWithinBudget(catalog, remaining, observed, one * 1.5).jobs).toHaveLength(1)
    expect(selectWithinBudget(catalog, remaining, observed, one * 0.5).jobs).toHaveLength(0)
    const { ids } = await selectCliJobsWithinBudget({ prepDir: dir, budgetUsd: one * 2.5 })
    expect(ids).toEqual(remaining.slice(0, 2).map(job => job.id))
  })

  it("--budget throws when a needed step has no observed usage", async () => {
    const dir = await makePrep()
    await createCliJobs(opts(dir, fakeLlm()))

    await expect(selectCliJobsWithinBudget({ prepDir: dir, budgetUsd: 100 })).rejects.toThrow("No observed usage")
  })
})

describe("status, retry and force-retry", () => {
  async function failedPage(): Promise<{ dir: string; jobId: string; calls: string[] }> {
    const dir = await makePrep()
    const calls: string[] = []
    const [ page ] = await createCliJobs(opts(dir, fakeLlm()))
    const { results } = await runCliJobs({ ...opts(dir, fakeLlm(calls, "ConceptExtractor")), selection: { ids: [ page.id ] } })
    expect(results).toMatchObject([ { status: "failed", reason: expect.stringContaining("token limit") } ])
    return { dir, jobId: page.id, calls }
  }

  it("status shows the failure reason, checkpointed steps and cost", async () => {
    const { dir } = await failedPage()

    const status = await cliStatus(dir)

    expect(status).toContain("1 failed")
    expect(status).toContain("reason: ")
    expect(status).toContain("token limit")
    expect(status).toContain("checkpointed: ocr:page-1")
    expect(status).toMatch(/  ocr: /)
  })

  it("retry reuses checkpoints", async () => {
    const { dir, jobId } = await failedPage()
    const calls: string[] = []

    const { results } = await retryCliJob({ ...opts(dir, fakeLlm(calls)), jobId, force: false })

    expect(results).toEqual([ { jobId, status: "executed" } ])
    expect(calls).not.toContain("ocr")
  })

  it("force-retry reruns every step and counts the dropped calls as wasted", async () => {
    const { dir, jobId } = await failedPage()
    const calls: string[] = []

    await retryCliJob({ ...opts(dir, fakeLlm(calls)), jobId, force: true })

    expect(calls).toContain("ocr")
    const [ stored ] = await createFilePrep(dir).readStoredJobs()
    expect(stored.wastedMetas.map(meta => meta.step)).toContain("ocr")
  })

  it("retry refuses a job that has not failed", async () => {
    const dir = await makePrep()
    const [ page ] = await createCliJobs(opts(dir, fakeLlm()))

    await expect(retryCliJob({ ...opts(dir, fakeLlm()), jobId: page.id, force: false })).rejects.toThrow("is created, not failed")
  })
})

describe("observedUsageOf", () => {
  const meta = (step: StepMeta["step"], promptTokens: number): StepMeta => ({
    step, model: "m", tier: "t", temperature: 1, maxTokens: 1, promptTokens, cachedTokens: 0, completionTokens: 10, totalTokens: 0, costUsd: 0, toolCalls: 0, executionMs: 0,
  })

  it("averages tokens per step", () => {
    expect(observedUsageOf([ meta("ocr", 100), meta("ocr", 300), meta("meta", 50) ])).toEqual({
      ocr: { promptTokens: 200, cachedTokens: 0, completionTokens: 10 },
      meta: { promptTokens: 50, cachedTokens: 0, completionTokens: 10 },
    })
  })
})
