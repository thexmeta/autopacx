// SPDX-License-Identifier: MIT
// Copyright (c) 2024 PlebOne

import { APP_NAME, APP_VERSION } from '@core/index'
import type { GithubAssetOption } from '@core/github/asset-options'
import { parseRepoSearch } from '@core/github/repo-search'
import type { RepoSearchResult } from '@core/github/repo-search'
import {
  filterAssets as filterReleaseAssets,
  findLatestMatchingRelease as findLatestReleaseMatch,
  installableAssets as collectInstallableAssets,
  selectPackageInfo
} from '@core/release-selection'
import type {
  AssetClassifier,
  LatestReleaseOptions,
  ReleaseFilterOptions,
  ReleaseMatch
} from '@core/release-selection'
import type { Release, ReleaseAsset } from '@core/models/release'
import type { TrackedApp } from '@core/models/tracked-app'
import { parseReleases } from '@core/models/release'
import { createNodeHttpClient } from './http'
import type { HttpClient, HttpResponse } from './http'
import type { DebugLogSink } from './debug-logger'

const BASE_URL = 'https://api.github.com'

/**
 * Descriptive User-Agent. GitHub rejects requests without one, and asks
 * integrators to identify themselves with a product token and a contact URL.
 * The Dart original resolves `AutoPacX/<version>` from `PackageInfo` at
 * runtime; here the version is the compile-time core constant.
 */
const DEFAULT_USER_AGENT = `${APP_NAME}/${APP_VERSION} (+https://github.com/thexmeta/autopacx)`

/** Default bound for a single GitHub request, enforced with an `AbortController`. */
const DEFAULT_TIMEOUT_MS = 15_000

/** Default number of releases requested when the setting is absent. */
const DEFAULT_RELEASES_PER_PAGE = 100

/**
 * Cache a response for this long before it is revalidated. GitHub's best
 * practices ask clients to avoid polling; the research recommends 5-15 min for
 * releases/repo metadata. A cached entry younger than the TTL is served without
 * any request; an older entry is revalidated with a conditional GET.
 */
const DEFAULT_CACHE_TTL_MS = 10 * 60 * 1000

/** Hard cap on cached URLs, so the in-memory LRU cannot grow without limit. */
const DEFAULT_MAX_CACHE_ENTRIES = 100

/** Retries allowed after the first 403/429 attempt (so at most 1 + N attempts). */
const DEFAULT_MAX_RETRIES = 5

/** Base delay for exponential backoff when no `Retry-After`/reset is present. */
const DEFAULT_BACKOFF_BASE_MS = 1000

/** Upper bound on a single backoff wait, so the loop cannot stall forever. */
const DEFAULT_BACKOFF_MAX_MS = 30_000

/**
 * Longest the service will wait for an exhausted primary limit before failing
 * fast with {@link GitHubRateLimitError}. Waiting an hour for a reset is worse
 * UX than a typed "try later"; the UI reads the reset hint from the error.
 */
const DEFAULT_RATE_LIMIT_WAIT_CAP_MS = 60_000

/**
 * Primary-limit budget per hour, keyed by auth state. Unauthenticated is 60/h
 * per IP; authenticated is 5,000/h per user (research `limits`). The starting
 * value is only a local hint until the first response carries the real
 * `x-ratelimit-remaining`.
 */
const PRIMARY_BUDGET_HOUR_UNAUTH = 60
const PRIMARY_BUDGET_HOUR_AUTH = 5000

/**
 * Search-endpoint limits are a separate, stricter bucket: 10/min
 * unauthenticated and 30/min authenticated. The derived minimum spacing keeps
 * bursts under the per-minute cap.
 */
const SEARCH_MIN_INTERVAL_MS_UNAUTH = 6000 // 10/min
const SEARCH_MIN_INTERVAL_MS_AUTH = 2000 // 30/min

/**
 * Seed size of the SEARCH bucket, matching the same 10/min anon and 30/min auth
 * limits; like the primary seed it is only a local hint until a search response
 * carries the real `x-ratelimit-remaining`.
 */
const SEARCH_BUDGET_MIN_UNAUTH = 10
const SEARCH_BUDGET_MIN_AUTH = 30

export interface GitHubServiceOptions {
  /** Transport override for tests; defaults to the Node `fetch` wrapper. */
  readonly httpClient?: HttpClient
  /** Overrides the default descriptive User-Agent. */
  readonly userAgent?: string
  /** Per-request timeout in milliseconds. */
  readonly timeoutMs?: number
  /**
   * Settings source. Mirrors `SettingsService.getGithubToken()` /
   * `getEffectiveReleasesPerPage()`: the token and the per-page count are read
   * from the persisted settings map on every request. Typed as a plain record
   * because the Dart settings file is an untyped map whose numeric fields may
   * have been hand-edited into strings.
   */
  readonly getSettings?: () => Promise<Record<string, unknown>>
  /** Debug sink; a no-op by default so tests stay quiet. */
  readonly debugLog?: DebugLogSink
  /**
   * Classifies an asset filename into an install format. Production wiring
   * passes the installer's `identifyAssetType` with the requesting app, so a
   * bare executable matching the app (e.g. `taskwire` for Taskwire) is
   * recognised as a binary; the default rejects everything, so a mis-wired
   * service offers no install options rather than guessing. The app is
   * optional: without it, extension-less names with no platform signal stay
   * unrecognised, preserving the old behaviour.
   */
  readonly identifyAssetType?: AssetClassifier
  /** TTL before a cached response is revalidated (default 10 min). */
  readonly cacheTtlMs?: number
  /** Maximum number of cached URLs; oldest-accessed is evicted first (default 100). */
  readonly maxCacheEntries?: number
  /** Retries after the first 403/429 attempt (default 5). */
  readonly maxRetries?: number
  /** Base delay for exponential backoff without `Retry-After` (default 1000 ms). */
  readonly backoffBaseMs?: number
  /** Cap on a single backoff wait (default 30 s). */
  readonly backoffMaxMs?: number
  /**
   * Cap on how long an exhausted primary limit is awaited before failing fast
   * (default 60 s; tests use a small value).
   */
  readonly rateLimitWaitCapMs?: number
  /**
   * Minimum spacing between search requests. Defaults to 2000 ms authenticated
   * and 6000 ms unauthenticated; `null` disables the gate for tests that only
   * exercise transport.
   */
  readonly searchMinIntervalMs?: number | null
}

