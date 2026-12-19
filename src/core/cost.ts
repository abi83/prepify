import type { AgentMeta } from "./sampler"

/** Pipeline steps a billed LLM call belongs to. */
export const COST_STEPS = [ "ocr", "extract", "merge", "meta", "build", "review", "rewrite", "asset" ] as const
export type CostStep = typeof COST_STEPS[number]

/** An agent call labelled with the step it was made for. */
export type StepMeta = AgentMeta & { step: CostStep }

export function labeled(step: CostStep, meta: AgentMeta): StepMeta {
  return { ...meta, step }
}

/** The cost-relevant slice of a stored `GenerationMeta` row. */
export interface CostRow {
  jobId: string
  step: string
  costUsd: number
  wasted: boolean
}

export interface CostTotals {
  useful: number
  wasted: number
  total: number
}

export interface CostRollup {
  byStep: Record<string, CostTotals>
  byJob: Record<string, CostTotals>
  total: CostTotals
}

const emptyTotals = (): CostTotals => ({ useful: 0, wasted: 0, total: 0 })

function add(totals: CostTotals, row: CostRow): void {
  totals[row.wasted ? "wasted" : "useful"] += row.costUsd
  totals.total += row.costUsd
}

/** Sums rows per step, per job and overall; a job's cost includes its wasted calls, shown separately. */
export function rollupCost(rows: CostRow[]): CostRollup {
  const rollup: CostRollup = { byStep: {}, byJob: {}, total: emptyTotals() }
  for (const row of rows) {
    add((rollup.byStep[row.step] ??= emptyTotals()), row)
    add((rollup.byJob[row.jobId] ??= emptyTotals()), row)
    add(rollup.total, row)
  }
  return rollup
}

/** Mean token usage of one non-wasted call, per step, from past runs. */
export type ObservedUsage = Partial<Record<CostStep, { promptTokens: number; cachedTokens: number; completionTokens: number }>>

export interface EstimableJob {
  type: string
  /** A `page` job costs per image. */
  inputCount: number
  config: { model: string; tier: string; maxRetries: number }
}

/** A projection from model prices and past average usage, never a billed amount. */
export interface RunEstimate {
  estimate: true
  lowUsd: number
  highUsd: number
}

/** Mean token usage per step over `metas` (non-wasted calls only); the file-backed counterpart of the DB's observed usage. */
export function observedUsageOf(metas: StepMeta[]): ObservedUsage {
  const sums: Partial<Record<CostStep, { promptTokens: number; cachedTokens: number; completionTokens: number; calls: number }>> = {}
  for (const meta of metas) {
    const sum = (sums[meta.step] ??= { promptTokens: 0, cachedTokens: 0, completionTokens: 0, calls: 0 })
    sum.promptTokens += meta.promptTokens
    sum.cachedTokens += meta.cachedTokens
    sum.completionTokens += meta.completionTokens
    sum.calls++
  }
  const observed: ObservedUsage = {}
  for (const step of COST_STEPS) {
    const sum = sums[step]
    if (sum) observed[step] = { promptTokens: sum.promptTokens / sum.calls, cachedTokens: sum.cachedTokens / sum.calls, completionTokens: sum.completionTokens / sum.calls }
  }
  return observed
}
