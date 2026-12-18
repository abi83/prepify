import { z } from "zod"

import type { Prompt } from "@/lib/prompt"
import type { Evaluator } from "@evals/evaluator"

const conceptSchema = z.object({
  name: z.string(),
  importance: z.number(),
  description: z.string(),
  misconceptions: z.array(z.string()),
})
// Mirrors the extractor, which drops concepts below this importance (runConceptExtractor).
const MIN_IMPORTANCE = 0.5
const outputSchema = z.object({ concepts: z.array(conceptSchema), emptyReason: z.string().nullable() })

const PREAMBLE = "You are a strict judge of a concept extraction model for exam preparation. The model was given one textbook page (source text, plus descriptions of its visual elements) and asked to list every concept worth testing a student on: facts, definitions, processes, mechanisms, relationships, principles. For each concept it gave a name, a one-to-two sentence description and up to three misconceptions. It may return an empty list with a reason (\"not_educational\", \"unreadable\", \"no_assessable_content\"). Not assessable: page numbers, headers, footnotes, instructions, exam logistics, scoring rubrics, unrelated asides."

const FOOTER = "Use intermediate values between the anchors. Score from the issues you listed, not from an overall impression. In \"reasoning\", list the specific issues you found (quote the source or the concept), or state that none were found."

const COVERAGE_PROMPT = `${PREAMBLE}

Your task: judge COVERAGE only, whether the important testable content of the page is captured. Ignore description quality, redundancy and misconceptions.

Method:
1. Read the source and list its testable concepts yourself.
2. Match each one to a concept in the model's output (a broader concept may cover several narrow ones).
3. List every important concept that is missing. Minor details do not count as missing.
4. An exercise or task on the page is missing only if it tests a concept that no listed concept covers; the task itself is not a concept.

Score from 0.0 to 1.0:
- 1.0: every important concept is covered.
- 0.8: all core concepts covered; one or two secondary ones missing.
- 0.6: one core concept missing, or several secondary ones.
- 0.4: several core concepts missing; the output covers about half of the page.
- 0.2: only a small part of the page is covered.
- 0.0: nothing relevant is covered, or an empty list for a page with clear testable content.
- A page with no testable content: 1.0 if the list is empty with a fitting reason, 0.5 if the list is empty with a wrong reason, 1.0 if concepts were extracted anyway (Precision covers that).

${FOOTER}`

const PRECISION_PROMPT = `${PREAMBLE}

Your task: judge PRECISION only, whether every extracted concept is correct, grounded and well formed. Ignore what is missing and ignore misconceptions.

A concept is a defect if it is:
- not on the page (hallucinated), or contradicts the page;
- not assessable (meta-information, instructions, asides);
- redundant: a sub-point of, or a rename of, another listed concept;
- described wrongly, or by restating the source verbatim instead of saying what the concept is and why it matters.

Method:
1. Check each concept and its description against the source.
2. List each defective concept with the defect type and a quote.
3. Weigh hallucination and wrong descriptions heavier than redundancy.

Score from 0.0 to 1.0:
- 1.0: every concept is grounded, assessable, distinct and correctly described.
Judge by the share of defective concepts, not their count: a long list with the same share scores the same as a short one.
- 0.9: under 10% of the concepts have a minor defect.
- 0.8: about 10–20% have a minor defect.
- 0.6: about 20–40% have a minor defect, or one hallucinated or wrong concept.
- 0.4: 40% or more are defective, or several are hallucinated or wrong.
- 0.2: most concepts are defective.
- 0.0: every concept is hallucinated or wrong, or concepts were extracted from a page with no testable content.
- For an empty list: 1.0 if the page has no testable content, otherwise score 1.0 here and leave the omission to Coverage.

${FOOTER}`

const MISCONCEPTIONS_PROMPT = `${PREAMBLE}

Your task: judge the MISCONCEPTIONS only. Use your own knowledge of the subject, not only the page: a misconception is usually not in the source text. Ignore everything else.

A good misconception is:
- FACTUALLY INCORRECT within the page's own frame (for example the idealised model a textbook teaches: frictionless motion, ideal gas). A statement that is correct in that frame is a serious defect; one that is false there but true in a real-world setting the page does not discuss is not.
- a plausible error a student could genuinely hold: confusion between related concepts, an overgeneralization, a subtle reasoning error;
- about its own concept, not another one;
- not a trivial negation ("X does not exist", "X never happens").

Method:
1. For each misconception, decide whether it is false, plausible and on topic.
2. List each defective one with the reason (true statement, implausible, trivial negation, off topic).
3. A true statement counts as a defect twice as heavy as an implausible one.

Score from 0.0 to 1.0:
- 1.0: every misconception is false, plausible and on topic.
- 0.8: one minor defect (slightly implausible or loosely related).
- 0.6: several minor defects, or one misconception that is actually true.
- 0.4: about a third of the misconceptions are true, trivial or off topic.
- 0.2: most are defective.
- 0.0: all are true statements, trivial negations or unrelated.
- No misconceptions listed at all: 1.0, with "none listed" in the reasoning.

${FOOTER}`

function evaluator(metric: string, text: string, buildSlice: (c: z.infer<typeof conceptSchema>) => unknown): Evaluator {
  const prompt: Prompt = { version: "1.0.0", text }
  return {
    agent: "ConceptExtractor",
    metric,
    // Not yet validated against hand-reviewed verdicts; azure/gpt-5.4 is not an extractor candidate, so no self-preference.
    llm: { model: "azure/gpt-5.4", tier: "default" },
    prompt,
    buildJudgeInput: ({ input, output }) => {
      const { concepts, emptyReason } = outputSchema.parse(output)
      return {
        textContent: `Model input:\n${input.textContent}\n\nModel output (JSON):\n${JSON.stringify({ concepts: concepts.filter(c => c.importance >= MIN_IMPORTANCE).map(buildSlice), emptyReason }, null, 2)}`,
      }
    },
  }
}

export const conceptCoverageEvaluator = evaluator("coverage", COVERAGE_PROMPT, ({ name, description }) => ({ name, description }))
export const conceptPrecisionEvaluator = evaluator("precision", PRECISION_PROMPT, ({ name, description }) => ({ name, description }))
export const conceptMisconceptionsEvaluator = evaluator("misconceptions", MISCONCEPTIONS_PROMPT, ({ name, misconceptions }) => ({ name, misconceptions }))
