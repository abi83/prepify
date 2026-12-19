import { labeled, type StepMeta } from "@/core/cost"
import type { JobRunResult, StepResult } from "@/core/job"
import { activeAssetHint } from "@/core/lib/assetHint"
import { resolveLanguage } from "@/core/lib/language"
import { drawConceptMix } from "@/core/lib/taskBuilder"
import type { JobDeps } from "@/core/ports"
import { JobRunError, type JobDefinition, type JobRunContext } from "@/core/runJob"
import { routeAsset } from "@/lib/agents/assets/assetRouter"
import { BUILDERS } from "@/lib/agents/builders"
import type { RewriteInput } from "@/lib/agents/builders/rewrite"
import { reviewFeedback, runQuestionReviewer } from "@/lib/agents/QuestionReviewer"
import type { AssetOutput, QuestionJobOutput } from "@/types/jobOutputs"
import { QUESTION_JOB_TYPE } from "@/types/jobTypes"
import type { SupportedLanguage } from "@/types/language"
import type { QuestionTask, StoredConcept } from "@/types/pipeline"
import { difficultySchema, questionTypeSchema, type GeneratedQuestion } from "@/types/questions"

const MAX_REASON_COMMENT_CHARS = 300

/** Checkpoint keys. `exhausted` marks a failed review loop: the next run redraws the concept mix. */
const MIX_STEP = "mix"
const QUESTION_STEP = "question"
const ASSET_STEP = "asset"
const EXHAUSTED_STEP = "exhausted"

/** What the job draws a retried mix from: the prep's concepts and how many questions use each (by id). */
export interface QuestionJobInput {
  concepts: (StoredConcept & { id: string })[]
  usage: Record<string, number>
}

class ReviewExhaustedError extends Error {}

/**
 * One job per question — `inputIds` are the initial concept mix, drawn by the planner so a batch stays balanced;
 * type/difficulty come from `ctx.job.question`. Checkpointed steps: `mix` → `question` (build → review → rewrite, at most
 * `maxRetries + 1` attempts) → `asset` (only when the question's hint asks for one). Rejected or errored attempts' calls
 * travel as `wastedMetas` (on failure, inside a `JobRunError`). An exhausted review loop fails the job; its retry
 * discards every checkpoint and redraws the mix. Any other failure reuses the completed steps.
 */
export function createQuestionJobDefinition(input: QuestionJobInput, deps: JobDeps): JobDefinition<QuestionJobOutput> {
  return {
    type: QUESTION_JOB_TYPE,
    async run(ctx: JobRunContext): Promise<JobRunResult<QuestionJobOutput>> {
      const { model, tier, timeoutMs } = ctx.job.config
      const agentDeps = { ...deps, timeoutMs }
      if (!ctx.job.question) throw new Error(`Job ${ctx.job.id} has no questionType/difficulty`)
      const type = questionTypeSchema.parse(ctx.job.question.questionType)
      const difficulty = difficultySchema.parse(ctx.job.question.difficulty)

      const conceptIds = await conceptMix(input, ctx)
      const concepts = conceptIds.map(id => conceptById(input, id))
      const language = resolveLanguage(concepts)
      const task: QuestionTask = { concepts, type, difficulty }

      const wasted: StepMeta[] = []
      try {
        const question = await ctx.step(QUESTION_STEP, () => reviewLoop(task, language, ctx, agentDeps, wasted))
        const hint = activeAssetHint(question.content)
        const asset = hint && await ctx.step(ASSET_STEP, async (): Promise<{ output: AssetOutput; metas: StepMeta[] }> => {
          const result = await routeAsset(hint, model, tier, ctx.signal, agentDeps)
          return { output: result.output, metas: [ labeled("asset", result.meta) ] }
        })
        return { output: { conceptIds, question, asset }, metas: [], wastedMetas: wasted }
      } catch (e) {
        if (e instanceof ReviewExhaustedError) await ctx.step(EXHAUSTED_STEP, async () => ({ output: true, metas: [] }))
        throw new JobRunError(wasted, e)
      }
    },
  }
}

function conceptById(input: QuestionJobInput, id: string) {
  const concept = input.concepts.find(c => c.id === id)
  if (!concept) throw new Error(`Concept ${id} not found`)
  return concept
}

/** The job's concept mix: the planned one, or — after an exhausted review loop — a fresh one, with every checkpoint of the failed mix dropped. */
async function conceptMix(input: QuestionJobInput, ctx: JobRunContext): Promise<string[]> {
  const saved = await ctx.store.loadCheckpoints(ctx.actorId, ctx.job.id)
  const current = (saved[MIX_STEP] as { conceptIds: string[] } | undefined)?.conceptIds ?? ctx.job.inputIds
  const redraw = EXHAUSTED_STEP in saved
  if (redraw) await ctx.clearSteps()
  const { conceptIds } = await ctx.step(MIX_STEP, async () => ({
    output: { conceptIds: redraw ? redrawMix(input, current) : current },
    metas: [],
  }))
  return conceptIds
}

/** The mix a retried job draws: as many concepts as the failed one, drawn from outside it while enough other concepts exist. */
export function redrawMix(input: QuestionJobInput, failed: string[]): string[] {
  const avoid = new Set(failed.map(id => conceptById(input, id).name))
  const usage = new Map(input.concepts.map(concept => [ concept.name, input.usage[concept.id] ?? 0 ]))
  const idByName = new Map(input.concepts.map(concept => [ concept.name, concept.id ]))
  return drawConceptMix(input.concepts, failed.length, avoid, usage).map(concept => idByName.get(concept.name)!)
}

/** Builds and reviews, rewriting on rejection. Calls of rejected or errored attempts are pushed to `wasted`; the passing attempt's travel as the step's metas. */
async function reviewLoop(
  task: QuestionTask,
  language: SupportedLanguage,
  ctx: JobRunContext,
  agentDeps: JobDeps & { timeoutMs: number },
  wasted: StepMeta[],
): Promise<StepResult<GeneratedQuestion>> {
  const { model, tier, maxRetries } = ctx.job.config
  const maxAttempts = maxRetries + 1
  let rewrite: RewriteInput | undefined
  let lastRejection = ""
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const attemptMetas: StepMeta[] = []
    let built: GeneratedQuestion
    let review: Awaited<ReturnType<typeof runQuestionReviewer>>
    try {
      const build = await BUILDERS[task.type](task, model, tier, language, ctx.signal, rewrite, agentDeps)
      attemptMetas.push(labeled(rewrite ? "rewrite" : "build", build.meta))
      built = build.output
      review = await runQuestionReviewer(built, task, model, tier, language, ctx.signal, agentDeps)
      attemptMetas.push(labeled("review", review.meta))
    } catch (e) {
      wasted.push(...attemptMetas)
      throw e
    }

    if (review.output.passed) return { output: built, metas: attemptMetas }

    wasted.push(...attemptMetas)
    lastRejection = review.output.review.comment.slice(0, MAX_REASON_COMMENT_CHARS)
    rewrite = { question: built, feedback: reviewFeedback(review.output.review) }
  }
  throw new ReviewExhaustedError(`No passing review after ${maxAttempts} attempt(s): ${lastRejection}`)
}
