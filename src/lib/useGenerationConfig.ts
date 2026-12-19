import { useMemo, useState, useSyncExternalStore } from "react"

import { parseGenerationConfig, type GenerationConfig } from "@/core/lib/generationConfig"
import { getGenerationConfigRaw } from "@/lib/generationConfigStorage"

const subscribe = () => () => {}

/** Editable config seeded from storage; SSR and hydration render the defaults. */
export function useGenerationConfig() {
  // The raw string is a stable snapshot; an object parsed per call would loop.
  const raw = useSyncExternalStore(subscribe, getGenerationConfigRaw, () => null)
  const stored = useMemo(() => parseGenerationConfig(raw), [ raw ])
  const [ edited, setEdited ] = useState<GenerationConfig | null>(null)
  return [ edited ?? stored, setEdited ] as const
}
