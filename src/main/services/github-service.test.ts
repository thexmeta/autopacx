// SPDX-License-Identifier: MIT
// Copyright (c) 2024 PlebOne

import { describe, expect, it, vi } from 'vitest'
import { InstallType } from '@core/models/install-type'
import { Release, ReleaseAsset, parseReleases } from '@core/models/release'
import { TrackedApp } from '@core/models/tracked-app'
import { GitHubRateLimitError, GitHubService } from './github-service'
import type { DebugLogSink } from './debug-logger'
import type { HttpClient, HttpRequestInit, HttpResponse } from './http'
import { InstallerService } from './installer-service'

/**
 * Ported from `test/services/github_service_filter_test.dart` (12 tests).
 *
 * The two `getLatestRelease` cases in the Dart file exercise a `MockGitHubService`;
 * here the *real* service is driven through a stubbed HTTP transport so the
 * filtering/selection logic under test is the production one.
 */

function createAsset(
  name: string,
  contentType = 'application/octet-stream',
  size = 1000
): ReleaseAsset {
  return new ReleaseAsset({
    name,
    browserDownloadUrl: `https://example.com/${name}`,
    contentType,
    size
  })
}

function createRelease({
  tagName = 'v1.0.0',
  assets = [] as ReleaseAsset[],
  prerelease = false
} = {}): Release {
  return new Release({
    tagName,
    name: 'Test Release',
    body: null,
    publishedAt: new Date(),
    prerelease,
    draft: false,
    assets
  })
}

/** A stub transport that records calls and always answers with `response`. */
function stubHttp(handler: (url: string, init?: HttpRequestInit) => Promise<HttpResponse>) {
  const request = vi.fn<(url: string, init?: HttpRequestInit) => Promise<HttpResponse>>(handler)
  const client: HttpClient = { request }
  return { request, client }
}

function jsonResponse(payload: unknown): HttpResponse {
  return {
    status: 200,
    headers: {},
    body: JSON.stringify(payload),
    url: 'https://api.github.com/repos/o/r/releases'
  }
}

function assetJson(name: string): Record<string, unknown> {
  return {
    name,
    browser_download_url: `https://example.com/${name}`,
    content_type: 'application/octet-stream',
    size: 0
  }
}

function releaseJson(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    tag_name: 'v1.0.0',
    name: 'Test Release',
    body: null,
    published_at: null,
    prerelease: false,
    draft: false,
    assets: [],
    ...overrides
  }
}

/** A service whose transport is never expected to be called. */
function serviceWithoutHttp(): GitHubService {
  return new GitHubService({
    httpClient: stubHttp(async () => {
      throw new Error('HTTP must not be called by this test')
    }).client
  })
}

describe('GitHubService filterAssets', () => {
  it('returns all assets when no filters', () => {
    const release = createRelease({
      assets: [
        createAsset('app-amd64.deb'),
        createAsset('app-arm64.deb'),
        createAsset('app.tar.gz')
      ]
    })

    expect(serviceWithoutHttp().filterAssets(release)).toHaveLength(3)
  })

  it('filters by asset pattern', () => {
    const release = createRelease({
      assets: [
        createAsset('app-amd64.deb'),
        createAsset('app-arm64.deb'),
        createAsset('app.tar.gz')
      ]
    })

    const result = serviceWithoutHttp().filterAssets(release, { assetFilterPattern: '*.deb' })

    expect(result).toHaveLength(2)
    expect(result.every((asset) => asset.name.endsWith('.deb'))).toBe(true)
  })

  it('filters by architecture', () => {
    const release = createRelease({
      assets: [
        createAsset('app-amd64.deb'),
        createAsset('app-arm64.deb'),
        createAsset('app-armhf.deb')
      ]
    })

    const result = serviceWithoutHttp().filterAssets(release, { architectures: ['amd64'] })

    expect(result).toHaveLength(1)
    expect(result[0].name).toContain('amd64')
  })

  it('filters by multiple architectures', () => {
    const release = createRelease({
      assets: [
        createAsset('app-amd64.deb'),
        createAsset('app-arm64.deb'),
        createAsset('app-armhf.deb')
      ]
    })

    const result = serviceWithoutHttp().filterAssets(release, {
      architectures: ['amd64', 'arm64']
    })

    expect(result).toHaveLength(2)
  })

  it('filters by both pattern and architecture', () => {
    const release = createRelease({
      assets: [
        createAsset('app-amd64.deb'),
        createAsset('app-amd64.tar.gz'),
        createAsset('app-arm64.deb')
      ]
    })

    const result = serviceWithoutHttp().filterAssets(release, {
      assetFilterPattern: '*.deb',
      architectures: ['amd64']
    })

    expect(result).toHaveLength(1)
    expect(result[0].name).toBe('app-amd64.deb')
  })

  it('returns empty list when no matches', () => {
    const release = createRelease({
      assets: [createAsset('app-amd64.deb'), createAsset('app-arm64.deb')]
    })

    const result = serviceWithoutHttp().filterAssets(release, { assetFilterPattern: '*.rpm' })

    expect(result).toEqual([])
  })

  it('handles cross-architecture detection', () => {
    const release = createRelease({
      assets: [
        createAsset('app-x86_64.deb'),
        createAsset('app-x64.deb'),
        createAsset('app-64-bit.deb')
      ]
    })

    const result = serviceWithoutHttp().filterAssets(release, { architectures: ['amd64'] })

    expect(result).toHaveLength(3)
  })

  it('handles empty asset list', () => {
    const release = createRelease({ assets: [] })

    expect(serviceWithoutHttp().filterAssets(release)).toEqual([])
  })
})

describe('GitHubService getLatestRelease with filters', () => {
  it('filters releases by tag prefix', async () => {
    const { client } = stubHttp(async () =>
      jsonResponse([
        releaseJson({ tag_name: 'v1.0.0', assets: [assetJson('a.deb')] }),
        releaseJson({ tag_name: 'app-2.0.0', assets: [assetJson('b.deb')] })
      ])
    )
    const service = new GitHubService({ httpClient: client })

    // Match 'app' prefix.
    expect((await service.getLatestRelease('o', 'r', { tagPrefix: 'app' }))?.tagName).toBe(
      'app-2.0.0'
    )

    // Match 'v' prefix.
    expect((await service.getLatestRelease('o', 'r', { tagPrefix: 'v' }))?.tagName).toBe('v1.0.0')

    // Case-insensitive match.
    expect((await service.getLatestRelease('o', 'r', { tagPrefix: 'APP' }))?.tagName).toBe(
      'app-2.0.0'
    )
  })

  it('handles prerelease filtering', async () => {
    const { client } = stubHttp(async () =>
      jsonResponse([
        releaseJson({
          tag_name: 'v2.0.0-beta',
          prerelease: true,
          assets: [assetJson('a.deb')]
        }),
        releaseJson({ tag_name: 'v1.0.0', prerelease: false, assets: [assetJson('b.deb')] })
      ])
    )
    const service = new GitHubService({ httpClient: client })

    // Excludes prereleases by default.
    expect((await service.getLatestRelease('o', 'r', { includePrerelease: false }))?.tagName).toBe(
      'v1.0.0'
    )

    // Includes them when requested.
    expect((await service.getLatestRelease('o', 'r', { includePrerelease: true }))?.tagName).toBe(
      'v2.0.0-beta'
    )
  })
})

describe('GitHubService parseReleases', () => {
  it('skips non-object and wrong-typed entries but keeps valid ones', () => {
    const body = JSON.stringify([
      {
        tag_name: 'v1.0.0',
        name: 'Good Release',
        prerelease: false,
        draft: false,
        assets: []
      },
      'not-an-object',
      null,
      {
        // Wrong type: tag_name must be a String, not a number.
        tag_name: 12345,
        prerelease: false,
        draft: false,
        assets: []
      }
    ])

    const releases = parseReleases(body)

    expect(releases).toHaveLength(1)
    expect(releases[0].tagName).toBe('v1.0.0')
  })

  it('still throws when the response body is not a JSON list', () => {
    expect(() => parseReleases('<html>GitHub error</html>')).toThrow()
  })
})

