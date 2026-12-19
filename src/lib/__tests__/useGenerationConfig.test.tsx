import { act, renderHook } from "@testing-library/react"
import { renderToString } from "react-dom/server"
import { beforeEach, describe, expect, it, vi } from "vitest"

import { DEFAULT_GEN_CONFIG } from "@/core/lib/generationConfig"
import { setGenerationConfig } from "@/lib/generationConfigStorage"
import { useGenerationConfig } from "@/lib/useGenerationConfig"

beforeEach(() => localStorage.clear())

describe("useGenerationConfig", () => {
  it("seeds from storage", () => {
    setGenerationConfig({ ...DEFAULT_GEN_CONFIG, questionCount: 7 })
    const { result } = renderHook(() => useGenerationConfig())
    expect(result.current[0].questionCount).toBe(7)
  })

  it("keeps edits over the stored value", () => {
    const { result } = renderHook(() => useGenerationConfig())
    act(() => result.current[1]({ ...DEFAULT_GEN_CONFIG, questionCount: 9 }))
    expect(result.current[0].questionCount).toBe(9)
  })

  it("renders defaults on the server without touching localStorage", () => {
    const read = vi.spyOn(Storage.prototype, "getItem")
    function Probe() {
      return <span>{useGenerationConfig()[0].questionCount}</span>
    }
    expect(renderToString(<Probe />)).toContain(String(DEFAULT_GEN_CONFIG.questionCount))
    expect(read).not.toHaveBeenCalled()
  })
})
