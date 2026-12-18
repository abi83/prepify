import * as jobActions from "@/actions/jobs"
import { getModelCatalog } from "@/actions/modelCatalog"
import type { ExecutionConfig, Job, QuestionSpec } from "@/core/job"
import type { Logger } from "@/core/logger"
import type { Store } from "@/core/ports"
import type { Sampler } from "@/core/sampler"
import * as generation from "@/lib/jobs/generation"
import { createLlm } from "@/lib/llm/createLlm"
import { providerOf } from "@/lib/llm/provider"

import { browserPrepData } from "./browserPrepData"

export type { GenerationProgress, GenerationStage } from "@/lib/jobs/generation"

/** `Store` over server actions — the actions derive the actor from the session, so `actorId` is ignored. */
const actionStore: Store = {
  createJob: async <TOutput>(_actorId: string, type: string, inputIds: string[], config: ExecutionConfig, question?: QuestionSpec) =>
    await jobActions.createJob(type, inputIds, config, question) as Job<TOutput>,
  getJob: async <TOutput>(_actorId: string, jobId: string) => await jobActions.getJob(jobId) as Job<TOutput> | null,
  existingIds: async (_actorId, ids) => new Set(await jobActions.existingIds(ids)),
  commitJob: (_actorId, jobId, fromStatus, outcome) => jobActions.commitJob(jobId, fromStatus, outcome),
  loadCheckpoints: (_actorId, jobId) => jobActions.loadCheckpoints(jobId),
  saveCheckpoint: (_actorId, jobId, key, output, metas) => jobActions.saveCheckpoint(jobId, key, output, metas),
  clearCheckpoints: (_actorId, jobId) => jobActions.clearCheckpoints(jobId),
  supersedeJob: (_actorId, jobId) => jobActions.supersedeJob(jobId),
}

export interface GenerationParams extends Omit<generation.GenerationParams, "config" | "concurrency"> {
  model: string
  tier: string
  logger: Logger
  sampler: Sampler
}

function runnerOptions<T extends Pick<GenerationParams, "model" | "tier">>(options: T) {
  return { ...options, config: { model: options.model, tier: options.tier, ...generation.DEFAULT_JOB_SETTINGS }, concurrency: generation.DEFAULT_CONCURRENCY }
}

/** Browser composition root: server-action persistence and data, the BYOK key for the model. */
async function browserPorts({ apiKey, model, logger, sampler }: Pick<GenerationParams, "apiKey" | "model" | "logger" | "sampler">): Promise<generation.RunnerPorts> {
  const catalog = await getModelCatalog()
  return {
    store: actionStore,
    llm: createLlm(providerOf(catalog, model), apiKey),
    logger,
    sampler,
    catalog,
    data: browserPrepData,
    listUnfinishedJobs: (_actorId, prepId) => jobActions.listUnfinishedJobs(prepId),
    trackRun: generation.untracked,
  }
}

export async function runPages(options: GenerationParams): Promise<void> {
  return generation.runPages(await browserPorts(options), runnerOptions(options))
}

export async function runGeneration(options: GenerationParams): Promise<void> {
  return generation.runGeneration(await browserPorts(options), runnerOptions(options))
}
