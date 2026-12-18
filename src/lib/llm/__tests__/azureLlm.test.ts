import OpenAI, { AzureOpenAI } from "openai"
import { afterEach, describe, expect, it, vi } from "vitest"
import { z } from "zod"

import type { LlmRequest } from "@/core/ports"
import { AzureLlm, azureConnectionSchema } from "@/lib/llm/azureLlm"

const connection = { endpoint: "https://westeurope.api.cognitive.microsoft.com/", deployment: "my-deployment", apiVersion: "2024-12-01-preview" }

const request: LlmRequest = {
  model: "azure/gpt-5.4",
  tier: "default",
  timeoutMs: 1000,
  maxTokens: 1000,
  messages: [ { role: "user", content: "hi" } ],
  responseFormat: { name: "x", schema: z.object({ a: z.string() }) },
}

const signal = new AbortController().signal

function spyCreate() {
  return vi.spyOn(OpenAI.Chat.Completions.prototype, "create").mockResolvedValue({
    choices: [ { finish_reason: "stop", message: { content: "{}" } } ],
    usage: { prompt_tokens: 1, completion_tokens: 1 },
  } as never)
}

describe("AzureLlm", () => {
  afterEach(() => vi.restoreAllMocks())

  it("sends the unprefixed model and max_completion_tokens, and no service_tier", async () => {
    const spy = spyCreate()
    await new AzureLlm({ apiKey: "k", connection }).complete({ ...request, tier: "flex" }, signal)
    const params = spy.mock.calls[0][0] as unknown as Record<string, unknown>
    expect(params).toMatchObject({ model: "gpt-5.4", max_completion_tokens: 1000 })
    expect(params).not.toHaveProperty("service_tier")
    expect(params).not.toHaveProperty("max_tokens")
  })

  it("builds an AzureOpenAI client from the connection with SDK retries off", () => {
    const llm = new AzureLlm({ apiKey: "k", connection }) as unknown as { client: AzureOpenAI }
    expect(llm.client).toBeInstanceOf(AzureOpenAI)
    expect(llm.client.maxRetries).toBe(0)
    expect(llm.client.deploymentName).toBe("my-deployment")
    expect(llm.client.baseURL).toContain("westeurope.api.cognitive.microsoft.com")
  })
})

describe("azureConnectionSchema", () => {
  it("requires all three fields and rejects unknown keys", () => {
    expect(azureConnectionSchema.parse(connection)).toEqual(connection)
    expect(() => azureConnectionSchema.parse({ endpoint: connection.endpoint, deployment: "d" })).toThrow()
    expect(() => azureConnectionSchema.parse({ ...connection, extra: 1 })).toThrow()
    expect(() => azureConnectionSchema.parse({ ...connection, endpoint: "nope" })).toThrow()
  })
})
