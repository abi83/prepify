/** A prompt's hand-bumped semver, declared next to its text. Composed prompts (base + language, rubric) version and hash the base text; the hash does not cover per-run additions. */
export interface Prompt {
  version: string
  text: string
}
