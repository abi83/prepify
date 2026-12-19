import type { ExecutionConfig, Job } from "@/core/job"
import { nextJobs, type JobSpec, type PlanTarget } from "@/core/lib/planner"
import type { Llm, ProgressSink, Store } from "@/core/ports"
import { runJob, type JobDefinition } from "@/core/runJob"
import { JOB_STAGES, stageOf, type JobStage } from "@/types/jobTypes"
import type { PrepState } from "@/types/prepState"

export interface RunDeps {
  store: Store
  llm: Llm
  progress: ProgressSink
  /** Builds the definition for a job, fetching whatever inputs its `run` needs (images, pages, concepts). */
  definitionFor(job: Job): Promise<JobDefinition<unknown>>
}

export interface ExecutionDeps extends RunDeps {
  loadState(prepId: string): Promise<PrepState>
}

export interface RunParams {
  actorId: string
  apiKey: string
  signal: AbortSignal
  concurrency: number
}

/** What the engine plans from: the prep, the target to reach, and the config baked into new jobs. */
export interface PlanParams {
  prepId: string
  config: ExecutionConfig
  target: PlanTarget
}

export interface ExecutionParams extends RunParams, PlanParams {}

export interface EngineOptions {
  /** Run these first, before planning anything (resumed or caller-chosen jobs). */
  jobs?: Job[]
  /** Plan only jobs of these stages, in a single wave. */
  stages?: JobStage[]
}

/** Persists `specs` as `created` jobs without executing them. */
export function createJobs(store: Store, actorId: string, config: ExecutionConfig, specs: JobSpec[]): Promise<Job[]> {
  return Promise.all(specs.map(spec => store.createJob(actorId, spec.type, spec.inputIds, config, spec.question ?? undefined)))
}

/** Runs `tasks` with at most `limit` in flight; a new one starts as soon as any finishes. */
export async function withConcurrency<T>(tasks: Array<() => Promise<T>>, limit: number): Promise<PromiseSettledResult<T>[]> {
  const results: PromiseSettledResult<T>[] = new Array(tasks.length)
  let next = 0

  async function worker() {
    while (next < tasks.length) {
      const idx = next++
      results[idx] = await tasks[idx]().then(
        value => ({ status: "fulfilled", value }) as const,
        reason => ({ status: "rejected", reason }) as const,
      )
    }
  }

  await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, worker))
  return results
}

/** Progress derived from the jobs a run has seen: jobs added mid-run join the set, so totals never lag. */
class JobSetProgress {
  private readonly jobs: Job[] = []
  private readonly settled = new Set<string>()

  constructor(private readonly sink: ProgressSink) {}

  add(jobs: Job[]): void {
    this.jobs.push(...jobs)
  }

  settle(job: Job): void {
    this.settled.add(job.id)
    this.report(stageOf(job.type))
  }

  report(stage: JobStage): void {
    const inStage = this.jobs.filter(job => stageOf(job.type) === stage)
    this.sink.report({ stage, done: inStage.filter(job => this.settled.has(job.id)).length, total: inStage.length })
  }
}

interface Run {
  deps: RunDeps
  params: RunParams
  progress: JobSetProgress
}

interface SettledJob {
  job: Job
  /** The job threw or lost its commit race: nothing was committed for it. */
  problem: string | null
  /** The job ran and was committed as `failed`. */
  failureReason: string | null
}

async function settleJobs({ deps, params, progress }: Run, jobs: Job[]): Promise<SettledJob[]> {
  const { store, llm } = deps
  const { actorId, apiKey, signal, concurrency } = params

  const settled = await withConcurrency(
    jobs.map(job => async () => {
      try {
        const definition = await deps.definitionFor(job)
        return await runJob(definition, { store, llm, progress: deps.progress }, { actorId, jobId: job.id, apiKey, signal })
      } finally {
        progress.settle(job)
      }
    }),
    concurrency,
  )

  return settled.map((result, i) => {
    const job = jobs[i]
    if (result.status === "rejected") return { job, problem: result.reason instanceof Error ? result.reason.message : String(result.reason), failureReason: null }
    if (!result.value.committed) return { job, problem: "lost the commit race", failureReason: null }
    return { job, problem: null, failureReason: result.value.status === "failed" ? result.value.failureReason : null }
  })
}

function assertNoneFailed(entries: Array<{ id: string; reason: string }>, total: number): void {
  if (entries.length > 0) throw new Error(`${entries.length} of ${total} job(s) failed:\n${entries.map(e => `${e.id}: ${e.reason}`).join("\n")}`)
}

/** Runs `jobs` through `runJob`; throws once all have settled if any failed, lost its commit race, or threw.
 */
