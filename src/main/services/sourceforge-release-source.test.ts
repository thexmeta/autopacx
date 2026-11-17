// SPDX-License-Identifier: MIT
// Copyright (c) 2024 PlebOne

import { describe, expect, it, vi } from 'vitest'
import { InstallType } from '@core/models/install-type'
import type { AssetClassifier } from '@core/release-selection'
import type { HttpClient, HttpRequestInit, HttpResponse } from './http'
import { GitHubReleaseSource, ReleaseSourceRegistry } from './release-source'
import type { ProjectReference } from './release-source'
import {
  SourceForgeReleaseSource,
  mapSourceforgeItemsToReleases
} from './sourceforge-release-source'
import type { GitHubLike } from './ports'

/**
 * The SourceForge adapter is driven through a stubbed `HttpClient` with inline
 * RSS fixtures — no network. The shared selection helpers
 * (`findLatestMatchingRelease`/`selectPackageInfo`/`installableAssets`) keep
 * their own coverage in `release-selection.test.ts`; here we assert the wiring
 * and the RSS -> Release mapping.
 */

const SF_REFERENCE: ProjectReference = { provider: 'sourceforge', owner: null, name: 'cudatext' }

/** A stub transport that records calls and always answers with `response`. */
function stubHttp(handler: (url: string, init?: HttpRequestInit) => Promise<HttpResponse>) {
  const request = vi.fn<(url: string, init?: HttpRequestInit) => Promise<HttpResponse>>(handler)
  const client: HttpClient = { request }
  return { request, client }
}

/** Answers every request with a fixed status/body. */
function stubResponse(status: number, body: string): ReturnType<typeof stubHttp> {
  return stubHttp(async () => ({
    status,
    headers: {},
    body,
    url: 'https://sourceforge.net/projects/cudatext/rss?path=/release/'
  }))
}

/** One `<item>`, modelled on the real feed (title is the project-relative path). */
function item(
  path: string,
  options: { size?: number; type?: string; pubDate?: string; link?: string } = {}
): string {
  const link = options.link ?? `https://sourceforge.net/projects/cudatext/files${path}/download`
  const attrs = [
    `url="${link}"`,
    options.size != null ? `filesize="${options.size}"` : '',
    options.type != null ? `type="${options.type}"` : ''
  ]
    .filter((attr) => attr.length > 0)
    .join(' ')
  const pubDate = options.pubDate != null ? `<pubDate>${options.pubDate}</pubDate>` : ''
  return `<item>
  <title>${path}</title>
  <link>${link}</link>
  ${pubDate}
  <media:content ${attrs}/>
</item>`
}

/** Wraps items in the RSS envelope the parser expects. */
function feed(...items: string[]): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:media="http://search.yahoo.com/mrss/" xmlns:files="http://sourceforge.net/api/file/">
  <channel>
    <title>cudatext files</title>
${items.join('\n')}
  </channel>
