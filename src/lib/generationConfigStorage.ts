import { parseGenerationConfig, type GenerationConfig } from "@/core/lib/generationConfig"

const STORAGE_KEY = "prepify_gen_config"

export function getGenerationConfigRaw(): string | null {
  return localStorage.getItem(STORAGE_KEY)
}

export function getGenerationConfig(): GenerationConfig {
  return parseGenerationConfig(getGenerationConfigRaw())
}

export function setGenerationConfig(config: GenerationConfig): void {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(config))
}
