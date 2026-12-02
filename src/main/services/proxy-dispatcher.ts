// SPDX-License-Identifier: MIT
// Copyright (c) 2024 PlebOne

/**
 * Per-request proxy support for the two main-process fetch sites.
 *
 * Node's global `fetch` (undici) only honours `HTTP_PROXY`/`HTTPS_PROXY`/
 * `NO_PROXY` when a dispatcher is passed per request or the process was
 * launched with `--use-env-proxy`; neither is the case here. A global
 * dispatcher (`setGlobalDispatcher`) is deliberately avoided: it would funnel
 * Electron internals and every library through the proxy and risks leaking
 * localhost traffic. Instead the caller builds one {@link EnvHttpProxyAgent}
 * per client instance and passes it as `dispatcher`, only when a proxy env var
 * is actually set — otherwise nothing changes and there is zero overhead.
 *
 * `EnvHttpProxyAgent` (not a bare `ProxyAgent`) is required so `NO_PROXY` is
 * honoured: internal and localhost hosts must never be tunneled.
 *
 * The proxy URL may embed credentials, so it is never logged or returned here.
 */

import { EnvHttpProxyAgent } from 'undici'
import type { Dispatcher } from 'undici'

const PROXY_ENV_VARS = [
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'http_proxy',
  'https_proxy',
  'NO_PROXY',
  'no_proxy'
] as const

/** True when any proxy-related variable is present and non-empty in the environment. */
export function hasProxyEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return PROXY_ENV_VARS.some((name) => {
    const value = env[name]
    return typeof value === 'string' && value.trim().length > 0
  })
}

/**
 * Builds a single {@link EnvHttpProxyAgent} when the environment asks for a
 * proxy, or `null` when it does not. The agent reads the env vars itself at
 * construction time.
 *
 * Typed as undici's `Dispatcher` so it slot straight into a `fetch` init; the
 * `close()` a client calls to release it lives on that same interface.
 */
export function createProxyDispatcher(
  env: NodeJS.ProcessEnv = process.env
): Dispatcher | null {
  return hasProxyEnv(env) ? new EnvHttpProxyAgent() : null
}

/**
 * Merges `dispatcher` into a `fetch` init only when one exists, so an
 * unconfigured call is byte-for-byte the init the caller passed.
 *
 * `@types/node` declares the runtime `dispatcher` field with its own vendored
 * undici types, so a direct undici `Dispatcher` trips a nominal mismatch there
 * even though undici's runtime reads it. The cast confines that mismatch to
 * this one boundary.
 */
export function withDispatcher(init: RequestInit, dispatcher: Dispatcher | null): RequestInit {
  if (dispatcher == null) return init
  return { ...init, dispatcher } as RequestInit & { dispatcher: Dispatcher }
}