async function runJobs(run: Run, jobs: Job[]): Promise<void> {
  const settled = await settleJobs(run, jobs)
  assertNoneFailed(
    settled.flatMap(({ job, problem, failureReason }) => {
      const reason = problem ?? failureReason
      return reason === null ? [] : [ { id: job.id, reason } ]
    }),
    jobs.length,
  )
}

/** A question job still `failed` after its last round. */
export interface FailedJob {
  jobId: string
  reason: string
}

/** Rounds a failed question job runs per run: the first attempt plus in-place retries. */
export const MAX_QUESTION_ROUNDS = 3

/**
 * Runs question `jobs`, re-running failures in place for up to `MAX_QUESTION_ROUNDS` rounds (no new jobs; an
 * exhausted job redraws its concept mix each round). Jobs still failing after the last round stay `failed` and
 * are returned: the run finishes short. Throws on jobs that threw or lost their commit race.
 */
async function runQuestionJobs(run: Run, jobs: Job[]): Promise<FailedJob[]> {
  let batch = jobs
  let failed: FailedJob[] = []
  for (let round = 1; round <= MAX_QUESTION_ROUNDS && batch.length > 0; round++) {
    const settled = await settleJobs(run, batch)
    assertNoneFailed(settled.flatMap(({ job, problem }) => problem === null ? [] : [ { id: job.id, reason: problem } ]), batch.length)
    failed = settled.flatMap(({ job, failureReason }) => failureReason === null ? [] : [ { jobId: job.id, reason: failureReason } ])
    batch = settled.filter(entry => entry.failureReason !== null).map(entry => entry.job)
  }
  return failed
}

/**
 * The one place that orders stages and applies the failure policy. Runs `jobs` stage by stage, so later stages see earlier outputs.
 * Within a stage jobs run concurrently. Failed question jobs are retried in place instead of throwing; those still failing are returned.
 */
async function runJobSet(run: Run, jobs: Job[]): Promise<FailedJob[]> {
  run.progress.add(jobs)
  const left: FailedJob[] = []
  for (const stage of JOB_STAGES) {
    const stageJobs = jobs.filter(job => stageOf(job.type) === stage)
    if (stageJobs.length === 0) continue
    run.progress.report(stage)
    if (stage === "questions") left.push(...await runQuestionJobs(run, stageJobs))
    else await runJobs(run, stageJobs)
  }
  return left
}

/**
 * Drives a prep to `target`: runs `options.jobs`, then plans the next stage, creates and runs its jobs, and repeats
 * (page → N question jobs) until the planner has nothing left. A failed stage throws rather than re-planning, since the unmet stage would plan the same jobs again.
 * Failed question jobs are the exception: they are retried in place (see `runQuestionJobs`); those still failing stay `failed`, are returned, and don't throw.
 */
export async function executePrep(deps: ExecutionDeps, params: ExecutionParams, options: EngineOptions = {}): Promise<FailedJob[]> {
  const run: Run = { deps, params, progress: new JobSetProgress(deps.progress) }
  const failed = await runJobSet(run, options.jobs ?? [])
  const { stages } = options
  for (;;) {
    const state = await deps.loadState(params.prepId)
    const specs = nextJobs(state, params.target).filter(spec => !stages || stages.includes(stageOf(spec.type)))
    if (specs.length === 0) return failed
    failed.push(...await runJobSet(run, await createJobs(deps.store, params.actorId, params.config, specs)))
    if (stages) return failed
  }
}

/** One job's outcome from `executeJobs`; a job that threw or lost its commit race counts as failed. */
export type JobResult = { jobId: string; status: "executed" } | { jobId: string; status: "failed"; reason: string }

/**
 * Runs exactly `jobs`, stage by stage (later stages see earlier outputs), concurrently within a stage. Plans
 * and retries nothing and never throws on a job's failure: every job gets a result.
 */
export async function executeJobs(deps: RunDeps, params: RunParams, jobs: Job[]): Promise<JobResult[]> {
  const run: Run = { deps, params, progress: new JobSetProgress(deps.progress) }
  run.progress.add(jobs)
  const results: JobResult[] = []
  for (const stage of JOB_STAGES) {
    const stageJobs = jobs.filter(job => stageOf(job.type) === stage)
    if (stageJobs.length === 0) continue
    run.progress.report(stage)
    for (const { job, problem, failureReason } of await settleJobs(run, stageJobs)) {
      const reason = problem ?? failureReason
      results.push(reason === null ? { jobId: job.id, status: "executed" } : { jobId: job.id, status: "failed", reason })
    }
  }
  return results
}
