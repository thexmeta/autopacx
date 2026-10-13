// SPDX-License-Identifier: MIT
// Copyright (c) 2024 PlebOne

import { describe, expect, expectTypeOf, it, vi } from 'vitest'
import type { GithubAssetOption as CoreGithubAssetOption } from '@core/github/asset-options'
import type { ReleaseProvider } from '@core/github/repo-reference'
import { Release } from '@core/models/release'
import type {
  GetLatestReleaseOptions as ServiceGetLatestReleaseOptions,
  GithubReleaseAssets as ServiceGithubReleaseAssets,
  ReleasePackageInfo as ServiceReleasePackageInfo
} from './github-service'
import { GitHubReleaseSource, ReleaseSourceRegistry } from './release-source'
import type {
  GetLatestReleaseOptions as PortGetLatestReleaseOptions,
  GithubAssetOption as PortGithubAssetOption,
  GithubReleaseAssets as PortGithubReleaseAssets,
  ProjectReference,
  ReleasePackageInfo as PortReleasePackageInfo,
  ReleaseSource
} from './release-source'
import type { GitHubLike } from './ports'

/**
 * The registry maps a release provider to its implementation, and the GitHub
 * adapter is a thin delegation over the existing `GitHubLike` surface. The
 * GitHub behaviour itself stays covered by `github-service.test.ts`; here we
 * only assert the wiring.
 */

const GITHUB_REFERENCE: ProjectReference = { provider: 'github', owner: 'o', name: 'r' }

/** A stub `GitHubLike` whose methods are mocks, so delegation is observable. */
function githubStub() {
  return {
    getLatestRelease: vi.fn<GitHubLike['getLatestRelease']>(async () => null),
    getLatestReleaseWithPackageInfo: vi.fn<GitHubLike['getLatestReleaseWithPackageInfo']>(
      async () => null
    ),
    getGithubReleaseAssets: vi.fn<GitHubLike['getGithubReleaseAssets']>(async () => ({
      tagName: null,
      assets: [],
      publishedAt: null
    })),
    searchRepositories: vi.fn<GitHubLike['searchRepositories']>()
  }
}

/** A stub `ReleaseSource` tagged with the given provider. */
function sourceFor(provider: ReleaseProvider): ReleaseSource {
  return {
    provider,
    getLatestRelease: vi.fn(async () => null),
    getLatestReleaseWithPackageInfo: vi.fn(async () => null),
    listAssets: vi.fn(async () => ({ tagName: null, assets: [], publishedAt: null }))
  }
}

function createRelease(): Release {
  return new Release({ tagName: 'v1.0.0', prerelease: false, draft: false, assets: [] })
}

describe('ReleaseSourceRegistry', () => {
  const githubSource = new GitHubReleaseSource(githubStub())

  function registry(...extra: ReleaseSource[]): ReleaseSourceRegistry {
    return new ReleaseSourceRegistry([githubSource, ...extra])
  }

  it('resolves the matching source for a registered provider', () => {
    const sourceforge = sourceFor('sourceforge')

    expect(registry(sourceforge).resolve('sourceforge')).toBe(sourceforge)
    expect(registry(sourceforge).resolve('github')).toBe(githubSource)
  })

  it('defaults to github when the provider is absent', () => {
    expect(registry().resolve()).toBe(githubSource)
    expect(registry().resolve(null)).toBe(githubSource)
  })

  it('defaults to github for an unknown or unregistered provider', () => {
    // A known provider with no implementation registered yet (e.g. before the
    // SourceForge adapter lands) falls back to GitHub.
    expect(registry().resolve('sourceforge')).toBe(githubSource)
    // An arbitrary provider string (a hand-edited persisted row) also falls back.
    expect(registry().resolve('gitlab')).toBe(githubSource)
  })

  it('keeps the last registration for a duplicated provider', () => {
    const first = sourceFor('sourceforge')
    const second = sourceFor('sourceforge')

    expect(registry(first, second).resolve('sourceforge')).toBe(second)
  })
})