/**
 * Release-selection filters for {@link GitHubService.getLatestRelease}. Reused
 * verbatim from the provider-agnostic module.
 */
export type GetLatestReleaseOptions = LatestReleaseOptions

/**
 * Asset filters for {@link GitHubService.filterAssets}. Reused verbatim from
 * the provider-agnostic module.
 */
export type FilterAssetsOptions = ReleaseFilterOptions

/** Sort keys accepted by `GET /search/repositories`. */
export type RepoSearchSort = 'stars' | 'forks' | 'help-wanted-issues' | 'updated'

export interface SearchRepositoriesOptions {
  readonly sort?: RepoSearchSort | null
  readonly order?: 'asc' | 'desc' | null
  /** Results per page (GitHub caps this at 100). */
  readonly perPage?: number | null
  readonly page?: number | null
}

/**
 * Guidance folded into an anonymous rate-limit error. GitHub's anonymous budget
 * is per-IP, so retrying cannot raise it; the fix is to authenticate. The text
 * is deliberately generic: github-service sees only the injected settings map,
 * so it cannot tell a missing token from an undecryptable one (that distinction
 * lives in A1's `console.error` + `hasToken`). Naming both remedies in one
 * sentence keeps the message honest for either cause.
 */
const ANON_RATE_LIMIT_GUIDANCE =
  'configure a token in Settings, or re-save it if the OS keyring changed'

/**
 * Raised when GitHub answers with 403/429 because a rate limit was hit.
 * Carries the response's rate-limit hints so the UI can tell the user when to
 * retry, and names the resource bucket plus URL path that actually failed
 * (a releases 403 is a CORE limit, not a search one).
 */
export class GitHubRateLimitError extends Error {
  readonly status: number
  /** `Retry-After` header in seconds, or `null`. */
  readonly retryAfter: number | null
  /** `x-ratelimit-reset` header (epoch seconds), or `null`. */
  readonly reset: number | null
  /** `x-ratelimit-remaining` header, or `null`. */
  readonly remaining: number | null
  /**
   * Auth state the failing request spent (`anon`/`auth`), or `null` when the
   * caller did not report it. Available to in-process callers only: Electron's
   * structured clone drops custom Error fields over IPC, which is why the state
   * is also folded into the message.
   */
  readonly authState: 'anon' | 'auth' | null

  constructor(
    status: number,
    limits: {
      readonly retryAfter: number | null
      readonly reset: number | null
      readonly remaining: number | null
      /** `x-ratelimit-resource` of the failing request (`core`, `search`, …). */
      readonly resource?: string
      /** Path of the URL that failed, e.g. `/repos/o/r/releases`. */
      readonly path?: string
      /**
       * Auth state the failing request spent: `auth` (a token was sent) or
       * `anon`. Folded into the message so the UI can tell the user whether
       * configuring a token would raise the limit.
       */
      readonly authState?: 'auth' | 'anon'
    }
  ) {
    // The reset/retry hints are folded into the message because Electron's
    // structured clone drops custom Error properties when a rejection crosses
    // IPC; the renderer parses them back out to show when to retry.
    const resource = limits.resource ?? 'core'
    const hints = [`status ${status}`]
    if (limits.reset != null) hints.push(`reset ${limits.reset}`)
    if (limits.retryAfter != null) hints.push(`retry-after ${limits.retryAfter}`)
    if (limits.authState != null) {
      hints.push(limits.authState === 'auth' ? 'authenticated' : 'anonymous')
    }
    const target = limits.path != null && limits.path.length > 0 ? ` for ${limits.path}` : ''
    // Anonymous rate limits cannot be outrun by retrying, so the message tells
    // the user how to authenticate; authenticated ones omit it.
    const guidance =
      limits.authState === 'anon' ? ` — ${ANON_RATE_LIMIT_GUIDANCE}` : ''
    super(`GitHub ${resource} rate limit exceeded${target} (${hints.join(', ')})${guidance}`)
    this.name = 'GitHubRateLimitError'
    this.status = status
    this.retryAfter = limits.retryAfter
    this.reset = limits.reset
    this.remaining = limits.remaining
    this.authState = limits.authState ?? null
  }
}

/** Parses an integer response header, or `null` when absent/unparseable. */
function integerHeader(headers: Readonly<Record<string, string>>, name: string): number | null {
  const raw = headers[name]
  if (raw == null || raw.trim().length === 0) return null
  const parsed = Number.parseInt(raw, 10)
  return Number.isNaN(parsed) ? null : parsed
}

/** A cached 200 response body plus the validators needed to revalidate it. */
interface CachedResponse {
  readonly body: string
  readonly etag: string | null
  readonly lastModified: string | null
  /** `Date.now()` when it was stored; drives the TTL check. */
  readonly storedAt: number
}

/** Auth class of a request, used to key the budgets. */
type AuthState = 'auth' | 'anon'

