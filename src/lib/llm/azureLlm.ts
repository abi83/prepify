import { AzureOpenAI } from "openai"
import { z } from "zod"

import { ChatCompletionsLlm, DEFAULT_TEMPERATURE } from "./openAiLlm"

/** Where the user's Azure OpenAI deployment lives; comes from user config, never hard-coded. */
export const azureConnectionSchema = z.strictObject({
  endpoint: z.url(),
  deployment: z.string().min(1),
  apiVersion: z.string().min(1),
})

export type AzureConnection = z.infer<typeof azureConnectionSchema>

export const AZURE_MODEL_PREFIX = "azure/"

/** `Llm` over an Azure OpenAI deployment. Azure has a single tier, so `service_tier` is never sent. */
export class AzureLlm extends ChatCompletionsLlm {
  constructor({ apiKey, connection, temperature = DEFAULT_TEMPERATURE, maxTokens }: { apiKey: string; connection: AzureConnection; temperature?: number; maxTokens?: number }) {
    super({
      // maxRetries: 0 — `runAgent` owns retries.
      client: new AzureOpenAI({ apiKey, ...connection, dangerouslyAllowBrowser: true, maxRetries: 0 }),
      temperature,
      maxTokens,
      capParam: "max_completion_tokens",
      sendTier: false,
      wireModel: id => id.startsWith(AZURE_MODEL_PREFIX) ? id.slice(AZURE_MODEL_PREFIX.length) : id,
    })
  }
}
