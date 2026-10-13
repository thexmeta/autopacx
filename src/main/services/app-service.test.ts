// SPDX-License-Identifier: MIT
// Copyright (c) 2024 PlebOne

import { describe, expect, it, vi } from 'vitest'
import { InstallType } from '@core/models/install-type'
import { Release, ReleaseAsset } from '@core/models/release'
import { TrackedApp } from '@core/models/tracked-app'
import { AppService } from './app-service'
import type { HttpClient, HttpResponse } from './http'
import type { ExternalCheckerLike, GitHubLike, InstallerLike, TrackedStoreLike } from './ports'
import { GitHubReleaseSource, ReleaseSourceRegistry } from './release-source'
import type { ReleaseSource } from './release-source'
import { SourceForgeReleaseSource } from './sourceforge-release-source'
import { TrackedRepository } from './tracked-repository'

function trackedApp(
  overrides: Partial<ConstructorParameters<typeof TrackedApp>[0]> = {}
): TrackedApp {
  return new TrackedApp({
    id: 1,
    repoOwner: 'owner',
    repoName: 'repo',
    displayName: 'App',
    createdAt: new Date('2026-01-01T00:00:00Z'),
    ...overrides
  })
}

function release(tagName = 'v2.0.0'): Release {
  return new Release({
    tagName,
    prerelease: false,
    draft: false,
    assets: [],
    publishedAt: new Date('2026-02-01T00:00:00Z')
  })
}

/** A tracked SourceForge app: a single project slug and no owner. */
function sourceforgeApp(
  overrides: Partial<ConstructorParameters<typeof TrackedApp>[0]> = {}
): TrackedApp {
  return trackedApp({
    provider: 'sourceforge',
    repoOwner: '',
    repoName: 'cudatext',
    displayName: 'CudaText',
    ...overrides
  })
}

/** A one-asset Files RSS feed for `cudatext`. */
function sfFeed(): string {
  const url =
    'https://sourceforge.net/projects/cudatext/files/release/1.237.1.1/cudatext-linux-qt6-amd64-1.237.1.1.tar.xz/download'
  return `<?xml version="1.0"?>
<rss version="2.0" xmlns:media="http://search.yahoo.com/mrss/">
  <channel>
    <item>
      <title>/release/1.237.1.1/cudatext-linux-qt6-amd64-1.237.1.1.tar.xz</title>
      <link>${url}</link>
      <pubDate>Mon, 05 Oct 2026 16:50:14 UT</pubDate>
      <media:content url="${url}" filesize="4608872" type="application/x-xz"/>
    </item>
  </channel>
</rss>`
}

const SF_URL =
  'https://sourceforge.net/projects/cudatext/files/release/1.237.1.1/cudatext-linux-qt6-amd64-1.237.1.1.tar.xz/download'

/** The real SourceForge adapter over a stub transport, plus its request mock. */
function sfAdapter(): { source: SourceForgeReleaseSource; request: HttpClient['request'] } {
  const request = vi.fn(async (): Promise<HttpResponse> => ({
    status: 200,
    headers: {},
    body: sfFeed(),
    url: 'https://sourceforge.net/projects/cudatext/rss?path=/release/'
  }))
  const source = new SourceForgeReleaseSource({
    httpClient: { request },
    identifyAssetType: (name) => (name.endsWith('.tar.xz') ? InstallType.binary : null)
  })
  return { source, request }
}

function makeService(init: { apps?: TrackedApp[]; sourceforge?: ReleaseSource } = {}) {
  let apps = [...(init.apps ?? [])]
  const store: TrackedStoreLike = {
    readApps: async () => [...apps],
    writeApps: async (next) => {
      apps = [...next]
    },
    readDebPackages: async () => [],
    writeDebPackages: async () => undefined,
    readPacstallPackages: async () => [],
    writePacstallPackages: async () => undefined
  }
  const github: GitHubLike = {
    getLatestRelease: vi.fn(),
    getLatestReleaseWithPackageInfo: vi.fn(),
    getGithubReleaseAssets: vi.fn(),
    searchRepositories: vi.fn()
  }
  const installer: InstallerLike = {
    identifyAssetType: vi.fn(),
    downloadFile: vi.fn(),
    installPackage: vi.fn(),
    uninstallPackage: vi.fn(),
    uninstallDebPackage: vi.fn(),
    launchApp: vi.fn(),
    launchDebPackage: vi.fn()
  }
  const external: ExternalCheckerLike = {
    getExternalVersion: vi.fn(),
    getExternalDebVersion: vi.fn()
  }
  // The production wiring: the GitHub adapter over the GitHub stub, plus an
  // optional SourceForge adapter. GitHub behaviour stays delegated unchanged.
  const sources = new ReleaseSourceRegistry([
    new GitHubReleaseSource(github),
    ...(init.sourceforge != null ? [init.sourceforge] : [])
  ])
  const service = new AppService({
    sources,
    installer,
    external,
    repo: new TrackedRepository(store)
  })
  return { service, github, installer, external, sources, getApps: () => apps }
}