describe('GitHubService request construction', () => {
  it('sends a descriptive User-Agent and the GitHub API headers', async () => {
    const { request, client } = stubHttp(async () => jsonResponse([]))
    const service = new GitHubService({ httpClient: client })

    await service.getReleases('owner', 'repo', { perPage: 42 })

    const [url, init] = request.mock.calls[0]
    expect(url).toBe('https://api.github.com/repos/owner/repo/releases?per_page=42')
    expect(init?.headers?.['User-Agent']).toMatch(/^autopacx\/\d+\.\d+\.\d+ \(/)
    expect(init?.headers?.['Accept']).toBe('application/vnd.github+json')
    expect(init?.headers?.['X-GitHub-Api-Version']).toBe('2022-11-28')
    expect(init?.headers?.['Authorization']).toBeUndefined()
    expect(init?.signal).toBeInstanceOf(AbortSignal)
  })

  it('adds a bearer token when settings provide one', async () => {
    const { request, client } = stubHttp(async () => jsonResponse([]))
    const service = new GitHubService({
      httpClient: client,
      getSettings: async () => ({ github_token: 'secret-token' })
    })

    await service.getReleases('owner', 'repo')

    const [, init] = request.mock.calls[0]
    expect(init?.headers?.['Authorization']).toBe('Bearer secret-token')
  })

  it('uses github_releases_per_page from settings when perPage is omitted', async () => {
    const { request, client } = stubHttp(async () => jsonResponse([]))
    const service = new GitHubService({
      httpClient: client,
      getSettings: async () => ({ github_releases_per_page: '50' })
    })

    await service.getReleases('owner', 'repo')

    expect(request.mock.calls[0][0]).toContain('per_page=50')
  })
})

describe('GitHubService getRepository', () => {
  it('returns the decoded repository object from a 200 response', async () => {
    const { request, client } = stubHttp(async () => ({
      status: 200,
      headers: {},
      body: JSON.stringify({ full_name: 'o/r', stargazers_count: 5 }),
      url: 'https://api.github.com/repos/o/r'
    }))
    const service = new GitHubService({ httpClient: client })

    const repo = await service.getRepository('o', 'r')

    expect(repo['full_name']).toBe('o/r')
    expect(repo['stargazers_count']).toBe(5)
    expect(request.mock.calls[0][0]).toBe('https://api.github.com/repos/o/r')
  })

  it('throws a load failure on a non-200 status', async () => {
    const { client } = stubHttp(async () => ({
      status: 404,
      headers: {},
      body: 'Not Found',
      url: 'https://api.github.com/repos/o/r'
    }))

    await expect(new GitHubService({ httpClient: client }).getRepository('o', 'r')).rejects.toThrow(
      'Failed to load repository: 404'
    )
  })

  it('reports a malformed-response error when the body is not a JSON object', async () => {
    const { client } = stubHttp(async () => ({
      status: 200,
      headers: {},
      body: '[1,2,3]',
      url: 'https://api.github.com/repos/o/r'
    }))

    await expect(new GitHubService({ httpClient: client }).getRepository('o', 'r')).rejects.toThrow(
      'malformed response'
    )
  })
})

describe('GitHubService getLatestReleaseWithPackageInfo', () => {
  it('returns null when no release matches', async () => {
    const { client } = stubHttp(async () => jsonResponse([]))
    const service = new GitHubService({ httpClient: client })

    expect(await service.getLatestReleaseWithPackageInfo('o', 'r')).toBeNull()
  })

  it('selects the architecture-matching asset and exposes its name, url and release date', async () => {
    const { client } = stubHttp(async () =>
      jsonResponse([
        releaseJson({
          tag_name: 'v1.0.0',
          published_at: '2026-01-02T03:04:05Z',
          assets: [assetJson('app-amd64.deb'), assetJson('app-arm64.deb')]
        })
      ])
    )
    const service = new GitHubService({ httpClient: client })

    const info = await service.getLatestReleaseWithPackageInfo('o', 'r', {
      architectures: ['arm64']
    })

    expect(info?.packageName).toBe('app-arm64.deb')
    expect(info?.downloadUrl).toBe('https://example.com/app-arm64.deb')
    expect(info?.release.tagName).toBe('v1.0.0')
    expect(info?.releaseDate).toBe('2026-01-02T03:04:05.000Z')
  })

  it('falls back to the first asset when no architecture filter is set', async () => {
    const { client } = stubHttp(async () =>
      jsonResponse([
        releaseJson({
          tag_name: 'v1.0.0',
          assets: [assetJson('first.deb'), assetJson('second.deb')]
        })
      ])
    )
    const service = new GitHubService({ httpClient: client })

    const info = await service.getLatestReleaseWithPackageInfo('o', 'r')

    expect(info?.packageName).toBe('first.deb')
  })

  it('prefers the asset naming the installed package over the first asset', async () => {
    const { client } = stubHttp(async () =>
      jsonResponse([
        releaseJson({
          tag_name: 'v1.0.0',
          assets: [
            assetJson('clickhouse-client_26.10.5.57_amd64.deb'),
            assetJson('clickhouse-server_26.10.5.57_amd64.deb')
          ]
        })
      ])
    )
    const service = new GitHubService({ httpClient: client })

    const info = await service.getLatestReleaseWithPackageInfo('o', 'r', {
      installedPackageName: 'clickhouse-server'
    })

    expect(info?.packageName).toBe('clickhouse-server_26.10.5.57_amd64.deb')
  })

  it('returns null when no asset matches the requested architecture', async () => {
    const { client } = stubHttp(async () =>
      jsonResponse([releaseJson({ tag_name: 'v1.0.0', assets: [assetJson('app-riscv64.deb')] })])
    )
    const service = new GitHubService({ httpClient: client })

    const info = await service.getLatestReleaseWithPackageInfo('o', 'r', {
      architectures: ['arm64']
    })

    // getLatestRelease already narrows assets by architecture, so a release with
    // no matching asset yields no result rather than a fallback.
    expect(info).toBeNull()
  })
})

describe('GitHubService.searchRepositories', () => {
  function searchResponse(payload: unknown, headers: Record<string, string> = {}): HttpResponse {
    return {
      status: 200,
      headers,
      body: JSON.stringify(payload),
      url: 'https://api.github.com/search/repositories'
    }
  }

  it('sends the Authorization Bearer token from settings when configured', async () => {
    const { request, client } = stubHttp(async () => searchResponse({ total_count: 0, items: [] }))
    const service = new GitHubService({
      httpClient: client,
      getSettings: async () => ({ github_token: 'secret-token' })
    })

    await service.searchRepositories('pacstall')

    const [url, init] = request.mock.calls[0]
    expect(url).toContain('https://api.github.com/search/repositories?q=pacstall')
    expect(init?.headers?.['Authorization']).toBe('Bearer secret-token')
    expect(init?.headers?.['Accept']).toBe('application/vnd.github+json')
    expect(init?.headers?.['X-GitHub-Api-Version']).toBe('2022-11-28')
    expect(init?.signal).toBeInstanceOf(AbortSignal)
  })

  it('omits the Authorization header when no token is configured', async () => {
    const { request, client } = stubHttp(async () => searchResponse({ total_count: 0, items: [] }))
    const service = new GitHubService({ httpClient: client, getSettings: async () => ({}) })

    await service.searchRepositories('pacstall')

    const [, init] = request.mock.calls[0]
    expect(init?.headers?.['Authorization']).toBeUndefined()
  })

  it('encodes the query and appends sort/order/per_page/page parameters', async () => {
    const { request, client } = stubHttp(async () => searchResponse({ total_count: 0, items: [] }))
    const service = new GitHubService({ httpClient: client })

    await service.searchRepositories('hello world', {
      sort: 'stars',
      order: 'desc',
      perPage: 25,
      page: 3
    })

    const [url] = request.mock.calls[0]
    expect(url).toBe(
      'https://api.github.com/search/repositories?q=hello%20world' +
        '&sort=stars&order=desc&per_page=25&page=3'
    )
  })

  it('parses the search result through parseRepoSearch', async () => {
    const { client } = stubHttp(async () =>
      searchResponse({
        total_count: 1,
        incomplete_results: false,
        items: [
          {
            full_name: 'pacstall/pacstall',
            description: 'An AUR-inspired package manager',
            stargazers_count: 1200,
            language: 'Shell',
            license: { spdx_id: 'GPL-3.0', name: 'GNU General Public License v3.0' },
            default_branch: 'develop',
            html_url: 'https://github.com/pacstall/pacstall',
            updated_at: '2026-01-01T00:00:00Z'
          }
        ]
      })
    )
    const service = new GitHubService({ httpClient: client })

    const result = await service.searchRepositories('pacstall')

    expect(result.total_count).toBe(1)
    expect(result.items).toHaveLength(1)
    expect(result.items[0].full_name).toBe('pacstall/pacstall')
    expect(result.items[0].license?.spdx_id).toBe('GPL-3.0')
  })

  it('maps a 403 to a GitHubRateLimitError carrying the rate-limit headers', async () => {
    const { client } = stubHttp(async () => ({
      status: 403,
      headers: {
        'retry-after': '60',
        'x-ratelimit-reset': '1767225600',
        'x-ratelimit-remaining': '0'
      },
      body: JSON.stringify({ message: 'API rate limit exceeded' }),
      url: 'https://api.github.com/search/repositories'
    }))
    const service = new GitHubService({ httpClient: client, maxRetries: 0 })

    const error = await service.searchRepositories('pacstall').catch((err: unknown) => err)

    expect(error).toBeInstanceOf(GitHubRateLimitError)
    const rateLimit = error as GitHubRateLimitError
    expect(rateLimit.status).toBe(403)
    expect(rateLimit.retryAfter).toBe(60)
    expect(rateLimit.reset).toBe(1767225600)
    expect(rateLimit.remaining).toBe(0)
  })

  it('maps a 429 to a GitHubRateLimitError with absent headers as null', async () => {
    const { client } = stubHttp(async () => ({
      status: 429,
      headers: {},
      body: '',
      url: 'https://api.github.com/search/repositories'
    }))
    const service = new GitHubService({ httpClient: client, maxRetries: 0 })

    const error = await service.searchRepositories('pacstall').catch((err: unknown) => err)

    expect(error).toBeInstanceOf(GitHubRateLimitError)
    const rateLimit = error as GitHubRateLimitError
    expect(rateLimit.status).toBe(429)
    expect(rateLimit.retryAfter).toBeNull()
    expect(rateLimit.reset).toBeNull()
    expect(rateLimit.remaining).toBeNull()
  })

  it('throws a plain load failure for other non-200 statuses', async () => {
    const { client } = stubHttp(async () => ({
      status: 500,
      headers: {},
      body: 'boom',
      url: 'https://api.github.com/search/repositories'
    }))
    const service = new GitHubService({ httpClient: client })

    await expect(service.searchRepositories('pacstall')).rejects.toThrow(
      'Failed to search repositories: 500'
    )
  })
})

describe('GitHubService typed rate-limit propagation through public getters (T3)', () => {
  /** Epoch seconds one hour out: past any wait cap, so the request fails fast. */
  const resetEpoch = Math.floor(Date.now() / 1000) + 3600

  function rateLimited403(url: string, resource: string): HttpResponse {
    return {
      status: 403,
      headers: {
        'x-ratelimit-remaining': '0',
        'x-ratelimit-reset': String(resetEpoch),
        'x-ratelimit-resource': resource
      },
      body: JSON.stringify({ message: 'API rate limit exceeded' }),
      url
    }
  }

  it('getReleases surfaces GitHubRateLimitError with the reset preserved', async () => {
    const { client } = stubHttp(async () =>
      rateLimited403('https://api.github.com/repos/o/r/releases?per_page=100', 'core')
    )
    const service = new GitHubService({ httpClient: client, maxRetries: 0 })

    const error = await service.getReleases('o', 'r').catch((err: unknown) => err)

    expect(error).toBeInstanceOf(GitHubRateLimitError)
    const typed = error as GitHubRateLimitError
    expect(typed.reset).toBe(resetEpoch)
    expect(typed.message).toContain(`reset ${resetEpoch}`)
    // No token configured: the message names the request as anonymous so the
    // UI can suggest authenticating to raise the limit.
    expect(typed.message).toContain('anonymous')
  })

  it('getRepository surfaces GitHubRateLimitError with the reset preserved', async () => {
    const { client } = stubHttp(async () =>
      rateLimited403('https://api.github.com/repos/o/r', 'core')
    )
    const service = new GitHubService({ httpClient: client, maxRetries: 0 })

    const error = await service.getRepository('o', 'r').catch((err: unknown) => err)

    expect(error).toBeInstanceOf(GitHubRateLimitError)
    const typed = error as GitHubRateLimitError
    expect(typed.reset).toBe(resetEpoch)
    expect(typed.message).toContain(`reset ${resetEpoch}`)
    expect(typed.message).toContain('anonymous')
  })

  it('searchRepositories surfaces GitHubRateLimitError with the reset preserved', async () => {
    const { client } = stubHttp(async () =>
      rateLimited403('https://api.github.com/search/repositories', 'search')
    )
    const service = new GitHubService({
      httpClient: client,
      maxRetries: 0,
      searchMinIntervalMs: 0
    })

    const error = await service.searchRepositories('pacstall').catch((err: unknown) => err)

    expect(error).toBeInstanceOf(GitHubRateLimitError)
    const typed = error as GitHubRateLimitError
    expect(typed.reset).toBe(resetEpoch)
    expect(typed.message).toContain(`reset ${resetEpoch}`)
  })

  it('a plain 500 still throws the generic load-failure message', async () => {
    const { client } = stubHttp(async () => ({
      status: 500,
      headers: {},
      body: 'boom',
      url: 'https://api.github.com/repos/o/r'
    }))
    const service = new GitHubService({ httpClient: client })

    await expect(service.getReleases('o', 'r')).rejects.toThrow('Failed to load releases: 500')
    await expect(service.getRepository('o', 'r')).rejects.toThrow(
      'Failed to load repository: 500'
    )
    // Positive control: neither generic failure is a typed rate-limit error.
    const error = await service.getReleases('o', 'r').catch((err: unknown) => err)
    expect(error).not.toBeInstanceOf(GitHubRateLimitError)
  })
})

describe('GitHubService getGithubReleaseAssets', () => {
  /** A minimal classifier standing in for the installer's identifyAssetType. */
  function classify(name: string): InstallType | null {
    if (name.endsWith('.deb')) return InstallType.deb
    if (name.endsWith('.tar.gz')) return InstallType.binary
    return null
  }

  it('lists only installable assets, tagging each with its install type', async () => {
    const { client } = stubHttp(async () =>
      jsonResponse([
        releaseJson({
          tag_name: 'v1.2.0',
          published_at: '2026-03-04T05:06:07Z',
          assets: [
            assetJson('app-amd64.deb'),
            assetJson('app-linux.tar.gz'),
            assetJson('checksums.txt')
          ]
        })
      ])
    )
    const service = new GitHubService({ httpClient: client, identifyAssetType: classify })

    const result = await service.getGithubReleaseAssets('o', 'r')

    expect(result.tagName).toBe('v1.2.0')
    expect(result.publishedAt).toBe('2026-03-04T05:06:07.000Z')
    expect(result.assets).toEqual([
      {
        name: 'app-amd64.deb',
        size: 0,
        downloadUrl: 'https://example.com/app-amd64.deb',
        installType: InstallType.deb
      },
      {
        name: 'app-linux.tar.gz',
        size: 0,
        downloadUrl: 'https://example.com/app-linux.tar.gz',
        installType: InstallType.binary
      }
    ])
  })

  it('excludes prereleases unless requested', async () => {
    const { client } = stubHttp(async () =>
      jsonResponse([
        releaseJson({
          tag_name: 'v2.0.0-beta',
          prerelease: true,
          assets: [assetJson('app.deb')]
        }),
        releaseJson({ tag_name: 'v1.0.0', prerelease: false, assets: [assetJson('app.deb')] })
      ])
    )
    const service = new GitHubService({ httpClient: client, identifyAssetType: classify })

    expect((await service.getGithubReleaseAssets('o', 'r')).tagName).toBe('v1.0.0')
    expect(
      (await service.getGithubReleaseAssets('o', 'r', { includePrerelease: true })).tagName
    ).toBe('v2.0.0-beta')
  })

  it('returns a null tag and no assets when there is no usable release', async () => {
    const { client } = stubHttp(async () => jsonResponse([]))
    const service = new GitHubService({ httpClient: client, identifyAssetType: classify })

    expect(await service.getGithubReleaseAssets('o', 'r')).toEqual({
      tagName: null,
      assets: [],
      publishedAt: null
    })
  })

  it('reports matchedNames (incl. non-installable) and totalAssets for a filtered lookup', async () => {
    const { client } = stubHttp(async () =>
      jsonResponse([
        releaseJson({
          tag_name: 'v2.0.0',
          published_at: '2026-05-06T07:08:09Z',
          assets: [assetJson('app-amd64.deb'), assetJson('app.sha256'), assetJson('notes.txt')]
        })
      ])
    )
    const service = new GitHubService({ httpClient: client, identifyAssetType: classify })

    const result = await service.getGithubReleaseAssets('o', 'r', { assetFilterPattern: '*' })

    expect(result.tagName).toBe('v2.0.0')
    expect(result.publishedAt).toBe('2026-05-06T07:08:09.000Z')
    // Every glob-matched name is reported, installable or not.
    expect(result.matchedNames).toEqual(['app-amd64.deb', 'app.sha256', 'notes.txt'])
    expect(result.totalAssets).toBe(3)
    // Only the `.deb` is installable, so it is the sole asset option.
    expect(result.assets).toEqual([
      {
        name: 'app-amd64.deb',
        size: 0,
        downloadUrl: 'https://example.com/app-amd64.deb',
        installType: InstallType.deb
      }
    ])
  })

  it('narrows matchedNames to the glob matches while totalAssets stays the pre-filter count', async () => {
    const { client } = stubHttp(async () =>
      jsonResponse([
        releaseJson({
          tag_name: 'v2.0.0',
          assets: [assetJson('app-amd64.deb'), assetJson('app.sha256'), assetJson('notes.txt')]
        })
      ])
    )
    const service = new GitHubService({ httpClient: client, identifyAssetType: classify })

    const result = await service.getGithubReleaseAssets('o', 'r', { assetFilterPattern: '*.deb' })

    expect(result.matchedNames).toEqual(['app-amd64.deb'])
    expect(result.totalAssets).toBe(3)
  })

  it('returns no match for a filtered lookup that matches nothing', async () => {
    const { client } = stubHttp(async () =>
      jsonResponse([releaseJson({ tag_name: 'v1.0.0', assets: [assetJson('app-amd64.deb')] })])
    )
    const service = new GitHubService({ httpClient: client, identifyAssetType: classify })

    expect(await service.getGithubReleaseAssets('o', 'r', { assetFilterPattern: '*.rpm' })).toEqual(
      {
        tagName: null,
        assets: [],
        publishedAt: null
      }
    )
  })

  it('rejects an invalid owner or repo before issuing a request', async () => {
    const { request, client } = stubHttp(async () => jsonResponse([]))
    const service = new GitHubService({ httpClient: client, identifyAssetType: classify })

    await expect(service.getGithubReleaseAssets('', 'r')).rejects.toThrow(/owner/)
    await expect(service.getGithubReleaseAssets('o', 'a/b')).rejects.toThrow(/name/)
    expect(request).not.toHaveBeenCalled()
  })
})

describe('GitHubService filterAssets dialog default glob-plus-arch combo', () => {
  /**
   * The production classifier behind the service adapter, so the
   * app-matched-binary differential (binary with app, null without) is the
   * real one rather than a stubbed copy of it.
   */
  const installer = new InstallerService()

  function classify(filename: string, app?: TrackedApp | null): InstallType | null {
    return installer.identifyAssetType(filename, { app: app ?? null })
  }

  function service(): GitHubService {
    return new GitHubService({
      httpClient: stubHttp(async () => {
        throw new Error('HTTP must not be called by this test')
      }).client,
      identifyAssetType: classify
    })
  }

  function trackedApp(repoName: string, displayName: string): TrackedApp {
    return new TrackedApp({
      repoOwner: 'o',
      repoName,
      displayName,
      createdAt: new Date('2026-01-01T00:00:00Z')
    })
  }

  /** The add/edit dialog seeds `*<arch>*` plus `[<arch>]` by default. */
  const defaultCombo = { assetFilterPattern: '*amd64*', architectures: ['amd64'] }

  it('retains the bare taskwire binary and the AppImage under the default combo with app', () => {
    const release = createRelease({
      assets: [
        createAsset('taskwire'),
        createAsset('Taskwire-x86_64.AppImage'),
        createAsset('taskwire-darwin-amd64.tar.gz'),
        createAsset('Taskwire-2.0.1.flatpak')
      ]
    })

    const result = service().filterAssets(release, {
      ...defaultCombo,
      app: trackedApp('taskwire', 'Taskwire')
    })

    expect(result.map((asset) => asset.name)).toEqual(['taskwire', 'Taskwire-x86_64.AppImage'])
  })

  it('drops the bare binary without app but keeps the alias-matched AppImage', () => {
    const release = createRelease({
      assets: [createAsset('taskwire'), createAsset('Taskwire-x86_64.AppImage')]
    })

    const result = service().filterAssets(release, { ...defaultCombo })

    expect(result.map((asset) => asset.name)).toEqual(['Taskwire-x86_64.AppImage'])
  })

  it('retains prock.x86_64 under the default combo with app', () => {
    const release = createRelease({ assets: [createAsset('prock.x86_64')] })

    const result = service().filterAssets(release, {
      ...defaultCombo,
      app: trackedApp('prock', 'prock')
    })

    expect(result.map((asset) => asset.name)).toEqual(['prock.x86_64'])
  })

  it('still excludes unrelated-arch assets under the default combo with app', () => {
    const release = createRelease({
      assets: [
        createAsset('taskwire'),
        createAsset('tool-arm64.deb'),
        createAsset('tool-arm64.tar.gz')
      ]
    })

    const result = service().filterAssets(release, {
      ...defaultCombo,
      app: trackedApp('taskwire', 'Taskwire')
    })

    expect(result.map((asset) => asset.name)).toEqual(['taskwire'])
  })

  it('keeps non-arch globs literal: a *.deb glob still drops the bare binary with app', () => {
    const release = createRelease({
      assets: [createAsset('taskwire'), createAsset('tool-amd64.deb')]
    })

    const result = service().filterAssets(release, {
      assetFilterPattern: '*.deb',
      architectures: ['amd64'],
      app: trackedApp('taskwire', 'Taskwire')
    })

    expect(result.map((asset) => asset.name)).toEqual(['tool-amd64.deb'])
  })
})

/**
 * The request-budget layer: conditional GETs (ETag/304), in-flight
 * coalescing, rate-limit tracking, bounded 403/429 backoff, token-aware search
 * cadence, and a bounded LRU/TTL response cache.
 *
 * Each criterion from `contracts/criteria-018.yaml` gets its own describe
 * block whose title matches the criteria's `-t` filter (`304`, `coalesc`,
 * `remaining`, `backoff`, `search`, `cache`). Absence assertions are always
 * paired with a positive control measured in the same test, so a vacuous
 * pattern cannot pass silently:
 *  - conditional: the 200 test proves the transport *is* called, then the 304
 *    test proves the second call is a conditional one that serves the cache;
 *  - coalescing: the same transport stub is invoked once for 1 call (control)
 *    and once for N concurrent calls (dedupe);
 *  - rate-limit: a remaining!==0 response is allowed through (control) before
 *    the remaining===0 case is asserted not to issue a second request;
 *  - backoff: the 200-after-N-429 path proves retries happen, the all-429 path
 *    proves they are capped;
 *  - search: each branch (token/no token) asserts the exact interval;
 *  - cache: the size cap is exercised by inserting beyond it.
 */

/** Races none: a real microtask flush lets in-flight promises settle a tick. */
function flush(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

/** A repository-metadata 200 response. */
function repoResponse(overrides: Record<string, unknown> = {}): HttpResponse {
  return {
    status: 200,
    headers: {},
    body: JSON.stringify({ full_name: 'o/r', stargazers_count: 5, ...overrides }),
    url: 'https://api.github.com/repos/o/r'
  }
}

describe('GitHubService conditional GET 304 (criteria 1)', () => {
  it('sends If-None-Match on the second call and serves the cached body on a 304 with a token', async () => {
    let call = 0
    const { request, client } = stubHttp(async (): Promise<HttpResponse> => {
      call += 1
      if (call === 1) {
        return {
          status: 200,
          headers: { etag: 'W/"abc123"', 'x-ratelimit-remaining': '4999' },
          body: JSON.stringify({ full_name: 'o/r' }),
          url: 'https://api.github.com/repos/o/r'
        }
      }
      return {
        status: 304,
        headers: { 'x-ratelimit-remaining': '4999' },
        body: '',
        url: 'https://api.github.com/repos/o/r'
      }
    })
    const service = new GitHubService({
      httpClient: client,
      // TTL 0: the stored entry is immediately stale, so the second call
      // revalidates with If-None-Match and receives the 304 under test.
      cacheTtlMs: 0,
      getSettings: async () => ({ github_token: 'secret-token' })
    })

    const first = await service.getRepository('o', 'r')
    const second = await service.getRepository('o', 'r')

    // Positive control: the first call issued a real request, the second too.
    expect(request).toHaveBeenCalledTimes(2)
    // The conditional header reached the transport on the second call only.
    expect(request.mock.calls[1][1]?.headers?.['If-None-Match']).toBe('W/"abc123"')
    expect(request.mock.calls[0][1]?.headers?.['If-None-Match']).toBeUndefined()
    // 304 resolves with the cached body.
    expect(second).toEqual(first)
    expect(second['full_name']).toBe('o/r')
  })

  it('sends If-Modified-Since when only Last-Modified is stored', async () => {
    let call = 0
    const { request, client } = stubHttp(async (): Promise<HttpResponse> => {
      call += 1
      if (call === 1) {
        return {
          status: 200,
          headers: { 'last-modified': 'Wed, 01 Jan 2026 00:00:00 GMT' },
          body: JSON.stringify({ full_name: 'o/r' }),
          url: 'https://api.github.com/repos/o/r'
        }
      }
      return { status: 304, headers: {}, body: '', url: 'https://api.github.com/repos/o/r' }
    })
    const service = new GitHubService({ httpClient: client, cacheTtlMs: 0 })

    await service.getRepository('o', 'r')
    await service.getRepository('o', 'r')

    expect(request.mock.calls[1][1]?.headers?.['If-Modified-Since']).toBe(
      'Wed, 01 Jan 2026 00:00:00 GMT'
    )
  })

  it('serves a TTL-fresh cached body without a conditional request', async () => {
    const { request, client } = stubHttp(async () =>
      repoResponse()
    )
    const service = new GitHubService({ httpClient: client, cacheTtlMs: 60_000 })

    await service.getRepository('o', 'r')
    await service.getRepository('o', 'r')

    // Fresh entry: only one transport call.
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('accounts an authenticated 304 as extra quota saved but an unauthenticated 304 as spent', async () => {
    // Both transports return identical 304s; only the token differs. The
    // tracked budget remaining after the second call reveals whether the 304
    // consumed a slot: authenticated saves it, unauthenticated spends it.
    async function remainingAfterSecondCall(token: string | null): Promise<number | null> {
      let call = 0
      const { client } = stubHttp(async (): Promise<HttpResponse> => {
        call += 1
        if (call === 1) {
          return {
            status: 200,
            headers: { etag: 'W/"x"', 'x-ratelimit-remaining': '10' },
            body: JSON.stringify({ full_name: 'o/r' }),
            url: 'https://api.github.com/repos/o/r'
          }
        }
        // A 304 does not carry x-ratelimit-remaining; the service must decide
        // from the request's Authorization header whether it consumed a slot.
        return { status: 304, headers: {}, body: '', url: 'https://api.github.com/repos/o/r' }
      })
      const service = new GitHubService({
        httpClient: client,
        cacheTtlMs: 0,
        getSettings: async () => (token === null ? {} : { github_token: token })
      })
      await service.getRepository('o', 'r')
      await service.getRepository('o', 'r')
      return service.getTrackedBudgetRemaining()
    }

    const unauth = await remainingAfterSecondCall(null)
    const auth = await remainingAfterSecondCall('secret-token')

    // Authenticated: 200 (-1) then 304 (-0) -> 9. Unauthenticated: both spend -> 8.
    expect(auth).toBe(9)
    expect(unauth).toBe(8)
    // The two branches must differ, proving the rule is actually applied.
    expect(auth).not.toBe(unauth)
  })
})

describe('GitHubService coalescing of concurrent GETs (criteria 2)', () => {
  it('coalesces two simultaneous getRepository calls into one transport request', async () => {
    let resolveTransport: (value: HttpResponse) => void = () => {}
    const { request, client } = stubHttp(
      () =>
        new Promise<HttpResponse>((resolve) => {
          resolveTransport = resolve
        })
    )
    const service = new GitHubService({ httpClient: client })

    // Positive control: fire one call and confirm the transport is the gate.
    const one = service.getRepository('o', 'r')
    await flush()
    expect(request).toHaveBeenCalledTimes(1)

    // A second identical call issued while the first is in flight joins it.
    const two = service.getRepository('o', 'r')
    await flush()
    expect(request).toHaveBeenCalledTimes(1)

    resolveTransport(repoResponse())
    const [a, b] = await Promise.all([one, two])

    expect(request).toHaveBeenCalledTimes(1)
    expect(a).toEqual(b)
    expect(a['full_name']).toBe('o/r')
  })

  it('does not coalesce distinct URLs', async () => {
    const { request, client } = stubHttp(async () => repoResponse())
    const service = new GitHubService({ httpClient: client })

    await Promise.all([service.getRepository('a', 'b'), service.getRepository('c', 'd')])

    expect(request).toHaveBeenCalledTimes(2)
  })
})

describe('GitHubService rate-limit remaining tracking (criteria 3)', () => {
  it('tracks x-ratelimit-remaining non-zero and allows the next request (positive control)', async () => {
    const { request, client } = stubHttp(async () => ({
      status: 200,
      headers: { 'x-ratelimit-remaining': '10', 'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 3600) },
      body: JSON.stringify([releaseJson()]),
      url: 'https://api.github.com/repos/o/r/releases?per_page=100'
    }))
    const service = new GitHubService({ httpClient: client })

    await service.getReleases('o', 'r')
    await service.getReleases('o', 'r', { perPage: 50 })

    expect(request).toHaveBeenCalledTimes(2)
  })

  it('does not issue a second getReleases request once remaining===0 and reset exceeds the wait cap', async () => {
    const resetEpoch = Math.floor(Date.now() / 1000) + 3600
    const { request, client } = stubHttp(async () => ({
      status: 200,
      headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(resetEpoch) },
      body: JSON.stringify([releaseJson()]),
      url: 'https://api.github.com/repos/o/r/releases?per_page=100'
    }))
    const service = new GitHubService({ httpClient: client })

    await service.getReleases('o', 'r')

    const error = await service.getReleases('o', 'r', { perPage: 50 }).catch((err: unknown) => err)

    expect(error).toBeInstanceOf(GitHubRateLimitError)
    expect((error as GitHubRateLimitError).reset).toBe(resetEpoch)
    // Never hammer: exactly the first request, none while exhausted.
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('does not issue a second getRepository request once remaining===0 and reset exceeds the wait cap', async () => {
    const resetEpoch = Math.floor(Date.now() / 1000) + 3600
    const { request, client } = stubHttp(async () => ({
      status: 200,
      headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(resetEpoch) },
      body: JSON.stringify({ full_name: 'o/r' }),
      url: 'https://api.github.com/repos/o/r'
    }))
    const service = new GitHubService({ httpClient: client, cacheTtlMs: 0 })

    await service.getRepository('o', 'r')

    const error = await service.getRepository('o', 'r').catch((err: unknown) => err)

    expect(error).toBeInstanceOf(GitHubRateLimitError)
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('waits until reset within the cap and then issues the request', async () => {
    vi.useFakeTimers()
    try {
      const now = Date.now()
      const resetEpoch = Math.floor(now / 1000) + 2 // 2s away, within a 5s cap
      let call = 0
      const { request, client } = stubHttp(async () => {
        call += 1
        return {
          status: 200,
          headers: {
            'x-ratelimit-remaining': call === 1 ? '0' : '1',
            'x-ratelimit-reset': String(resetEpoch)
          },
          body: JSON.stringify([releaseJson()]),
          url: 'https://api.github.com/repos/o/r/releases?per_page=100'
        }
      })
      const service = new GitHubService({
        httpClient: client,
        rateLimitWaitCapMs: 5000
      })

      await service.getReleases('o', 'r')
      const pending = service.getReleases('o', 'r', { perPage: 50 })
      // The second request is gated on the reset wait (reset-now+1s = 3s);
      // advance fake time past the cap-respecting wait.
      await vi.advanceTimersByTimeAsync(3100)
      await pending

      expect(request).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('tracks remaining for searchRepositories and refuses while exhausted', async () => {
    const resetEpoch = Math.floor(Date.now() / 1000) + 3600
    const { request, client } = stubHttp(async () => ({
      status: 200,
      // The response must name its bucket: /search responses report the
      // SEARCH bucket (resource: search), and only that counter is gated.
      headers: {
        'x-ratelimit-remaining': '0',
        'x-ratelimit-reset': String(resetEpoch),
        'x-ratelimit-resource': 'search'
      },
      body: JSON.stringify({ total_count: 0, items: [] }),
      url: 'https://api.github.com/search/repositories'
    }))
    const service = new GitHubService({ httpClient: client, searchMinIntervalMs: 0 })

    await service.searchRepositories('pacstall')

    const error = await service.searchRepositories('other').catch((err: unknown) => err)

    expect(error).toBeInstanceOf(GitHubRateLimitError)
    expect(request).toHaveBeenCalledTimes(1)
  })
})

describe('GitHubService bounded backoff on 403/429 (criteria 4)', () => {
  it('retries an authenticated 429 honouring Retry-After and succeeds under the cap', async () => {
    vi.useFakeTimers()
    try {
      let call = 0
      const { request, client } = stubHttp(async (): Promise<HttpResponse> => {
        call += 1
        if (call <= 3) {
          return {
            status: 429,
            headers: { 'retry-after': '1' },
            body: '',
            url: 'https://api.github.com/search/repositories'
          }
        }
        return {
          status: 200,
          headers: {},
          body: JSON.stringify({ total_count: 0, items: [] }),
          url: 'https://api.github.com/search/repositories'
        }
      })
      const service = new GitHubService({
        httpClient: client,
        maxRetries: 5,
        // A configured token keeps the request on the authenticated path, which
        // is the only path that still retries (an anonymous request fails fast).
        getSettings: async () => ({ github_token: '[REDACTED]' })
      })

      const pending = service.searchRepositories('pacstall')
      // Advance past the accumulated backoff waits (1s, 2s, 4s).
      await vi.advanceTimersByTimeAsync(1000)
      await vi.advanceTimersByTimeAsync(2000)
      await vi.advanceTimersByTimeAsync(4000)
      const result = await pending

      expect(request).toHaveBeenCalledTimes(4)
      expect(result.total_count).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('caps retries: six consecutive 429s on an authenticated request throw GitHubRateLimitError after at most maxRetries attempts', async () => {
    vi.useFakeTimers()
    try {
      const { request, client } = stubHttp(async () => ({
        status: 429,
        headers: { 'retry-after': '1' },
        body: '',
        url: 'https://api.github.com/search/repositories'
      }))
      const service = new GitHubService({
        httpClient: client,
        maxRetries: 5,
        getSettings: async () => ({ github_token: '[REDACTED]' })
      })

      const pending = service.searchRepositories('pacstall')
      // Do not attach a handler before advancing; suppress the transient
      // unhandled-rejection warning by capturing immediately.
      const captured = pending.catch((err: unknown) => err)
      await vi.advanceTimersByTimeAsync(60_000)
      const error = await captured

      expect(error).toBeInstanceOf(GitHubRateLimitError)
      // 1 initial attempt + 5 retries = 6, never an unbounded loop.
      expect(request).toHaveBeenCalledTimes(6)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('GitHubService anonymous rate-limit fail-fast (A2)', () => {
  const resetEpoch = Math.floor(Date.now() / 1000) + 3600
  const GUIDANCE = 'configure a token in Settings, or re-save it if the OS keyring changed'

  function rateLimited(status: number): HttpResponse {
    return {
      status,
      headers: {
        'retry-after': '60',
        'x-ratelimit-remaining': '0',
        'x-ratelimit-reset': String(resetEpoch),
        'x-ratelimit-resource': 'core'
      },
      body: JSON.stringify({ message: 'API rate limit exceeded' }),
      url: 'https://api.github.com/repos/o/r/releases?per_page=100'
    }
  }

  it('throws on the first anonymous 403 with zero retries', async () => {
    const { request, client } = stubHttp(async () => rateLimited(403))
    const service = new GitHubService({ httpClient: client, maxRetries: 5 })

    const error = await service.getReleases('o', 'r').catch((err: unknown) => err)

    expect(error).toBeInstanceOf(GitHubRateLimitError)
    // Fail fast: a single transport call, no backoff retries for an anon request.
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('fails fast the same way on a 429', async () => {
    const { request, client } = stubHttp(async () => rateLimited(429))
    const service = new GitHubService({ httpClient: client, maxRetries: 5 })

    const error = await service.getReleases('o', 'r').catch((err: unknown) => err)

    expect(error).toBeInstanceOf(GitHubRateLimitError)
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('positive control: the same 403 IS retried when the request is authenticated', async () => {
    vi.useFakeTimers()
    try {
      let call = 0
      const { request, client } = stubHttp(async (): Promise<HttpResponse> => {
        call += 1
        // First attempt 403, retry also 403: the loop must run maxRetries+1 times.
        return { ...rateLimited(403), headers: { 'retry-after': '1' } }
      })
      const service = new GitHubService({
        httpClient: client,
        maxRetries: 2,
        getSettings: async () => ({ github_token: '[REDACTED]' })
      })

      const captured = service.getReleases('o', 'r').catch((err: unknown) => err)
      await vi.advanceTimersByTimeAsync(5000)
      const error = await captured

      expect(error).toBeInstanceOf(GitHubRateLimitError)
      // 1 initial + 2 retries: bounded retry is retained for authenticated calls.
      expect(request).toHaveBeenCalledTimes(3)
      expect(call).toBe(3)
    } finally {
      vi.useRealTimers()
    }
  })

  it('carries authState=anon and the reset timestamp', async () => {
    const { client } = stubHttp(async () => rateLimited(403))
    const service = new GitHubService({ httpClient: client, maxRetries: 5 })

    const error = (await service.getReleases('o', 'r').catch(
      (err: unknown) => err
    )) as GitHubRateLimitError

    expect(error.authState).toBe('anon')
    expect(error.reset).toBe(resetEpoch)
  })

  it('message contains the stable anonymous token and the generic keyring-aware guidance', async () => {
    const { client } = stubHttp(async () => rateLimited(403))
    const service = new GitHubService({ httpClient: client, maxRetries: 5 })

    const error = (await service.getReleases('o', 'r').catch(
      (err: unknown) => err
    )) as GitHubRateLimitError

    // Locked contract A2->A3b: the renderer detects this exact substring.
    expect(error.message).toContain('anonymous')
    // Generic remedy covering both a missing token and an undecryptable keyring.
    expect(error.message).toContain(GUIDANCE)
  })

  it('does not distinguish missing-token vs undecryptable in the message', async () => {
    const { client } = stubHttp(async () => rateLimited(403))
    const service = new GitHubService({ httpClient: client, maxRetries: 5 })

    const error = (await service.getReleases('o', 'r').catch(
      (err: unknown) => err
    )) as GitHubRateLimitError

    // Positive control: the one unified remedy IS present, so the absence checks
    // below prove the message is generic rather than empty.
    expect(error.message).toContain(GUIDANCE)
    // github-service cannot see why the token is absent, so it must not claim a
    // specific cause; that distinction lives in A1's console.error + hasToken.
    expect(error.message).not.toContain('undecryptable')
    expect(error.message).not.toContain('no token stored')
  })

  it('authenticated rate-limit errors omit the anonymous guidance and carry authState=auth', async () => {
    const { client } = stubHttp(async () => rateLimited(403))
    const service = new GitHubService({
      httpClient: client,
      maxRetries: 0,
      getSettings: async () => ({ github_token: '[REDACTED]' })
    })

    const error = (await service.getReleases('o', 'r').catch(
      (err: unknown) => err
    )) as GitHubRateLimitError

    expect(error).toBeInstanceOf(GitHubRateLimitError)
    expect(error.authState).toBe('auth')
    expect(error.message).toContain('authenticated')
    expect(error.message).not.toContain(GUIDANCE)
  })
})


describe('GitHubService search cadence (criteria 5)', () => {
  it('delays the second search by at least 6000 ms when unauthenticated', async () => {
    vi.useFakeTimers()
    try {
      const { request, client } = stubHttp(async () => ({
        status: 200,
        headers: {},
        body: JSON.stringify({ total_count: 0, items: [] }),
        url: 'https://api.github.com/search/repositories'
      }))
      const service = new GitHubService({ httpClient: client, getSettings: async () => ({}) })

      await service.searchRepositories('first')
      const second = service.searchRepositories('second', { page: 2 })

      // 5.9s is not enough; the call is still gated.
      await vi.advanceTimersByTimeAsync(5999)
      expect(request).toHaveBeenCalledTimes(1)

      await vi.advanceTimersByTimeAsync(1)
      await second

      expect(request).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('delays the second search by at least 2000 ms when authenticated', async () => {
    vi.useFakeTimers()
    try {
      const { request, client } = stubHttp(async () => ({
        status: 200,
        headers: {},
        body: JSON.stringify({ total_count: 0, items: [] }),
        url: 'https://api.github.com/search/repositories'
      }))
      const service = new GitHubService({
        httpClient: client,
        getSettings: async () => ({ github_token: 'secret-token' })
      })

      await service.searchRepositories('first')
      const second = service.searchRepositories('second', { page: 2 })

      await vi.advanceTimersByTimeAsync(1999)
      expect(request).toHaveBeenCalledTimes(1)

      await vi.advanceTimersByTimeAsync(1)
      await second

      expect(request).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not gate non-search requests by the search interval', async () => {
    const { request, client } = stubHttp(async () => repoResponse())
    const service = new GitHubService({ httpClient: client })

    await service.getRepository('o', 'r')
    await service.getRepository('o', 'r2')

    // Two calls back-to-back, no 6s gate.
    expect(request).toHaveBeenCalledTimes(2)
  })
})

/**
 * Per-resource budget accounting (`x-ratelimit-resource`). /search responses
 * report the strict SEARCH bucket (10/min anon) while /repos responses report
 * CORE (60/h anon); folding both into one counter gates the wrong numbers.
 *
 * Mutation falsification each assertion is paired with:
 *  - separation test: re-adding `budget[state]` with no resource key (the old
 *    shared counter) makes the cross-check assertion red;
 *  - awaitBudget selection: dropping the resource argument (always 'core')
 *    makes the exhausted-search case issue a second request;
 *  - message test: the fixed 'search' wording makes the resource/path assertion
 *    red.
 */
describe('GitHubService per-resource rate-limit budgets (criteria 7)', () => {
  /** Epoch seconds one hour out: beyond every test's wait cap. */
  function farReset(): number {
    return Math.floor(Date.now() / 1000) + 3600
  }

  function searchOk(remaining: number, resource: string | null = 'search'): HttpResponse {
    const headers: Record<string, string> = {
      'x-ratelimit-limit': '10',
      'x-ratelimit-remaining': String(remaining),
      'x-ratelimit-reset': String(farReset())
    }
    if (resource !== null) headers['x-ratelimit-resource'] = resource
    return {
      status: 200,
      headers,
      body: JSON.stringify({ total_count: 0, items: [] }),
      url: 'https://api.github.com/search/repositories'
    }
  }

  function coreOk(remaining: number, resource: string | null = 'core'): HttpResponse {
    const headers: Record<string, string> = {
      'x-ratelimit-limit': '60',
      'x-ratelimit-remaining': String(remaining),
      'x-ratelimit-reset': String(farReset())
    }
    if (resource !== null) headers['x-ratelimit-resource'] = resource
    return { status: 200, headers, body: JSON.stringify([releaseJson()]), url: 'https://api.github.com/repos/o/r/releases?per_page=100' }
  }

  /** A repository-metadata 200 charged to the CORE bucket. */
  function repoOk(remaining: number, resource: string | null = 'core'): HttpResponse {
    const headers: Record<string, string> = {
      'x-ratelimit-limit': '60',
      'x-ratelimit-remaining': String(remaining),
      'x-ratelimit-reset': String(farReset())
    }
    if (resource !== null) headers['x-ratelimit-resource'] = resource
    return {
      status: 200,
      headers,
      body: JSON.stringify({ full_name: 'o/r', stargazers_count: 5 }),
      url: 'https://api.github.com/repos/o/r'
    }
  }

  it('keeps each budget on its own resource: a search response cannot exhaust the core budget and a core response cannot exhaust the search budget', async () => {
    // Core always reports 5 core slots left; the first search reports one
    // search slot left and later searches report 0. Under a shared counter the
    // core request would exhaust the search gate (5 → 4 → … → 0) long before
    // the stub's own search count does.
    let searches = 0
    const { request, client } = stubHttp(async (url: string): Promise<HttpResponse> => {
      if (url.includes('/search/')) {
        searches += 1
        return searchOk(searches === 1 ? 1 : 0)
      }
      if (url.includes('/releases')) return coreOk(5)
      return repoOk(5)
    })
    const service = new GitHubService({ httpClient: client, searchMinIntervalMs: 0 })

    // Direction 1: core responses must leave the search bucket alone, so the
    // first search sees its own 1 slot and runs.
    await service.getReleases('o', 'r')
    await service.getReleases('o', 'r', { perPage: 50 })
    await service.getReleases('o', 'r', { perPage: 25 })
    expect(await service.searchRepositories('q1')).toBeDefined()
    expect(request).toHaveBeenCalledTimes(4)

    // Direction 2: the search response's remaining (now 0, resource search)
    // must leave the core bucket at its own remaining, so a core request
    // still proceeds.
    const repo = await service.getRepository('o', 'r')
    expect(repo['full_name']).toBe('o/r')
    const coreCalls = request.mock.calls.filter(([url]) => !url.includes('/search/'))
    expect(coreCalls).toHaveLength(4)
  })

  it('proceeds with a core request while only the search budget is exhausted', async () => {
    const { request, client } = stubHttp(async (url: string): Promise<HttpResponse> => {
      if (url.includes('/search/')) return searchOk(0)
      return repoOk(59)
    })
    const service = new GitHubService({ httpClient: client, searchMinIntervalMs: 0 })

    await service.searchRepositories('q')
    const error = await service.searchRepositories('q2').catch((err: unknown) => err)
    expect(error).toBeInstanceOf(GitHubRateLimitError)

    // The exhausted SEARCH bucket must not gate a core request.
    const repo = await service.getRepository('o', 'r')
    expect(repo['full_name']).toBe('o/r')

    const coreCalls = request.mock.calls.filter(([url]) => !url.includes('/search/'))
    expect(coreCalls).toHaveLength(1)
  })

  it('names the real resource and URL path in a non-search 403 message', async () => {
    const { client } = stubHttp(async () => ({
      status: 403,
      headers: {
        'x-ratelimit-remaining': '0',
        'x-ratelimit-reset': String(farReset()),
        'x-ratelimit-resource': 'core'
      },
      body: JSON.stringify({ message: 'API rate limit exceeded' }),
      url: 'https://api.github.com/repos/o/r/releases?per_page=30'
    }))
    const service = new GitHubService({ httpClient: client, maxRetries: 0 })

    const error = await service.getReleases('o', 'r', { perPage: 30 }).catch((err: unknown) => err)

    expect(error).toBeInstanceOf(GitHubRateLimitError)
    const message = (error as GitHubRateLimitError).message
    expect(message).toContain('GitHub core rate limit exceeded')
    expect(message).toContain('/repos/o/r/releases')
    expect(message).not.toContain('search rate limit exceeded')
    // Existing hints survive the message change.
    expect(message).toContain('status 403')
    expect(message).toMatch(/reset \d+/)
  })
})

describe('GitHubService bounded response cache (criteria 6)', () => {
  it('evicts entries beyond the configured cap (LRU)', async () => {
    const { client } = stubHttp(async () => repoResponse())
    const service = new GitHubService({
      httpClient: client,
      cacheTtlMs: 60_000,
      maxCacheEntries: 5
    })

    // 20 distinct URLs against a cap of 5: only the 5 most recent survive.
    for (let i = 0; i < 20; i += 1) {
      await service.getRepository('o', `r${i}`)
    }

    expect(service.getCacheSize()).toBeLessThanOrEqual(5)
    // Positive control: entries are actually stored (not all evicted to 0).
    expect(service.getCacheSize()).toBe(5)
  })

  it('expires an entry after its TTL and re-requests', async () => {
    vi.useFakeTimers()
    try {
      const { request, client } = stubHttp(async () => repoResponse())
      const service = new GitHubService({ httpClient: client, cacheTtlMs: 1000 })

      await service.getRepository('o', 'r')
      await service.getRepository('o', 'r')
      expect(request).toHaveBeenCalledTimes(1)

      await vi.advanceTimersByTimeAsync(1500)
      await service.getRepository('o', 'r')

      // TTL expired: a fresh transport call (conditional or not).
      expect(request).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })
})

/**
 * The N=1 FIFO core pacer: core requests are serialised so a queued call sees
 * the slot an earlier call already reserved (decrement-before-send), which stops
 * N concurrent distinct-URL calls from all passing `remaining > 0` and
 * overshooting the budget. Identical-URL coalescing and the search cadence tail
 * are preserved.
 *
 * Mutation falsification each assertion is paired with:
 *  - serialisation: dropping the core tail lets every concurrent call reach the
 *    transport, so `maxActive` climbs above 1 and the transport call count
 *    exceeds the budget;
 *  - decrement-before-send: moving the spend back after the transport lets the
 *    queued calls all pass the gate, so the transport call count exceeds the
 *    budget;
 *  - within-cap wait: the far-reset case throwing instead of waiting would make
 *    the second request never issue (request count stuck at 1);
 *  - coalescing: removing the inFlight map would issue two transports for the
 *    same URL.
 */
describe('GitHubService core FIFO pacer (criteria 1-4)', () => {
  function farReset(): number {
    return Math.floor(Date.now() / 1000) + 3600
  }

  it('serializes N concurrent distinct-URL core calls and never spends beyond the budget', async () => {
    const resetEpoch = farReset()
    // A tiny shared budget the responses walk down to zero; the service must
    // never issue more transports than the budget allows.
    let budget = 2
    let active = 0
    let maxActive = 0
    const { request, client } = stubHttp(async (): Promise<HttpResponse> => {
      active += 1
      maxActive = Math.max(maxActive, active)
      // Yield so an unserialized overlap would be observable.
      await flush()
      active -= 1
      const after = budget - 1
      budget = Math.max(0, after)
      return {
        status: 200,
        headers: {
          'x-ratelimit-remaining': String(Math.max(0, after)),
          'x-ratelimit-reset': String(resetEpoch)
        },
        body: JSON.stringify({ full_name: 'o/r' }),
        url: 'https://api.github.com/repos/o/r'
      }
    })
    const service = new GitHubService({ httpClient: client })

    const results = await Promise.allSettled(
      Array.from({ length: 5 }, (_, i) => service.getRepository('o', `r${i}`))
    )

    // Positive control: at most one core request is ever in flight.
    expect(maxActive).toBe(1)
    // Budget of 2: exactly two transports, the rest fail fast at the gate.
    expect(request).toHaveBeenCalledTimes(2)
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(2)
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(3)
    // Every refused call is the typed rate-limit error, and the budget never
    // went negative.
    for (const r of results) {
      if (r.status === 'rejected') expect(r.reason).toBeInstanceOf(GitHubRateLimitError)
    }
    expect(service.getTrackedBudgetRemaining()).toBe(0)
  })

  it('waits for x-ratelimit-reset within the cap then issues the queued core request', async () => {
    vi.useFakeTimers()
    try {
      const now = Date.now()
      const resetEpoch = Math.floor(now / 1000) + 2 // 2s away, within a 5s cap
      let call = 0
      const { request, client } = stubHttp(async (): Promise<HttpResponse> => {
        call += 1
        return {
          status: 200,
          headers: {
            'x-ratelimit-remaining': call === 1 ? '0' : '5',
            'x-ratelimit-reset': String(resetEpoch)
          },
          body: JSON.stringify({ full_name: 'o/r' }),
          url: 'https://api.github.com/repos/o/r'
        }
      })
      const service = new GitHubService({ httpClient: client, rateLimitWaitCapMs: 5000 })

      await service.getRepository('o', 'r')
      const pending = service.getRepository('o', 'r2')

      // Not yet: the queued call is gated on the reset wait (~3s).
      await vi.advanceTimersByTimeAsync(1000)
      expect(request).toHaveBeenCalledTimes(1)

      // Past the reset wait: the queued request issues.
      await vi.advanceTimersByTimeAsync(2100)
      await pending

      expect(request).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('throws GitHubRateLimitError naming the reset when the wait exceeds the cap', async () => {
    const resetEpoch = farReset()
    const { request, client } = stubHttp(async (): Promise<HttpResponse> => ({
      status: 200,
      headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(resetEpoch) },
      body: JSON.stringify({ full_name: 'o/r' }),
      url: 'https://api.github.com/repos/o/r'
    }))
    const service = new GitHubService({ httpClient: client })

    await service.getRepository('o', 'r')
    const error = await service.getRepository('o', 'r2').catch((err: unknown) => err)

    expect(error).toBeInstanceOf(GitHubRateLimitError)
    expect((error as GitHubRateLimitError).message).toContain(`reset ${resetEpoch}`)
    expect((error as GitHubRateLimitError).reset).toBe(resetEpoch)
    // Never hammer while exhausted.
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('still coalesces identical-URL core calls into one request', async () => {
    let resolveTransport: (value: HttpResponse) => void = () => {}
    const { request, client } = stubHttp(
      () =>
        new Promise<HttpResponse>((resolve) => {
          resolveTransport = resolve
        })
    )
    const service = new GitHubService({ httpClient: client })

    // Positive control: the first call reaches the transport.
    const one = service.getRepository('o', 'r')
    await flush()
    expect(request).toHaveBeenCalledTimes(1)

    // A second identical call joins the in-flight request.
    const two = service.getRepository('o', 'r')
    await flush()
    expect(request).toHaveBeenCalledTimes(1)

    resolveTransport(repoResponse())
    const [a, b] = await Promise.all([one, two])

    expect(request).toHaveBeenCalledTimes(1)
    expect(a).toEqual(b)
  })
})

/**
 * T2: an invalid/expired token (401, or 403 with `{"message":"Bad credentials"}`)
 * must not be assumed to spend the 5000/h authenticated budget. The service marks
 * the token rejected for the rest of the process, retries the current request once
 * unauthenticated against the anon budget, and never loops. Each assertion is
 * paired with a control: the first attempt's `Authorization` header proves the
 * token WAS sent before the downgrade, and the retry's absent header proves the
 * request was reissued without it.
 */
describe('GitHubService anon downgrade on an invalid token (T2)', () => {
  const BAD_CREDENTIALS = JSON.stringify({ message: 'Bad credentials' })

  it('retries unauthenticated and spends the anon budget when a token gets 401', async () => {
    let call = 0
    const { request, client } = stubHttp(async (): Promise<HttpResponse> => {
      call += 1
      if (call === 1) {
        return {
          status: 401,
          headers: {},
          body: BAD_CREDENTIALS,
          url: 'https://api.github.com/repos/o/r'
        }
      }
      return {
        status: 200,
        headers: {},
        body: JSON.stringify({ full_name: 'o/r' }),
        url: 'https://api.github.com/repos/o/r'
      }
    })
    const service = new GitHubService({
      httpClient: client,
      getSettings: async () => ({ github_token: 'secret-token' })
    })

    const result = await service.getRepository('o', 'r')

    expect(result['full_name']).toBe('o/r')
    expect(request).toHaveBeenCalledTimes(2)
    // Control: the token WAS sent on the first attempt, then omitted on the retry.
    expect(request.mock.calls[0][1]?.headers?.['Authorization']).toBe('Bearer secret-token')
    expect(request.mock.calls[1][1]?.headers?.['Authorization']).toBeUndefined()
    // Anon core seed (60) minus one spend = 59. Had the request stayed on the auth
    // budget it would have read 4999, so 59 proves the anon budget was spent.
    expect(service.getTrackedBudgetRemaining('core')).toBe(59)
  })

  it('downgrades the same way on a 403 with a Bad credentials body', async () => {
    let call = 0
    const { request, client } = stubHttp(async (): Promise<HttpResponse> => {
      call += 1
      if (call === 1) {
        return {
          status: 403,
          headers: {},
          body: BAD_CREDENTIALS,
          url: 'https://api.github.com/repos/o/r'
        }
      }
      return {
        status: 200,
        headers: {},
        body: JSON.stringify({ full_name: 'o/r' }),
        url: 'https://api.github.com/repos/o/r'
      }
    })
    const service = new GitHubService({
      httpClient: client,
      getSettings: async () => ({ github_token: 'secret-token' })
    })

    await service.getRepository('o', 'r')

    expect(request).toHaveBeenCalledTimes(2)
    expect(request.mock.calls[1][1]?.headers?.['Authorization']).toBeUndefined()
    expect(service.getTrackedBudgetRemaining('core')).toBe(59)
  })

  it('sends later requests straight to anon once a token has been rejected', async () => {
    const sentAuth: Array<string | undefined> = []
    let call = 0
    const { request, client } = stubHttp(async (url, init): Promise<HttpResponse> => {
      call += 1
      sentAuth.push(init?.headers?.['Authorization'])
      if (call === 1) {
        return { status: 401, headers: {}, body: BAD_CREDENTIALS, url }
      }
      return { status: 200, headers: {}, body: JSON.stringify({ full_name: 'o/r' }), url }
    })
    const service = new GitHubService({
      httpClient: client,
      getSettings: async () => ({ github_token: 'secret-token' })
    })

    await service.getRepository('o', 'r')
    await service.getRepository('o', 'r2')

    // Exactly one token attempt ever: the 401 first attempt, then anon-only.
    expect(sentAuth).toEqual(['Bearer secret-token', undefined, undefined])
    expect(request).toHaveBeenCalledTimes(3)
  })

  it('stops after one unauthenticated retry even if the retry is also rejected', async () => {
    const { request, client } = stubHttp(async (url): Promise<HttpResponse> => {
      return { status: 401, headers: {}, body: BAD_CREDENTIALS, url }
    })
    const service = new GitHubService({
      httpClient: client,
      getSettings: async () => ({ github_token: 'secret-token' })
    })

    const error = await service.getRepository('o', 'r').catch((err: unknown) => err)

    // The anon retry's 401 is returned as-is; no third attempt, no loop.
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toContain('401')
    expect(request).toHaveBeenCalledTimes(2)
    expect(request.mock.calls[1][1]?.headers?.['Authorization']).toBeUndefined()
  })

  it('never leaks the rejected token into debug logs or thrown errors', async () => {
    const logs: string[] = []
    let call = 0
    const { client } = stubHttp(async (url): Promise<HttpResponse> => {
      call += 1
      if (call === 1) {
        return { status: 401, headers: {}, body: BAD_CREDENTIALS, url }
      }
      return {
        status: 403,
        headers: {
          'x-ratelimit-remaining': '0',
          'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 3600)
        },
        body: JSON.stringify({ message: 'API rate limit exceeded' }),
        url
      }
    })
    const service = new GitHubService({
      httpClient: client,
      maxRetries: 0,
      getSettings: async () => ({ github_token: 'secret-token' }),
      debugLog: (_category, message) => {
        logs.push(message)
      }
    })

    const error = await service.getRepository('o', 'r').catch((err: unknown) => err)

    expect(error).toBeInstanceOf(GitHubRateLimitError)
    // Control: the downgrade path did log, so the absence check is non-vacuous.
    expect(logs.length).toBeGreaterThan(0)
    const corpus = [String((error as Error).message), ...logs].join('\n')
    expect(corpus).not.toContain('secret-token')
  })

  it('fails fast with the typed error when the anon fallback is also exhausted', async () => {
    const resetEpoch = Math.floor(Date.now() / 1000) + 3600
    let call = 0
    const { request, client } = stubHttp(async (url): Promise<HttpResponse> => {
      call += 1
      if (call === 1) {
        return { status: 401, headers: {}, body: BAD_CREDENTIALS, url }
      }
      return {
        status: 200,
        headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(resetEpoch) },
        body: JSON.stringify({ full_name: 'o/r' }),
        url
      }
    })
    const service = new GitHubService({
      httpClient: client,
      getSettings: async () => ({ github_token: 'secret-token' })
    })

    await service.getRepository('o', 'r')
    // Token already rejected and the anon core budget is now 0: the next call
    // must fail fast with the typed error instead of retrying the token or looping.
    const error = await service.getRepository('o', 'r2').catch((err: unknown) => err)

    expect(error).toBeInstanceOf(GitHubRateLimitError)
    expect(request).toHaveBeenCalledTimes(2)
  })
})

/**
 * Per-request auth-state diagnostics (d2). Every load() request emits exactly
 * one sink line naming the auth class, method, path and — when GitHub reports
 * it — the remaining budget. The token and Authorization header must never
 * appear: the auth class is the only credential signal the log carries.
 */
describe('GitHubService per-request auth-state logging (d2)', () => {
  function collectLogs(): { logs: string[]; debugLog: DebugLogSink } {
    const logs: string[] = []
    const debugLog: DebugLogSink = (_category, message, data) => {
      logs.push(data == null ? message : `${message} | ${JSON.stringify(data)}`)
    }
    return { logs, debugLog }
  }

  it('logs auth=anon with the method and path for an unauthenticated success', async () => {
    const { logs, debugLog } = collectLogs()
    const { client } = stubHttp(
      async (url): Promise<HttpResponse> => ({
        status: 200,
        headers: {},
        body: JSON.stringify({ full_name: 'o/r' }),
        url
      })
    )
    const service = new GitHubService({
      httpClient: client,
      debugLog,
      getSettings: async () => ({})
    })

    await service.getRepository('o', 'r')

    expect(logs).toHaveLength(1)
    expect(logs[0]).toContain('auth=anon')
    expect(logs[0]).toContain('method=GET')
    expect(logs[0]).toContain('path=/repos/o/r')
  })

  it('logs auth=auth and the x-ratelimit-remaining header when the response carries it', async () => {
    const { logs, debugLog } = collectLogs()
    const { client } = stubHttp(
      async (url): Promise<HttpResponse> => ({
        status: 200,
        headers: { 'x-ratelimit-remaining': '57' },
        body: JSON.stringify({ full_name: 'o/r' }),
        url
      })
    )
    const service = new GitHubService({
      httpClient: client,
      debugLog,
      getSettings: async () => ({ github_token: '[REDACTED]' })
    })

    await service.getRepository('o', 'r')

    expect(logs).toHaveLength(1)
    expect(logs[0]).toContain('auth=auth')
    expect(logs[0]).toContain('x-ratelimit-remaining=57')
  })

  it('omits x-ratelimit-remaining when the response has no such header', async () => {
    const { logs, debugLog } = collectLogs()
    const { client } = stubHttp(
      async (url): Promise<HttpResponse> => ({
        status: 200,
        headers: {},
        body: JSON.stringify({ full_name: 'o/r' }),
        url
      })
    )
    const service = new GitHubService({
      httpClient: client,
      debugLog,
      getSettings: async () => ({})
    })

    await service.getRepository('o', 'r')

    // Control: the line exists, so the absence check below is non-vacuous.
    expect(logs).toHaveLength(1)
    expect(logs[0]).not.toContain('x-ratelimit-remaining')
  })

  it('never writes the token or Authorization header into the log line', async () => {
    const { logs, debugLog } = collectLogs()
    const { client } = stubHttp(
      async (url): Promise<HttpResponse> => ({
        status: 200,
        headers: { 'x-ratelimit-remaining': '4999' },
        body: JSON.stringify({ full_name: 'o/r' }),
        url
      })
    )
    const service = new GitHubService({
      httpClient: client,
      debugLog,
      getSettings: async () => ({ github_token: 'test-token-d2' })
    })

    await service.getRepository('o', 'r')

    // Control: the line was emitted, so the negative assertions are non-vacuous.
    expect(logs).toHaveLength(1)
    const corpus = logs.join('\n')
    expect(corpus).not.toContain('test-token-d2')
    expect(corpus).not.toContain('Authorization')
    expect(corpus).not.toContain('Bearer')
  })

  it('logs the authenticated 429 line before throwing the typed rate-limit error', async () => {
    const { logs, debugLog } = collectLogs()
    const { client } = stubHttp(
      async (url): Promise<HttpResponse> => ({
        status: 429,
        headers: { 'x-ratelimit-remaining': '0' },
        body: JSON.stringify({ message: 'API rate limit exceeded' }),
        url
      })
    )
    const service = new GitHubService({
      httpClient: client,
      debugLog,
      maxRetries: 0,
      getSettings: async () => ({ github_token: '[REDACTED]' })
    })

    const error = await service.getRepository('o', 'r').catch((err: unknown) => err)

    expect(error).toBeInstanceOf(GitHubRateLimitError)
    expect(logs).toHaveLength(1)
    expect(logs[0]).toContain('auth=auth')
    expect(logs[0]).toContain('path=/repos/o/r')
    expect(logs[0]).toContain('x-ratelimit-remaining=0')
  })

  it('logs the anon fail-fast line before throwing on a 403', async () => {
    const { logs, debugLog } = collectLogs()
    const { client } = stubHttp(
      async (url): Promise<HttpResponse> => ({
        status: 403,
        headers: { 'x-ratelimit-remaining': '0' },
        body: JSON.stringify({ message: 'API rate limit exceeded' }),
        url
      })
    )
    const service = new GitHubService({
      httpClient: client,
      debugLog,
      getSettings: async () => ({})
    })

    const error = await service.getRepository('o', 'r').catch((err: unknown) => err)

    expect(error).toBeInstanceOf(GitHubRateLimitError)
    expect(logs).toHaveLength(1)
    expect(logs[0]).toContain('auth=anon')
    expect(logs[0]).toContain('x-ratelimit-remaining=0')
  })
})
