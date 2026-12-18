/** One image a `page` job could not process. `rejected` is an OCR rejection (the photo is unreadable), not a failed call. */
export interface PageFailure {
  imageId: string
  /** 1-based position in the prep. */
  page: number
  message: string
  rejected: boolean
}

const REJECTED_LINE = /^Page \d+ \[([^\]]+)\]: (.*)$/gm

/** A job's `failureReason`: one line per page. Rejected lines carry the image id so the commit can mark that image. */
export function formatPageFailures(failures: PageFailure[]): string {
  return failures.map(f => f.rejected ? `Page ${f.page} [${f.imageId}]: ${f.message}` : `Page ${f.page}: ${f.message}`).join("\n")
}

/** The rejected pages named in a `page` job's `failureReason`, with their OCR error. */
export function parseRejectedPages(failureReason: string): { imageId: string; error: string }[] {
  return [ ...failureReason.matchAll(REJECTED_LINE) ].map(([ , imageId, error ]) => ({ imageId, error }))
}