describe('GitHubReleaseSource', () => {
  it('identifies itself as the github provider', () => {
    expect(new GitHubReleaseSource(githubStub()).provider).toBe('github')
  })

  it('delegates getLatestRelease to the GitHub service with owner/name/options', async () => {
    const release = createRelease()
    const github = githubStub()
    github.getLatestRelease.mockResolvedValue(release)
    const source = new GitHubReleaseSource(github)

    const result = await source.getLatestRelease(GITHUB_REFERENCE, { includePrerelease: true })

    expect(result).toBe(release)
    expect(github.getLatestRelease).toHaveBeenCalledWith('o', 'r', { includePrerelease: true })
  })

  it('delegates getLatestReleaseWithPackageInfo to the GitHub service', async () => {
    const info = {
      release: createRelease(),
      packageName: 'app.deb',
      downloadUrl: 'https://example.com/app.deb',
      releaseDate: null
    }
    const github = githubStub()
    github.getLatestReleaseWithPackageInfo.mockResolvedValue(info)
    const source = new GitHubReleaseSource(github)

    const result = await source.getLatestReleaseWithPackageInfo(GITHUB_REFERENCE, {
      architectures: ['amd64']
    })

    expect(result).toBe(info)
    expect(github.getLatestReleaseWithPackageInfo).toHaveBeenCalledWith('o', 'r', {
      architectures: ['amd64']
    })
  })

  it('delegates listAssets to the GitHub release-assets lookup', async () => {
    const assets = {
      tagName: 'v1.2.0',
      assets: [
        {
          name: 'app-amd64.deb',
          size: 10,
          downloadUrl: 'https://example.com/app-amd64.deb',
          installType: 'deb'
        }
      ],
      publishedAt: '2026-03-04T05:06:07.000Z'
    }
    const github = githubStub()
    github.getGithubReleaseAssets.mockResolvedValue(assets)
    const source = new GitHubReleaseSource(github)

    const result = await source.listAssets(GITHUB_REFERENCE, { assetFilterPattern: '*.deb' })

    expect(result).toBe(assets)
    expect(github.getGithubReleaseAssets).toHaveBeenCalledWith('o', 'r', {
      assetFilterPattern: '*.deb'
    })
  })

  it('rejects a non-github reference without calling the delegate', async () => {
    const github = githubStub()
    const source = new GitHubReleaseSource(github)

    await expect(
      source.getLatestRelease({ provider: 'sourceforge', owner: null, name: 'cudatext' })
    ).rejects.toThrow(/sourceforge/)
    expect(github.getLatestRelease).not.toHaveBeenCalled()
  })

  it('rejects a github reference without an owner', async () => {
    const github = githubStub()
    const source = new GitHubReleaseSource(github)

    await expect(
      source.listAssets({ provider: 'github', owner: null, name: 'r' })
    ).rejects.toThrow(/owner/)
    expect(github.getGithubReleaseAssets).not.toHaveBeenCalled()
  })
})

describe('release-source — provider-neutral vocabulary', () => {
  it('re-exports the shared release types unchanged', () => {
    // Type-level only: these assertions are checked by `tsc`, not at runtime.
    // They pin the re-export as the single vocabulary an adapter imports from,
    // so a non-GitHub adapter never reaches into the GitHub module for types.
    expectTypeOf<PortGetLatestReleaseOptions>().toEqualTypeOf<ServiceGetLatestReleaseOptions>()
    expectTypeOf<PortGithubReleaseAssets>().toEqualTypeOf<ServiceGithubReleaseAssets>()
    expectTypeOf<PortReleasePackageInfo>().toEqualTypeOf<ServiceReleasePackageInfo>()
    expectTypeOf<PortGithubAssetOption>().toEqualTypeOf<CoreGithubAssetOption>()
  })
})
