import type { CostStep, EstimableJob, ObservedUsage, RunEstimate } from "@/core/cost"
import { ASSET_JOB_TYPE, PAGE_JOB_TYPE, QUESTION_JOB_TYPE } from "@/types/jobTypes"
import type { ModelCatalog } from "@/types/modelCatalog"

import { computeCost } from "./pricing"

/**
 * Estimates the cost range of running `jobs`, without LLM calls. Observed average tokens per step
 * are priced at each job's own model and tier. A page job costs OCR + extract + merge per image plus one meta call.
 * A question job costs build + review at best, and
 * `maxRetries` further rewrite + review rounds at worst. Throws if a needed step has no observed usage.
 */
export function estimateRunCost(catalog: ModelCatalog, jobs: EstimableJob[], observed: ObservedUsage): RunEstimate {
  let lowUsd = 0
  let highUsd = 0
  for (const job of jobs) {
    const { low, high } = estimateJob(catalog, job, observed)
    lowUsd += low
    highUsd += high
  }
  return { estimate: true, lowUsd, highUsd }
}

function estimateJob(catalog: ModelCatalog, job: EstimableJob, observed: ObservedUsage): { low: number; high: number } {
  const { model, tier, maxRetries } = job.config
  const cost = (step: CostStep) => {
    const usage = observed[step]
    if (!usage) throw new Error(`No observed usage for step "${step}" to estimate a "${job.type}" job`)
    return computeCost(catalog, usage, model, tier)
  }

  if (job.type === PAGE_JOB_TYPE) {
    const page = job.inputCount * (cost("ocr") + cost("extract") + cost("merge")) + cost("meta")
    return { low: page, high: page }
  }
  if (job.type === ASSET_JOB_TYPE) {
    const asset = cost("asset")
    return { low: asset, high: asset }
  }
  if (job.type !== QUESTION_JOB_TYPE) throw new Error(`Unknown job type "${job.type}"`)

  const low = cost("build") + cost("review")
  const rewriteCost = observed.rewrite ? cost("rewrite") : cost("build")
  return { low, high: low + maxRetries * (rewriteCost + cost("review")) }
}
