import { useState } from "react"

import { forceRetryJob, retryJob } from "@/actions/jobs"
import GenerationPanel from "@/app/preps/[id]/GenerationPanel"
import { JobSteps } from "@/app/preps/[id]/JobSteps"
import { resumeRunRequest, useRunTrigger } from "@/app/preps/[id]/useRunTrigger"
import { ExecutionModeDialog } from "@/components/ExecutionModeDialog"
import { formatTokenSplit, generatedAtOf, GenerationCostLine, totalsOf, WastedCost } from "@/components/GenerationCost"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { formatDate } from "@/lib/format"
import { formatCost } from "@/lib/pricing"
import type { JobGenerationDetail } from "@/repositories/prepStateRepository"
import { PAGE_JOB_TYPE, QUESTION_JOB_TYPE } from "@/types/jobTypes"

import type { PrepTabProps } from "./types"

const JOB_TYPE_LABELS: Record<string, string> = {
  [PAGE_JOB_TYPE]: "Page job",
  [QUESTION_JOB_TYPE]: "Question",
}

function jobTypeLabel(type: string): string {
  const label = JOB_TYPE_LABELS[type]
  if (label === undefined) throw new Error(`Unknown job type "${type}"`)
  return label
}

/** Jobs oldest first, by their latest call. */
function chronological(generations: JobGenerationDetail[]): JobGenerationDetail[] {
  return [ ...generations ].sort((a, b) => generatedAtOf(a).getTime() - generatedAtOf(b).getTime())
}

interface RetryProps {
  retrying: boolean
  onRetry: (jobId: string) => void
  onForceRetry: (jobId: string) => void
}

/** Force retry only helps when a step beyond the concept mix has a checkpoint to discard. */
function hasDiscardableStep(g: JobGenerationDetail): boolean {
  return g.steps.some(step => step.key !== "mix" && step.done > 0)
}

function LogRow({ generation: g, retrying, onRetry, onForceRetry }: RetryProps & { generation: JobGenerationDetail }) {
  const { promptTokens, completionTokens } = totalsOf([ g ])
  return (
    <tr className="border-t border-border align-top">
      <td className="py-1.5 pr-3">{jobTypeLabel(g.type)}{g.subject && <span className="text-muted-foreground"> · {g.subject}</span>}</td>
      <td className="py-1.5 pr-3">
        {g.status}
        {g.status === "failed" && (
          <>
            {g.failureReason && <span className="block max-w-xs whitespace-pre-line text-error">{g.failureReason}</span>}
            <span className="mt-1 flex gap-1.5">
              <Button variant="outline" size="sm" disabled={retrying} onClick={() => onRetry(g.jobId)}>Retry</Button>
              {hasDiscardableStep(g) && (
                <Button variant="outline" size="sm" disabled={retrying} onClick={() => onForceRetry(g.jobId)}>Force retry</Button>
              )}
            </span>
          </>
        )}
        <JobSteps steps={g.steps} />
      </td>
      <td className="py-1.5 pr-3">
        <GenerationCostLine generation={g} />
        <WastedCost generation={g} />
      </td>
      <td className="py-1.5 pr-3 whitespace-nowrap">{formatTokenSplit(promptTokens, completionTokens)}</td>
      <td className="py-1.5 whitespace-nowrap">{formatDate(generatedAtOf(g))}</td>
    </tr>
  )
}

function GenerationLog({ generations, retrying, onRetry, onForceRetry }: RetryProps & { generations: JobGenerationDetail[] }) {
  const { promptTokens, completionTokens, costUsd, wastedUsd } = totalsOf(generations)
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-left text-xs">
        <thead className="text-muted-foreground">
          <tr>
            <th className="py-1 pr-3 font-semibold">Job</th>
            <th className="py-1 pr-3 font-semibold">Status</th>
            <th className="py-1 pr-3 font-semibold">Model · cost</th>
            <th className="py-1 pr-3 font-semibold">Tokens</th>
            <th className="py-1 font-semibold">Date</th>
          </tr>
        </thead>
        <tbody>
          {chronological(generations).map(g => <LogRow key={g.jobId} generation={g} retrying={retrying} onRetry={onRetry} onForceRetry={onForceRetry} />)}
        </tbody>
        <tfoot>
          <tr className="border-t border-border font-semibold">
            <td className="py-1.5 pr-3" colSpan={2}>Total</td>
            <td className="py-1.5 pr-3">
              {formatCost(costUsd)}
              {wastedUsd > 0 && <span className="block font-normal text-muted-foreground">{formatCost(wastedUsd)} wasted</span>}
            </td>
            <td className="py-1.5 pr-3 whitespace-nowrap">{formatTokenSplit(promptTokens, completionTokens)}</td>
            <td />
          </tr>
        </tfoot>
      </table>
    </div>
  )
}

export default function GenerationTab({ prep, questions, progress, refreshProgress, expectRun, generations, onTitleReady, onGenerated }: PrepTabProps) {
  const jobs = Object.values(generations)
  const [ retrying, setRetrying ] = useState(false)
  const [ error, setError ] = useState("")
  const [ forceRetryId, setForceRetryId ] = useState<string | null>(null)
  const trigger = useRunTrigger(prep.id, {
    onError: message => {
      setRetrying(false)
      setError(message)
    },
    onFinished: () => setRetrying(false),
    onServerRunStarted: expectRun,
  })

  async function reset(jobId: string, action: (jobId: string) => Promise<void>) {
    setError("")
    setRetrying(true)
    try {
      await action(jobId)
    } catch (e) {
      setRetrying(false)
      setError(e instanceof Error ? e.message : "Failed to retry")
      return
    }
    trigger.run(resumeRunRequest(prep.id))
  }

  const retry = (jobId: string) => reset(jobId, retryJob)

  function forceRetry() {
    if (forceRetryId === null) return
    const jobId = forceRetryId
    setForceRetryId(null)
    void reset(jobId, forceRetryJob)
  }

  return (
    <div className="flex flex-col gap-6">
      <ExecutionModeDialog open={trigger.modeDialogOpen} onConfirm={trigger.confirmMode} />
      <GenerationPanel
        prepId={prep.id}
        progress={progress}
        refreshProgress={refreshProgress}
        expectRun={expectRun}
        hasQuestions={questions.length > 0}
        onTitleReady={onTitleReady}
        onComplete={onGenerated}
      />
      <Dialog open={forceRetryId !== null} onOpenChange={open => !open && setForceRetryId(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Force retry this job?</DialogTitle>
            <DialogDescription>
              Every finished step is discarded and runs again, so its cost is paid twice. Use Retry to keep finished steps.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setForceRetryId(null)}>Cancel</Button>
            <Button onClick={forceRetry}>Force retry</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <section className="flex flex-col gap-1.5">
        <h2 className="text-xs font-bold tracking-wide text-muted-foreground uppercase">Generation log</h2>
        {error && <p role="alert" className="text-sm text-error">{error}</p>}
        {jobs.length === 0
          ? <p className="text-sm text-muted-foreground">No generation jobs yet.</p>
          : <GenerationLog generations={jobs} retrying={retrying} onRetry={retry} onForceRetry={setForceRetryId} />}
      </section>
    </div>
  )
}