describe('AppService.install', () => {
  it('resolves, downloads, installs and persists the app', async () => {
    const h = makeService({ apps: [trackedApp()] })
    vi.mocked(h.github.getLatestReleaseWithPackageInfo).mockResolvedValue({
      release: release('v2.0.0'),
      packageName: 'app.deb',
      downloadUrl: 'https://example.com/app.deb',
      releaseDate: null
    })
    vi.mocked(h.installer.identifyAssetType).mockReturnValue(InstallType.deb)
    vi.mocked(h.installer.downloadFile).mockResolvedValue('/tmp/app.deb')
    vi.mocked(h.installer.installPackage).mockResolvedValue({
      launchCommand: '/usr/bin/app',
      packageName: 'app'
    })

    const updated = await h.service.install(trackedApp(), {})

    expect(updated.installedVersion).toBe('v2.0.0')
    expect(updated.launchCommand).toBe('/usr/bin/app')
    expect(h.getApps()[0]?.installedVersion).toBe('v2.0.0')
  })

  it('persists the release publish date on install', async () => {
    const h = makeService({ apps: [trackedApp()] })
    vi.mocked(h.github.getLatestReleaseWithPackageInfo).mockResolvedValue({
      release: release('v2.0.0'),
      packageName: 'app.deb',
      downloadUrl: 'https://example.com/app.deb',
      releaseDate: null
    })
    vi.mocked(h.installer.identifyAssetType).mockReturnValue(InstallType.deb)
    vi.mocked(h.installer.downloadFile).mockResolvedValue('/tmp/app.deb')
    vi.mocked(h.installer.installPackage).mockResolvedValue({
      launchCommand: '/usr/bin/app',
      packageName: 'app'
    })

    const updated = await h.service.install(trackedApp(), {})

    expect(updated.latestReleaseDate).toEqual(new Date('2026-02-01T00:00:00Z'))
    expect(h.getApps()[0]?.latestReleaseDate).toEqual(new Date('2026-02-01T00:00:00Z'))
  })

  it('persists the release publish date when installing a chosen asset', async () => {
    const h = makeService({ apps: [trackedApp()] })
    vi.mocked(h.github.getLatestRelease).mockResolvedValue(
      new Release({
        tagName: 'v2.0.0',
        prerelease: false,
        draft: false,
        publishedAt: new Date('2026-02-01T00:00:00Z'),
        assets: [
          new ReleaseAsset({
            name: 'app-amd64.deb',
            browserDownloadUrl: 'https://example.com/amd64.deb',
            contentType: 'application/octet-stream',
            size: 1
          })
        ]
      })
    )
    vi.mocked(h.installer.identifyAssetType).mockReturnValue(InstallType.deb)
    vi.mocked(h.installer.downloadFile).mockResolvedValue('/tmp/app-amd64.deb')
    vi.mocked(h.installer.installPackage).mockResolvedValue({
      launchCommand: null,
      packageName: 'app'
    })

    const updated = await h.service.install(trackedApp(), { assetName: 'app-amd64.deb' })

    expect(updated.latestReleaseDate).toEqual(new Date('2026-02-01T00:00:00Z'))
    expect(h.getApps()[0]?.latestReleaseDate).toEqual(new Date('2026-02-01T00:00:00Z'))
  })

  it('throws when no installable asset is found', async () => {
    const h = makeService({ apps: [trackedApp()] })
    vi.mocked(h.github.getLatestReleaseWithPackageInfo).mockResolvedValue(null)

    await expect(h.service.install(trackedApp(), {})).rejects.toThrow(/No installable asset/)
  })

  it('downloads the explicitly chosen asset instead of the auto-pick', async () => {
    const h = makeService({ apps: [trackedApp()] })
    vi.mocked(h.github.getLatestRelease).mockResolvedValue(
      new Release({
        tagName: 'v2.0.0',
        prerelease: false,
        draft: false,
        publishedAt: new Date('2026-02-01T00:00:00Z'),
        assets: [
          new ReleaseAsset({
            name: 'app-amd64.deb',
            browserDownloadUrl: 'https://example.com/amd64.deb',
            contentType: 'application/octet-stream',
            size: 1
          }),
          new ReleaseAsset({
            name: 'app-arm64.deb',
            browserDownloadUrl: 'https://example.com/arm64.deb',
            contentType: 'application/octet-stream',
            size: 1
          })
        ]
      })
    )
    vi.mocked(h.installer.identifyAssetType).mockReturnValue(InstallType.deb)
    vi.mocked(h.installer.downloadFile).mockResolvedValue('/tmp/app-arm64.deb')
    vi.mocked(h.installer.installPackage).mockResolvedValue({
      launchCommand: null,
      packageName: 'app'
    })

    const updated = await h.service.install(trackedApp(), { assetName: 'app-arm64.deb' })

    expect(h.github.getLatestReleaseWithPackageInfo).not.toHaveBeenCalled()
    expect(h.installer.downloadFile).toHaveBeenCalledWith(
      'https://example.com/arm64.deb',
      'app-arm64.deb'
    )
    expect(updated.installedVersion).toBe('v2.0.0')
  })

  it('throws when the chosen asset is no longer available', async () => {
    const h = makeService({ apps: [trackedApp()] })
    vi.mocked(h.github.getLatestRelease).mockResolvedValue(null)

    await expect(h.service.install(trackedApp(), { assetName: 'gone.deb' })).rejects.toThrow(
      /gone\.deb/
    )
  })

  it('uses the stored assetName pin when no explicit option is given', async () => {
    const h = makeService({ apps: [trackedApp({ assetName: 'app-arm64.deb' })] })
    vi.mocked(h.github.getLatestRelease).mockResolvedValue(
      new Release({
        tagName: 'v2.0.0',
        prerelease: false,
        draft: false,
        publishedAt: new Date('2026-02-01T00:00:00Z'),
        assets: [
          new ReleaseAsset({
            name: 'app-amd64.deb',
            browserDownloadUrl: 'https://example.com/amd64.deb',
            contentType: 'application/octet-stream',
            size: 1
          }),
          new ReleaseAsset({
            name: 'app-arm64.deb',
            browserDownloadUrl: 'https://example.com/arm64.deb',
            contentType: 'application/octet-stream',
            size: 1
          })
        ]
      })
    )
    vi.mocked(h.installer.identifyAssetType).mockReturnValue(InstallType.deb)
    vi.mocked(h.installer.downloadFile).mockResolvedValue('/tmp/app-arm64.deb')
    vi.mocked(h.installer.installPackage).mockResolvedValue({
      launchCommand: null,
      packageName: 'app'
    })

    const updated = await h.service.install(trackedApp({ assetName: 'app-arm64.deb' }), {})

    expect(h.github.getLatestReleaseWithPackageInfo).not.toHaveBeenCalled()
    expect(h.installer.downloadFile).toHaveBeenCalledWith(
      'https://example.com/arm64.deb',
      'app-arm64.deb'
    )
    expect(updated.installedVersion).toBe('v2.0.0')
  })

  it('prefers an explicit assetName over the stored pin when both are present', async () => {
    const h = makeService({ apps: [trackedApp({ assetName: 'app-arm64.deb' })] })
    vi.mocked(h.github.getLatestRelease).mockResolvedValue(
      new Release({
        tagName: 'v2.0.0',
        prerelease: false,
        draft: false,
        publishedAt: new Date('2026-02-01T00:00:00Z'),
        assets: [
          new ReleaseAsset({
            name: 'app-amd64.deb',
            browserDownloadUrl: 'https://example.com/amd64.deb',
            contentType: 'application/octet-stream',
            size: 1
          }),
          new ReleaseAsset({
            name: 'app-arm64.deb',
            browserDownloadUrl: 'https://example.com/arm64.deb',
            contentType: 'application/octet-stream',
            size: 1
          })
        ]
      })
    )
    vi.mocked(h.installer.identifyAssetType).mockReturnValue(InstallType.deb)
    vi.mocked(h.installer.downloadFile).mockResolvedValue('/tmp/app-amd64.deb')
    vi.mocked(h.installer.installPackage).mockResolvedValue({
      launchCommand: null,
      packageName: 'app'
    })

    await h.service.install(trackedApp({ assetName: 'app-arm64.deb' }), {
      assetName: 'app-amd64.deb'
    })

    expect(h.installer.downloadFile).toHaveBeenCalledWith(
      'https://example.com/amd64.deb',
      'app-amd64.deb'
    )
  })

  it('falls back to the filter auto-pick when neither pin nor option is set', async () => {
    const h = makeService({ apps: [trackedApp()] })
    vi.mocked(h.github.getLatestReleaseWithPackageInfo).mockResolvedValue({
      release: release('v2.0.0'),
      packageName: 'app.deb',
      downloadUrl: 'https://example.com/app.deb',
      releaseDate: null
    })
    vi.mocked(h.installer.identifyAssetType).mockReturnValue(InstallType.deb)
    vi.mocked(h.installer.downloadFile).mockResolvedValue('/tmp/app.deb')
    vi.mocked(h.installer.installPackage).mockResolvedValue({
      launchCommand: null,
      packageName: 'app'
    })

    await h.service.install(trackedApp(), {})

    expect(h.github.getLatestReleaseWithPackageInfo).toHaveBeenCalled()
    expect(h.github.getLatestRelease).not.toHaveBeenCalled()
  })
})

