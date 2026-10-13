// SPDX-License-Identifier: MIT
// Copyright (c) 2024 PlebOne

import type { ReleaseProvider } from '@core/github/repo-reference'
import type { Release } from '@core/models/release'
import type { TrackedApp } from '@core/models/tracked-app'
import type {
  GetLatestReleaseOptions,
  GithubReleaseAssets,
  ReleasePackageInfo
} from './github-service'
import type { GitHubLike } from './ports'

/**
 * The provider-neutral release vocabulary.
 *
 * The port and every adapter speak these types: the release-selection options,
 * the package-info result, the package-picker asset list and a single asset
 * option. They are re-exported from their current homes (the GitHub service and
 * the asset-picker helpers) so a non-GitHub adapter never has to import a
 * GitHub-named module; the definitions stay shared, not duplicated.
 */
export type {
  GetLatestReleaseOptions,
  GithubReleaseAssets,
  ReleasePackageInfo
} from './github-service'
export type { GithubAssetOption } from '@core/github/asset-options'

/**
 * The provider-agnostic release-source port.
 *
 * Every release provider (GitHub today, a SourceForge adapter next) supplies
 * the same reference-based operations, so orchestration (`AppService`) and the
 * installer stay provider-neutral. The port returns the existing
 * {@link Release}/{@link ReleasePackageInfo}/{@link GithubReleaseAssets}
 * models — no provider-specific currency is invented.
 */

/** The default provider, used when a reference or registry lookup names none. */
export const DEFAULT_RELEASE_PROVIDER: ReleaseProvider = 'github'

/**
 * A project a release source resolves releases for. A normalized, provider-
 * tagged view of a tracked app: GitHub carries `owner/name`, while a
 * SourceForge project has a single slug and no owner (`owner` is `null`).
 */
export interface ProjectReference {
  readonly provider: ReleaseProvider
  readonly owner: string | null
  readonly name: string
}

/**
 * Builds the {@link ProjectReference} a source resolves releases for from a
 * tracked app. GitHub carries `owner/name`; a SourceForge project has a single
 * slug and no owner, so its `owner` is `null` (the app stores an empty owner).
 */
export function projectReferenceFor(app: TrackedApp): ProjectReference {
  return {
    provider: app.provider,
    owner: app.provider === 'github' ? app.repoOwner : null,
    name: app.repoName
  }
}

/**
 * Filters for {@link ReleaseSource.listAssets}. Mirrors the asset-picker
 * options of `GitHubService.getGithubReleaseAssets`: the same glob,
 * architecture, tag-prefix and app context the dialog and auto-pick use.
 */
export interface ListAssetsOptions {
  readonly includePrerelease?: boolean
  readonly assetFilterPattern?: string
  readonly tagPrefix?: string
  readonly architectures?: readonly string[]
  readonly app?: TrackedApp | null
}

/**
 * What a release provider must supply. Reference-based: each call takes a
 * {@link ProjectReference} and returns the existing release models, so callers
 * never speak a provider's own wire shapes.
 */
export interface ReleaseSource {
  readonly provider: ReleaseProvider
  getLatestRelease(
    reference: ProjectReference,
    options?: GetLatestReleaseOptions
  ): Promise<Release | null>
  getLatestReleaseWithPackageInfo(
    reference: ProjectReference,
    options?: GetLatestReleaseOptions
  ): Promise<ReleasePackageInfo | null>
  listAssets(reference: ProjectReference, options?: ListAssetsOptions): Promise<GithubReleaseAssets>
}

/**
 * Maps a release provider to its implementation.
 *
 * A missing, unknown or unregistered provider resolves to GitHub, so legacy
 * rows (which predate the provider discriminator) and hand-edited values keep
 * working instead of throwing.
 */
export class ReleaseSourceRegistry {
  private readonly sources: ReadonlyMap<string, ReleaseSource>

  constructor(sources: readonly ReleaseSource[]) {
    this.sources = new Map(sources.map((source) => [source.provider, source]))
  }

  /**
   * The source for `provider`. `provider` is a plain string rather than the
   * `ReleaseProvider` union because it originates from persisted settings,
   * which a user may have hand-edited; anything unrecognised falls back to
   * GitHub.
   */
  resolve(provider?: string | null): ReleaseSource {
    const source = this.sources.get(provider ?? DEFAULT_RELEASE_PROVIDER)
    const fallback = source ?? this.sources.get(DEFAULT_RELEASE_PROVIDER)
    if (fallback == null) {
      throw new Error('ReleaseSourceRegistry has no GitHub release source registered')
    }
    return fallback
  }
}

/** Narrows a reference to its GitHub parts, rejecting anything else. */
function requireGithubReference(reference: ProjectReference): { owner: string; name: string } {
  if (reference.provider !== 'github' || reference.owner == null || reference.owner.length === 0) {
    throw new Error(
      `GitHubReleaseSource cannot serve a ${reference.provider} reference` +
        (reference.owner == null || reference.owner.length === 0 ? ' without an owner' : '')
    )
  }
  return { owner: reference.owner, name: reference.name }
}

/**
 * The GitHub implementation of {@link ReleaseSource}.
 *
 * A thin wrapper: every method delegates to the existing {@link GitHubLike}
 * surface, so the GitHub behaviour (release filtering, asset classification,
 * error messages) is exactly the one already covered by
 * `github-service.test.ts` — none of it is duplicated here.
 */
export class GitHubReleaseSource implements ReleaseSource {
  readonly provider = 'github' as const

  constructor(private readonly github: GitHubLike) {}

  async getLatestRelease(
    reference: ProjectReference,
    options?: GetLatestReleaseOptions
  ): Promise<Release | null> {
    const { owner, name } = requireGithubReference(reference)
    return this.github.getLatestRelease(owner, name, options)
  }

  async getLatestReleaseWithPackageInfo(
    reference: ProjectReference,
    options?: GetLatestReleaseOptions
  ): Promise<ReleasePackageInfo | null> {
    const { owner, name } = requireGithubReference(reference)
    return this.github.getLatestReleaseWithPackageInfo(owner, name, options)
  }

  async listAssets(
    reference: ProjectReference,
    options?: ListAssetsOptions
  ): Promise<GithubReleaseAssets> {
    const { owner, name } = requireGithubReference(reference)
    return this.github.getGithubReleaseAssets(owner, name, options)
  }
}
