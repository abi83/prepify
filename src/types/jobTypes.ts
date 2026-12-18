// Separate from the job definitions so the pure planner can name job types without importing agents or Prisma.
/** One per batch of unprocessed images; its output is their pages, the merged concepts and the prep's meta. */
export const PAGE_JOB_TYPE = "page"
/** One per question; its output is the finished question: concept mix, content and asset (if its hint needs one). */
export const QUESTION_JOB_TYPE = "question"

/** The pipeline's stages in execution order: later stages read earlier stages' outputs. */
export const JOB_STAGES = [ "page", "questions" ] as const
export type JobStage = typeof JOB_STAGES[number]

const STAGE_BY_JOB_TYPE: Record<string, JobStage> = {
  [PAGE_JOB_TYPE]: "page",
  [QUESTION_JOB_TYPE]: "questions",
}

export function stageOf(jobType: string): JobStage {
  const stage = STAGE_BY_JOB_TYPE[jobType]
  if (!stage) throw new Error(`Unknown job type "${jobType}"`)
  return stage
}