/**
 * The GitHub rate-limit buckets the service spends from. GitHub reports the
 * bucket a response was charged against in `x-ratelimit-resource`; `search`
 * is the strict per-minute bucket, `core` is the hourly REST bucket. Anything
 * else (graphql, integration_manifest, …) is charged to `core` so no response
 * is dropped.
 */
type RateLimitResource = 'core' | 'search'

/**
 * Local view of ONE rate-limit bucket for one auth state. Seeded from the
 * published limit and then overwritten from responses charged to that same
 * resource, so the estimate tracks GitHub rather than a hardcoded guess.
 */
interface RateLimitBudget {
  remaining: number
  reset: number | null
}

/** The seed size of a bucket before the first response reports its real state. */
function seedBudget(authState: AuthState, resource: RateLimitResource): number {
  if (resource === 'search') {
    return authState === 'auth' ? SEARCH_BUDGET_MIN_AUTH : SEARCH_BUDGET_MIN_UNAUTH
  }
  return authState === 'auth' ? PRIMARY_BUDGET_HOUR_AUTH : PRIMARY_BUDGET_HOUR_UNAUTH
}

/** Maps `x-ratelimit-resource` to a tracked bucket; absent/unknown -> `core`. */
function resourceFromHeader(headers: Readonly<Record<string, string>>): RateLimitResource {
  return headers['x-ratelimit-resource']?.trim().toLowerCase() === 'search' ? 'search' : 'core'
}

/**
 * True when GitHub rejected the request's credentials: a `401` always means the
 * bearer token is invalid/expired, and a `403` does too when its body is the
 * `{"message":"Bad credentials"}` payload. A `403` that instead reports a rate
 * limit is NOT a credential failure, so it keeps its existing backoff path.
 */
function isBadCredentialsResponse(response: HttpResponse): boolean {
  if (response.status === 401) return true
  if (response.status !== 403) return false
  try {
    const parsed: unknown = JSON.parse(response.body)
    return (
      typeof parsed === 'object' &&
      parsed !== null &&
      (parsed as Record<string, unknown>)['message'] === 'Bad credentials'
    )
  } catch {
    return false
  }
}

/** The path of a URL for error messages, so the message names what failed. */
function urlPath(url: string): string {
  try {
    return new URL(url).pathname
  } catch {
    return url
  }
}

/**
 * LRU + TTL cache over conditional-GET responses. `Map` preserves insertion
 * order, so re-setting a key on access moves it to the "most recent" end; the
 * oldest key is the first `Map` entry, which is what eviction drops.
 */
class ResponseCache {
  private readonly entries = new Map<string, CachedResponse>()
  constructor(
    private readonly maxEntries: number,
    private readonly ttlMs: number
  ) {}

  /** Returns the entry when present and within TTL, refreshing its LRU slot. */
  get(url: string): CachedResponse | null {
    const entry = this.entries.get(url)
    if (entry == null) return null
    // TTL 0 means "always revalidate": keep the entry for its validators but
    // never serve it without a conditional request.
    if (this.ttlMs <= 0 || Date.now() - entry.storedAt > this.ttlMs) {
      return null
    }
    this.entries.delete(url)
    this.entries.set(url, entry)
    return entry
  }

  /** Returns the entry for conditional revalidation, even when stale. */
  peek(url: string): CachedResponse | null {
    return this.entries.get(url) ?? null
  }

  set(url: string, entry: CachedResponse): void {
    this.entries.delete(url)
    this.entries.set(url, entry)
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next()
      if (oldest.done === true) break
      this.entries.delete(oldest.value)
    }
  }

  size(): number {
    return this.entries.size
  }
}

/** Resolves after `ms`, honouring vitest's fake timers. */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * The latest release plus the asset chosen to install, ported from the
 * untyped map returned by `GitHubService.getLatestReleaseWithPackageInfo`.
 */
export interface ReleasePackageInfo {
  readonly release: Release
  readonly packageName: string | null
  readonly downloadUrl: string | null
  readonly releaseDate: string | null
}

/** The latest release's installable assets, for the package picker. */
export interface GithubReleaseAssets {
  readonly tagName: string | null
  readonly assets: GithubAssetOption[]
  /** ISO-8601 timestamp of the release, or `null` when it is unknown. */
  readonly publishedAt: string | null
  /**
   * Every asset name that survived the requested glob/architecture filters,
   * including non-installable ones (`.sha256`, `.txt`, …). Present only when a
   * filter was supplied (the full-fidelity preview).
   */
  readonly matchedNames?: string[]
  /** Total number of assets on the release, before any filtering. */
  readonly totalAssets?: number
}

/** Rejects a blank or path-bearing repository owner/name before any request. */
function assertValidRepoPart(value: string, label: 'owner' | 'name'): void {
  if (value.trim().length === 0 || value !== value.trim() || /[/\\\s]/.test(value)) {
    throw new Error(`Invalid repository ${label}: "${value}"`)
  }
}

/**
 * GitHub Releases client, ported from `lib/services/github_service.dart`.
 *
 * `getReleases` issues a single request with `per_page` (capped at 100 by the
 * settings service) and never follows `Link` pagination — the Dart original has
 * no such logic, so none was invented here.
 */
export class GitHubService {
  private readonly http: HttpClient
  private readonly userAgent: string
  private readonly timeoutMs: number
  private readonly getSettings: () => Promise<Record<string, unknown>>
  private readonly debugLog: DebugLogSink
  private readonly identifyAssetType: AssetClassifier
  private readonly cache: ResponseCache
  private readonly maxRetries: number
  private readonly backoffBaseMs: number
  private readonly backoffMaxMs: number
  private readonly rateLimitWaitCapMs: number
  private readonly searchMinIntervalMs: number | null

