import { labeled, type StepMeta } from "@/core/cost"
import type { JobRunResult } from "@/core/job"
import { resolveLanguage } from "@/core/lib/language"
import { formatPageFailures, type PageFailure } from "@/core/lib/pageFailures"
import type { AgentImage, JobDeps, PrepImageRef } from "@/core/ports"
import { JobRunError, type JobDefinition, type JobRunContext } from "@/core/runJob"
import { runConceptExtractor } from "@/lib/agents/ConceptExtractor"
import { runConceptMerger } from "@/lib/agents/ConceptMerger"
import { OcrRejectedError, runOcrAgent, type OcrOutput } from "@/lib/agents/OcrAgent"
import { runPrepMeta } from "@/lib/agents/PrepMeta"
import { disciplineToEnum } from "@/lib/disciplineMapping"
import type { PageJobOutput } from "@/types/jobOutputs"
import { PAGE_JOB_TYPE } from "@/types/jobTypes"
import type { PageConcepts, StoredConcept } from "@/types/pipeline"
import { ocrResultSchema, type Page } from "@/types/prep"

import { withConcurrency } from "./execution"

/** Images read at once within one job. */
export const PAGE_CONCURRENCY = 5

export type StoredConceptWithId = StoredConcept & { id: string }

/**
 * Folds one page's concepts into the prep's and returns only those the prep doesn't have yet.
 * The canonical resolver (#512) replaces the LLM implementation without touching the job.
 */
export interface ConceptMerger {
  merge(incoming: StoredConcept[], stored: StoredConceptWithId[], ctx: JobRunContext): Promise<{ added: StoredConcept[]; metas: StepMeta[] }>
}

/** Compares incoming concepts with the stored ones in one LLM call; with nothing stored there is nothing to compare. */
export function createLlmConceptMerger(deps: JobDeps): ConceptMerger {
  return {
    async merge(incoming, stored, ctx) {
      if (stored.length === 0) return { added: incoming, metas: [] }
      const { model, tier, timeoutMs } = ctx.job.config
      const language = resolveLanguage(incoming)
      const { output, meta } = await runConceptMerger(incoming, stored, model, tier, ctx.signal, { ...deps, timeoutMs })
      const added = output.filter(verdict => verdict.duplicateOfId === null).map(verdict => ({ ...verdict.concept, language }))
      return { added, metas: [ labeled("merge", meta) ] }
    },
  }
}

export interface PageJobInput {
  /** Every image of the prep, upload order. The job processes those in its `inputIds`; any other with an OCR result still feeds the prep meta. */
  images: PrepImageRef[]
  /** The prep's concepts before this job. */
  stored: StoredConceptWithId[]
  download(gcsKey: string): Promise<AgentImage>
  merger: ConceptMerger
}

interface ReadPage {
  ocr: OcrOutput
  concepts: PageConcepts
}

type PageOutcome = { ok: true; page: ReadPage } | { ok: false; failure: PageFailure; wasted: StepMeta[] }

/**
 * One job over a batch of images. Checkpointed steps, so a rerun redoes only what failed: `ocr:<id>` and
 * `extract:<id>` per image (bounded parallelism), `merge:<id>` per image in upload order, then `meta`.
 * If any image fails, the others still finish and the job fails naming every failed page.
 */
export function createPageJobDefinition(input: PageJobInput, deps: JobDeps): JobDefinition<PageJobOutput> {
  return {
    type: PAGE_JOB_TYPE,
    async run(ctx: JobRunContext): Promise<JobRunResult<PageJobOutput>> {
      const jobImages = ctx.job.inputIds.map(id => {
        const image = input.images.find(i => i.id === id)
        if (!image) throw new Error(`PrepImage ${id} not found for job ${ctx.job.id}`)
        return image
      })

      let finished = 0
      const settled = await withConcurrency(
        jobImages.map(image => async () => {
          const outcome = await readPage(input, deps, ctx, image)
          ctx.progress.report({ stage: "page", done: ++finished, total: jobImages.length })
          return outcome
        }),
        PAGE_CONCURRENCY,
      )
      const outcomes = settled.map(result => {
        if (result.status === "rejected") throw result.reason
        return result.value
      })
      const failures = outcomes.flatMap(outcome => outcome.ok ? [] : [ outcome ])
      if (failures.length > 0) {
        throw new JobRunError(failures.flatMap(f => f.wasted), new Error(formatPageFailures(failures.map(f => f.failure))))
      }
      const pages = outcomes.flatMap(outcome => outcome.ok ? [ outcome.page ] : [])

      const concepts = await mergeConcepts(input, ctx, jobImages, pages)
      const meta = await prepMeta(input, deps, ctx, jobImages, pages)
      return {
        output: { pages: jobImages.map((image, i) => ({ imageId: image.id, ocr: pages[i].ocr })), concepts, meta },
        metas: [],
        wastedMetas: [],
      }
    },
  }
}

