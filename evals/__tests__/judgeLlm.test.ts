import { describe, expect, it, vi } from "vitest"

import { AzureLlm } from "@/lib/llm/azureLlm"
import { OpenAiLlm } from "@/lib/llm/openAiLlm"
import { testCatalog } from "@/test/modelCatalog"
import type { Experiment } from "@evals/experiment"
import { createJudgeLlm, judgeKeyEnv } from "@evals/judgeLlm"

const judgeModel = vi.hoisted(() => ({ llm: { model: "gpt-6.1-sol", tier: "flex" } }))

vi.mock("@evals/evaluators", () => ({ getEvaluator: () => ({ llm: judgeModel.llm }) }))

const azure = { endpoint: "https://westeurope.api.cognitive.microsoft.com/", deployment: "d", apiVersion: "2024-12-01-preview" }

const experiment = (judge: Partial<Experiment["judge"]> = {}): Experiment => ({
  cell: { agent: "ocr", promptHash: "a".repeat(64), model: "m" },
  samples: { dir: "s" },
  judge: { metric: "text", timeoutMs: 1, concurrency: 1, ...judge },
  results: { dir: "r" },
})

describe("createJudgeLlm", () => {
  it("builds an OpenAI client for an OpenAI judge model", () => {
    judgeModel.llm = { model: "gpt-6.1-sol", tier: "flex" }
    expect(createJudgeLlm(experiment(), "k", testCatalog)).toBeInstanceOf(OpenAiLlm)
    expect(judgeKeyEnv(experiment(), testCatalog)).toBe("OPENAI_API_KEY")
  })

  it("builds an Azure client for an Azure judge model", () => {
    judgeModel.llm = { model: "azure/gpt-5.4", tier: "default" }
    expect(createJudgeLlm(experiment({ azure }), "k", testCatalog)).toBeInstanceOf(AzureLlm)
    expect(judgeKeyEnv(experiment({ azure }), testCatalog)).toBe("AZURE_OPENAI_API_KEY")
  })

  it("rejects the flex tier for an Azure model", () => {
    judgeModel.llm = { model: "azure/gpt-5.4", tier: "flex" }
    expect(() => createJudgeLlm(experiment({ azure }), "k", testCatalog)).toThrow(/Tier "flex" is not available/)
  })

  it("requires judge.azure exactly for Azure models", () => {
    judgeModel.llm = { model: "azure/gpt-5.4", tier: "default" }
    expect(() => createJudgeLlm(experiment(), "k", testCatalog)).toThrow(/set judge.azure/)
    judgeModel.llm = { model: "gpt-6.1-sol", tier: "flex" }
    expect(() => createJudgeLlm(experiment({ azure }), "k", testCatalog)).toThrow(/judge.azure is set/)
  })
})
