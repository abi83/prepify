import { z, ZodSchema } from "zod"

import { DEFAULT_MAX_TOKENS, NonRetryableLlmError, type AgentDeps, type AgentImage, type LlmContentPart } from "@/core/ports"
import type { AgentMeta, Sampler } from "@/core/sampler"

import { serializeError } from "./logger"
import { computeCost } from "./pricing"
import type { Prompt } from "./prompt"
import { hashPrompt } from "./sampler/promptHash"

export type { AgentMeta }

export interface AgentResult<T> {
  output: T
  meta: AgentMeta
}

export const EMPTY_AGENT_META: AgentMeta = {
  model: "",
  tier: "",
  temperature: 0,
  maxTokens: 0,
  promptTokens: 0,
  cachedTokens: 0,
  completionTokens: 0,
  totalTokens: 0,
  costUsd: 0,
  toolCalls: 0,
  executionMs: 0,
}

export interface AgentInput {
  textContent: string
  images?: AgentImage[]
}

interface RunAgentConfig<T> {
  name: string
  /** The agent's declared prompt: its version and hash identify the prompt, whatever `systemPrompt` is built from it. */
  prompt: Prompt
  /** What is sent: `prompt.text` plus any per-run additions (language, rubric). */
  systemPrompt: string
  userContent: AgentInput
  schema: ZodSchema<T>
  model?: string
  tier?: string
  /** Completion cap; `DEFAULT_MAX_TOKENS` when unset. */
  maxTokens?: number
  signal: AbortSignal
  deps: AgentDeps
}

function buildUserContent({ textContent, images }: AgentInput): string | LlmContentPart[] {
  if (!images?.length) return textContent
  return [
    ...images.map(img => ({ type: "image" as const, mimeType: img.mimeType, base64: img.base64 })),
    { type: "text" as const, text: textContent },
  ]
}

// Strips characters that Postgres rejects in text/JSON columns:
// - C0 controls (0x00–0x1F) except tab, newline, carriage return
// - Lone UTF-16 surrogates (unpaired high or low surrogate code units)
export function sanitizeLLMText(s: string): string {
  return s
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, "")
    .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "")
}

const MAX_ATTEMPTS = 4
const MAX_LOGGED_RAW_CHARS = 2000

/** Bounds model output echoed into warn lines; the full text goes to debug only. */
export function truncateForLog(text: string): string {
  if (text.length <= MAX_LOGGED_RAW_CHARS) return text
  return `${text.slice(0, MAX_LOGGED_RAW_CHARS)}… [truncated, ${text.length} chars]`
}

// Image payloads are logged as sizes: a textbook photo (~200 KB base64) would blow Cloud Logging's 256 KB entry cap.
function describeImages(images: AgentImage[] = []) {
  return images.map(({ mimeType, base64 }) => ({ mimeType, bytes: Math.floor(base64.length * 3 / 4) }))
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function backoffMs(attempt: number): number {
  // 1s → 10s → 100s, sized for provider rate-limit windows. ±50% jitter spreads out jobs that fail together.
  const base = 1000 * Math.pow(10, attempt - 1)
  const jitter = 0.5 + Math.random()
  return Math.round(base * jitter)
}

function describeFailure(err: unknown, timeoutMs: number): string {
  if (err instanceof Error && /timed out/i.test(err.message)) return `timed out after ${timeoutMs / 1000}s`
  return err instanceof Error ? err.message : String(err)
}

async function recordSample<T>(sampler: Sampler, config: RunAgentConfig<T>, promptHash: string, output: T, meta: AgentMeta): Promise<void> {
  await sampler.record({
    executionId: crypto.randomUUID(),
    agent: config.name,
    systemPrompt: config.systemPrompt,
    promptVersion: config.prompt.version,
    promptHash,
    input: { textContent: config.userContent.textContent, images: config.userContent.images ?? [] },
    output: z.json().parse(output),
    meta,
    timestamp: new Date().toISOString(),
  })
}

export async function runAgent<T>(config: RunAgentConfig<T>): Promise<AgentResult<T>> {
  const { name, prompt, systemPrompt, userContent, schema, model = "gpt-5-nano", tier = "flex", maxTokens = DEFAULT_MAX_TOKENS, signal, deps } = config
  const { llm, logger, sampler, catalog, timeoutMs } = deps

  const promptHash = await hashPrompt(prompt.text)
  const promptIdentity = { promptVersion: prompt.version, promptHash }
  let lastError: unknown

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const t0 = performance.now()
    let rawResponse: string | undefined
    logger.debug(`agent:${name}: attempt ${attempt}/${MAX_ATTEMPTS} started`, { model, tier, attempt, timeoutMs, ...promptIdentity })
    logger.debug(`agent:${name}: request`, {
      model, tier, attempt, ...promptIdentity, systemPrompt, textContent: userContent.textContent, images: describeImages(userContent.images),
    })

    try {
      const response = await llm.complete(
        {
          model,
          tier,
          timeoutMs,
          maxTokens,
          messages: [
            { role: "system", content: systemPrompt },
            { role: "user", content: buildUserContent(userContent) },
          ],
          responseFormat: { name, schema },
        },
        signal,
      )

      const executionMs = Math.round(performance.now() - t0)
      rawResponse = response.content
      logger.debug(`agent:${name}: response`, { model, tier, attempt, ...promptIdentity, rawResponse })

      const rawText = sanitizeLLMText(response.content)
      const parsed = JSON.parse(rawText)

      // Zod validation — model is constrained to match the schema via Structured Outputs,
      // so this is a cheap type-safety assertion rather than a real fallback path.
      const validated = schema.parse(parsed)

      const { promptTokens, cachedTokens, completionTokens, temperature } = response

      const meta: AgentMeta = {
        model,
        tier,
        temperature,
        maxTokens: response.maxTokens,
        promptTokens,
        cachedTokens,
        completionTokens,
        totalTokens: promptTokens + completionTokens,
        costUsd: computeCost(catalog, { promptTokens, cachedTokens, completionTokens }, model, tier),
        toolCalls: 0,
        executionMs,
      }

      logger.debug(`agent:${name}`, { ...meta, ...promptIdentity })

      // A failed sample write must not fail the run.
      void recordSample(sampler, config, promptHash, validated, meta).catch(e =>
        logger.warn(`agent:${name}: failed to record sample`, { error: serializeError(e) }))

      return { output: validated, meta }
    } catch (err) {
      const elapsedMs = Math.round(performance.now() - t0)
      const retryable = !(err instanceof NonRetryableLlmError || (err instanceof Error && err.name === "AbortError"))
      logger.warn(`agent:${name}: attempt ${attempt}/${MAX_ATTEMPTS} failed${retryable ? "" : " (not retryable)"}`, {
        model, tier, attempt, timeoutMs, elapsedMs, ...promptIdentity, error: serializeError(err),
        rawResponse: rawResponse === undefined ? undefined : truncateForLog(rawResponse),
      })
      lastError = err
      if (!retryable) throw err
      if (attempt < MAX_ATTEMPTS) {
        await delay(backoffMs(attempt))
      }
    }
  }

  throw new Error(`${name}: ${describeFailure(lastError, timeoutMs)} (attempt ${MAX_ATTEMPTS}/${MAX_ATTEMPTS})`)
}