describe('AppService.install targetPath precedence', () => {
  function primeInstall(h: ReturnType<typeof makeService>): void {
    vi.mocked(h.github.getLatestReleaseWithPackageInfo).mockResolvedValue({
      release: release('v2.0.0'),
      packageName: 'app.deb',
      downloadUrl: 'https://example.com/app.deb',
      releaseDate: null
    })
    vi.mocked(h.installer.identifyAssetType).mockReturnValue(InstallType.deb)
    vi.mocked(h.installer.downloadFile).mockResolvedValue('/tmp/app.deb')
    vi.mocked(h.installer.installPackage).mockResolvedValue({
      launchCommand: '/usr/bin/app',
      packageName: 'app'
    })
  }

  it('prefers an explicit non-empty option over the stored target', async () => {
    const h = makeService({ apps: [trackedApp({ targetPath: '/opt/stored' })] })
    primeInstall(h)

    await h.service.install(trackedApp({ targetPath: '/opt/stored' }), {
      targetPath: '/opt/option'
    })

    expect(h.installer.installPackage).toHaveBeenCalledWith('/tmp/app.deb', InstallType.deb, {
      targetPath: '/opt/option',
      binaryName: null
    })
  })

  it('uses the stored app target when no option is given', async () => {
    const h = makeService({ apps: [trackedApp({ targetPath: '/opt/stored' })] })
    primeInstall(h)

    await h.service.install(trackedApp({ targetPath: '/opt/stored' }), {})

    expect(h.installer.installPackage).toHaveBeenCalledWith('/tmp/app.deb', InstallType.deb, {
      targetPath: '/opt/stored',
      binaryName: null
    })
  })

  it('passes null when neither option nor stored target is set (installer default)', async () => {
    const h = makeService({ apps: [trackedApp()] })
    primeInstall(h)

    await h.service.install(trackedApp(), {})

    expect(h.installer.installPackage).toHaveBeenCalledWith('/tmp/app.deb', InstallType.deb, {
      targetPath: null,
      binaryName: null
    })
  })

  it('treats an empty-string option as absent and falls back to the stored target', async () => {
    const h = makeService({ apps: [trackedApp({ targetPath: '/opt/stored' })] })
    primeInstall(h)

    await h.service.install(trackedApp({ targetPath: '/opt/stored' }), { targetPath: '' })

    expect(h.installer.installPackage).toHaveBeenCalledWith('/tmp/app.deb', InstallType.deb, {
      targetPath: '/opt/stored',
      binaryName: null
    })
  })

  it('treats an empty-string stored target as absent (null to installer)', async () => {
    const h = makeService({ apps: [trackedApp({ targetPath: '' })] })
    primeInstall(h)

    await h.service.install(trackedApp({ targetPath: '' }), {})

    expect(h.installer.installPackage).toHaveBeenCalledWith('/tmp/app.deb', InstallType.deb, {
      targetPath: null,
      binaryName: null
    })
  })
})

