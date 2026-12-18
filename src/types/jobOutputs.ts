import { z } from "zod"

import { PAGE_JOB_TYPE, QUESTION_JOB_TYPE } from "@/types/jobTypes"

import { SUPPORTED_LANGUAGES } from "./language"
import { storedConceptSchema } from "./pipeline"
import { ocrResultSchema, prepDisciplineSchema } from "./prep"
import { assetTypeSchema, generatedQuestionSchema } from "./questions"

const ocrJobOutputSchema = ocrResultSchema.extend({ language: z.enum(SUPPORTED_LANGUAGES) })
const prepMetaOutputSchema = z.object({
  title: z.string(),
  description: z.string(),
  grade: z.number().int().nullable(),
  discipline: prepDisciplineSchema.nullable(),
})
const pageJobOutputSchema = z.object({
  pages: z.array(z.object({ imageId: z.string(), ocr: ocrJobOutputSchema })),
  /** Only the concepts the prep didn't have before this job. */
  concepts: z.array(storedConceptSchema),
  meta: prepMetaOutputSchema,
})
const assetOutputSchema = z.object({ type: assetTypeSchema, blob: z.string() })
const questionJobOutputSchema = z.object({
  /** The concept mix the question was built on: the planner's, or the last redraw. */
  conceptIds: z.array(z.string()).min(1),
  question: generatedQuestionSchema,
  /** Null when the question's asset hint needs none. */
  asset: assetOutputSchema.nullable(),
})

export type OcrJobOutput = z.infer<typeof ocrJobOutputSchema>
export type PageJobOutput = z.infer<typeof pageJobOutputSchema>
export type PrepMetaOutput = z.infer<typeof prepMetaOutputSchema>
export type AssetOutput = z.infer<typeof assetOutputSchema>
export type QuestionJobOutput = z.infer<typeof questionJobOutputSchema>

/** Per-job-type shape of `JobOutcome.output`, enforced server-side before any domain writer runs. */
const JOB_OUTPUT_SCHEMAS: Record<string, z.ZodType> = {
  [PAGE_JOB_TYPE]: pageJobOutputSchema,
  [QUESTION_JOB_TYPE]: questionJobOutputSchema,
}

/** Returns `output` stripped to its job type's schema; throws on a mismatch or an unknown type. */
export function parseJobOutput(jobType: string, output: unknown): unknown {
  const schema = JOB_OUTPUT_SCHEMAS[jobType]
  if (!schema) throw new Error(`Job type "${jobType}" has no output schema`)
  return schema.parse(output)
}
