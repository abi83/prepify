import type { CostStep } from "@/core/cost"
import { PAGE_JOB_TYPE, QUESTION_JOB_TYPE } from "@/types/jobTypes"

export type StepStatus = "done" | "running" | "failed" | "pending"

/** One checkpointed step of a job, with the LLM cost behind it (wasted calls included in `costUsd`). */
export interface JobStep {
  key: string
  label: string
  done: number
  total: number
  status: StepStatus
  costUsd: number
  wastedUsd: number
}

export interface StepsInput {
  type: string
  status: string
  inputCount: number
  checkpointKeys: string[]
  calls: { step: string; costUsd: number; wasted: boolean }[]
}

interface StepPlan {
  key: string
  label: string
  total: number
  /** Checkpoint keys of the step: exact, or a prefix when the step runs once per page. */
  match: (checkpointKey: string) => boolean
}

const exact = (key: string) => (checkpointKey: string) => checkpointKey === key
const prefixed = (prefix: string) => (checkpointKey: string) => checkpointKey.startsWith(`${prefix}:`)

/** The step a billed call belongs to; a question's build, review and rewrite calls are all its `question` step. */
const STEP_OF_COST: Record<CostStep, string> = {
  ocr: "ocr", extract: "extract", merge: "merge", meta: "meta",
  build: "question", review: "question", rewrite: "question", asset: "asset",
}

function stepOfCost(step: string): string {
  const key = new Map<string, string>(Object.entries(STEP_OF_COST)).get(step)
  if (key === undefined) throw new Error(`Unknown cost step "${step}"`)
  return key
}

function pagePlan(input: StepsInput, count: (plan: Pick<StepPlan, "match">) => number): StepPlan[] {
  const pages = input.inputCount
  const metaDone = input.checkpointKeys.includes("meta")
  // Pages without concepts skip the merge, so its total is only known once the job got past it.
  const mergeTotal = metaDone ? count({ match: prefixed("merge") }) : pages
  return [
    { key: "ocr", label: "OCR", total: pages, match: prefixed("ocr") },
    { key: "extract", label: "Extract", total: pages, match: prefixed("extract") },
    { key: "merge", label: "Merge", total: mergeTotal, match: prefixed("merge") },
    { key: "meta", label: "Title", total: 1, match: exact("meta") },
  ]
}

function questionPlan(input: StepsInput): StepPlan[] {
  const plan: StepPlan[] = [
    { key: "mix", label: "Concept mix", total: 1, match: exact("mix") },
    { key: "question", label: "Question", total: 1, match: exact("question") },
  ]
  const questionDone = input.checkpointKeys.includes("question")
  const assetDone = input.checkpointKeys.includes("asset")
  // Whether a question needs an asset is only known from its output: show the step once it ran, or if the job stopped after the question.
  if (assetDone || (questionDone && input.status !== "executed")) plan.push({ key: "asset", label: "Asset", total: 1, match: exact("asset") })
  return plan
}

function planOf(input: StepsInput): StepPlan[] {
  const count = ({ match }: Pick<StepPlan, "match">) => input.checkpointKeys.filter(match).length
  switch (input.type) {
  case PAGE_JOB_TYPE:
    return pagePlan(input, count)
  case QUESTION_JOB_TYPE:
    return questionPlan(input)
  default:
    throw new Error(`Unknown job type "${input.type}"`)
  }
}

function statusOfFirstIncomplete(jobStatus: string): StepStatus {
  if (jobStatus === "failed") return "failed"
  if (jobStatus === "running") return "running"
  return "pending"
}

/** A job's steps in run order with checkpoint progress and cost; the first unfinished one carries the job's failure or run state. */
export function jobSteps(input: StepsInput): JobStep[] {
  const cost = new Map<string, { costUsd: number; wastedUsd: number }>()
  for (const call of input.calls) {
    const key = stepOfCost(call.step)
    const totals = cost.get(key) ?? { costUsd: 0, wastedUsd: 0 }
    totals.costUsd += call.costUsd
    if (call.wasted) totals.wastedUsd += call.costUsd
    cost.set(key, totals)
  }
  let incompleteSeen = false
  return planOf(input).map(plan => {
    const done = input.checkpointKeys.filter(plan.match).length
    const complete = done >= plan.total
    const status: StepStatus = complete ? "done" : incompleteSeen ? "pending" : statusOfFirstIncomplete(input.status)
    if (!complete) incompleteSeen = true
    const { costUsd, wastedUsd } = cost.get(plan.key) ?? { costUsd: 0, wastedUsd: 0 }
    return { key: plan.key, label: plan.label, done, total: plan.total, status, costUsd, wastedUsd }
  })
}
