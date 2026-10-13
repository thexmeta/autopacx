// SPDX-License-Identifier: MIT
// Copyright (c) 2024 PlebOne

import { APP_NAME, APP_VERSION } from '@core/index'
import { matchesArchitecture, matchesGlobPattern } from '@core/glob-pattern'
import type { GithubAssetOption } from '@core/github/asset-options'
import { parseRepoSearch } from '@core/github/repo-search'
import type { RepoSearchResult } from '@core/github/repo-search'
import type { InstallType } from '@core/models/install-type'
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
  readonly identifyAssetType?: (filename: string, app?: TrackedApp | null) => InstallType | null
}

export interface GetLatestReleaseOptions {
  readonly assetFilterPattern?: string | null
  readonly tagPrefix?: string | null
  readonly architectures?: readonly string[] | null
  readonly includePrerelease?: boolean
  /**
   * App context for the per-asset arch leniency in {@link filterAssets}: a
   * bare extension-less name matching the app's own executable is
   * arch-agnostic and survives the architecture filter. Optional: when
   * absent, the arch gate applies to every asset exactly as before.
   */
  readonly app?: TrackedApp | null
}

export interface FilterAssetsOptions {
  readonly assetFilterPattern?: string | null
  readonly architectures?: readonly string[] | null
  /**
   * App context for the per-asset arch leniency (see
   * {@link GetLatestReleaseOptions.app}). Optional, defaults to no leniency.
   */
  readonly app?: TrackedApp | null
}

/** Sort keys accepted by `GET /search/repositories`. */
export type RepoSearchSort = 'stars' | 'forks' | 'help-wanted-issues' | 'updated'

/**
 * One probe per architecture family `matchesArchitecture` distinguishes, used
 * by the glob-arch leniency in {@link GitHubService.filterAssets} to decide
 * whether a glob pattern denotes an architecture. Probing the canonical name
 * is enough: the alias map (amd64~x86_64~x64, arm64~aarch64, …) resolves every
 * spelling to its family.
 */
const GLOB_ARCH_PROBES = ['amd64', 'arm64', 'arm', 'i386'] as const

/**
 * Substring aliases that spell each probed architecture, folded into the
 * pattern's denoted token by {@link GitHubService.normalizeArchTokens}. A glob
 * that names the canonical family (e.g. `*amd64*`) must also keep aliased
 * spellings (`x86_64`, `x64`); the literal-token rescue from the previous
 * version only matched raw arch-token *presence*, which wrongly rescued
 * unrelated same-arch files (`.minisig`, `.sha256`, `linux_musl_amd64`).
 *
 * `x86` is deliberately only an alias of `i386`, never of `amd64`: the amd64
 * branch folds `x86_64`/`x64` first, so a surviving bare `x86` can only name a
 * genuine i386 asset and is never mistaken for the `x86` inside `x86_64`.
 */
const GLOB_ARCH_ALIASES: Record<string, readonly string[]> = {
  amd64: ['x86_64', 'x64', '64-bit'],
  arm64: ['aarch64', 'armv8'],
  arm: ['armhf', 'armv7', 'arm-'],
  i386: ['x86', '32-bit']
}

export interface SearchRepositoriesOptions {
  readonly sort?: RepoSearchSort | null
  readonly order?: 'asc' | 'desc' | null
  /** Results per page (GitHub caps this at 100). */
  readonly perPage?: number | null
  readonly page?: number | null
}

/**
 * Raised when GitHub answers a search with 403/429, which for an authenticated
 * search means the rate limit was hit. Carries the response's rate-limit hints
 * so the UI can tell the user when to retry.
 */
export class GitHubRateLimitError extends Error {
  readonly status: number
  /** `Retry-After` header in seconds, or `null`. */
  readonly retryAfter: number | null
  /** `x-ratelimit-reset` header (epoch seconds), or `null`. */
  readonly reset: number | null
  /** `x-ratelimit-remaining` header, or `null`. */
  readonly remaining: number | null

  constructor(
    status: number,
    limits: {
      readonly retryAfter: number | null
      readonly reset: number | null
      readonly remaining: number | null
    }
  ) {
    // The reset/retry hints are folded into the message because Electron's
    // structured clone drops custom Error properties when a rejection crosses
    // IPC; the renderer parses them back out to show when to retry.
    const hints = [`status ${status}`]
    if (limits.reset != null) hints.push(`reset ${limits.reset}`)
    if (limits.retryAfter != null) hints.push(`retry-after ${limits.retryAfter}`)
    super(`GitHub search rate limit exceeded (${hints.join(', ')})`)
    this.name = 'GitHubRateLimitError'
    this.status = status
    this.retryAfter = limits.retryAfter
    this.reset = limits.reset
    this.remaining = limits.remaining
  }
}

