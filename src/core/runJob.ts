
import type { StepMeta } from "./cost"
import type { ExecutionConfig, JobOutcome, JobRunResult, QuestionSpec } from "./job"
import type { Llm, ProgressSink, Store } from "./ports"
import { createStepRunner, type StepRunner } from "./steps"

export class JobNotFoundError extends Error {
  constructor(public readonly jobId: string) {
    super(`Job ${jobId} not found`)
    this.name = "JobNotFoundError"
  }
}

/** Thrown when a job's declared `inputIds` don't all resolve in the `Store` — the job is
 *  left untouched (still re-executable) so it can run once the dependency shows up. */
export class MissingDependencyError extends Error {
  constructor(public readonly jobId: string, public readonly missingIds: string[]) {
    super(`Job ${jobId} is missing dependencies: ${missingIds.join(", ")}`)
    this.name = "MissingDependencyError"
  }
}

/** Thrown by a `run` that made wasted LLM calls before failing, so they still reach the
 *  failed outcome. `cause` is the underlying error. */
export class JobRunError extends Error {
  constructor(public readonly wastedMetas: StepMeta[], public readonly cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause))
    this.name = "JobRunError"
  }
}

/** The parts of a job a `run` implementation needs — never its persistence bookkeeping
 *  (`status`/`output`/`failureReason`), which is `runJob`'s concern alone. */
export interface JobContext {
  id: string
  type: string
  inputIds: string[]
  config: ExecutionConfig
  question: QuestionSpec | null
}

export interface JobRunContext {
  job: JobContext
  actorId: string
  /** Supplied only at execution, never stored on the job or its config. */
  apiKey: string
  store: Store
  llm: Llm
  progress: ProgressSink
  signal: AbortSignal
  /** Runs a checkpointed step: skipped (stored output returned) on a rerun if already completed. */
  step: StepRunner
  /** Drops every checkpoint (their calls become wasted) so the steps that follow run afresh. */
  clearSteps(): Promise<void>
}

/** A job type declares its own output shape and how to produce it; `inputIds` existence and
 *  status bookkeeping are handled generically by `runJob`, the same for every type. */
export interface JobDefinition<TOutput> {
  type: string
  run(ctx: JobRunContext): Promise<JobRunResult<TOutput>>
}

export type RunJobResult<TOutput> =
  | { committed: true; status: "executed"; output: TOutput }
  | { committed: true; status: "failed"; failureReason: string }
  /** Lost the commit race to a concurrent `runJob` call on the same job — this call's
   *  output/failure was discarded; the winner's outcome is what's stored. */
  | { committed: false }

export interface RunJobParams {
  actorId: string
  jobId: string
  apiKey: string
  signal: AbortSignal
}

function isAbort(signal: AbortSignal, err: unknown): boolean {
  return signal.aborted || (err instanceof Error && err.name === "AbortError")
}

/**
 * Loads the job, verifies its declared `inputIds` all exist, runs it, then commits the
 * outcome and flips status in one conditional transaction. A `created` or `failed` job is
 * runnable — `failed` is how retry works, there's no separate retry path. `executed` is
 * terminal. Completed steps (`ctx.step`) are checkpointed, so a rerun of a `failed` job
 * skips them; force-retry calls `store.clearCheckpoints` first. Cancellation via `signal` propagates without committing anything, leaving the
 * job exactly as runnable as it was before this call.
 */
export async function runJob<TOutput>(
  definition: JobDefinition<TOutput>,
  ports: { store: Store; llm: Llm; progress: ProgressSink },
  params: RunJobParams,
): Promise<RunJobResult<TOutput>> {
  const { store, llm, progress } = ports
  const { actorId, jobId, apiKey, signal } = params

  const job = await store.getJob<TOutput>(actorId, jobId)
  if (!job) throw new JobNotFoundError(jobId)
  if (job.type !== definition.type) {
    throw new Error(`Job ${jobId} has type "${job.type}", expected "${definition.type}"`)
  }
  if (job.status === "executed") {
    throw new Error(`Job ${jobId} has already executed`)
  }

  const existing = await store.existingIds(actorId, job.inputIds)
  const missingIds = job.inputIds.filter(id => !existing.has(id))
  if (missingIds.length > 0) throw new MissingDependencyError(jobId, missingIds)

  const saved = await store.loadCheckpoints(actorId, jobId)

  const context: JobRunContext = {
    job: { id: job.id, type: job.type, inputIds: job.inputIds, config: job.config, question: job.question },
    actorId,
    apiKey,
    store,
    llm,
    progress,
    signal,
    step: createStepRunner(store, actorId, jobId, saved),
    async clearSteps() {
      await store.clearCheckpoints(actorId, jobId)
      for (const key of Object.keys(saved)) delete saved[key]
    },
  }

  let outcome: JobOutcome<TOutput>
  try {
    outcome = { status: "executed", ...await definition.run(context) }
  } catch (e) {
    const cause = e instanceof JobRunError ? e.cause : e
    if (isAbort(signal, cause)) throw cause
    outcome = {
      status: "failed",
      failureReason: cause instanceof Error ? cause.message : String(cause),
      wastedMetas: e instanceof JobRunError ? e.wastedMetas : [],
    }
  }

  const committed = await store.commitJob(actorId, jobId, job.status, outcome)
  if (!committed) return { committed: false }

  return outcome.status === "executed"
    ? { committed: true, status: "executed", output: outcome.output }
    : { committed: true, status: "failed", failureReason: outcome.failureReason }
}
