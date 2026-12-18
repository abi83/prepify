// Separate from the job definitions so the pure planner can name job types without importing agents or Prisma.
/** One per batch of unprocessed images; its output is their pages, the merged concepts and the prep's meta. */
export const PAGE_JOB_TYPE = "page"
export const QUESTION_JOB_TYPE = "question"
/** One per question; its output is the generated asset blob. */
export const ASSET_JOB_TYPE = "asset"

/** The pipeline's stages in execution order: later stages read earlier stages' outputs. */
export const JOB_STAGES = [ "page", "questions", "assets" ] as const
export type JobStage = typeof JOB_STAGES[number]

const STAGE_BY_JOB_TYPE: Record<string, JobStage> = {
  [PAGE_JOB_TYPE]: "page",
  [QUESTION_JOB_TYPE]: "questions",
  [ASSET_JOB_TYPE]: "assets",
}

export function stageOf(jobType: string): JobStage {
  const stage = STAGE_BY_JOB_TYPE[jobType]
  if (!stage) throw new Error(`Unknown job type "${jobType}"`)
  return stage
}
