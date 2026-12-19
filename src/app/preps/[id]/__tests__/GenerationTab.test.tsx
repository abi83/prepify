import { render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { beforeEach, describe, expect, it, vi } from "vitest"

import GenerationTab from "@/app/preps/[id]/tabs/GenerationTab"
import type { PrepTabProps } from "@/app/preps/[id]/tabs/types"
import { formatDate } from "@/lib/format"
import type { JobGenerationDetail } from "@/repositories/prepStateRepository"

const { mockRetryJob, mockForceRetryJob, mockRefresh, mockRequestServerRun } = vi.hoisted(() => ({
  mockRetryJob: vi.fn(),
  mockForceRetryJob: vi.fn(),
  mockRefresh: vi.fn(),
  mockRequestServerRun: vi.fn(),
}))
vi.mock("@/actions/jobs", () => ({ retryJob: mockRetryJob, forceRetryJob: mockForceRetryJob }))
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: mockRefresh }) }))
vi.mock("next-auth/react", () => ({ useSession: () => ({ data: { user: { id: "u1" } } }) }))
vi.mock("@/lib/apiKey", () => ({ getApiKey: () => ({ key: "k", model: "m", tier: "flex" }) }))
vi.mock("@/lib/executionMode", async importActual => ({
  ...await importActual<typeof import("@/lib/executionMode")>(),
  getExecutionMode: () => "server",
  isExecutionModeSet: () => true,
}))
vi.mock("@/lib/jobs/client/serverRunClient", () => ({ requestServerRun: mockRequestServerRun, awaitRunStart: vi.fn() }))
vi.mock("@/lib/sampler/clientSampler", () => ({ clientSampler: {} }))
vi.mock("@/lib/jobs/client/clientExecution", () => ({ runGeneration: vi.fn() }))
vi.mock("@/app/preps/[id]/GenerationPanel", () => ({ default: () => null }))

const call = { step: "build", promptTokens: 1, cachedTokens: 0, completionTokens: 1, costUsd: 0.001, executionMs: 1, wasted: false, generatedAt: new Date(0) }
const gen = (jobId: string, status: JobGenerationDetail["status"], failureReason: string | null): JobGenerationDetail =>
  ({ jobId, type: "question", status, failureReason, updatedAt: new Date(0), subject: "single_choice · easy", model: "gpt-5-nano", tier: "flex", calls: [ call ], steps: [] })

const step = (key: string, done: number): JobGenerationDetail["steps"][number] =>
  ({ key, label: key, done, total: 1, status: done > 0 ? "done" : "failed", costUsd: 0, wastedUsd: 0 })
const withFinishedStep = (g: JobGenerationDetail): JobGenerationDetail => ({ ...g, steps: [ step("mix", 1), step("build", 1) ] })

const renderTab = (generations: Record<string, JobGenerationDetail>) =>
  render(<GenerationTab {...{ prep: { id: "p1" }, questions: [], progress: null, generations, expectRun: vi.fn() } as unknown as PrepTabProps} />)

beforeEach(() => vi.clearAllMocks())

describe("GenerationTab log", () => {
  it("lists a failed job with no calls, dated by its last update, with its reason", () => {
    const updatedAt = new Date("2026-03-04T12:00:00Z")
    renderTab({ a: { ...gen("a", "failed", "429 rate limited"), calls: [], updatedAt } })

    expect(screen.getByText("429 rate limited")).toBeInTheDocument()
    expect(screen.getByText(formatDate(updatedAt))).toBeInTheDocument()
  })
})

describe("GenerationTab retry", () => {
  it("shows the failure reason and a Retry button on failed rows only", () => {
    renderTab({ a: gen("a", "failed", "model refused"), b: gen("b", "executed", null) })

    expect(screen.getByText("model refused")).toBeInTheDocument()
    expect(screen.getAllByRole("button", { name: "Retry" })).toHaveLength(1)
  })

  it("retries the clicked job by id, then triggers a run and refreshes", async () => {
    renderTab({ a: gen("a", "failed", "boom"), b: gen("b", "failed", "bang") })

    await userEvent.click(screen.getAllByRole("button", { name: "Retry" })[1])

    await waitFor(() => expect(mockRefresh).toHaveBeenCalled())
    expect(mockRetryJob).toHaveBeenCalledExactlyOnceWith("b")
    expect(mockRequestServerRun).toHaveBeenCalledTimes(1)
  })

  it("shows the error and skips the run when the retry throws", async () => {
    mockRetryJob.mockRejectedValue(new Error("Job a is not failed"))
    renderTab({ a: gen("a", "failed", "boom") })

    await userEvent.click(screen.getByRole("button", { name: "Retry" }))

    expect(await screen.findByRole("alert")).toHaveTextContent("Job a is not failed")
    expect(mockRequestServerRun).not.toHaveBeenCalled()
  })
})

describe("GenerationTab steps and cost", () => {
  it("shows a failed job's finished and failed steps", () => {
    const steps = [
      { key: "mix", label: "Concept mix", done: 1, total: 1, status: "done" as const, costUsd: 0, wastedUsd: 0 },
      { key: "question", label: "Question", done: 0, total: 1, status: "failed" as const, costUsd: 0.002, wastedUsd: 0 },
    ]
    renderTab({ a: { ...gen("a", "failed", "boom"), steps } })

    expect(screen.getByText(/Concept mix/).closest("li")).toHaveAttribute("data-status", "done")
    expect(screen.getByText(/Question/, { selector: "li" })).toHaveAttribute("data-status", "failed")
  })

  it("shows wasted cost per job and in the total", () => {
    renderTab({ a: { ...gen("a", "executed", null), calls: [ { ...call, costUsd: 0.5, wasted: true }, { ...call, costUsd: 0.25 } ] } })

    expect(screen.getAllByText("$0.500 wasted").length).toBeGreaterThan(0)
  })
})

describe("GenerationTab force retry", () => {
  it("offers only Retry when the mix is the only checkpoint", () => {
    renderTab({ a: { ...gen("a", "failed", "boom"), steps: [ step("mix", 1), step("question", 0) ] } })

    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "Force retry" })).not.toBeInTheDocument()
  })

  it("offers Retry and Force retry when a step beyond the mix has a checkpoint", () => {
    renderTab({ a: withFinishedStep(gen("a", "failed", "boom")) })

    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Force retry" })).toBeInTheDocument()
  })

  it("asks for confirmation before discarding checkpoints, then force-retries and runs", async () => {
    renderTab({ a: withFinishedStep(gen("a", "failed", "boom")) })

    await userEvent.click(screen.getByRole("button", { name: "Force retry" }))
    expect(mockForceRetryJob).not.toHaveBeenCalled()
    expect(screen.getByText(/finished step is discarded/)).toBeInTheDocument()

    await userEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Force retry" }))

    await waitFor(() => expect(mockRequestServerRun).toHaveBeenCalledTimes(1))
    expect(mockForceRetryJob).toHaveBeenCalledExactlyOnceWith("a")
    expect(mockRetryJob).not.toHaveBeenCalled()
  })

  it("does nothing when the confirmation is cancelled", async () => {
    renderTab({ a: withFinishedStep(gen("a", "failed", "boom")) })

    await userEvent.click(screen.getByRole("button", { name: "Force retry" }))
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }))

    expect(mockForceRetryJob).not.toHaveBeenCalled()
    expect(mockRequestServerRun).not.toHaveBeenCalled()
  })
})
