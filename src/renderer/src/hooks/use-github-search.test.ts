// SPDX-License-Identifier: MIT
// Copyright (c) 2024 PlebOne

import { describe, expect, it } from 'vitest'
import { parseGithubRateLimit } from './use-github-search'

/**
 * The message `GitHubRateLimitError` builds in the main process for an
 * anonymous (unauthenticated) 403/429, copied verbatim from
 * `src/main/services/github-service.ts`. Electron's structured clone drops the
 * error's custom fields, so this text is the only signal the renderer gets;
 * contract A2->A3b locks the bare 'anonymous' token inside it.
 */
const RESET_EPOCH_SECONDS = 1700000000

const ANON_MESSAGE =
  'GitHub core rate limit exceeded for /repos/o/r/releases ' +
  `(status 403, reset ${RESET_EPOCH_SECONDS}, anonymous) — configure a token in ` +
  'Settings, or re-save it if the OS keyring changed'

/** The same format for a request that spent an authenticated budget. */
const AUTH_MESSAGE =
  `GitHub core rate limit exceeded for /repos/o/r/releases ` +
  `(status 403, reset ${RESET_EPOCH_SECONDS}, authenticated)`

describe('parseGithubRateLimit', () => {
  it('reports the anonymous auth state from the exact token A2 emits', () => {
    const info = parseGithubRateLimit(new Error(ANON_MESSAGE))

    expect(info).not.toBeNull()
    expect(info?.authState).toBe('anon')
    expect(info?.resetAt?.getTime()).toBe(RESET_EPOCH_SECONDS * 1000)
  })

  it('detects a bare anonymous token on its own', () => {
    expect(parseGithubRateLimit(new Error('GitHub rate limit exceeded — anonymous'))?.authState).toBe(
      'anon'
    )
  })

  it('reports the authenticated auth state when the message says authenticated', () => {
    expect(parseGithubRateLimit(new Error(AUTH_MESSAGE))?.authState).toBe('auth')
  })

  it('leaves authState null when the message names neither state', () => {
    expect(parseGithubRateLimit(new Error('GitHub core rate limit exceeded (status 403)')))?.toEqual(
      expect.objectContaining({ authState: null })
    )
  })

  it('ignores errors that are not rate limits', () => {
    expect(parseGithubRateLimit(new Error('Failed to search repositories: 500'))).toBeNull()
  })
})
