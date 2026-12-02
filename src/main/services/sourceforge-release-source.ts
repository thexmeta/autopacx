// SPDX-License-Identifier: MIT
// Copyright (c) 2024 PlebOne

import { APP_NAME, APP_VERSION } from '@core/index'
import { Release, ReleaseAsset } from '@core/models/release'
import type { TrackedApp } from '@core/models/tracked-app'
import {
  findLatestMatchingRelease,
  installableAssets as collectInstallableAssets,
  selectPackageInfo
} from '@core/release-selection'
import type { AssetClassifier } from '@core/release-selection'
import { parseSourceforgeRss } from '@core/sourceforge/files-rss'
import type { SourceforgeRssItem } from '@core/sourceforge/files-rss'
import { createNodeHttpClient } from './http'
import type { HttpClient, HttpResponse } from './http'
import type {
  GetLatestReleaseOptions,
  GithubAssetOption,
  GithubReleaseAssets,
  ListAssetsOptions,
  ProjectReference,
  ReleasePackageInfo,
  ReleaseSource
} from './release-source'

const BASE_URL = 'https://sourceforge.net'

/**
 * The path the Files RSS is scoped to. The unscoped feed mixes `/release/`,
 * `/addons/` and `/src/`; scoping to `/release/` is what makes the items the
 * project's actual release artifacts. It is a trusted constant, so it is
 * interpolated verbatim (the slashes are significant to SourceForge).
 */
const RELEASE_PATH = '/release/'

/** Descriptive User-Agent; SourceForge asks integrators to identify themselves. */
const DEFAULT_USER_AGENT = `${APP_NAME}/${APP_VERSION} (+https://github.com/thexmeta/autopacx)`

/** Default bound for a single SourceForge request, enforced with an `AbortController`. */
const DEFAULT_TIMEOUT_MS = 15_000

/** The feed is XML; a wildcard fallback keeps a mislabelled response readable. */
const RSS_ACCEPT = 'application/rss+xml, application/xml;q=0.9, */*;q=0.8'

/**
 * The suffix shared by every SourceForge host that can carry the short-lived
 * `ts`/`st` download tokens: the canonical redirect host
 * `downloads.sourceforge.net` and the mirror hosts under
 * `<mirror>.dl.sourceforge.net`. The apex host `sourceforge.net` does not match
 * — it serves the stable `/projects/<name>/files/.../download` page. A URL
 * naming one of these hosts must never be surfaced or persisted; a feed item
 * carrying one has its link rewritten to the canonical apex page instead of
 * being dropped (see {@link resolveDownloadUrl}).
 */
const TOKENIZED_DOWNLOAD_HOST_SUFFIX = '.sourceforge.net'

/**
 * The apex SourceForge host. Unlike the tokenized hosts above it carries no
 * short-lived token, so a link naming it is surfaced verbatim. Every other host
 * is rejected: the resolved download host must be SourceForge, so a feed item
 * cannot point the installer at an arbitrary https host (see
 * {@link resolveDownloadUrl}).
 */
const APEX_HOST = 'sourceforge.net'

/** Captures the `<ver>` segment of a project-relative `/release/<ver>/<file>` path. */
const RELEASE_PATH_PATTERN = /(?:^|\/)release\/([^/]+)\//

/** Recognises a body that is at least structurally an RSS/Atom document. */
const RSS_DOCUMENT_PATTERN = /<(?:rss|feed|channel|item)\b/i

export interface SourceForgeReleaseSourceOptions {
  /** Transport override for tests; defaults to the Node `fetch` wrapper. */
  readonly httpClient?: HttpClient
  /** Overrides the default descriptive User-Agent. */
  readonly userAgent?: string
  /** Per-request timeout in milliseconds. */
  readonly timeoutMs?: number
  /**
   * Classifies an asset filename into an install format. Production wiring
   * passes the installer's `identifyAssetType` with the requesting app, so a
   * bare executable matching the app is recognised. The default rejects
   * everything, so a mis-wired service offers no install options rather than
   * guessing.
   */
  readonly identifyAssetType?: AssetClassifier
}

/**
 * The SourceForge implementation of {@link ReleaseSource}.
 *
 * Discovery uses the project's path-scoped Files RSS feed (`?path=/release/`)
 * rather than `best_release.json`, which is unreliable for projects like
 * cudatext. Items are mapped to the generic {@link Release} shape and then run
 * through the same provider-agnostic selection helpers the GitHub adapter uses
 * ({@link findLatestMatchingRelease}, {@link selectPackageInfo},
 * {@link collectInstallableAssets}), so the app's asset filters behave
 * identically for both providers.
 *
 * The feed is fetched on demand only — there is no polling. The download URL an
 * item carries is the stable SourceForge download *page*, never the short-lived
 * tokenized redirect target; because nothing is persisted, re-running this
 * adapter at install time resolves a fresh URL.
 */
export class SourceForgeReleaseSource implements ReleaseSource {
  readonly provider = 'sourceforge' as const

  private readonly http: HttpClient
  private readonly userAgent: string
  private readonly timeoutMs: number
  private readonly identifyAssetType: AssetClassifier

