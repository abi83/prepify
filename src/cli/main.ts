import { parseArgs } from "util"

import type { GenerationProgress, RunSelection, RunSummary } from "@/lib/jobs/generation"
import { loadModelCatalog } from "@/lib/modelCatalogFile"
import { formatCost } from "@/lib/pricing"

import { loadCliConfig, resolveCliConfig } from "./config"
import { apiKeyEnv, cliStatus, createCliJobs, requireApiKey, retryCliJob, runCli, runCliJobs, selectCliJobsWithinBudget } from "./root"

const USAGE = `Usage:
  npm run cli -- plan <prepDir> [--config-file <file.yml>]
      Plan the next stage and save it as jobs (carrying the config's llm/job settings); runs nothing.
  npm run cli -- run <prepDir> [--config-file <file.yml>] [--job <id>]... | [--limit <n>] | [--budget <usd>]
      Run the given jobs, the first n unfinished jobs, or the oldest unfinished jobs whose cumulative high
      cost estimate fits the budget (estimated from this prep's past calls); every unfinished job by default.
      Exits non-zero if any job failed.
  npm run cli -- status <prepDir>
      Jobs by state with failure reasons, checkpointed steps, and cost (wasted separately) per job and step.
  npm run cli -- retry <prepDir> <jobId> [--force] [--config-file <file.yml>]
      Re-run a failed job reusing its checkpoints; --force clears them so every step reruns.
  npm run cli -- all <prepDir> [--config-file <file.yml>]
      Run the whole pipeline: OCR, then everything else the target needs.
Images are read from <prepDir>/images; jobs and logs are written next to them.
Samples always go to ./data/samples/{agent}/{promptHash}/{model}/{id}.json, whatever the <prepDir>.
API key (run, retry, all): AZURE_OPENAI_API_KEY for Azure models (set llm.azure), GEMINI_API_KEY for Gemini models, otherwise OPENAI_API_KEY (any non-empty value for local endpoints).
Config file: YAML overrides for llm, job, run, log and target; see src/cli/config.ts.
Unfinished jobs keep the config they were created with — use a fresh <prepDir> to apply new settings.`

const logProgress = (progress: GenerationProgress) => console.log(progress.stage === "done" ? "done" : `${progress.stage} ${progress.done}/${progress.total}`)

function fail(): never {
  console.error(USAGE)
  process.exit(1)
}

async function apiKeyOrExit(): Promise<string> {
  try {
    return requireApiKey(apiKeyEnv(config, await loadModelCatalog()), process.env)
  } catch (error) {
    console.error((error as Error).message)
    process.exit(1)
  }
}

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    "config-file": { type: "string" },
    job: { type: "string", multiple: true },
    limit: { type: "string" },
    budget: { type: "string" },
    force: { type: "boolean" },
  },
})

const [ command, prepDir, retryJobId ] = positionals
if (!prepDir || positionals.length > (command === "retry" ? 3 : 2)) fail()

const configFile = values["config-file"]
const config = configFile ? await loadCliConfig(configFile) : resolveCliConfig({})
const jobIds = values.job ?? []
const samplesRoot = "data"

function positiveNumber(name: string, raw: string): number {
  const value = Number(raw)
  if (!(value > 0) || !Number.isFinite(value)) {
    console.error(`--${name} must be a positive number`)
    process.exit(1)
  }
  return value
}

/** Prints each job's outcome; exits non-zero if any failed. */
function reportRun({ results, skipped }: RunSummary): void {
  for (const result of results) console.log(result.status === "executed" ? `${result.jobId} executed` : `${result.jobId} failed: ${result.reason}`)
  if (skipped.length > 0) console.log(`not run: ${skipped.join(", ")}`)
  const failed = results.filter(result => result.status === "failed")
  if (failed.length > 0) {
    console.error(`${failed.length} of ${results.length} job(s) failed`)
    process.exit(1)
  }
}

async function runSelection(): Promise<RunSelection> {
  const { limit, budget } = values
  if ([ jobIds.length > 0, limit !== undefined, budget !== undefined ].filter(Boolean).length > 1) fail()
  if (limit !== undefined) return { limit: positiveNumber("limit", limit) }
  if (budget === undefined) return jobIds.length > 0 ? { ids: jobIds } : { limit: Infinity }
  const { ids, estimateUsd } = await selectCliJobsWithinBudget({ prepDir, budgetUsd: positiveNumber("budget", budget) })
  console.log(`budget: ${ids.length} job(s), high estimate ${formatCost(estimateUsd)}`)
  return { ids }
}

switch (command) {
case "plan": {
  if (jobIds.length > 0) fail()
  const jobs = await createCliJobs({ prepDir, config })
  console.log(jobs.length === 0 ? "nothing to plan" : jobs.map(job => `${job.id} ${job.type}`).join("\n"))
  break
}
case "run": {
  const selection = await runSelection()
  reportRun(await runCliJobs({ prepDir, samplesRoot, apiKey: await apiKeyOrExit(), config, selection, onProgress: logProgress }))
  break
}
case "status": {
  console.log(await cliStatus(prepDir))
  break
}
case "retry": {
  if (!retryJobId) fail()
  reportRun(await retryCliJob({ prepDir, samplesRoot, apiKey: await apiKeyOrExit(), config, jobId: retryJobId, force: values.force ?? false, onProgress: logProgress }))
  break
}
case "all": {
  if (jobIds.length > 0) fail()
  const apiKey = await apiKeyOrExit()
  const { failed } = await runCli({ prepDir, samplesRoot, apiKey, config, onProgress: logProgress })
  for (const { jobId, reason } of failed) console.error(`${jobId} left failed: ${reason}`)
  if (failed.length > 0) process.exitCode = 1
  break
}
default:
  fail()
}
