import { rollupCost, COST_STEPS, type CostRollup, type CostStep, type EstimableJob, type ObservedUsage } from "@/core/cost"
import { prisma } from "@/lib/prisma"

import { ForbiddenError, NotFoundError } from "./errors"

async function assertOwnsPrep(actorId: string, prepId: string): Promise<void> {
  const prep = await prisma.prep.findUnique({ where: { id: prepId } })
  if (!prep) throw new NotFoundError(`Prep ${prepId} not found`)
  if (prep.userId !== actorId) throw new ForbiddenError(`Prep ${prepId} is not owned by ${actorId}`)
}

/** Cost of a prep's generation calls per step and per job; wasted calls are counted separately. */
export async function loadPrepCost(actorId: string, prepId: string): Promise<CostRollup> {
  await assertOwnsPrep(actorId, prepId)
  const rows = await prisma.generationMeta.findMany({
    where: { job: { prepId } },
    select: { jobId: true, step: true, costUsd: true, wasted: true },
  })
  return rollupCost(rows)
}

/** Mean tokens per non-wasted call for each step, over all of the actor's preps. Steps never run are absent. */
export async function loadObservedUsage(actorId: string): Promise<ObservedUsage> {
  const groups = await prisma.generationMeta.groupBy({
    by: [ "step" ],
    where: { wasted: false, job: { prep: { userId: actorId } } },
    _avg: { promptTokens: true, cachedTokens: true, completionTokens: true },
  })
  const observed: ObservedUsage = {}
  for (const { step, _avg } of groups) {
    if (!isCostStep(step)) continue
    observed[step] = { promptTokens: _avg.promptTokens ?? 0, cachedTokens: _avg.cachedTokens ?? 0, completionTokens: _avg.completionTokens ?? 0 }
  }
  return observed
}

function isCostStep(step: string): step is CostStep {
  return (COST_STEPS as readonly string[]).includes(step)
}

/** Jobs to estimate, by id. Throws unless every one exists, is the actor's and is `created`. */
export async function loadCreatedJobs(actorId: string, jobIds: string[]): Promise<EstimableJob[]> {
  const jobs = await prisma.job.findMany({ where: { id: { in: jobIds } }, include: { prep: { select: { userId: true } }, _count: { select: { inputs: true } } } })
  if (jobs.length !== new Set(jobIds).size) throw new NotFoundError("Some jobs were not found")
  for (const job of jobs) {
    if (job.prep.userId !== actorId) throw new ForbiddenError(`Job ${job.id} is not owned by ${actorId}`)
    if (job.status !== "created") throw new Error(`Job ${job.id} is ${job.status}, not created`)
  }
  return jobs.map(job => ({ type: job.type, inputCount: job._count.inputs, config: { model: job.model, tier: job.tier, maxRetries: job.maxRetries } }))
}
