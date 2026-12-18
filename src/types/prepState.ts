import type { StoredConcept } from "./pipeline"

/** What a prep already has — completed outputs only, not jobs that exist but haven't run. */
export interface PrepState {
  /** `processed`: a `page` job has produced the image's page. */
  images: { id: string; processed: boolean }[]
  concepts: (StoredConcept & { id: string })[]
  questionCount: number
  /** `question` jobs in any status — once any exist, they are the question plan. */
  questionJobCount: number
  /** Jobs that are not executed and can still be resumed. */
  unfinishedJobCount: number
  /** Existing questions per concept id; concepts without questions are absent. */
  conceptUsage: Record<string, number>
  /** Questions whose `asset_hint` asks for an asset and that have neither an asset nor an `asset` job (any status). */
  assetQuestionIds: string[]
}
