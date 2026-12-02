// SPDX-License-Identifier: MIT
// Copyright (c) 2024 PlebOne

import { EnvHttpProxyAgent } from 'undici'
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import { createNodeHttpClient } from './http'

describe('createNodeHttpClient proxy dispatcher', () => {
  const PROXY_VARS = [
    'HTTP_PROXY',
    'HTTPS_PROXY',
    'http_proxy',
    'https_proxy',
    'NO_PROXY',
    'no_proxy'
  ] as const

  beforeEach(() => {
    for (const name of PROXY_VARS) delete process.env[name]
  })

  afterEach(() => {
    for (const name of PROXY_VARS) delete process.env[name]
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  function stubFetch(): Mock<typeof fetch> {
    const fake = vi.fn(async () => new Response('ok', { status: 200 })) as unknown as Mock<typeof fetch>
    vi.stubGlobal('fetch', fake)
    return fake
  }

  function dispatcherOf(fake: Mock<typeof fetch>): unknown {
    const init = fake.mock.calls[0]?.[1] as RequestInit & { dispatcher?: unknown }
    return init.dispatcher
  }

  it('passes an EnvHttpProxyAgent dispatcher when HTTP_PROXY is set', async () => {
    process.env.HTTP_PROXY = 'http://proxy.test:3128'
    const fake = stubFetch()
    const client = createNodeHttpClient()

    await client.request('https://api.example.test/repos')

    expect(dispatcherOf(fake)).toBeInstanceOf(EnvHttpProxyAgent)
  })

  it('passes a dispatcher for the lowercase https_proxy variant too', async () => {
    process.env.https_proxy = 'http://proxy.test:3128'
    const fake = stubFetch()
    const client = createNodeHttpClient()

    await client.request('https://api.example.test/repos')

    expect(dispatcherOf(fake)).toBeInstanceOf(EnvHttpProxyAgent)
  })

  it('omits the dispatcher when no proxy env var is set', async () => {
    const fake = stubFetch()
    const client = createNodeHttpClient()

    await client.request('https://api.example.test/repos')

    expect(dispatcherOf(fake)).toBeUndefined()
  })

  it('reuses a single agent across calls within one client instance', async () => {
    process.env.HTTPS_PROXY = 'http://proxy.test:3128'
    const fake = stubFetch()
    const client = createNodeHttpClient()

    await client.request('https://api.example.test/a')
    await client.request('https://api.example.test/b')

    expect(fake).toHaveBeenCalledTimes(2)
    const secondInit = fake.mock.calls[1]?.[1] as RequestInit & { dispatcher?: unknown }
    expect(secondInit.dispatcher).toBe(dispatcherOf(fake))
  })

  it('keeps redirect:follow and does not normalise the response shape away', async () => {
    const fake = stubFetch()
    const client = createNodeHttpClient()

    const response = await client.request('https://api.example.test/repos')

    expect(response.status).toBe(200)
    expect(response.body).toBe('ok')
    expect((fake.mock.calls[0]?.[1] as RequestInit).redirect).toBe('follow')
  })
})

describe('createNodeHttpClient failure cause surfacing', () => {
  const URL = 'https://api.github.com/repos/foo/bar/releases/latest'

  beforeEach(() => {
    for (const name of ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy', 'NO_PROXY', 'no_proxy']) {
      delete process.env[name]
    }
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  function rejectFetch(error: unknown): void {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw error
      })
    )
  }

  it('rethrows with the extracted underlying cause code in the message', async () => {
    const cause = Object.assign(new Error('getaddrinfo ENOTFOUND api.github.com'), { code: 'ENOTFOUND' })
    const original = new TypeError('fetch failed', { cause })
    rejectFetch(original)
    const client = createNodeHttpClient()

    await expect(client.request(URL)).rejects.toThrow(`Failed to fetch ${URL}: ENOTFOUND`)
  })

  it('preserves the original fetch error via { cause }', async () => {
    const cause = Object.assign(new Error('getaddrinfo ENOTFOUND api.github.com'), { code: 'ENOTFOUND' })
    const original = new TypeError('fetch failed', { cause })
    rejectFetch(original)
    const client = createNodeHttpClient()

    const error = await client.request(URL).catch((e: unknown) => e)

    expect(error).toBeInstanceOf(Error)
    expect((error as Error).cause).toBe(original)
  })

  it('falls back to a sentinel text when no underlying cause exists', async () => {
    rejectFetch(new TypeError('fetch failed'))
    const client = createNodeHttpClient()

    await expect(client.request(URL)).rejects.toThrow(
      `Failed to fetch ${URL}: fetch failed (no underlying cause)`
    )
  })

  it('passes an AbortError through untouched so the caller keeps its timeout mapping', async () => {
    const abort = new Error('The operation was aborted')
    abort.name = 'AbortError'
    rejectFetch(abort)
    const client = createNodeHttpClient()

    const error = await client.request(URL).catch((e: unknown) => e)

    expect(error).toBe(abort)
  })

  it('still returns status, headers, body and url unchanged on success', async () => {
    const fake = vi.fn(
      async () =>
        new Response('{"tag_name":"v1.2.3"}', {
          status: 200,
          headers: { 'Content-Type': 'application/json', 'X-RateLimit-Remaining': '42' }
        })
    )
    vi.stubGlobal('fetch', fake)
    const client = createNodeHttpClient()

    const response = await client.request(URL)

    expect(response.status).toBe(200)
    expect(response.body).toBe('{"tag_name":"v1.2.3"}')
    expect(response.headers['content-type']).toBe('application/json')
    expect(response.headers['x-ratelimit-remaining']).toBe('42')
    expect(response.url).toBe(URL)
  })
})
