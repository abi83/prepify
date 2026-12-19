import type { ObservedUsage } from "@/core/cost"
import type { Job } from "@/core/job"
import { estimateRunCost } from "@/lib/costEstimate"
import type { ModelCatalog } from "@/types/modelCatalog"

/**
 * The longest prefix of `jobs` whose cumulative high estimate stays within `budgetUsd`: the first job that
 * would exceed it, and everything after, is left out. Throws (from the estimator) when a needed step has no observed usage.
 */
export function selectWithinBudget(catalog: ModelCatalog, jobs: Job[], observed: ObservedUsage, budgetUsd: number): { jobs: Job[]; estimateUsd: number } {
  let estimateUsd = 0
  const selected: Job[] = []
  for (const job of jobs) {
    const { highUsd } = estimateRunCost(catalog, [ { type: job.type, inputCount: job.inputIds.length, config: job.config } ], observed)
    if (estimateUsd + highUsd > budgetUsd) break
    estimateUsd += highUsd
    selected.push(job)
  }
  return { jobs: selected, estimateUsd }
}
