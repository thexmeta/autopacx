// SPDX-License-Identifier: MIT
// Copyright (c) 2024 PlebOne

import { describe, expect, it } from 'vitest'
import { extractFetchCause } from './fetch-errors'

/**
 * The global `fetch` hides the real failure inside `error.cause`; these tests
 * pin the walker that pulls it back out so a user sees `ENOTFOUND` instead of
 * `fetch failed`.
 */
describe('extractFetchCause', () => {
  it('reports the underlying code when fetch wraps an ENOTFOUND error', () => {
    const cause = Object.assign(new Error('getaddrinfo ENOTFOUND host'), { code: 'ENOTFOUND' })
    const error = new TypeError('fetch failed', { cause })

    expect(extractFetchCause(error)).toEqual({
      code: 'ENOTFOUND',
      message: 'getaddrinfo ENOTFOUND host'
    })
  })

  it('falls back to a bare fetch-failed message when there is no cause', () => {
    expect(extractFetchCause(new TypeError('fetch failed'))).toEqual({
      code: null,
      message: 'fetch failed'
    })
  })

  it('terminates on a cyclic cause chain instead of looping forever', () => {
    const first: { message: string; cause?: unknown } = { message: 'fetch failed' }
    const second: { message: string; cause?: unknown } = { message: 'fetch failed', cause: first }
    first.cause = second

    expect(extractFetchCause(first)).toEqual({ code: null, message: 'fetch failed' })
  })

  it('never throws on a non-Error value', () => {
    expect(() => extractFetchCause('boom')).not.toThrow()
    expect(extractFetchCause('boom')).toEqual({ code: null, message: 'boom' })
    expect(extractFetchCause(null)).toEqual({ code: null, message: 'fetch failed' })
  })
})
