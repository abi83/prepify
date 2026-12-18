"use server"

import type { CostRollup, RunEstimate } from "@/core/cost"
import { estimateRunCost } from "@/lib/costEstimate"
import { requireUserId } from "@/lib/currentUser"
import { loadModelCatalog } from "@/lib/modelCatalogFile"
import * as costRepository from "@/repositories/costRepository"

export async function getPrepCost(prepId: string): Promise<CostRollup> {
  return costRepository.loadPrepCost(await requireUserId(), prepId)
}

/** Estimated cost range of running the given `created` jobs; no LLM calls. */
export async function estimateJobsCost(jobIds: string[]): Promise<RunEstimate> {
  const actorId = await requireUserId()
  const [ jobs, observed ] = await Promise.all([ costRepository.loadCreatedJobs(actorId, jobIds), costRepository.loadObservedUsage(actorId) ])
  return estimateRunCost(await loadModelCatalog(), jobs, observed)
}