describe('AppService.check', () => {
  it('persists the latest release and the detected installed version', async () => {
    const h = makeService({ apps: [trackedApp()] })
    vi.mocked(h.github.getLatestReleaseWithPackageInfo).mockResolvedValue({
      release: release('v3.0.0'),
      packageName: 'app.deb',
      downloadUrl: 'https://example.com/app.deb',
      releaseDate: null
    })
    vi.mocked(h.external.getExternalVersion).mockResolvedValue('2.5.0')

    const updated = await h.service.check(trackedApp())

    expect(updated.latestVersion).toBe('v3.0.0')
    expect(updated.installedVersion).toBe('2.5.0')
  })

  it('returns the app unchanged when there is nothing new', async () => {
    const h = makeService({ apps: [trackedApp()] })
    vi.mocked(h.github.getLatestReleaseWithPackageInfo).mockResolvedValue(null)
    vi.mocked(h.external.getExternalVersion).mockResolvedValue(null)

    const updated = await h.service.check(trackedApp())
    expect(updated.latestVersion).toBeNull()
  })

  it('resolves the pinned asset when a stored assetName is set', async () => {
    const h = makeService({ apps: [trackedApp({ assetName: 'app-arm64.deb' })] })
    vi.mocked(h.github.getLatestRelease).mockResolvedValue(
      new Release({
        tagName: 'v3.0.0',
        prerelease: false,
        draft: false,
        publishedAt: new Date('2026-03-01T00:00:00Z'),
        assets: [
          new ReleaseAsset({
            name: 'app-arm64.deb',
            browserDownloadUrl: 'https://example.com/arm64.deb',
            contentType: 'application/octet-stream',
            size: 1
          })
        ]
      })
    )
    vi.mocked(h.external.getExternalVersion).mockResolvedValue(null)

    const updated = await h.service.check(trackedApp({ assetName: 'app-arm64.deb' }))

    expect(h.github.getLatestReleaseWithPackageInfo).not.toHaveBeenCalled()
    expect(updated.latestVersion).toBe('v3.0.0')
    expect(updated.fetchedPackage).toBe('app-arm64.deb')
    expect(updated.latestReleaseDate).toEqual(new Date('2026-03-01T00:00:00Z'))
  })

  it('leaves a stored targetPath unchanged', async () => {
    const h = makeService({ apps: [trackedApp({ targetPath: '/opt/stored' })] })
    vi.mocked(h.github.getLatestReleaseWithPackageInfo).mockResolvedValue({
      release: release('v3.0.0'),
      packageName: 'app.deb',
      downloadUrl: 'https://example.com/app.deb',
      releaseDate: null
    })
    vi.mocked(h.external.getExternalVersion).mockResolvedValue('2.5.0')

    const updated = await h.service.check(trackedApp({ targetPath: '/opt/stored' }))

    expect(updated.targetPath).toBe('/opt/stored')
  })
})