  /** In-flight requests keyed by URL, so concurrent identical GETs share one. */
  private readonly inFlight = new Map<string, Promise<HttpResponse>>()

  /**
   * Tokens GitHub has rejected with 401/bad-credentials during this process.
   * A rejected token is never sent again: {@link resolveToken} treats it as
   * absent, so every later request spends the anon budget instead of a 5000/h
   * auth budget the server would refuse anyway. Keyed by value, never logged.
   */
  private readonly invalidTokens = new Set<string>()

  /**
   * Tracked budgets per auth state and per rate-limit resource. `search` and
   * `core` are independent GitHub buckets: a search response must never move
   * the core counter, or a releases request is gated on 10/min numbers.
   */
  private readonly budgets: Record<AuthState, Record<RateLimitResource, RateLimitBudget>> = {
    auth: {
      core: { remaining: seedBudget('auth', 'core'), reset: null },
      search: { remaining: seedBudget('auth', 'search'), reset: null }
    },
    anon: {
      core: { remaining: seedBudget('anon', 'core'), reset: null },
      search: { remaining: seedBudget('anon', 'search'), reset: null }
    }
  }

  /** Auth state of the most recent request, so diagnostics read the right bucket. */
  private lastUsedState: AuthState = 'anon'

  /** Bucket of the most recent request's response, for diagnostics. */
  private lastChargedResource: RateLimitResource = 'core'

  /**
   * Serialised search tail: each search waits for the previous one to start +
   * the minimum interval, so a burst cannot exceed the per-minute search cap.
   */
  private searchTail: Promise<void> = Promise.resolve()
  private lastSearchAt = 0

  /**
   * N=1 FIFO mutex over the core budget-check + transport critical section, so
   * at most one core request is in flight at a time and a queued call sees the
   * budget a previous call already reserved. Mirrors {@link searchTail}.
   */
  private coreTail: Promise<void> = Promise.resolve()

  constructor(options: GitHubServiceOptions = {}) {
    this.http = options.httpClient ?? createNodeHttpClient()
    this.userAgent = options.userAgent ?? DEFAULT_USER_AGENT
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
    this.getSettings = options.getSettings ?? (async () => ({}))
    this.debugLog = options.debugLog ?? (() => {})
    this.identifyAssetType = options.identifyAssetType ?? (() => null)
    this.cache = new ResponseCache(
      options.maxCacheEntries ?? DEFAULT_MAX_CACHE_ENTRIES,
      options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS
    )
    this.maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES
    this.backoffBaseMs = options.backoffBaseMs ?? DEFAULT_BACKOFF_BASE_MS
    this.backoffMaxMs = options.backoffMaxMs ?? DEFAULT_BACKOFF_MAX_MS
    this.rateLimitWaitCapMs = options.rateLimitWaitCapMs ?? DEFAULT_RATE_LIMIT_WAIT_CAP_MS
    this.searchMinIntervalMs = options.searchMinIntervalMs ?? null
  }

  /**
   * Maps a non-200 response returned by {@link fetchCached} to the error a
   * public getter surfaces. A 403/429 becomes the typed
   * {@link GitHubRateLimitError} (carrying the reset/auth hints) instead of a
   * generic load failure, so the UI can read when to retry and whether the
   * request was authenticated. Any other status keeps the getter's generic
   * message. Normally {@link load} already throws the typed error before a
   * rate-limit response can be returned, so this is the belt-and-suspenders
   * path for any future response that slips through.
   */
  private nonOkError(prefix: string, response: HttpResponse): Error {
    if (response.status === 403 || response.status === 429) {
      return new GitHubRateLimitError(response.status, {
        retryAfter: integerHeader(response.headers, 'retry-after'),
        reset: integerHeader(response.headers, 'x-ratelimit-reset'),
        remaining: integerHeader(response.headers, 'x-ratelimit-remaining'),
        resource: resourceFromHeader(response.headers),
        path: urlPath(response.url),
        authState: this.lastUsedState
      })
    }
    return new Error(`${prefix}: ${response.status}`)
  }

  /**
   * Fetches the repository's releases in a single request.
   *
   * `perPage` overrides the persisted setting; when omitted, the value from
   * settings is used (falling back to 100). A malformed 200 body is reported as
   * a load failure rather than surfacing a raw parse error, matching the Dart
   * original.
   */
  async getReleases(
    owner: string,
    repo: string,
    options: { readonly perPage?: number } = {}
  ): Promise<Release[]> {
    const perPage = options.perPage ?? (await this.resolveReleasesPerPage())
    const url =
      `${BASE_URL}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}` +
      `/releases?per_page=${perPage}`

    // Search cadence never applies to non-search endpoints; `null` skips it.
    const response = await this.fetchCached(url, { search: false })
    if (response.status === 200) {
      try {
        return parseReleases(response.body, (reason) => {
          void this.debugLog('GitHubService', `Skipping malformed release entry: ${reason}`)
        })
      } catch (error) {
        throw new Error(
          `Failed to load releases: ${response.status} (malformed response: ${String(error)})`,
          { cause: error }
        )
      }
    }
    throw this.nonOkError('Failed to load releases', response)
  }

  /**
   * Fetches a repository's metadata. Ported from `getRepository` (~:199-216).
   *
   * A non-200 status is reported as a load failure; a 200 whose body is not a
   * JSON object is reported as a malformed response rather than surfacing a
   * raw parse error.
   */
  async getRepository(owner: string, repo: string): Promise<Record<string, unknown>> {
    const url = `${BASE_URL}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`

    const response = await this.fetchCached(url, { search: false })
    if (response.status === 200) {
      try {
        const decoded: unknown = JSON.parse(response.body)
        if (typeof decoded !== 'object' || decoded === null || Array.isArray(decoded)) {
          throw new Error('Expected a JSON object')
        }
        return decoded as Record<string, unknown>
      } catch (error) {
        throw new Error(
          `Failed to load repository: ${response.status} (malformed response: ${String(error)})`,
          { cause: error }
        )
      }
    }
    throw this.nonOkError('Failed to load repository', response)
  }

