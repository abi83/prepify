import { rollupCost, type CostRow, type CostTotals, type StepMeta } from "@/core/cost"
import type { Stored } from "@/core/fileStore"
import type { JobStatus } from "@/core/job"
import { formatCost } from "@/lib/pricing"

/** Calls that produced something: finished steps (kept on a failed job) and the outcome's own calls. */
export function usefulMetas({ checkpoints, metas }: Stored): StepMeta[] {
  return [ ...Object.values(checkpoints).flatMap(checkpoint => checkpoint.metas), ...metas ]
}

function costRows(stored: Stored): CostRow[] {
  const row = (wasted: boolean) => (meta: StepMeta): CostRow => ({ jobId: stored.job.id, step: meta.step, costUsd: meta.costUsd, wasted })
  return [ ...usefulMetas(stored).map(row(false)), ...stored.wastedMetas.map(row(true)) ]
}

const money = ({ total, wasted }: CostTotals) => `${formatCost(total)} (wasted ${formatCost(wasted)})`

function describeJob(stored: Stored): string[] {
  const { job } = stored
  const cost = rollupCost(costRows(stored))
  const keys = Object.keys(stored.checkpoints)
  const header = `${job.id} ${job.type} ${job.status}${job.status === "failed" && job.terminal ? " (attempts exhausted)" : ""}  ${money(cost.total)}`
  const lines = [ header ]
  if (job.status === "failed") lines.push(`  reason: ${job.failureReason}`)
  if (keys.length > 0) lines.push(`  ${job.status === "executed" ? "steps" : "checkpointed"}: ${keys.join(", ")}`)
  if (job.status !== "executed" && keys.length > 0) lines.push(`  current step: after ${keys[keys.length - 1]}`)
  for (const [ step, totals ] of Object.entries(cost.byStep)) lines.push(`  ${step}: ${money(totals)}`)
  return lines
}

/** Jobs by state, then each job with its reason, checkpointed steps and cost per step, then the totals. */
export function formatStatus(jobs: Stored[]): string {
  if (jobs.length === 0) return "no jobs"
  const counts = new Map<JobStatus, number>()
  for (const { job } of jobs) counts.set(job.status, (counts.get(job.status) ?? 0) + 1)
  const summary = [ ...counts ].map(([ status, count ]) => `${count} ${status}`).join(", ")
  const total = rollupCost(jobs.flatMap(costRows)).total
  return [ summary, ...jobs.flatMap(describeJob), `total ${money(total)}` ].join("\n")
}