describe('AppService provider selection', () => {
  it('resolves a github app through the GitHub adapter (unchanged)', async () => {
    const h = makeService({ apps: [trackedApp()] })
    vi.mocked(h.github.getLatestReleaseWithPackageInfo).mockResolvedValue({
      release: release('v2.0.0'),
      packageName: 'app.deb',
      downloadUrl: 'https://example.com/app.deb',
      releaseDate: null
    })
    vi.mocked(h.installer.identifyAssetType).mockReturnValue(InstallType.deb)
    vi.mocked(h.installer.downloadFile).mockResolvedValue('/tmp/app.deb')
    vi.mocked(h.installer.installPackage).mockResolvedValue({
      launchCommand: null,
      packageName: 'app'
    })

    await h.service.install(trackedApp(), {})

    expect(h.github.getLatestReleaseWithPackageInfo).toHaveBeenCalledWith('owner', 'repo', {
      assetFilterPattern: null,
      tagPrefix: null,
      architectures: [],
      includePrerelease: false
    })
    expect(h.installer.downloadFile).toHaveBeenCalledWith('https://example.com/app.deb', 'app.deb')
  })

  it('installs a sourceforge app via the SourceForge adapter and its fresh URL', async () => {
    const app = sourceforgeApp()
    const h = makeService({ apps: [app], sourceforge: sfAdapter().source })
    vi.mocked(h.installer.identifyAssetType).mockReturnValue(InstallType.binary)
    vi.mocked(h.installer.downloadFile).mockResolvedValue('/tmp/cudatext.tar.xz')
    vi.mocked(h.installer.installPackage).mockResolvedValue({
      launchCommand: null,
      packageName: 'cudatext'
    })

    const updated = await h.service.install(app, {})

    // The GitHub path is never consulted for a SourceForge app.
    expect(h.github.getLatestReleaseWithPackageInfo).not.toHaveBeenCalled()
    expect(h.installer.downloadFile).toHaveBeenCalledWith(
      SF_URL,
      'cudatext-linux-qt6-amd64-1.237.1.1.tar.xz'
    )
    expect(updated.installedVersion).toBe('1.237.1.1')
  })

  it('re-fetches the SourceForge feed on every install (no cached URL)', async () => {
    const app = sourceforgeApp()
    const sf = sfAdapter()
    const h = makeService({ apps: [app], sourceforge: sf.source })
    vi.mocked(h.installer.identifyAssetType).mockReturnValue(InstallType.binary)
    vi.mocked(h.installer.downloadFile).mockResolvedValue('/tmp/cudatext.tar.xz')
    vi.mocked(h.installer.installPackage).mockResolvedValue({
      launchCommand: null,
      packageName: 'cudatext'
    })

    await h.service.install(app, {})
    await h.service.install(app, {})

    expect(sf.request).toHaveBeenCalledTimes(2)
  })

  it('checks a sourceforge app through the SourceForge adapter', async () => {
    const app = sourceforgeApp()
    const h = makeService({ apps: [app], sourceforge: sfAdapter().source })
    vi.mocked(h.external.getExternalVersion).mockResolvedValue(null)

    const updated = await h.service.check(app)

    expect(h.github.getLatestReleaseWithPackageInfo).not.toHaveBeenCalled()
    expect(updated.latestVersion).toBe('1.237.1.1')
  })
})