  /**
   * Searches GitHub repositories. Ported from the Dart original's repository
   * search, extended with the sort/order/page parameters the UI exposes.
   *
   * The request goes through the same private {@link request} as every other
   * call, so it inherits the descriptive User-Agent, the `Authorization: Bearer`
   * token from settings (when configured) and the `AbortController` timeout. A
   * missing token simply means an unauthenticated, lower-rate-limit request.
   *
   * A 403/429 is mapped to a typed {@link GitHubRateLimitError} carrying the
   * response's rate-limit headers, because GitHub signals throttling that way.
   */
  async searchRepositories(
    query: string,
    options: SearchRepositoriesOptions = {}
  ): Promise<RepoSearchResult> {
    const { sort, order, perPage, page } = options

    const params = [`q=${encodeURIComponent(query)}`]
    if (sort != null) params.push(`sort=${sort}`)
    if (order != null) params.push(`order=${order}`)
    if (perPage != null) params.push(`per_page=${perPage}`)
    if (page != null) params.push(`page=${page}`)
    const url = `${BASE_URL}/search/repositories?${params.join('&')}`

    // Search has its own strict per-minute bucket, so it is gated by the
    // token-aware minimum interval before any request is issued.
    const response = await this.fetchCached(url, { search: true })

    if (response.status !== 200) {
      throw this.nonOkError('Failed to search repositories', response)
    }

    try {
      return parseRepoSearch(JSON.parse(response.body))
    } catch (error) {
      throw new Error(
        `Failed to search repositories: ${response.status} (malformed response: ${String(error)})`,
        { cause: error }
      )
    }
  }

  /**
   * Returns the newest release that survives the release filters and has at
   * least one asset surviving the asset filters, with `assets` narrowed to the
   * matching subset. Returns `null` when nothing matches.
   */
  async getLatestRelease(
    owner: string,
    repo: string,
    options: GetLatestReleaseOptions = {}
  ): Promise<Release | null> {
    return (await this.findLatestMatchingRelease(owner, repo, options))?.release ?? null
  }

  /**
   * The newest release surviving the release filters that has at least one
   * asset surviving the asset filters, together with the release's *pre-filter*
   * asset count (which the narrowed copy loses). The selection itself is
   * provider-agnostic ({@link findLatestReleaseMatch}); this method only
   * supplies the GitHub-fetched releases and the classifier.
   */
  private async findLatestMatchingRelease(
    owner: string,
    repo: string,
    options: GetLatestReleaseOptions
  ): Promise<ReleaseMatch | null> {
    const releases = await this.getReleases(owner, repo)
    return findLatestReleaseMatch(releases, options, this.identifyAssetType)
  }

  /**
   * Returns the latest matching release together with the asset chosen to
   * install. Ported from `getLatestReleaseWithPackageInfo` (~:95-141).
   *
   * The asset is the first one matching any requested architecture; when no
   * architecture filter is set, or none matches, it falls back to the first
   * asset in the (already asset-filtered) release. Returns `null` when there is
   * no matching release.
   */
  async getLatestReleaseWithPackageInfo(
    owner: string,
    repo: string,
    options: GetLatestReleaseOptions = {}
  ): Promise<ReleasePackageInfo | null> {
    const release = await this.getLatestRelease(owner, repo, options)
    if (release === null) return null

    return {
      release,
      ...selectPackageInfo(release, options.architectures, options.installedPackageName)
    }
  }

  /**
   * Fetches the latest release's installable assets for the package picker.
   *
   * Without filters this applies no asset or architecture narrowing: the
   * renderer lists every installable asset and the user (or the auto-pick)
   * chooses one. Assets whose format the installer does not recognise are
   * omitted, so every returned option is installable.
   *
   * With filters (`assetFilterPattern`/`tagPrefix`/`architectures`) the release
   * is resolved through the same glob+architecture logic the installer uses
   * ({@link getLatestRelease}), and the result additionally carries
   * `matchedNames` (every asset surviving the filters, installable or not) and
   * `totalAssets` (the release's asset count before filtering) for a
   * full-fidelity preview.
   */
  async getGithubReleaseAssets(
    owner: string,
    repo: string,
    options: {
      readonly includePrerelease?: boolean
      readonly assetFilterPattern?: string
      readonly tagPrefix?: string
      readonly architectures?: readonly string[]
      /**
       * App context for the asset classifier (same as the install gate in
       * `AppService.install`). Optional: when absent, extension-less names
       * with no platform signal stay unrecognised.
       */
      readonly app?: TrackedApp | null
    } = {}
  ): Promise<GithubReleaseAssets> {
    assertValidRepoPart(owner, 'owner')
    assertValidRepoPart(repo, 'name')

    const hasFilters =
      (options.assetFilterPattern != null && options.assetFilterPattern.length > 0) ||
      (options.tagPrefix != null && options.tagPrefix.trim().length > 0) ||
      (options.architectures != null && options.architectures.length > 0)

    if (hasFilters) {
      const match = await this.findLatestMatchingRelease(owner, repo, {
        assetFilterPattern: options.assetFilterPattern ?? null,
        tagPrefix: options.tagPrefix ?? null,
        architectures: options.architectures ?? null,
        includePrerelease: options.includePrerelease === true,
        app: options.app ?? null
      })
      if (match === null) return { tagName: null, assets: [], publishedAt: null }

      const { release, totalAssets } = match
      const assets = this.installableAssets(release, options.app ?? null)
      return {
        tagName: release.tagName,
        assets,
        publishedAt: release.publishedAt?.toISOString() ?? null,
        matchedNames: release.assets.map((asset) => asset.name),
        totalAssets
      }
    }

    const releases = await this.getReleases(owner, repo)
    const release =
      releases.find((entry) => options.includePrerelease === true || !entry.prerelease) ?? null
    if (release === null) return { tagName: null, assets: [], publishedAt: null }

    return {
      tagName: release.tagName,
      assets: this.installableAssets(release, options.app ?? null),
      publishedAt: release.publishedAt?.toISOString() ?? null
    }
  }

