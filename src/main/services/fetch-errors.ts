// SPDX-License-Identifier: MIT
// Copyright (c) 2024 PlebOne

/**
 * Extracting the real reason behind Node's `TypeError: fetch failed`.
 *
 * The global `fetch` (undici) rejects every network failure with a bare
 * `TypeError('fetch failed')`; the actionable reason (`ENOTFOUND`,
 * `ECONNREFUSED`, a TLS code, a `UND_ERR_*` code) is attached as `.cause`.
 * Surfacing that cause needs the walker below, which also serves the metadata
 * fetches as well as the asset download.
 */

/** The code and message of the first node in a `cause` chain that is not the bare `fetch failed`. */
export interface FetchCause {
  readonly code: string | null
  readonly message: string
}

const BARE_FETCH_FAILED = 'fetch failed'

/** A `cause` entry may carry a string code and/or a message; both are optional. */
interface CauseCarrier {
  readonly code?: unknown
  readonly message?: unknown
  readonly name?: unknown
  readonly cause?: unknown
}

function carrierOf(value: unknown): CauseCarrier | null {
  return typeof value === 'object' && value !== null ? (value as CauseCarrier) : null
}

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

/**
 * Walks `error.cause` (with a visited-Set cycle guard) and returns the first
 * `{ code, message }` that carries information beyond a bare `fetch failed`.
 *
 * A node is interesting when it has a string `.code` or a non-empty message
 * that is not `fetch failed`. When no node qualifies the result is
 * `{ code: null, message: 'fetch failed' }`. Non-Error values never throw:
 * a string falls back to its own text, anything else to `fetch failed`.
 */
export function extractFetchCause(error: unknown): FetchCause {
  if (!(error instanceof Error) && carrierOf(error) == null) {
    const text = stringOrNull(error)
    return { code: null, message: text ?? BARE_FETCH_FAILED }
  }

  const visited = new Set<unknown>()
  let current: unknown = error
  while (carrierOf(current) != null && !visited.has(current)) {
    visited.add(current)
    const node = carrierOf(current) as CauseCarrier
    const code = stringOrNull(node.code)
    const message = stringOrNull(node.message)
    // The abort/timeout track is reported separately (the download maps it to
    // its "Timed out …" message), so a name alone is not a cause here; the
    // code drives retryability and the message drives the user-facing text.
    if (code != null || (message != null && message !== BARE_FETCH_FAILED)) {
      return { code, message: message ?? code ?? BARE_FETCH_FAILED }
    }
    current = node.cause
  }

  return { code: null, message: BARE_FETCH_FAILED }
}
