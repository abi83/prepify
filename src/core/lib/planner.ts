/**
 * Pure planner: which jobs a prep needs next. No Next/Prisma imports — safe to unit-test in
 * isolation, like `taskBuilder.ts`.
 */
import type { QuestionSpec } from "@/core/job"
import { ASSET_JOB_TYPE, PAGE_JOB_TYPE, QUESTION_JOB_TYPE } from "@/types/jobTypes"
import type { Concept } from "@/types/pipeline"
import type { PrepState } from "@/types/prepState"

import type { GenerationConfig } from "./generationConfig"
import { buildFlashcardTasks, buildQuestionTasks } from "./taskBuilder"

/**
 * `questionCount` and `flashcardCount` are the totals a first plan should reach. `additionalQuestions` is a
 * one-off request to add that many quiz questions (no flashcards) to a prep that already has question jobs.
 */
export type PlanTarget = GenerationConfig & { additionalQuestions?: number }

/** Tallies concept ids, one per question that uses the concept. */
export function countConceptUsage(conceptIds: string[]): Record<string, number> {
  const usage: Record<string, number> = {}
  for (const id of conceptIds) usage[id] = (usage[id] ?? 0) + 1
  return usage
}

export interface JobSpec {
  type: string
  inputIds: string[]
  question: QuestionSpec | null
}

/**
 * The jobs for the next unmet stage: one `page` job over the images not yet processed → question tasks → one asset job
 * per question that needs one. Empty when the prep has no images, or its question and asset
 * jobs are already planned — unfinished ones are resumed, not topped up to `target`.
 * A `target.additionalQuestions` request instead plans that many new question jobs, unless jobs are unfinished.
 */
export function nextJobs(state: PrepState, target: PlanTarget): JobSpec[] {
  const pending = state.images.filter(image => !image.processed)
  if (pending.length > 0) return [ { type: PAGE_JOB_TYPE, inputIds: pending.map(image => image.id), question: null } ]
  if (state.images.length === 0) return []
  return nextStageJobs(state, target)
}

function nextStageJobs(state: PrepState, target: PlanTarget): JobSpec[] {
  if (state.concepts.length === 0) return []

  const requested = target.additionalQuestions
  if (state.questionJobCount > 0 && (requested === undefined || state.unfinishedJobCount > 0)) {
    return state.assetQuestionIds.map(questionId => ({ type: ASSET_JOB_TYPE, inputIds: [ questionId ], question: null }))
  }

  return planQuestionJobs(state, target, {
    quiz: requested ?? target.questionCount,
    flashcard: requested === undefined ? target.flashcardCount : 0,
  })
}

/** How many question jobs of each class to plan. */
export interface QuestionClassCounts {
  quiz: number
  flashcard: number
}

/** Fresh question tasks (concepts, type within the class, difficulty all drawn anew), weighted away from concepts `state` already covers. */
export function planQuestionJobs(state: PrepState, config: Pick<GenerationConfig, "enabledTypes" | "difficultyMix">, counts: QuestionClassCounts): JobSpec[] {
  const idByConcept = new Map<Concept, string>(state.concepts.map(concept => [ concept, concept.id ]))
  const usageByName = new Map(state.concepts.map(concept => [ concept.name, state.conceptUsage[concept.id] ?? 0 ]))
  const quizTasks = buildQuestionTasks(state.concepts, { ...config, questionCount: counts.quiz }, usageByName)
  const flashcardTasks = buildFlashcardTasks(state.concepts, { ...config, flashcardCount: counts.flashcard }, usageByName)
  return [ ...quizTasks, ...flashcardTasks ].map(task => ({
    type: QUESTION_JOB_TYPE,
    inputIds: task.concepts.map(concept => idByConcept.get(concept)!),
    question: { questionType: task.type, difficulty: task.difficulty },
  }))
}
