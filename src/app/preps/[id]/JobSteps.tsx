import type { JobStep, StepStatus } from "@/core/lib/jobSteps"
import { formatCost } from "@/lib/pricing"
import { cn } from "@/lib/utils"

const MARKS: Record<StepStatus, string> = { done: "✓", running: "…", failed: "✗", pending: "○" }

const TONES: Record<StepStatus, string> = {
  done: "text-muted-foreground",
  running: "text-foreground",
  failed: "font-semibold text-error",
  pending: "text-border",
}

function progressOf(step: JobStep): string {
  return step.total > 1 ? ` ${step.done}/${step.total}` : ""
}

/** A job's steps with progress and cost, so a partly-failed job shows what finished and what broke. */
export function JobSteps({ steps }: { steps: JobStep[] }) {
  return (
    <ul className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 text-muted-foreground">
      {steps.map(step => (
        <li key={step.key} className={cn("whitespace-nowrap", TONES[step.status])} data-status={step.status}>
          {MARKS[step.status]} {step.label}{progressOf(step)}
          {step.costUsd > 0 && <span className="text-muted-foreground"> {formatCost(step.costUsd)}</span>}
        </li>
      ))}
    </ul>
  )
}
