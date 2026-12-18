import type { ObservedUsage } from "@/core/cost"
import type { ExecutionConfig, Job } from "@/core/job"
import { DEFAULT_TIMEOUT_MS } from "@/core/lib/config"
import { nextJobs, type PlanTarget } from "@/core/lib/planner"
import type { ListUnfinishedJobs, Ports } from "@/core/ports"
import type { JobDefinition } from "@/core/runJob"
import { estimateRunCost } from "@/lib/costEstimate"
import { PAGE_JOB_TYPE, QUESTION_JOB_TYPE, type JobStage } from "@/types/jobTypes"
import type { ModelCatalog } from "@/types/modelCatalog"

import { createJobs, executeJobs, executePrep, type ExecutionDeps, type JobResult, type RunDeps, type RunParams } from "./execution"
import { createLlmConceptMerger, createPageJobDefinition } from "./pageJob"
import { createQuestionJobDefinition } from "./questionJob"

/** A stage's progress: the planner's stages in order. */
export type GenerationStage = JobStage
export type GenerationProgress =
  | { stage: GenerationStage; done: number; total: number }
  | { stage: "done" }

/** Legacy parity: one build, plus one reviewed rewrite on rejection. */
export const DEFAULT_JOB_SETTINGS = { timeoutMs: DEFAULT_TIMEOUT_MS, maxRetries: 1 }

export const DEFAULT_CONCURRENCY = 5

interface DefinitionOptions {
  prepId: string
}

type DefinitionPorts = Pick<Ports, "llm" | "logger" | "sampler" | "catalog" | "data">

/** Builds each job type's definition, fetching the inputs its `run` needs. */
function createDefinitionFor({ prepId }: DefinitionOptions, { data, ...deps }: DefinitionPorts): RunDeps["definitionFor"] {
  return async (job): Promise<JobDefinition<unknown>> => {
    switch (job.type) {
    case PAGE_JOB_TYPE: {
      const [ images, { concepts } ] = await Promise.all([ data.listImages(prepId), data.loadState(prepId) ])
      return createPageJobDefinition({ images, stored: concepts, download: gcsKey => data.downloadImage(prepId, gcsKey), merger: createLlmConceptMerger(deps) }, deps)
    }
    case QUESTION_JOB_TYPE: {
      const { concepts, conceptUsage } = await data.loadState(prepId)
      return createQuestionJobDefinition({ concepts, usage: conceptUsage }, deps)
    }
    default:
      throw new Error(`Unknown job type "${job.type}"`)
    }
  }
}

/** Wraps a job's `run`, so a runtime can track the job while it executes (claim, heartbeat). */
export type TrackRun = <T>(job: Job, run: () => Promise<T>) => Promise<T>

export const untracked: TrackRun = (_job, run) => run()

/** What a runtime root supplies: every port except `progress`, which the runner owns. */
export interface RunnerPorts extends Omit<Ports, "progress"> {
  listUnfinishedJobs: ListUnfinishedJobs
  trackRun: TrackRun
}

interface RunnerOptions extends DefinitionOptions, RunParams {
  onProgress: (progress: GenerationProgress) => void
}

export interface GenerationParams extends RunnerOptions {
  /** Stored on every job this run creates; unfinished jobs keep the config they were created with. */
  config: ExecutionConfig
  target: PlanTarget
}

interface Runner {
  deps: ExecutionDeps
  params: RunParams
}

/** Wires the engine to `ports`, forwarding its per-stage progress to `onProgress`. */
function createRunner(ports: RunnerPorts, options: RunnerOptions): Runner {
  const definitionFor = createDefinitionFor(options, ports)
  const deps: ExecutionDeps = {
    store: ports.store,
    llm: ports.llm,
    progress: { report: update => options.onProgress(update) },
    loadState: prepId => ports.data.loadState(prepId),
    definitionFor: async job => {
      const definition = await definitionFor(job)
      return { type: definition.type, run: ctx => ports.trackRun(job, () => definition.run(ctx)) }
    },
  }
  const { actorId, apiKey, signal, concurrency } = options
  return { deps, params: { actorId, apiKey, signal, concurrency } }
}

export interface CreateJobsParams {
  actorId: string
  prepId: string
  /** Baked into each created job. */
  config: ExecutionConfig
  target: PlanTarget
}

/**
 * Plans the prep's next stage and persists it as `created` jobs without executing them: the `page` job, or —
 * once concepts exist — every question job at once. Idempotent: with unfinished jobs it plans nothing and returns them.
 */
export async function planJobs(
  ports: Pick<RunnerPorts, "store" | "data" | "listUnfinishedJobs">,
  { actorId, prepId, config, target }: CreateJobsParams,
): Promise<Job[]> {
  const unfinished = await ports.listUnfinishedJobs(actorId, prepId)
  if (unfinished.length > 0) return unfinished
  return createJobs(ports.store, actorId, config, nextJobs(await ports.data.loadState(prepId), target))
}