async function readPage(input: PageJobInput, deps: JobDeps, ctx: JobRunContext, image: PrepImageRef): Promise<PageOutcome> {
  const { model, tier, timeoutMs } = ctx.job.config
  const agentDeps = { ...deps, timeoutMs }
  const page = input.images.indexOf(image) + 1
  try {
    const ocr = await ctx.step(`ocr:${image.id}`, async () => {
      const { output, meta } = await runOcrAgent([ await input.download(image.gcsKey) ], model, tier, ctx.signal, agentDeps)
      return { output, metas: [ labeled("ocr", meta) ] }
    })
    const concepts = await ctx.step(`extract:${image.id}`, async () => {
      const source: Page = { page, gcsKey: image.gcsKey, language: ocr.language, title: ocr.title, text: ocr.text, visual_elements: ocr.visual_elements }
      const { output, meta } = await runConceptExtractor(source, model, tier, ocr.language, ctx.signal, agentDeps)
      return { output, metas: [ labeled("extract", meta) ] }
    })
    return { ok: true, page: { ocr, concepts } }
  } catch (e) {
    if (ctx.signal.aborted) throw e
    const message = e instanceof Error ? e.message : String(e)
    const rejected = e instanceof OcrRejectedError
    return { ok: false, failure: { imageId: image.id, page, message, rejected }, wasted: e instanceof OcrRejectedError ? [ labeled("ocr", e.meta) ] : [] }
  }
}

/** Merges the pages one at a time in upload order: each sees the concepts the pages before it added. Returns all added. */
async function mergeConcepts(input: PageJobInput, ctx: JobRunContext, images: PrepImageRef[], pages: ReadPage[]): Promise<StoredConcept[]> {
  let stored = input.stored
  const added: StoredConcept[] = []
  for (const [ i, { concepts } ] of pages.entries()) {
    if (concepts.status === "empty") continue
    resolveLanguage([ ...concepts.concepts, ...stored ])
    const { id } = images[i]
    const pageAdded = await ctx.step(`merge:${id}`, async () => {
      const { added: fresh, metas } = await input.merger.merge(concepts.concepts, stored, ctx)
      return { output: fresh, metas }
    })
    added.push(...pageAdded)
    stored = [ ...stored, ...pageAdded.map((concept, j) => ({ ...concept, id: `${id}:${j}` })) ]
  }
  if (stored.length === 0) {
    const reasons = pages.flatMap(({ concepts }) => concepts.status === "empty" ? [ concepts.reason ] : [])
    throw new Error(`No concepts found in any page (${[ ...new Set(reasons) ].join(", ")})`)
  }
  return added
}

/** Title and summary over every page of the prep: this job's fresh ones and those already processed. */
async function prepMeta(input: PageJobInput, deps: JobDeps, ctx: JobRunContext, jobImages: PrepImageRef[], pages: ReadPage[]): Promise<PageJobOutput["meta"]> {
  const { model, tier, timeoutMs } = ctx.job.config
  const fresh = new Map(jobImages.map((image, i) => [ image.id, pages[i].ocr ]))
  const all = input.images.flatMap(image => {
    const ocr = fresh.get(image.id)
    if (ocr) return [ { text: ocr.text, language: ocr.language } ]
    if (image.ocrResult === null) return []
    if (!image.language) throw new Error(`PrepImage ${image.id} has no language`)
    return [ { text: ocrResultSchema.parse(image.ocrResult).text, language: image.language } ]
  })
  const language = resolveLanguage(all)
  return ctx.step("meta", async () => {
    const { output, meta } = await runPrepMeta(all.map(page => page.text), language, model, tier, ctx.signal, { ...deps, timeoutMs })
    return {
      output: { title: output.title, description: output.description, grade: output.grade, discipline: disciplineToEnum(output.discipline) },
      metas: [ labeled("meta", meta) ],
    }
  })
}
