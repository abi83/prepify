import type { Llm } from "@/core/ports"
import { AzureLlm } from "@/lib/llm/azureLlm"
import { OpenAiLlm } from "@/lib/llm/openAiLlm"
import { rateFor, requireModel } from "@/lib/modelCatalog"
import type { ModelCatalog } from "@/types/modelCatalog"

import { getEvaluator } from "./evaluators"
import type { Experiment } from "./experiment"

/** Throws unless the judge's tier is listed and `judge.azure` is set exactly when the model is an Azure one. */
function assertJudgeConfig({ cell, judge }: Experiment, catalog: ModelCatalog): void {
  const { llm } = getEvaluator(cell.agent, judge.metric)
  const { provider } = requireModel(catalog, llm.model)
  rateFor(catalog, llm.model, llm.tier)
  if (provider !== "azure" && judge.azure) throw new Error(`judge.azure is set but judge model "${llm.model}" belongs to "${provider}"`)
  if (provider !== "azure") return
  if (!judge.azure) throw new Error(`Judge model "${llm.model}" is served by Azure: set judge.azure (endpoint, deployment, apiVersion)`)
  if (judge.baseUrl) throw new Error("judge.baseUrl cannot be combined with an Azure judge model")
}

/** The env var holding the judge's API key. */
export function judgeKeyEnv(experiment: Experiment, catalog: ModelCatalog): string {
  assertJudgeConfig(experiment, catalog)
  return experiment.judge.azure ? "AZURE_OPENAI_API_KEY" : "OPENAI_API_KEY"
}

/** The client for the evaluator's judge model: Azure when the model is an Azure one, otherwise OpenAI-compatible. */
export function createJudgeLlm(experiment: Experiment, apiKey: string, catalog: ModelCatalog): Llm {
  assertJudgeConfig(experiment, catalog)
  const { azure, baseUrl } = experiment.judge
  return azure ? new AzureLlm({ apiKey, connection: azure }) : new OpenAiLlm({ apiKey, baseUrl })
}