/** Which jobs to run. `limit` and `budgetUsd` pick from the prep's unfinished jobs, oldest first. */
export type RunSelection =
  | { ids: string[] }
  | { limit: number }
  /** Takes jobs in order while their cumulative high estimate stays within the budget; stops at the first that doesn't fit. */
  | { budgetUsd: number; observed: ObservedUsage }

export interface RunJobsParams extends RunnerOptions {
  selection: RunSelection
}

export interface RunSummary {
  results: JobResult[]
  /** Unfinished jobs the `limit`/`budgetUsd` cap left untouched (still `created`, `interrupted` or `failed`). */
  skipped: string[]
}

async function requireUnfinished(store: RunnerPorts["store"], actorId: string, jobId: string): Promise<Job> {
  const job = await store.getJob(actorId, jobId)
  if (!job) throw new Error(`Unknown job "${jobId}"`)
  if (job.status === "executed" || job.status === "running" || job.status === "superseded") throw new Error(`Job "${jobId}" is ${job.status}`)
  return job
}

function withinBudget(catalog: ModelCatalog, jobs: Job[], { budgetUsd, observed }: { budgetUsd: number; observed: ObservedUsage }): Job[] {
  let spent = 0
  const chosen: Job[] = []
  for (const job of jobs) {
    const { highUsd } = estimateRunCost(catalog, [ { type: job.type, inputCount: job.inputIds.length, config: job.config } ], observed)
    if (spent + highUsd > budgetUsd) break
    spent += highUsd
    chosen.push(job)
  }
  return chosen
}

async function select(ports: RunnerPorts, { actorId, prepId, selection }: RunJobsParams): Promise<{ jobs: Job[]; skipped: Job[] }> {
  if ("ids" in selection) return { jobs: await Promise.all([ ...new Set(selection.ids) ].map(id => requireUnfinished(ports.store, actorId, id))), skipped: [] }
  const unfinished = await ports.listUnfinishedJobs(actorId, prepId)
  const jobs = "limit" in selection ? unfinished.slice(0, selection.limit) : withinBudget(ports.catalog, unfinished, selection)
  return { jobs, skipped: unfinished.filter(job => !jobs.includes(job)) }
}

/** Executes the selected jobs (stage by stage, existing concurrency) and reports each; jobs outside the selection are never touched. */
export async function runJobs(ports: RunnerPorts, options: RunJobsParams): Promise<RunSummary> {
  const { jobs, skipped } = await select(ports, options)
  const { deps, params } = createRunner(ports, options)
  const results = await executeJobs(deps, params, jobs)
  options.onProgress({ stage: "done" })
  return { results, skipped: skipped.map(job => job.id) }
}

/** Processes the prep's images that lack a page (OCR, concepts, meta), re-executing unfinished page jobs first. */
export async function runPages(ports: RunnerPorts, options: GenerationParams): Promise<void> {
  const { config, target, ...rest } = options
  const { actorId, prepId } = options
  const { deps, params } = createRunner(ports, rest)
  const rerun = (await ports.listUnfinishedJobs(actorId, prepId)).filter(job => job.type === PAGE_JOB_TYPE)
  await executePrep(deps, { ...params, prepId, config, target }, { jobs: rerun, stages: [ "page" ] })
}

/** Plans and creates the `additionalQuestions` new question jobs. */
async function createAdditionalQuestionJobs(ports: RunnerPorts, { actorId, prepId, config, target }: GenerationParams): Promise<Job[]> {
  const unfinished = await ports.listUnfinishedJobs(actorId, prepId)
  if (unfinished.length > 0) throw new Error(`${unfinished.length} unfinished job(s) exist (${unfinished.map(job => job.id).join(", ")}); resume them first`)
  return createJobs(ports.store, actorId, config, nextJobs(await ports.data.loadState(prepId), target))
}

/**
 * Re-executes the prep's `created`/`failed` jobs, then plans and runs whatever is still
 * missing to reach `target`. Failed question jobs are replaced with fresh tasks, up to 2x the requested jobs per class. With `target.additionalQuestions`, resumes nothing: it adds that
 * many questions (throwing while jobs are unfinished).
 */
export async function runGeneration(ports: RunnerPorts, options: GenerationParams): Promise<void> {
  const { config, target: requested, ...rest } = options
  const { additionalQuestions, ...target } = requested
  const { actorId, prepId } = options
  const { deps, params } = createRunner(ports, rest)
  const jobs = additionalQuestions === undefined ? await ports.listUnfinishedJobs(actorId, prepId) : await createAdditionalQuestionJobs(ports, options)
  await executePrep(deps, { ...params, prepId, config, target }, { jobs })
  options.onProgress({ stage: "done" })
}