  constructor(options: SourceForgeReleaseSourceOptions = {}) {
    this.http = options.httpClient ?? createNodeHttpClient()
    this.userAgent = options.userAgent ?? DEFAULT_USER_AGENT
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
    this.identifyAssetType = options.identifyAssetType ?? (() => null)
  }

  async getLatestRelease(
    reference: ProjectReference,
    options: GetLatestReleaseOptions = {}
  ): Promise<Release | null> {
    const releases = await this.getReleases(reference)
    return findLatestMatchingRelease(releases, options, this.identifyAssetType)?.release ?? null
  }

  async getLatestReleaseWithPackageInfo(
    reference: ProjectReference,
    options: GetLatestReleaseOptions = {}
  ): Promise<ReleasePackageInfo | null> {
    const release = await this.getLatestRelease(reference, options)
    if (release === null) return null

    return {
      release,
      ...selectPackageInfo(release, options.architectures, options.installedPackageName)
    }
  }

  /**
   * Fetches the latest release's installable assets for the package picker,
   * mirroring `GitHubService.getGithubReleaseAssets`: with filters the release
   * is resolved through the shared glob+architecture logic and the result
   * carries `matchedNames`/`totalAssets`; without filters every installable
   * asset of the newest release is listed.
   */
  async listAssets(
    reference: ProjectReference,
    options: ListAssetsOptions = {}
  ): Promise<GithubReleaseAssets> {
    const hasFilters =
      (options.assetFilterPattern != null && options.assetFilterPattern.length > 0) ||
      (options.tagPrefix != null && options.tagPrefix.trim().length > 0) ||
      (options.architectures != null && options.architectures.length > 0)

    const releases = await this.getReleases(reference)

    if (hasFilters) {
      const match = findLatestMatchingRelease(
        releases,
        {
          assetFilterPattern: options.assetFilterPattern ?? null,
          tagPrefix: options.tagPrefix ?? null,
          architectures: options.architectures ?? null,
          includePrerelease: options.includePrerelease === true,
          app: options.app ?? null
        },
        this.identifyAssetType
      )
      if (match === null) return { tagName: null, assets: [], publishedAt: null }

      const { release, totalAssets } = match
      return {
        tagName: release.tagName,
        assets: this.installableAssets(release, options.app ?? null),
        publishedAt: release.publishedAt?.toISOString() ?? null,
        matchedNames: release.assets.map((asset) => asset.name),
        totalAssets
      }
    }

    const release =
      releases.find((entry) => options.includePrerelease === true || !entry.prerelease) ?? null
    if (release === null) return { tagName: null, assets: [], publishedAt: null }

    return {
      tagName: release.tagName,
      assets: this.installableAssets(release, options.app ?? null),
      publishedAt: release.publishedAt?.toISOString() ?? null
    }
  }

  /** Fetches and maps the project's release feed, or throws a load failure. */
  private async getReleases(reference: ProjectReference): Promise<Release[]> {
    const project = requireSourceforgeProject(reference)
    const url = `${BASE_URL}/projects/${encodeURIComponent(project)}/rss?path=${RELEASE_PATH}`

    const response = await this.request(url)
    if (response.status !== 200) {
      throw new Error(`Failed to load releases: ${response.status}`)
    }
    // The parser is total and never throws, so a body that is not a feed at all
    // would silently yield no items. Surface it as a load failure instead, the
    // same way the GitHub adapter reports a malformed 200 body.
    if (!RSS_DOCUMENT_PATTERN.test(response.body)) {
      throw new Error('Failed to load releases: 200 (malformed response)')
    }
    return mapSourceforgeItemsToReleases(parseSourceforgeRss(response.body), project)
  }

  /** The release's assets whose format the classifier recognises, as wire options. */
  private installableAssets(release: Release, app: TrackedApp | null): GithubAssetOption[] {
    return collectInstallableAssets(release, (name) => this.identifyAssetType(name, app))
  }

  /** Issues a GET with an `AbortController`-enforced timeout. */
  private async request(url: string): Promise<HttpResponse> {
    const controller = new AbortController()
    const timer = setTimeout(() => {
      // A throwing abort listener is re-dispatched by Node as a process-level
      // uncaughtException, which kills the main process; the body swallows the
      // throw here and reports it instead of letting it escape.
      try { controller.abort() } catch (error) {
        console.error(`Ignored error aborting request to ${url}: ${String(error)}`)
      }
    }, this.timeoutMs)
    try {
      return await this.http.request(url, {
        method: 'GET',
        headers: { 'User-Agent': this.userAgent, Accept: RSS_ACCEPT },
        signal: controller.signal
      })
    } finally {
      clearTimeout(timer)
    }
  }
}

/** Narrows a reference to its SourceForge project slug, rejecting anything else. */
function requireSourceforgeProject(reference: ProjectReference): string {
  if (reference.provider !== 'sourceforge' || reference.name.length === 0) {
    throw new Error(`SourceForgeReleaseSource cannot serve a ${reference.provider} reference`)
  }
  return reference.name
}