  /**
   * The release's assets whose format the classifier recognises, as wire
   * options. The classifier is bound to the requesting app so a bare
   * extension-less name matching the app's own executable is recognised.
   */
  private installableAssets(release: Release, app?: TrackedApp | null): GithubAssetOption[] {
    return collectInstallableAssets(release, (name) => this.identifyAssetType(name, app ?? null))
  }

  /**
   * Applies the asset glob pattern and architecture filters to a release's
   * assets. An empty/absent filter matches everything.
   *
   * The filtering itself — including the glob-arch leniency and the
   * app-matched-binary rescue — lives in the provider-agnostic
   * {@link filterReleaseAssets}; this adapter only supplies its classifier.
   */
  filterAssets(release: Release, options: FilterAssetsOptions = {}): ReleaseAsset[] {
    return filterReleaseAssets(release, options, this.identifyAssetType)
  }

  /**
   * Forgets a token that GitHub rejected earlier in this process, so the very
   * same value is sent again after the user re-saves it. Re-saving is the only
   * remedy the user has when the OS keyring changed but the token string did
   * not, so a sticky rejection would leave them permanently anonymous. Only the
   * named value is cleared, and an unknown value is a no-op, so every caller may
   * unconditionally clear whatever it just saved without tracking state.
   */
  clearInvalidToken(token: string): void {
    this.invalidTokens.delete(token)
  }

  /** Builds the request headers, adding the bearer token when configured. */
  private async buildHeaders(token: string | null): Promise<Record<string, string>> {
    const headers: Record<string, string> = {
      'User-Agent': this.userAgent,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28'
    }
    if (token !== null) {
      headers['Authorization'] = `Bearer ${token}`
    }
    return headers
  }

  /** The configured GitHub token, or `null` when unset/blank or already rejected. */
  private async resolveToken(): Promise<string | null> {
    const settings = await this.getSettings()
    const token = settings['github_token']
    if (typeof token !== 'string' || token.length === 0) return null
    return this.invalidTokens.has(token) ? null : token
  }

  /** The effective `per_page` count, mirroring `int.tryParse(...) ?? 100`. */
  private async resolveReleasesPerPage(): Promise<number> {
    const settings = await this.getSettings()
    const raw = settings['github_releases_per_page']
    if (raw == null) return DEFAULT_RELEASES_PER_PAGE
    const parsed = Number.parseInt(String(raw), 10)
    return Number.isNaN(parsed) ? DEFAULT_RELEASES_PER_PAGE : parsed
  }

  /**
   * Cached, coalesced, budget-aware GET.
   *
   * 1. A TTL-fresh cache entry is returned without any request.
   * 2. A concurrent identical request already in flight is shared (coalesced),
   *    so N callers issue one transport call.
   * 3. Otherwise the budget is checked (exhausted -> wait within the cap or
   *    throw), conditional validators are attached from the stale cache entry,
   *    the request runs through bounded 403/429 backoff, and a 304 is resolved
   *    from the cache while a 200 refreshes it.
   *
   * `search` selects the strict search cadence gate before the request; its
   * result is included in the coalescing key so a gated search cannot join an
   * un-gated in-flight request for a different endpoint.
   */
  private async fetchCached(
    url: string,
    options: { readonly search: boolean }
  ): Promise<HttpResponse> {
    const fresh = this.cache.get(url)
    if (fresh != null) return this.toOkResponse(fresh.body, url)

    const key = `${options.search ? 'search' : 'rest'} ${url}`
    const inFlight = this.inFlight.get(key)
    if (inFlight != null) return inFlight

    const task = this.load(url, options).finally(() => {
      this.inFlight.delete(key)
    })
    this.inFlight.set(key, task)
    return task
  }

