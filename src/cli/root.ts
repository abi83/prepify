import path from "path"

import { observedUsageOf } from "@/core/cost"
import type { Job } from "@/core/job"
import type { Llm } from "@/core/ports"
import { planJobs, runJobs, runGeneration, untracked, type GenerationProgress, type GenerationSummary, type RunnerPorts, type RunSelection, type RunSummary } from "@/lib/jobs/generation"
import { AzureLlm, type AzureConnection } from "@/lib/llm/azureLlm"
import { GeminiLlm } from "@/lib/llm/geminiLlm"
import { OpenAiLlm } from "@/lib/llm/openAiLlm"
import { createLogger } from "@/lib/logger/core"
import { createFileTransport } from "@/lib/logger/fileTransport"
import { rateFor, requireModel } from "@/lib/modelCatalog"
import { loadModelCatalog } from "@/lib/modelCatalogFile"
import { createDiskSampler } from "@/lib/sampler/diskSampler"
import type { ModelCatalog } from "@/types/modelCatalog"

import { selectWithinBudget } from "./budget"
import type { CliConfig } from "./config"
import { createFilePrep } from "./filePrep"
import { formatStatus, usefulMetas } from "./status"

const ACTOR_ID = "cli"
const PREP_ID = "cli-prep"
const SAMPLE_RATE = 1
const SAMPLE_MAX_PER_CELL = 100

export interface CliOptions {
  /** Prep directory: `images/` in; `jobs/` and `logs/` out. */
  prepDir: string
  /** Samples are prep-independent: written to `<samplesRoot>/samples/{agent}/{promptHash}/{model}/{id}.json`. */
  samplesRoot: string
  apiKey: string
  config: CliConfig
  /** Replaces the OpenAI adapter, e.g. with a fake in tests. */
  llm?: Llm
  onProgress?: (progress: GenerationProgress) => void
}

type CliProvider = "azure" | "gemini" | "openai"

/** The client kind for the config's model; throws on an unlisted tier or settings that don't fit the model's provider. */
function cliProvider({ llm }: CliConfig, catalog: ModelCatalog): CliProvider {
  const { provider } = requireModel(catalog, llm.model)
  rateFor(catalog, llm.model, llm.tier)
  if (provider === "azure") {
    if (!llm.azure) throw new Error(`Model "${llm.model}" is served by Azure: set llm.azure (endpoint, deployment, apiVersion)`)
    if (llm.baseUrl) throw new Error("llm.baseUrl cannot be combined with an Azure model")
    return "azure"
  }
  if (llm.azure) throw new Error(`llm.azure is set but model "${llm.model}" belongs to "${provider}"`)
  return provider === "gemini" && !llm.baseUrl ? "gemini" : "openai"
}

const API_KEY_ENV: Record<CliProvider, string> = { azure: "AZURE_OPENAI_API_KEY", gemini: "GEMINI_API_KEY", openai: "OPENAI_API_KEY" }

/** The env var holding the API key for the config's model. */
export const apiKeyEnv = (config: CliConfig, catalog: ModelCatalog) => API_KEY_ENV[cliProvider(config, catalog)]

/** The API key from `env`; throws naming the env var when it is unset or empty. */
export function requireApiKey(envName: string, env: Record<string, string | undefined>): string {
  const apiKey = env[envName]
  if (!apiKey) throw new Error(`Missing API key: set ${envName}`)
  return apiKey
}

/** Azure and Gemini models use their own APIs; everything else, including local servers via `baseUrl`, an OpenAI-compatible endpoint. */
export function createCliLlm(config: CliConfig, apiKey: string, catalog: ModelCatalog): Llm {
  const { baseUrl, azure, temperature, maxTokens } = config.llm
  const provider = cliProvider(config, catalog)
  if (provider === "azure") return new AzureLlm({ apiKey, connection: azure as AzureConnection, temperature, maxTokens })
  if (provider === "gemini") return new GeminiLlm({ apiKey })
  return new OpenAiLlm({ apiKey, baseUrl, temperature, maxTokens })
}

const executionConfig =({ llm, job }: CliConfig) => ({ model: llm.model, tier: llm.tier, ...job })