/**
 * Maps parsed Files RSS items to {@link Release} objects grouped by the
 * `/release/<ver>/` path segment.
 *
 * Each group becomes one release whose `tagName` is the version segment,
 * `publishedAt` the latest `pubDate` among its items, and assets the items
 * themselves (name = path basename, download URL = the RSS `<link>` download
 * page, size = `media:content@filesize`, contentType = `media:content@type`).
 * Items outside the release tree are skipped. An item whose link names a
 * tokenized SourceForge download host (`downloads.sourceforge.net`,
 * `<mirror>.dl.sourceforge.net`) is not dropped: its link is rewritten to the
 * canonical apex page (`{@link resolveDownloadUrl}`), so the artifact survives
 * while the short-lived token is never surfaced. An item whose link names any
 * other host is dropped — the download host must be SourceForge. A project with
 * no `/release/` items therefore yields no releases.
 *
 * The returned releases are ordered newest-first by `publishedAt` (version
 * `tagName` descending as the tiebreak), so the latest pick is date-based and
 * never depends on the feed's own ordering.
 */
export function mapSourceforgeItemsToReleases(
  items: readonly SourceforgeRssItem[],
  projectSlug = ''
): Release[] {
  const groups = new Map<string, { readonly assets: ReleaseAsset[]; publishedAt: Date | null }>()

  for (const item of items) {
    const match = RELEASE_PATH_PATTERN.exec(item.title)
    if (match === null) continue

    const name = basename(item.title)
    if (name.length === 0) continue

    const browserDownloadUrl = resolveDownloadUrl(item.link, item.title, projectSlug)
    if (browserDownloadUrl === null) continue

    let group = groups.get(match[1])
    if (group === undefined) {
      group = { assets: [], publishedAt: null }
      groups.set(match[1], group)
    }

    group.assets.push(
      new ReleaseAsset({
        name,
        browserDownloadUrl,
        contentType: item.contentType ?? '',
        size: item.size ?? 0
      })
    )

    if (
      item.publishedAt !== null &&
      (group.publishedAt === null || item.publishedAt.getTime() > group.publishedAt.getTime())
    ) {
      group.publishedAt = item.publishedAt
    }
  }

  return [...groups]
    .map(
      ([tagName, group]) =>
        new Release({
          tagName,
          prerelease: false,
          draft: false,
          publishedAt: group.publishedAt,
          assets: group.assets
        })
    )
    .sort(compareReleasesNewestFirst)
}

/**
 * Orders releases newest-first: by `publishedAt` descending, with the version
 * `tagName` (descending) as the tiebreak so the pick never depends on feed
 * order. A release without a date sorts after every dated one.
 */
function compareReleasesNewestFirst(a: Release, b: Release): number {
  const aTime = a.publishedAt?.getTime() ?? null
  const bTime = b.publishedAt?.getTime() ?? null
  if (aTime !== bTime) {
    if (aTime === null) return 1
    if (bTime === null) return -1
    return bTime - aTime
  }
  return b.tagName.localeCompare(a.tagName)
}

/**
 * The URL to surface for a feed item, or `null` when it names no SourceForge
 * host. A stable apex-host link is kept as-is; a link naming a tokenized
 * SourceForge host (`downloads.sourceforge.net`, `<mirror>.dl.sourceforge.net`)
 * is rewritten to the canonical apex page
 * `https://sourceforge.net/projects/<slug>/files<path>/download` — the path
 * comes from the item title, the slug from the reference — so the artifact
 * stays installable while the short-lived token is never surfaced or persisted.
 * A link naming any other host is rejected, so a feed cannot point the
 * installer off SourceForge. Returns `null` when the item is dropped: an
 * unrelated host, or a tokenized link that cannot be canonicalised (no slug or
 * no path).
 */
function resolveDownloadUrl(link: string, titlePath: string, projectSlug: string): string | null {
  const host = sourceforgeHost(link)
  if (host === null) return null
  if (host === APEX_HOST) return link
  if (projectSlug.length === 0 || titlePath.length === 0) return null
  const path = titlePath.startsWith('/') ? titlePath : `/${titlePath}`
  return `${BASE_URL}/projects/${encodeURIComponent(projectSlug)}/files${path}/download`
}

/** The last path segment of a project-relative path. */
function basename(path: string): string {
  const index = path.lastIndexOf('/')
  return (index === -1 ? path : path.slice(index + 1)).trim()
}

/**
 * The SourceForge host `link` names, lowercased, or `null` when it names any
 * other host — including a non-URL or empty link. A SourceForge host is the
 * apex `sourceforge.net` (the stable `/projects/<name>/files/.../download`
 * page) or any `*.sourceforge.net` subdomain: the canonical
 * `downloads.sourceforge.net` redirect host and the `<mirror>.dl.sourceforge.net`
 * mirrors, which embed short-lived `ts`/`st` tokens and must never be surfaced
 * or persisted.
 */
function sourceforgeHost(link: string): string | null {
  if (link.length === 0) return null
  try {
    const host = new URL(link).hostname.toLowerCase()
    return host === APEX_HOST || host.endsWith(TOKENIZED_DOWNLOAD_HOST_SUFFIX) ? host : null
  } catch {
    return null
  }
}
