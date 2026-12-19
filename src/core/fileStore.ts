import { mkdir, readFile, readdir, writeFile } from "fs/promises"
import path from "path"

import type { StepMeta } from "./cost"
import { applyOutcome, assertCheckpointable, countFailedAttempts, outputsOf, supersede, type StoredCheckpoint } from "./inMemoryStore"
import type { ExecutionConfig, Job, JobOutcome, JobStatus, QuestionSpec } from "./job"
import type { Store } from "./ports"

/** On disk, a job file is the `Job` itself plus its failed-commit count, step checkpoints and billed calls — the CLI reads the file as a `Job`. */
type StoredJob = Job & Omit<Stored, "job">

/** A job with its bookkeeping. `metas` are the final outcome's calls; `wastedMetas` are discarded calls, including cleared and raced checkpoints. */
export interface Stored {
  job: Job
  failedAttempts: number
  checkpoints: Record<string, StoredCheckpoint>
  metas: StepMeta[]
  wastedMetas: StepMeta[]
}

/** Every job file under `dir`, oldest first; empty when the directory doesn't exist. */
export async function readStoredJobs(dir: string): Promise<Stored[]> {
  const names = await readdir(dir).catch(err => {
    if (err.code === "ENOENT") return []
    throw err
  })
  const stored = await Promise.all(names.map(async name => parseStored(await readFile(path.join(dir, name), "utf-8"))))
  return stored.sort((a, b) => jobNumber(a.job) - jobNumber(b.job))
}

const jobNumber = (job: Job) => Number(job.id.replace(/^job-/, ""))

function parseStored(text: string): Stored {
  const { failedAttempts, checkpoints, metas, wastedMetas, ...job } = JSON.parse(text) as StoredJob
  return { job: job as Job, failedAttempts, checkpoints, metas: metas ?? [], wastedMetas: wastedMetas ?? [] }
}

/**
 * JSON-on-disk `Store`, one file per job under `dir`. Same semantics as `createInMemoryStore`
 * (no actor scoping). Writes are serialized within a process, so concurrent commits to one
 * job have exactly one winner; it is not safe across processes.
 */
export function createFileStore(dir: string): Store {
  const fileOf = (jobId: string) => path.join(dir, `${jobId}.json`)
  let queue: Promise<unknown> = Promise.resolve()

  // A failed step must not poison the queue for later callers.
  function exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = queue.then(fn)
    queue = run.catch(() => {})
    return run
  }

  async function readStored(jobId: string): Promise<Stored | null> {
    try {
      return parseStored(await readFile(fileOf(jobId), "utf-8"))
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null
      throw err
    }
  }

  async function read(jobId: string): Promise<Job | null> {
    return (await readStored(jobId))?.job ?? null
  }

  async function write({ job, ...bookkeeping }: Stored): Promise<void> {
    await mkdir(dir, { recursive: true })
    await writeFile(fileOf(job.id), JSON.stringify({ ...job, ...bookkeeping } satisfies StoredJob))
  }

  async function nextId(): Promise<string> {
    await mkdir(dir, { recursive: true })
    const numbers = (await readdir(dir))
      .map(name => /^job-(\d+)\.json$/.exec(name))
      .filter(match => match !== null)
      .map(match => Number(match[1]))
    return `job-${Math.max(0, ...numbers) + 1}`
  }

  return {
    createJob<TOutput>(_actorId: string, type: string, inputIds: string[], config: ExecutionConfig, question?: QuestionSpec): Promise<Job<TOutput>> {
      return exclusive(async () => {
        const job: Job<TOutput> = {
          id: await nextId(),
          type,
          status: "created",
          inputIds,
          config,
          question: question ?? null,
          output: null,
          failureReason: null,
        }
        await write({ job, failedAttempts: 0, checkpoints: {}, metas: [], wastedMetas: [] })
        return job
      })
    },

    async getJob<TOutput>(_actorId: string, jobId: string): Promise<Job<TOutput> | null> {
      return (await read(jobId)) as Job<TOutput> | null
    },

    async existingIds(_actorId: string, ids: string[]): Promise<Set<string>> {
      const found = await Promise.all(ids.map(async id => ((await read(id)) ? id : null)))
      return new Set(found.filter(id => id !== null))
    },

    commitJob<TOutput>(_actorId: string, jobId: string, fromStatus: JobStatus, outcome: JobOutcome<TOutput>): Promise<boolean> {
      return exclusive(async () => {
        const stored = await readStored(jobId)
        if (!stored || stored.job.status !== fromStatus) return false
        const failedAttempts = countFailedAttempts(stored.failedAttempts, outcome)
        const metas = outcome.status === "executed" ? outcome.metas : stored.metas
        await write({ ...stored, job: applyOutcome(stored.job, outcome, failedAttempts), failedAttempts, metas, wastedMetas: [ ...stored.wastedMetas, ...outcome.wastedMetas ] })
        return true
      })
    },

    async loadCheckpoints(_actorId: string, jobId: string): Promise<Record<string, unknown>> {
      const stored = await readStored(jobId)
      if (!stored) throw new Error(`Unknown job "${jobId}"`)
      return outputsOf(stored.checkpoints)
    },

    saveCheckpoint(_actorId: string, jobId: string, key: string, output: unknown, metas: StepMeta[]): Promise<boolean> {
      return exclusive(async () => {
        const stored = await readStored(jobId)
        if (!stored) throw new Error(`Unknown job "${jobId}"`)
        const { status } = stored.job
        if (key in stored.checkpoints || status === "executed" || status === "superseded") {
          await write({ ...stored, wastedMetas: [ ...stored.wastedMetas, ...metas ] })
          return false
        }
        await write({ ...stored, checkpoints: { ...stored.checkpoints, [key]: { output, metas } } })
        return true
      })
    },

    clearCheckpoints(_actorId: string, jobId: string): Promise<void> {
      return exclusive(async () => {
        const stored = await readStored(jobId)
        if (!stored) throw new Error(`Unknown job "${jobId}"`)
        assertCheckpointable(stored.job)
        const dropped = Object.values(stored.checkpoints).flatMap(checkpoint => checkpoint.metas)
        await write({ ...stored, checkpoints: {}, wastedMetas: [ ...stored.wastedMetas, ...dropped ] })
      })
    },

    supersedeJob(_actorId: string, jobId: string): Promise<void> {
      return exclusive(async () => {
        const stored = await readStored(jobId)
        if (!stored) throw new Error(`Unknown job "${jobId}"`)
        await write({ ...stored, job: supersede(stored.job) })
      })
    },
  }
}
