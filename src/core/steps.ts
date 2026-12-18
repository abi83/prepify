import type { StepResult } from "./job"
import type { Store } from "./ports"

export type StepRunner = <TOutput>(key: string, run: () => Promise<StepResult<TOutput>>) => Promise<TOutput>

/**
 * Checkpointed steps for one job run. A key with a saved checkpoint returns its stored output
 * without calling `run`; otherwise `run` executes and its result is saved before returning.
 * Keys must be unique within a run; outputs must be JSON-serializable.
 */
export function createStepRunner(store: Store, actorId: string, jobId: string, saved: Record<string, unknown>): StepRunner {
  const started = new Set<string>()

  return async <TOutput>(key: string, run: () => Promise<StepResult<TOutput>>): Promise<TOutput> => {
    if (started.has(key)) throw new Error(`Job ${jobId} runs step "${key}" twice`)
    started.add(key)

    if (key in saved) return saved[key] as TOutput

    const { output, metas } = await run()
    await store.saveCheckpoint(actorId, jobId, key, output, metas)
    return output
  }
}