describe('AppService.add / update / remove', () => {
  it('assigns the next id and stores the install type', async () => {
    const h = makeService({ apps: [trackedApp({ id: 4 })] })

    const id = await h.service.add({
      repoOwner: 'owner',
      repoName: 'new-repo',
      displayName: 'New',
      installType: 'binary'
    })

    expect(id).toBe(5)
    const added = h.getApps().find((app) => app.repoName === 'new-repo')
    expect(added?.installType).toBe(InstallType.binary)
  })

  it('defaults the provider to github when the input omits it', async () => {
    const h = makeService()

    await h.service.add({ repoOwner: 'owner', repoName: 'plain', displayName: 'Plain' })

    expect(h.getApps().find((app) => app.repoName === 'plain')?.provider).toBe('github')
  })

  it('persists an explicit sourceforge provider', async () => {
    const h = makeService()

    await h.service.add({
      repoOwner: '',
      repoName: 'cudatext',
      displayName: 'CudaText',
      provider: 'sourceforge'
    })

    expect(h.getApps().find((app) => app.repoName === 'cudatext')?.provider).toBe('sourceforge')
  })

  it('rejects a duplicate owner/name pair', async () => {
    const h = makeService({ apps: [trackedApp()] })
    await expect(
      h.service.add({ repoOwner: 'owner', repoName: 'repo', displayName: 'Dup' })
    ).rejects.toThrow(/already exists/)
  })

  it('dedups on provider as well as owner and name', async () => {
    const h = makeService({ apps: [trackedApp()] })

    // The same slug on a different provider is a distinct identity, so it is
    // not a duplicate of the GitHub app above.
    const id = await h.service.add({
      provider: 'sourceforge',
      repoOwner: '',
      repoName: 'repo',
      displayName: 'SF'
    })

    expect(id).toBeTypeOf('number')
    expect(
      h
        .getApps()
        .filter((app) => app.repoName === 'repo')
        .map((app) => app.provider)
    ).toEqual(['github', 'sourceforge'])
  })

  it('updates and removes records', async () => {
    const h = makeService({ apps: [trackedApp({ id: 1 }), trackedApp({ id: 2 })] })

    await h.service.update(trackedApp({ id: 1, displayName: 'Renamed' }))
    await h.service.remove(2)

    expect(h.getApps().map((app) => app.id)).toEqual([1])
    expect(h.getApps()[0]?.displayName).toBe('Renamed')
  })
})