/** Parses an integer response header, or `null` when absent/unparseable. */
function integerHeader(headers: Readonly<Record<string, string>>, name: string): number | null {
  const raw = headers[name]
  if (raw == null || raw.trim().length === 0) return null
  const parsed = Number.parseInt(raw, 10)
  return Number.isNaN(parsed) ? null : parsed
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
  private readonly identifyAssetType: (
    filename: string,
    app?: TrackedApp | null
  ) => InstallType | null

  constructor(options: GitHubServiceOptions = {}) {
    this.http = options.httpClient ?? createNodeHttpClient()
    this.userAgent = options.userAgent ?? DEFAULT_USER_AGENT
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
    this.getSettings = options.getSettings ?? (async () => ({}))
    this.debugLog = options.debugLog ?? (() => {})
    this.identifyAssetType = options.identifyAssetType ?? (() => null)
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

    const response = await this.request(url)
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
    throw new Error(`Failed to load releases: ${response.status}`)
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

    const response = await this.request(url)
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
    throw new Error(`Failed to load repository: ${response.status}`)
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

    const response = await this.request(url)

    if (response.status === 403 || response.status === 429) {
      throw new GitHubRateLimitError(response.status, {
        retryAfter: integerHeader(response.headers, 'retry-after'),
        reset: integerHeader(response.headers, 'x-ratelimit-reset'),
        remaining: integerHeader(response.headers, 'x-ratelimit-remaining')
      })
    }

    if (response.status !== 200) {
      throw new Error(`Failed to search repositories: ${response.status}`)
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
   * asset count (which the narrowed copy loses).
   */
  private async findLatestMatchingRelease(
    owner: string,
    repo: string,
    options: GetLatestReleaseOptions
  ): Promise<{ release: Release; totalAssets: number } | null> {
    const { assetFilterPattern, tagPrefix, architectures, includePrerelease = false, app } =
      options

    const releases = await this.getReleases(owner, repo)

    const filteredReleases = releases.filter((release) => {
      if (!includePrerelease && release.prerelease) return false
      if (tagPrefix != null && tagPrefix.trim().length > 0) {
        const searchPrefix = tagPrefix.trim().toLowerCase()
        if (!release.tagName.toLowerCase().startsWith(searchPrefix)) return false
      }
      return true
    })

    for (const release of filteredReleases) {
      const filteredAssets = this.filterAssets(release, {
        assetFilterPattern,
        architectures,
        app: app ?? null
      })
      if (filteredAssets.length > 0) {
        return {
          release: release.copyWith({ assets: filteredAssets }),
          totalAssets: release.assets.length
        }
      }
    }

    return null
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
    const { architectures } = options

    const release = await this.getLatestRelease(owner, repo, options)
    if (release === null) return null

    // Find the best matching asset.
    let bestAsset: ReleaseAsset | null = null
    for (const asset of release.assets) {
      if (architectures != null && architectures.length > 0) {
        for (const arch of architectures) {
          if (matchesArchitecture(asset.name, arch)) {
            bestAsset = asset
            break
          }
        }
      } else {
        bestAsset = asset
        break
      }
      if (bestAsset !== null) break
    }

    if (bestAsset === null && release.assets.length > 0) {
      bestAsset = release.assets[0]
    }

    return {
      release,
      packageName: bestAsset?.name ?? null,
      downloadUrl: bestAsset?.browserDownloadUrl ?? null,
      releaseDate: release.publishedAt?.toISOString() ?? null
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

  /** The release's assets whose format the installer recognises, as wire options. */
  private installableAssets(release: Release, app?: TrackedApp | null): GithubAssetOption[] {
    const assets: GithubAssetOption[] = []
    for (const asset of release.assets) {
      const installType = this.identifyAssetType(asset.name, app ?? null)
      if (installType === null) continue
      assets.push({
        name: asset.name,
        size: asset.size,
        downloadUrl: asset.browserDownloadUrl,
        installType
      })
    }
    return assets
  }

  /**
   * Applies the asset glob pattern and architecture filters to a release's
   * assets. An empty/absent filter matches everything.
   *
   * Architecture leniency is per-asset, not per-release: an asset the
   * classifier recognises only through the app context (a bare
   * extension-less name matching the app's own executable, e.g. `taskwire`)
   * carries no architecture token, so the token-substring gate could never
   * match it — such a name is arch-agnostic and survives. A per-release gate
   * ("lenient when no arch token appears anywhere in the release") would
   * self-defeat on releases like Taskwire v2.0.1, where the coexisting
   * `Taskwire-x86_64.AppImage` carries an `x86_64` token. Typed assets keep
   * the strict gate: anything the classifier recognises on its own stays
   * subject to token matching.
   *
   * The same leniency extends to the glob stage for the dialog default
   * `*<arch>*` combo (see {@link matchesGlobArchLeniency}): a literal glob
   * can never match a token-less bare binary, nor an aliased token
   * (`*amd64*` against `x86_64`), so those survivors are resolved through
   * the alias-aware arch map instead. Any other glob mismatch still drops
   * the asset, and the arch gate below stays authoritative for every
   * non-app-matched asset.
   */
  filterAssets(release: Release, options: FilterAssetsOptions = {}): ReleaseAsset[] {
    const { assetFilterPattern, architectures, app } = options

    return release.assets.filter((asset) => {
      const name = asset.name

      if (assetFilterPattern != null && assetFilterPattern.length > 0) {
        if (!matchesGlobPattern(name, assetFilterPattern)) {
          if (!this.matchesGlobArchLeniency(name, assetFilterPattern, app ?? null)) {
            return false
          }
        }
      }

      if (architectures != null && architectures.length > 0) {
        if (!architectures.some((arch) => matchesArchitecture(name, arch))) {
          if (!this.isAppMatchedBinary(name, app ?? null)) return false
        }
      }

      return true
    })
  }

  /**
   * True when `filename` survives `pattern` even though the literal glob
   * mismatches. Only a glob denoting an architecture (alias-aware, e.g.
   * `*amd64*` denoting amd64~x86_64) qualifies: such a glob keeps assets
   * matching that arch, plus app-matched binaries, which are arch-agnostic
   * bare executables. A non-arch glob (`*.deb`, `*linux*`, …) denotes
   * nothing, so its mismatches stay final and unrelated files stay filtered.
   */
  private matchesGlobArchLeniency(
    filename: string,
    pattern: string,
    app: TrackedApp | null
  ): boolean {
    const denoted = GLOB_ARCH_PROBES.filter((arch) => matchesArchitecture(pattern, arch))
    if (denoted.length === 0) return false
    if (matchesGlobPattern(this.normalizeArchTokens(filename, denoted), pattern)) return true
    return this.isAppMatchedBinary(filename, app)
  }

  /**
   * Re-spells [filename] so that same-architecture alias tokens resolve to the
   * glob's denoted arch before the literal glob is re-tested in
   * {@link matchesGlobArchLeniency}.
   *
   * Only tokens naming the SAME architecture as the pattern are rewritten: the
   * denoted family is folded first (e.g. `x86_64` -> `amd64` for an `*amd64*`
   * glob), then any other family the filename also matches is folded in, gated
   * on `matchesArchitecture(filename, denoted[0])` so `matchesArchitecture`'s
   * asymmetry can never turn a foreign-arch file into a survivor. This is what
   * keeps `*amd64*` matching `Taskwire-x86_64.AppImage`/`prock.x86_64` while
   * dropping `*.minisig`, `*.sha256` and `linux_musl_amd64` companions.
   */
  private normalizeArchTokens(filename: string, denoted: readonly string[]): string {
    let out = filename

    // Fold the denoted family's own aliases first so an `x86_64` token becomes
    // `amd64` before the sibling-family pass could misread its inner `x86`.
    for (const alias of GLOB_ARCH_ALIASES[denoted[0]] ?? []) {
      out = out.split(alias).join(denoted[0])
    }

    for (const probe of GLOB_ARCH_PROBES) {
      if (probe === denoted[0]) continue
      if (matchesArchitecture(filename, denoted[0]) && matchesArchitecture(filename, probe)) {
        for (const alias of GLOB_ARCH_ALIASES[probe] ?? []) {
          out = out.split(alias).join(denoted[0])
        }
      }
    }

    return out
  }

  /**
   * True when `filename` is installable only because `app` identifies it as
   * its own executable. The classifier resolves bare extension-less
   * app-executable names to binary with app context and to null without it,
   * while every other verdict (typed suffixes, platform-token names,
   * denylist, dotted-unknown) is app-independent — so the with/without
   * differential identifies exactly the arch-agnostic bare-binary case
   * without duplicating classifier rules here.
   */
  private isAppMatchedBinary(filename: string, app: TrackedApp | null): boolean {
    if (app == null) return false
    if (this.identifyAssetType(filename, app) === null) return false
    return this.identifyAssetType(filename, null) === null
  }

  /** Builds the request headers, adding the bearer token when configured. */
  private async buildHeaders(): Promise<Record<string, string>> {
    const headers: Record<string, string> = {
      'User-Agent': this.userAgent,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28'
    }
    const token = await this.resolveToken()
    if (token !== null) {
      headers['Authorization'] = `Bearer ${token}`
    }
    return headers
  }

  /** The configured GitHub token, or `null` when unset/blank. */
  private async resolveToken(): Promise<string | null> {
    const settings = await this.getSettings()
    const token = settings['github_token']
    return typeof token === 'string' && token.length > 0 ? token : null
  }

  /** The effective `per_page` count, mirroring `int.tryParse(...) ?? 100`. */
  private async resolveReleasesPerPage(): Promise<number> {
    const settings = await this.getSettings()
    const raw = settings['github_releases_per_page']
    if (raw == null) return DEFAULT_RELEASES_PER_PAGE
    const parsed = Number.parseInt(String(raw), 10)
    return Number.isNaN(parsed) ? DEFAULT_RELEASES_PER_PAGE : parsed
  }

  /** Issues a GET with an `AbortController`-enforced timeout. */
  private async request(url: string): Promise<HttpResponse> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.timeoutMs)
    try {
      return await this.http.request(url, {
        method: 'GET',
        headers: await this.buildHeaders(),
        signal: controller.signal
      })
    } finally {
      clearTimeout(timer)
    }
  }
}
