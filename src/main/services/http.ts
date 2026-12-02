// SPDX-License-Identifier: MIT
// Copyright (c) 2024 PlebOne

/**
 * A minimal, injectable HTTP client shared by the main-process services.
 *
 * The Dart originals call `package:http` directly, which makes them untestable
 * without a live network. Here the transport is an interface so every test can
 * stub it, and the default implementation is a thin wrapper over Node's global
 * `fetch` (available since Node 18) that normalises the response into a plain
 * shape: lowercased header names, the body as text, and the final URL after
 * redirects (which the deb probe needs).
 *
 * Timeouts are owned by the callers, which pass an `AbortSignal` created from
 * an `AbortController` — never by this module.
 */

import { createProxyDispatcher, withDispatcher } from './proxy-dispatcher'
import { extractFetchCause } from './fetch-errors'
import type { Dispatcher } from 'undici'

export interface HttpRequestInit {
  readonly method?: 'GET' | 'HEAD'
  readonly headers?: Readonly<Record<string, string>>
  readonly signal?: AbortSignal
}

export interface HttpResponse {
  readonly status: number
  /** Header names are lowercased so lookups are case-insensitive. */
  readonly headers: Readonly<Record<string, string>>
  readonly body: string
  /** Final URL after redirects; equals the request URL when none occurred. */
  readonly url: string
}

export interface HttpClient {
  request(url: string, init?: HttpRequestInit): Promise<HttpResponse>
}

/**
 * Wraps the global `fetch` into the {@link HttpClient} contract.
 *
 * A `HEAD` response has no body, so it is not read (and never awaited); this
 * also avoids Node throwing on an empty body stream.
 *
 * When a proxy env var is set, one {@link EnvHttpProxyAgent} is built per
 * client instance and passed per request; otherwise no dispatcher is passed
 * and behaviour is unchanged. Nothing about the proxy URL is ever logged.
 *
 * A thrown fetch error is rethrown with the real underlying reason folded into
 * the message (undici hides it behind `TypeError('fetch failed')`), so the
 * caller's user-facing error is diagnosable; the original error is kept as
 * `cause`.
 */
export function createNodeHttpClient(): HttpClient {
  // Intentionally process-lifetime by design: this agent is never closed (HttpClient has no close method).
  const dispatcher: Dispatcher | null = createProxyDispatcher()
  return {
    async request(url, init = {}) {
      const method = init.method ?? 'GET'
      let response: Response
      try {
        response = await fetch(
          url,
          withDispatcher(
            {
              method,
              headers: init.headers,
              redirect: 'follow',
              signal: init.signal
            },
            dispatcher
          )
        )
      } catch (error) {
        throw fetchFailure(url, error)
      }

      const headers: Record<string, string> = {}
      response.headers.forEach((value, key) => {
        headers[key.toLowerCase()] = value
      })

      return {
        status: response.status,
        headers,
        body: method === 'HEAD' ? '' : await response.text(),
        url: response.url.length > 0 ? response.url : url
      }
    }
  }
}

/**
 * Builds the error a failed fetch is rethrown as. An abort/timeout is passed
 * through untouched (the caller owns the timeout and maps it to its own
 * message, e.g. `Timed out …`), everything else gets `Failed to fetch <url>:
 * <cause>` with the extracted code/message — or a sentinel when undici attached
 * no cause at all.
 */
function fetchFailure(url: string, error: unknown): Error {
  if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) {
    return error
  }
  const { code, message } = extractFetchCause(error)
  const cause = message === 'fetch failed' ? 'fetch failed (no underlying cause)' : message
  const detail = code != null ? `${code}: ${cause}` : cause
  return new Error(`Failed to fetch ${url}: ${detail}`, { cause: error })
}