/** Plans the prep's next stage and persists it as `created` jobs carrying the config's llm/job settings; runs nothing. */
export async function createCliJobs({ prepDir, config }: Pick<CliOptions, "prepDir" | "config">): Promise<Job[]> {
  cliProvider(config, await loadModelCatalog())
  const prep = createFilePrep(prepDir)
  return planJobs(
    { store: prep.store, data: prep.data, listUnfinishedJobs: prep.listUnfinishedJobs },
    { actorId: ACTOR_ID, prepId: PREP_ID, config: executionConfig(config), target: config.target },
  )
}

/** CLI composition root: files for jobs and logs, a shared root for samples; any OpenAI-compatible endpoint for the model. */
async function createCliRoot(options: CliOptions) {
  const { prepDir, samplesRoot, apiKey, config } = options
  const prep = createFilePrep(prepDir)
  const catalog = await loadModelCatalog()
  cliProvider(config, catalog)
  const ports: RunnerPorts = {
    store: prep.store,
    llm: options.llm ?? createCliLlm(config, apiKey, catalog),
    logger: createLogger({ transport: createFileTransport(path.join(prepDir, "logs", "run.log")), minLevel: config.log.level }),
    sampler: createDiskSampler(samplesRoot, SAMPLE_RATE, SAMPLE_MAX_PER_CELL),
    catalog,
    data: prep.data,
    listUnfinishedJobs: prep.listUnfinishedJobs,
    trackRun: untracked,
  }
  const params = {
    actorId: ACTOR_ID,
    prepId: PREP_ID,
    apiKey,
    concurrency: config.run.concurrency,
    signal: new AbortController().signal,
    onProgress: options.onProgress ?? (() => {}),
  }
  return { ports, params }
}

/** Executes the selected jobs; per-job failures are in the summary, not thrown. */
export async function runCliJobs(options: CliOptions & { selection: RunSelection }): Promise<RunSummary> {
  const { ports, params } = await createCliRoot(options)
  return runJobs(ports, { ...params, selection: options.selection })
}

/**
 * Picks the oldest unfinished jobs whose cumulative high estimate fits `budgetUsd`, from the mean usage observed
 * in this prep's own past calls. Throws when a needed step has never run (nothing to estimate from).
 */
export async function selectCliJobsWithinBudget({ prepDir, budgetUsd }: { prepDir: string; budgetUsd: number }): Promise<{ ids: string[]; estimateUsd: number }> {
  const prep = createFilePrep(prepDir)
  const [ unfinished, stored, catalog ] = await Promise.all([ prep.listUnfinishedJobs(ACTOR_ID, PREP_ID), prep.readStoredJobs(), loadModelCatalog() ])
  const { jobs, estimateUsd } = selectWithinBudget(catalog, unfinished, observedUsageOf(stored.flatMap(usefulMetas)), budgetUsd)
  return { ids: jobs.map(job => job.id), estimateUsd }
}

/** Re-executes one `failed` job, reusing its checkpoints; `force` drops them first so every step reruns. */
export async function retryCliJob(options: CliOptions & { jobId: string; force: boolean }): Promise<RunSummary> {
  const { jobId, force } = options
  const prep = createFilePrep(options.prepDir)
  const job = await prep.store.getJob(ACTOR_ID, jobId)
  if (!job) throw new Error(`Unknown job "${jobId}"`)
  if (job.status !== "failed") throw new Error(`Job "${jobId}" is ${job.status}, not failed`)
  if (force) await prep.store.clearCheckpoints(ACTOR_ID, jobId)
  return runCliJobs({ ...options, selection: { ids: [ jobId ] } })
}

/** Jobs by state, with reason, checkpointed steps and cost per job and step. */
export async function cliStatus(prepDir: string): Promise<string> {
  return formatStatus(await createFilePrep(prepDir).readStoredJobs())
}

/** Runs the whole pipeline: OCR, then everything else the target needs. The summary lists question jobs left `failed`. */
export async function runCli(options: CliOptions): Promise<GenerationSummary> {
  const { config } = options
  const { ports, params } = await createCliRoot(options)
  return runGeneration(ports, { ...params, config: executionConfig(config), target: config.target })
}
