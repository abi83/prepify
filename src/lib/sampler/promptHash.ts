/** sha-256 hex of a prompt's declared text — its identity, whatever per-run additions the sent system prompt has. */
export async function hashPrompt(promptText: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(promptText))
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("")
}