  /** Performs one cached GET with revalidation, backoff and budget tracking. */
  private async load(url: string, options: { readonly search: boolean }): Promise<HttpResponse> {
    if (options.search) await this.awaitSearchSlot()

    const token = await this.resolveToken()
    let stateKey: AuthState = token === null ? 'anon' : 'auth'
    let activeToken = token
    this.lastUsedState = stateKey
    const stale = this.cache.peek(url)
    // The bucket this request spends from: search has its own strict bucket,
    // everything else is charged to core.
    const initialResource: RateLimitResource = options.search ? 'search' : 'core'

    let attempt = 0
    for (;;) {
      const response = await this.send(url, options, activeToken, stateKey, stale, initialResource)
      // One line per transport request: the auth class and response headers are
      // the only credential signal logged, never the token itself.
      this.logRequest(url, stateKey, response)
      // GitHub names the bucket a response was charged to; the 403 path and the
      // 304 accounting must use it rather than the request's own kind.
      const chargedResource = resourceFromHeader(response.headers)
      this.lastChargedResource = chargedResource

      // An invalid/expired token must not be treated as the authenticated
      // 5000/h budget. Mark it rejected for the rest of the process, then retry
      // this request once with no Authorization against the anon budget. The
      // token is nulled below so the downgrade happens at most once per request
      // and never loops; a rejected anon request falls through to the normal
      // status handling (typed GitHubRateLimitError for 403/429, generic else).
      if (activeToken !== null && isBadCredentialsResponse(response)) {
        this.invalidTokens.add(activeToken)
        activeToken = null
        stateKey = 'anon'
        this.lastUsedState = stateKey
        void this.debugLog(
          'GitHubService',
          `GitHub rejected the configured token; retrying unauthenticated for ${url}`
        )
        continue
      }

      if (response.status === 304 && stale != null) {
        // A 304 costs an extra budget slot only when unauthenticated (research
        // `conditional_requests`); the request's own slot was already reserved
        // before it was sent. The remaining value is read back from the tracked
        // budget so tests can observe the difference.
        if (activeToken === null) this.spend(stateKey, chargedResource)
        else this.debugLog('GitHubService', `Conditional 304 saved quota for ${url}`)
        const refreshed: CachedResponse = { ...stale, storedAt: Date.now() }
        this.cache.set(url, refreshed)
        return this.toOkResponse(stale.body, url)
      }

      if (response.status === 200) {
        // The slot was reserved before send; a response that reports
        // `x-ratelimit-remaining` already corrected the budget in trackLimits.
        this.cache.set(url, {
          body: response.body,
          etag: response.headers['etag'] ?? null,
          lastModified: response.headers['last-modified'] ?? null,
          storedAt: Date.now()
        })
        return response
      }

      if (response.status === 403 || response.status === 429) {
        // Read the server's requested wait BEFORE capping. A wait longer than
        // the cap must fail fast, not be silently shortened into a retry that
        // burns another call; the same rule applies to anonymous and
        // authenticated requests, so a short anon Retry-After is honoured
        // instead of being refused locally.
        const rawWait = this.rawServerWaitMs(response)
        if (
          attempt >= this.maxRetries ||
          (rawWait != null && rawWait > this.backoffMaxMs)
        ) {
          throw new GitHubRateLimitError(response.status, {
            retryAfter: integerHeader(response.headers, 'retry-after'),
            reset: integerHeader(response.headers, 'x-ratelimit-reset'),
            remaining: integerHeader(response.headers, 'x-ratelimit-remaining'),
            resource: chargedResource,
            path: urlPath(url),
            authState: stateKey
          })
        }
        const wait = Math.max(
          0,
          Math.min(rawWait ?? this.backoffDelay(response, attempt), this.backoffMaxMs)
        )
        attempt += 1
        void this.debugLog(
          'GitHubService',
          `Throttled (${response.status}) on ${url}; retry ${attempt}/${this.maxRetries} in ${wait}ms`
        )
        await sleep(wait)
        continue
      }

      // Any other status is returned as-is; callers map it to their own error.
      return response
    }
  }

  /**
   * The budget-check + decrement-before-send + transport critical section.
   *
   * Core requests run through {@link withCoreSlot}, so at most one is in flight
   * and each queued call observes the slot a previous call already reserved.
   * Without this, N concurrent distinct-URL calls could all pass `remaining > 0`
   * before any decrement and overshoot the budget. Search keeps its own cadence
   * gate ({@link awaitSearchSlot}) and is not serialised here.
   *
   * The budget is decremented *before* the request leaves: a response that
   * carries `x-ratelimit-remaining` then overwrites the estimate in
   * {@link trackLimits}, so GitHub stays authoritative while the reservation
   * still prevents concurrent overshoot.
   */
  private async send(
    url: string,
    options: { readonly search: boolean },
    token: string | null,
    stateKey: AuthState,
    stale: CachedResponse | null,
    resource: RateLimitResource
  ): Promise<HttpResponse> {
    const critical = async (): Promise<HttpResponse> => {
      await this.awaitBudget(stateKey, resource, url)
      // Decrement before send, while holding the slot.
      this.spend(stateKey, resource)

      const headers = await this.buildHeaders(token)
      if (stale?.etag != null) {
        headers['If-None-Match'] = stale.etag
      } else if (stale?.lastModified != null) {
        headers['If-Modified-Since'] = stale.lastModified
      }

      const response = await this.transport(url, headers)
      this.trackLimits(response, stateKey)
      return response
    }
    return options.search ? critical() : this.withCoreSlot(critical)
  }

  /**
   * Emits one debug line per transport request with the auth state, method,
   * path, response status and — when GitHub reports it — the remaining budget.
   * It reads only the request class and response headers, so the token and the
   * Authorization header can never reach the log.
   */
  private logRequest(url: string, stateKey: AuthState, response: HttpResponse): void {
    const remaining = integerHeader(response.headers, 'x-ratelimit-remaining')
    const fields = [
      `auth=${stateKey}`,
      'method=GET',
      `path=${urlPath(url)}`,
      `status=${response.status}`
    ]
    if (remaining != null) fields.push(`x-ratelimit-remaining=${remaining}`)
    void this.debugLog('GitHubService', `GitHub request ${fields.join(' ')}`)
  }

  /**
   * FIFO mutex: runs `task` only after the previous core task has settled
   * (success or failure), so core requests are issued one at a time in arrival
   * order. The tail advances even on rejection, so one failure cannot wedge the
   * queue for every later core request.
   */
  private withCoreSlot<T>(task: () => Promise<T>): Promise<T> {
    const run = this.coreTail.then(() => task())
    this.coreTail = run.then(
      () => undefined,
      () => undefined
    )
    return run
  }