</rss>`
}

/** The two cudatext release versions, newest first, as the live feed orders them. */
const RELEASE_1_237_1_1_TAR = item('/release/1.237.1.1/cudatext-linux-qt6-amd64-1.237.1.1.tar.xz', {
  size: 4608872,
  type: 'application/x-xz',
  pubDate: 'Mon, 05 Oct 2026 16:50:14 UT'
})
const RELEASE_1_237_1_1_DEB = item('/release/1.237.1.1/cudatext_1.237.1.1_amd64.deb', {
  size: 5100000,
  type: 'application/vnd.debian.binary-package',
  pubDate: 'Mon, 05 Oct 2026 16:50:16 UT'
})
const RELEASE_1_237_0_0_TAR = item('/release/1.237.0.0/cudatext-linux-qt6-amd64-1.237.0.0.tar.xz', {
  size: 4600000,
  type: 'application/x-xz',
  pubDate: 'Fri, 02 Oct 2026 10:00:00 UT'
})

/** Recognises the two formats the fixtures carry; everything else is unknown. */
const classify: AssetClassifier = (name) => {
  if (name.endsWith('.deb')) return InstallType.deb
  if (name.endsWith('.tar.xz')) return InstallType.binary
  return null
}

/** A minimal GitHub stub, so the registry has its default provider registered. */
function githubStub(): GitHubLike {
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

function sourceWith(client: HttpClient): SourceForgeReleaseSource {
  return new SourceForgeReleaseSource({ httpClient: client, identifyAssetType: classify })
}

describe('SourceForgeReleaseSource — discovery', () => {
  it('identifies itself as the sourceforge provider', () => {
    expect(sourceWith(stubResponse(200, feed()).client).provider).toBe('sourceforge')
  })

  it('requests the path-scoped Files RSS with a descriptive User-Agent', async () => {
    const { request, client } = stubResponse(200, feed(RELEASE_1_237_1_1_TAR))

    await sourceWith(client).getLatestRelease(SF_REFERENCE)

    expect(request).toHaveBeenCalledTimes(1)
    const [url, init] = request.mock.calls[0]
    expect(url).toBe('https://sourceforge.net/projects/cudatext/rss?path=/release/')
    expect(init?.headers?.['User-Agent']).toMatch(/^autopacx\//)
    expect(init?.signal).toBeInstanceOf(AbortSignal)
  })

  it('maps a project to a release grouped by /release/<ver>/ with its assets', async () => {
    const client = stubResponse(200, feed(RELEASE_1_237_1_1_TAR, RELEASE_1_237_1_1_DEB)).client

    const release = await sourceWith(client).getLatestRelease(SF_REFERENCE)

    expect(release?.tagName).toBe('1.237.1.1')
    expect(release?.assets.map((asset) => asset.name)).toEqual([
      'cudatext-linux-qt6-amd64-1.237.1.1.tar.xz',
      'cudatext_1.237.1.1_amd64.deb'
    ])
    const [tar] = release?.assets ?? []
    expect(tar.browserDownloadUrl).toBe(
      'https://sourceforge.net/projects/cudatext/files/release/1.237.1.1/cudatext-linux-qt6-amd64-1.237.1.1.tar.xz/download'
    )
    expect(tar.size).toBe(4608872)
    expect(tar.contentType).toBe('application/x-xz')
  })

  it('takes publishedAt as the latest pubDate in the group', async () => {
    const client = stubResponse(200, feed(RELEASE_1_237_1_1_TAR, RELEASE_1_237_1_1_DEB)).client

    const release = await sourceWith(client).getLatestRelease(SF_REFERENCE)

    expect(release?.publishedAt).toEqual(new Date('2026-10-05T16:50:16.000Z'))
  })

  it('returns the newest version group first (by publishedAt)', async () => {
    const client = stubResponse(200, feed(RELEASE_1_237_1_1_TAR, RELEASE_1_237_0_0_TAR)).client

    const release = await sourceWith(client).getLatestRelease(SF_REFERENCE)

    expect(release?.tagName).toBe('1.237.1.1')
  })

  it('picks the newest release by publishedAt even when the feed is out of order', async () => {
    // Older version listed first: feed order must not decide the pick.
    const client = stubResponse(200, feed(RELEASE_1_237_0_0_TAR, RELEASE_1_237_1_1_TAR)).client

    const release = await sourceWith(client).getLatestRelease(SF_REFERENCE)

    expect(release?.tagName).toBe('1.237.1.1')
    expect(release?.publishedAt).toEqual(new Date('2026-10-05T16:50:14.000Z'))
  })
})

describe('SourceForgeReleaseSource — shared filters', () => {
  it('applies the asset glob so only matching assets survive', async () => {
    const client = stubResponse(200, feed(RELEASE_1_237_1_1_TAR, RELEASE_1_237_1_1_DEB)).client

    const release = await sourceWith(client).getLatestRelease(SF_REFERENCE, {
      assetFilterPattern: '*.deb'
    })

    expect(release?.assets.map((asset) => asset.name)).toEqual(['cudatext_1.237.1.1_amd64.deb'])
  })

  it('applies the tag prefix to the derived version tag', async () => {
    const client = stubResponse(200, feed(RELEASE_1_237_1_1_TAR, RELEASE_1_237_0_0_TAR)).client

    const release = await sourceWith(client).getLatestRelease(SF_REFERENCE, {
      tagPrefix: '1.237.0'
    })

    expect(release?.tagName).toBe('1.237.0.0')
  })

  it('returns the latest release with its chosen package and date', async () => {
    const client = stubResponse(200, feed(RELEASE_1_237_1_1_TAR, RELEASE_1_237_1_1_DEB)).client

    const info = await sourceWith(client).getLatestReleaseWithPackageInfo(SF_REFERENCE)

    expect(info?.release.tagName).toBe('1.237.1.1')
    expect(info?.packageName).toBe('cudatext-linux-qt6-amd64-1.237.1.1.tar.xz')
    expect(info?.downloadUrl).toBe(
      'https://sourceforge.net/projects/cudatext/files/release/1.237.1.1/cudatext-linux-qt6-amd64-1.237.1.1.tar.xz/download'
    )
    expect(info?.releaseDate).toBe('2026-10-05T16:50:16.000Z')
  })

  it('prefers the asset naming the installed package', async () => {
    const client = stubResponse(200, feed(RELEASE_1_237_1_1_TAR, RELEASE_1_237_1_1_DEB)).client

    const info = await sourceWith(client).getLatestReleaseWithPackageInfo(SF_REFERENCE, {
      installedPackageName: 'cudatext_1.237'
    })

    // The tar.xz is first in the feed; only the installed-name preference can
    // move the pick to the deb.
    expect(info?.packageName).toBe('cudatext_1.237.1.1_amd64.deb')
  })

  it('yields no release when no asset matches the requested architecture', async () => {
    const armOnly = item('/release/1.237.1.1/cudatext-linux-gtk2-arm64-1.237.1.1.tar.xz', {
      size: 4500000,
      type: 'application/x-xz',
      pubDate: 'Mon, 05 Oct 2026 16:50:12 UT'
    })
    const client = stubResponse(200, feed(armOnly)).client

    const release = await sourceWith(client).getLatestRelease(SF_REFERENCE, {
      architectures: ['amd64']
    })

    expect(release).toBeNull()
  })

  it('lists installable assets with the filter preview fields', async () => {
    const client = stubResponse(200, feed(RELEASE_1_237_1_1_TAR, RELEASE_1_237_1_1_DEB)).client

    const assets = await sourceWith(client).listAssets(SF_REFERENCE, {
      assetFilterPattern: '*.deb'
    })

    expect(assets.tagName).toBe('1.237.1.1')
    expect(assets.assets).toEqual([
      {
        name: 'cudatext_1.237.1.1_amd64.deb',
        size: 5100000,
        downloadUrl:
          'https://sourceforge.net/projects/cudatext/files/release/1.237.1.1/cudatext_1.237.1.1_amd64.deb/download',
        installType: 'deb'
      }
    ])
    expect(assets.matchedNames).toEqual(['cudatext_1.237.1.1_amd64.deb'])
    expect(assets.totalAssets).toBe(2)
  })

  it('lists every installable asset when no filter is given', async () => {
    const client = stubResponse(200, feed(RELEASE_1_237_1_1_TAR, RELEASE_1_237_1_1_DEB)).client

    const assets = await sourceWith(client).listAssets(SF_REFERENCE)

    expect(assets.tagName).toBe('1.237.1.1')
    expect(assets.assets.map((asset) => asset.installType)).toEqual(['binary', 'deb'])
  })
})

describe('SourceForgeReleaseSource — empty, malformed and failing feeds', () => {
  it('yields no release for an RSS feed with no items', async () => {
    const client = stubResponse(200, feed()).client

    expect(await sourceWith(client).getLatestRelease(SF_REFERENCE)).toBeNull()
  })

  it('yields no release when no item lives under /release/', async () => {
    const client = stubResponse(
      200,
      feed(item('/addons/translations/translation.ja_JP.zip', { size: 12 }))
    ).client

    expect(await sourceWith(client).getLatestRelease(SF_REFERENCE)).toBeNull()
  })

  it('yields no release when every item is malformed', async () => {
    const client = stubResponse(
      200,
      feed('<item></item>', '<item><description>only</description></item>')
    ).client

    expect(await sourceWith(client).getLatestRelease(SF_REFERENCE)).toBeNull()
  })

  it('surfaces a load failure for a non-200 response', async () => {
    const client = stubResponse(503, 'Service Unavailable').client

    await expect(sourceWith(client).getLatestRelease(SF_REFERENCE)).rejects.toThrow(
      /Failed to load releases: 503/
    )
  })

  it('surfaces a load failure, not a raw parse error, for a non-RSS body', async () => {
    const client = stubResponse(200, '<!DOCTYPE html><html><body>Not found</body></html>').client

    await expect(sourceWith(client).getLatestRelease(SF_REFERENCE)).rejects.toThrow(
      /Failed to load releases: 200 \(malformed response\)/
    )
  })

  it('rejects a non-sourceforge reference without fetching', async () => {
    const { request, client } = stubResponse(200, feed(RELEASE_1_237_1_1_TAR))

    await expect(
      sourceWith(client).getLatestRelease({ provider: 'github', owner: 'o', name: 'r' })
    ).rejects.toThrow(/cannot serve a github reference/)
    expect(request).not.toHaveBeenCalled()
  })
})

describe('SourceForgeReleaseSource — short-lived download URLs', () => {
  it('recovers a tokenized-only item to the canonical apex page URL', async () => {
    const tokenized = item('/release/9.9.9/app-linux.tar.xz', {
      size: 100,
      link: 'https://downloads.sourceforge.net/project/cudatext/release/9.9.9/app-linux.tar.xz?ts=abc&use_mirror=alt'
    })
    const client = stubResponse(200, feed(tokenized)).client

    const release = await sourceWith(client).getLatestRelease(SF_REFERENCE)

    expect(release?.tagName).toBe('9.9.9')
    expect(release?.assets.map((asset) => asset.name)).toEqual(['app-linux.tar.xz'])
    expect(release?.assets[0].browserDownloadUrl).toBe(
      'https://sourceforge.net/projects/cudatext/files/release/9.9.9/app-linux.tar.xz/download'
    )
    expect(release?.assets[0].browserDownloadUrl).not.toContain('ts=')
  })

  it('keeps the stable page and recovers the tokenized sibling to its apex page', async () => {
    const tokenized = item('/release/1.237.1.1/other.tar.xz', {
      size: 100,
      link: 'https://downloads.sourceforge.net/project/cudatext/release/1.237.1.1/other.tar.xz?ts=abc'
    })
    const client = stubResponse(200, feed(RELEASE_1_237_1_1_TAR, tokenized)).client

    const release = await sourceWith(client).getLatestRelease(SF_REFERENCE)

    expect(release?.assets.map((asset) => asset.name)).toEqual([
      'cudatext-linux-qt6-amd64-1.237.1.1.tar.xz',
      'other.tar.xz'
    ])
    expect(release?.assets[0].browserDownloadUrl).toBe(
      'https://sourceforge.net/projects/cudatext/files/release/1.237.1.1/cudatext-linux-qt6-amd64-1.237.1.1.tar.xz/download'
    )
    expect(release?.assets[1].browserDownloadUrl).toBe(
      'https://sourceforge.net/projects/cudatext/files/release/1.237.1.1/other.tar.xz/download'
    )
    expect(release?.assets[1].browserDownloadUrl).not.toContain('ts=')
  })

  it('recovers a tokenized mirror host (*.dl.sourceforge.net) to the apex page', async () => {
    const tokenized = item('/release/1.237.1.1/other.tar.xz', {
      size: 100,
      link: 'https://netix.dl.sourceforge.net/project/cudatext/release/1.237.1.1/other.tar.xz?ts=abc&st=def'
    })
    const client = stubResponse(200, feed(RELEASE_1_237_1_1_TAR, tokenized)).client

    const release = await sourceWith(client).getLatestRelease(SF_REFERENCE)

    expect(release?.assets.map((asset) => asset.name)).toEqual([
      'cudatext-linux-qt6-amd64-1.237.1.1.tar.xz',
      'other.tar.xz'
    ])
    expect(release?.assets[1].browserDownloadUrl).toBe(
      'https://sourceforge.net/projects/cudatext/files/release/1.237.1.1/other.tar.xz/download'
    )
  })
})

describe('SourceForgeReleaseSource — download host constraint', () => {
  it('rejects a feed link pointing at an unrelated https host', async () => {
    const foreign = item('/release/9.9.9/app-linux.tar.xz', {
      size: 100,
      link: 'https://evil.example.com/release/9.9.9/app-linux.tar.xz'
    })
    const client = stubResponse(200, feed(foreign)).client

    expect(await sourceWith(client).getLatestRelease(SF_REFERENCE)).toBeNull()
  })

  it('keeps a sourceforge.net link and drops the unrelated sibling', async () => {
    const foreign = item('/release/1.237.1.1/foreign.tar.xz', {
      size: 100,
      link: 'https://evil.example.com/release/1.237.1.1/foreign.tar.xz'
    })
    const client = stubResponse(200, feed(RELEASE_1_237_1_1_TAR, foreign)).client

    const release = await sourceWith(client).getLatestRelease(SF_REFERENCE)

    expect(release?.tagName).toBe('1.237.1.1')
    expect(release?.assets.map((asset) => asset.name)).toEqual([
      'cudatext-linux-qt6-amd64-1.237.1.1.tar.xz'
    ])
    expect(release?.assets[0].browserDownloadUrl).toBe(
      'https://sourceforge.net/projects/cudatext/files/release/1.237.1.1/cudatext-linux-qt6-amd64-1.237.1.1.tar.xz/download'
    )
  })
})

describe('mapSourceforgeItemsToReleases', () => {
  it('groups by the /release/<ver>/ segment and ignores non-release paths', () => {
    const releases = mapSourceforgeItemsToReleases([
      {
        title: '/release/2.0/app.tar.xz',
        link: 'https://sourceforge.net/projects/p/files/release/2.0/app.tar.xz/download',
        size: 10,
        contentType: 'application/x-xz',
        publishedAt: new Date('2026-01-02T00:00:00.000Z')
      },
      {
        title: '/release/2.0/app.deb',
        link: 'https://sourceforge.net/projects/p/files/release/2.0/app.deb/download',
        size: 20,
        contentType: null,
        publishedAt: new Date('2026-01-01T00:00:00.000Z')
      },
      {
        title: '/addons/extra.zip',
        link: 'https://sourceforge.net/projects/p/files/addons/extra.zip/download',
        size: 30,
        contentType: null,
        publishedAt: null
      }
    ])

    expect(releases).toHaveLength(1)
    expect(releases[0].tagName).toBe('2.0')
    expect(releases[0].assets.map((asset) => asset.name)).toEqual(['app.tar.xz', 'app.deb'])
    expect(releases[0].assets[1].contentType).toBe('')
    expect(releases[0].publishedAt).toEqual(new Date('2026-01-02T00:00:00.000Z'))
  })
})

describe('ReleaseSourceRegistry — sourceforge registration', () => {
  it('returns the SourceForge adapter for the sourceforge provider', () => {
    const sourceforge = sourceWith(stubResponse(200, feed()).client)
    const registry = new ReleaseSourceRegistry([new GitHubReleaseSource(githubStub()), sourceforge])

    expect(registry.resolve('sourceforge')).toBe(sourceforge)
    expect(registry.resolve('sourceforge').provider).toBe('sourceforge')
  })
})