  /** Issues a GET with an `AbortController`-enforced timeout (no retry). */
  private async transport(url: string, headers: Record<string, string>): Promise<HttpResponse> {
    const controller = new AbortController()
    const timer = setTimeout(() => {
      // A throwing abort listener is re-dispatched by Node as a process-level
      // uncaughtException, which kills the main process; the body swallows it.
      try { controller.abort() } catch (error) {
        void this.debugLog('GitHubService', `Ignored error aborting ${url}: ${String(error)}`)
      }
    }, this.timeoutMs)
    try {
      return await this.http.request(url, {
        method: 'GET',
        headers,
        signal: controller.signal
      })
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * Records `x-ratelimit-remaining`/`-reset` from a response into the budget
   * for the response's `x-ratelimit-resource` (absent -> core), so a search
   * response can never overwrite the core counter or vice versa.
   */
  private trackLimits(response: HttpResponse, stateKey: AuthState): void {
    const remaining = integerHeader(response.headers, 'x-ratelimit-remaining')
    const reset = integerHeader(response.headers, 'x-ratelimit-reset')
    const b = this.budgets[stateKey][resourceFromHeader(response.headers)]
    if (remaining != null) b.remaining = remaining
    if (reset != null) b.reset = reset
  }

  /** Decrements the tracked budget for one resource by one request. */
  private spend(stateKey: AuthState, resource: RateLimitResource): void {
    const b = this.budgets[stateKey][resource]
    b.remaining = Math.max(0, b.remaining - 1)
  }

  /**
   * Blocks until the budget for `resource` has room. When exhausted, waits
   * until the recorded reset if that is within the cap, otherwise throws so the
   * caller is never left hammering a throttled endpoint. `url` rides into the
   * error so the message names the request that was refused.
   */
  private async awaitBudget(
    stateKey: AuthState,
    resource: RateLimitResource,
    url: string
  ): Promise<void> {
    const b = this.budgets[stateKey][resource]
    if (b.remaining > 0) return
    const nowMs = Date.now()
    const resetMs = b.reset != null ? b.reset * 1000 : null
    const waitMs = resetMs != null ? resetMs - nowMs + 1000 : Number.POSITIVE_INFINITY
    if (waitMs <= this.rateLimitWaitCapMs) {
      void this.debugLog(
        'GitHubService',
        `${resource} limit exhausted; waiting ${waitMs}ms for reset`
      )
      await sleep(Math.max(0, waitMs))
      // Assume the reset restored a fresh window's worth of quota.
      b.remaining = seedBudget(stateKey, resource)
      b.reset = null
      return
    }
    throw new GitHubRateLimitError(403, {
      retryAfter: null,
      reset: b.reset,
      remaining: 0,
      resource,
      path: urlPath(url),
      authState: stateKey
    })
  }

  /**
   * Serialises searches and enforces a token-dependent minimum interval: 6 s
   * unauthenticated (10/min) and 2 s authenticated (30/min). The gate resolves
   * a per-call promise chain so concurrent searches queue rather than burst.
   */
  private async awaitSearchSlot(): Promise<void> {
    const interval = await this.resolveSearchInterval()
    if (interval <= 0) return
    const gate = this.searchTail.then(async () => {
      const now = Date.now()
      const wait = this.lastSearchAt + interval - now
      if (wait > 0) await sleep(wait)
      this.lastSearchAt = Date.now()
    })
    // Keep the tail advancing even if a search later fails.
    this.searchTail = gate.catch(() => {})
    await gate
  }

  /**
   * The effective search interval. An explicit `searchMinIntervalMs` wins;
   * otherwise the authenticated 2 s / unauthenticated 6 s from the research
   * apply. `null` disables the gate.
   */
  private async resolveSearchInterval(): Promise<number> {
    if (this.searchMinIntervalMs != null) return this.searchMinIntervalMs
    const token = await this.resolveToken()
    return token === null ? SEARCH_MIN_INTERVAL_MS_UNAUTH : SEARCH_MIN_INTERVAL_MS_AUTH
  }

  /**
   * The uncapped wait the server asked for, in ms: `Retry-After` (seconds)
   * first, else `x-ratelimit-reset` (epoch seconds) minus now plus a 1 s buffer,
   * mirroring {@link awaitBudget}. Returns `null` when neither header is
   * present. Callers compare this against the cap before applying `Math.min`,
   * so a wait longer than the cap is not shortened into a pointless retry.
   */
  private rawServerWaitMs(response: HttpResponse): number | null {
    const retryAfter = integerHeader(response.headers, 'retry-after')
    if (retryAfter != null) return retryAfter * 1000
    const reset = integerHeader(response.headers, 'x-ratelimit-reset')
    if (reset != null) return reset * 1000 - Date.now() + 1000
    return null
  }

  /**
   * Backoff delay for a 403/429: `Retry-After` when present, else exponential
   * with jitter, always clamped to `backoffMaxMs`.
   */
  private backoffDelay(response: HttpResponse, attempt: number): number {
    const retryAfter = integerHeader(response.headers, 'retry-after')
    if (retryAfter != null) return Math.min(retryAfter * 1000, this.backoffMaxMs)
    const exponential = this.backoffBaseMs * 2 ** attempt
    const jitter = Math.floor(Math.random() * this.backoffBaseMs)
    return Math.min(exponential + jitter, this.backoffMaxMs)
  }

  /** Wraps a cached body as a synthetic 200 so callers parse it unchanged. */
  private toOkResponse(body: string, url: string): HttpResponse {
    return { status: 200, headers: {}, body, url }
  }

  /**
   * The tracked budget remaining for the last-used request: its auth state and
   * the bucket it was charged to (or the explicit `resource` when given).
   */
  getTrackedBudgetRemaining(resource?: RateLimitResource): number {
    return this.budgets[this.lastUsedState][resource ?? this.lastChargedResource].remaining
  }

  /** The number of cached URLs (diagnostics/tests). */
  getCacheSize(): number {
    return this.cache.size()
  }
}
