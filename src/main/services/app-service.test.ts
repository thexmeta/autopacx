// SPDX-License-Identifier: MIT
// Copyright (c) 2024 PlebOne

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { InstallType } from '@core/models/install-type'
import { Release, ReleaseAsset } from '@core/models/release'
import { TrackedApp, type InstalledManifestEntry } from '@core/models/tracked-app'
import { AppService, RECONCILE_CONCURRENCY } from './app-service'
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

function makeService(
  init: { apps?: TrackedApp[]; sourceforge?: ReleaseSource; writeDelayMs?: number } = {}
) {
  let apps = [...(init.apps ?? [])]
  const readApps = vi.fn(async () => [...apps])
  const writeApps = vi.fn(async (next: readonly TrackedApp[]) => {
    // The real repository is a read-modify-write of the whole list, so a write
    // delay widens the window in which concurrent writes would lose a row.
    if (init.writeDelayMs !== undefined) {
      await new Promise((resolve) => setTimeout(resolve, init.writeDelayMs))
    }
    apps = [...next]
  })
  const store: TrackedStoreLike = {
    readApps,
    writeApps,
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
  const resolveLaunchCommand = vi.fn()
  const installer: InstallerLike = {
    identifyAssetType: vi.fn(),
    downloadFile: vi.fn(),
    installPackage: vi.fn(),
    uninstallPackage: vi.fn(),
    uninstallDebPackage: vi.fn(),
    launchApp: vi.fn(),
    resolveLaunchCommand,
    launchDebPackage: vi.fn()
  }
  const findInstalledPackage = vi.fn()
  const isExecutableOnPath = vi.fn()
  const external: ExternalCheckerLike = {
    getExternalVersion: vi.fn(),
    getExternalDebVersion: vi.fn(),
    findInstalledPackage,
    isExecutableOnPath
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
  return {
    service,
    github,
    installer,
    external,
    sources,
    writeApps,
    readApps,
    getApps: () => apps,
    findInstalledPackage,
    isExecutableOnPath,
    resolveLaunchCommand
  }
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

  it('forwards the app-folder folder name and binary selection to the installer', async () => {
    const app = trackedApp({ installType: InstallType.appFolder })
    const h = makeService({ apps: [app] })
    vi.mocked(h.github.getLatestReleaseWithPackageInfo).mockResolvedValue({
      release: release('v2.0.0'),
      packageName: 'app.tar.gz',
      downloadUrl: 'https://example.com/app.tar.gz',
      releaseDate: null
    })
    vi.mocked(h.installer.identifyAssetType).mockReturnValue(InstallType.appFolder)
    vi.mocked(h.installer.downloadFile).mockResolvedValue('/tmp/app.tar.gz')
    vi.mocked(h.installer.installPackage).mockResolvedValue({
      launchCommand: '/opt/my-app/bin/app',
      packageName: null
    })

    await h.service.install(app, {
      folderName: 'my-app',
      selectedBinaries: ['bin/app', 'bin/helper']
    })

    expect(h.installer.installPackage).toHaveBeenCalledWith(
      '/tmp/app.tar.gz',
      InstallType.appFolder,
      expect.objectContaining({
        folderName: 'my-app',
        selectedBinaries: ['bin/app', 'bin/helper']
      })
    )
  })

  it('reuses the stored /opt folder and primary binary when an appFolder update passes no options', async () => {
    const app = trackedApp({
      installType: InstallType.appFolder,
      installedVersion: 'v1.0.0',
      launchCommand: '/opt/my-app/bin/app'
    })
    const h = makeService({ apps: [app] })
    vi.mocked(h.github.getLatestReleaseWithPackageInfo).mockResolvedValue({
      release: release('v2.0.0'),
      packageName: 'app.tar.gz',
      downloadUrl: 'https://example.com/app.tar.gz',
      releaseDate: null
    })
    vi.mocked(h.installer.identifyAssetType).mockReturnValue(InstallType.appFolder)
    vi.mocked(h.installer.downloadFile).mockResolvedValue('/tmp/app.tar.gz')
    vi.mocked(h.installer.installPackage).mockResolvedValue({
      launchCommand: '/opt/my-app/bin/app',
      packageName: null
    })

    await h.service.install(app, {})

    expect(h.installer.installPackage).toHaveBeenCalledWith(
      '/tmp/app.tar.gz',
      InstallType.appFolder,
      expect.objectContaining({
        folderName: 'my-app',
        selectedBinaries: ['bin/app']
      })
    )
  })

  it('reuses a stored /opt targetPath as the folder name on an appFolder update', async () => {
    const app = trackedApp({ installType: InstallType.appFolder, targetPath: '/opt/my-app' })
    const h = makeService({ apps: [app] })
    vi.mocked(h.github.getLatestReleaseWithPackageInfo).mockResolvedValue({
      release: release('v2.0.0'),
      packageName: 'app.tar.gz',
      downloadUrl: 'https://example.com/app.tar.gz',
      releaseDate: null
    })
    vi.mocked(h.installer.identifyAssetType).mockReturnValue(InstallType.appFolder)
    vi.mocked(h.installer.downloadFile).mockResolvedValue('/tmp/app.tar.gz')
    vi.mocked(h.installer.installPackage).mockResolvedValue({
      launchCommand: '/opt/my-app/bin/app',
      packageName: null
    })

    await h.service.install(app, {})

    expect(h.installer.installPackage).toHaveBeenCalledWith(
      '/tmp/app.tar.gz',
      InstallType.appFolder,
      expect.objectContaining({ folderName: 'my-app' })
    )
  })

  it('persists /opt/<folderName> as targetPath and the selected binaries on an appFolder install', async () => {
    const app = trackedApp({ installType: InstallType.appFolder })
    const h = makeService({ apps: [app] })
    vi.mocked(h.github.getLatestReleaseWithPackageInfo).mockResolvedValue({
      release: release('v2.0.0'),
      packageName: 'app.tar.gz',
      downloadUrl: 'https://example.com/app.tar.gz',
      releaseDate: null
    })
    vi.mocked(h.installer.identifyAssetType).mockReturnValue(InstallType.appFolder)
    vi.mocked(h.installer.downloadFile).mockResolvedValue('/tmp/app.tar.gz')
    vi.mocked(h.installer.installPackage).mockResolvedValue({
      launchCommand: '/opt/photo-app/bin/photo',
      packageName: null
    })

    const updated = await h.service.install(app, {
      folderName: 'photo-app',
      selectedBinaries: ['bin/helper', 'bin/photo']
    })

    // Sorted, as the installer resolves them, and the folder is the /opt root.
    expect(updated.targetPath).toBe('/opt/photo-app')
    expect(updated.selectedBinaries).toEqual(['bin/helper', 'bin/photo'])
    expect(h.getApps()[0]?.targetPath).toBe('/opt/photo-app')
    expect(h.getApps()[0]?.selectedBinaries).toEqual(['bin/helper', 'bin/photo'])
  })

  it('persists the exact link paths the installer created', async () => {
    const app = trackedApp({ installType: InstallType.appFolder })
    const h = makeService({ apps: [app] })
    vi.mocked(h.github.getLatestReleaseWithPackageInfo).mockResolvedValue({
      release: release('v2.0.0'),
      packageName: 'app.tar.gz',
      downloadUrl: 'https://example.com/app.tar.gz',
      releaseDate: null
    })
    vi.mocked(h.installer.identifyAssetType).mockReturnValue(InstallType.appFolder)
    vi.mocked(h.installer.downloadFile).mockResolvedValue('/tmp/app.tar.gz')
    vi.mocked(h.installer.installPackage).mockResolvedValue({
      launchCommand: '/opt/multi/bin/helper',
      packageName: null,
      selectedBinaries: ['bin/helper', 'bin/photo'],
      linkPaths: ['/usr/bin/photo', '/usr/bin/helper']
    })

    const updated = await h.service.install(app, {
      folderName: 'photo',
      selectedBinaries: ['bin/helper', 'bin/photo']
    })

    // Uninstall passes these verbatim, so every created link is removed.
    expect(updated.linkPaths).toEqual(['/usr/bin/photo', '/usr/bin/helper'])
    expect(h.getApps()[0]?.linkPaths).toEqual(['/usr/bin/photo', '/usr/bin/helper'])
  })

  it('keeps the stored selected binaries on an appFolder update that passes no options', async () => {
    const app = trackedApp({
      installType: InstallType.appFolder,
      installedVersion: 'v1.0.0',
      targetPath: '/opt/my-app',
      launchCommand: '/opt/my-app/bin/app',
      selectedBinaries: ['bin/app', 'bin/helper']
    })
    const h = makeService({ apps: [app] })
    vi.mocked(h.github.getLatestReleaseWithPackageInfo).mockResolvedValue({
      release: release('v2.0.0'),
      packageName: 'app.tar.gz',
      downloadUrl: 'https://example.com/app.tar.gz',
      releaseDate: null
    })
    vi.mocked(h.installer.identifyAssetType).mockReturnValue(InstallType.appFolder)
    vi.mocked(h.installer.downloadFile).mockResolvedValue('/tmp/app.tar.gz')
    vi.mocked(h.installer.installPackage).mockResolvedValue({
      launchCommand: '/opt/my-app/bin/app',
      packageName: null
    })

    const updated = await h.service.install(app, {})

    expect(updated.targetPath).toBe('/opt/my-app')
    expect(updated.selectedBinaries).toEqual(['bin/app', 'bin/helper'])
    expect(h.installer.installPackage).toHaveBeenCalledWith(
      '/tmp/app.tar.gz',
      InstallType.appFolder,
      expect.objectContaining({ selectedBinaries: ['bin/app', 'bin/helper'] })
    )
  })

  it('ignores a stale appFolder-shaped targetPath for a non-appFolder install', async () => {
    // A row whose /opt tree was deleted out of band can keep targetPath while
    // its install type is gone; that stale folder must never become the target
    // of a file install aimed at a directory path.
    const app = trackedApp({
      installType: InstallType.binary,
      installedVersion: 'v1.0.0',
      targetPath: '/opt/old-folder'
    })
    const h = makeService({ apps: [app] })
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

    await h.service.install(app, {})

    expect(h.installer.installPackage).toHaveBeenCalledWith(
      '/tmp/app.deb',
      InstallType.deb,
      expect.objectContaining({ targetPath: null })
    )
  })

  it('does not treat a stored folder name outside the package grammar as an appFolder', async () => {
    const app = trackedApp({
      installType: InstallType.appFolder,
      installedVersion: 'v1.0.0',
      targetPath: '/opt/bad folder',
      launchCommand: '/opt/bad_folder/bin/app'
    })
    const h = makeService({ apps: [app] })
    vi.mocked(h.github.getLatestReleaseWithPackageInfo).mockResolvedValue({
      release: release('v2.0.0'),
      packageName: 'app.tar.gz',
      downloadUrl: 'https://example.com/app.tar.gz',
      releaseDate: null
    })
    vi.mocked(h.installer.identifyAssetType).mockReturnValue(InstallType.appFolder)
    vi.mocked(h.installer.downloadFile).mockResolvedValue('/tmp/app.tar.gz')
    vi.mocked(h.installer.installPackage).mockResolvedValue({
      launchCommand: '/opt/app/bin/app',
      packageName: null
    })

    // `/opt/bad folder` fails the package-name grammar (a space), so it is not
    // a usable folder; the launch command's segment is.
    await h.service.install(app, {})

    const forwarded = vi.mocked(h.installer.installPackage).mock.calls[0]?.[2]
    expect(forwarded?.folderName).toBe('bad_folder')
  })

  it('derives a folder name when no stored candidate passes the grammar', async () => {
    const app = trackedApp({
      installType: InstallType.appFolder,
      installedVersion: 'v1.0.0',
      targetPath: '/opt/bad folder'
    })
    const h = makeService({ apps: [app] })
    vi.mocked(h.github.getLatestReleaseWithPackageInfo).mockResolvedValue({
      release: release('v2.0.0'),
      packageName: 'app.tar.gz',
      downloadUrl: 'https://example.com/app.tar.gz',
      releaseDate: null
    })
    vi.mocked(h.installer.identifyAssetType).mockReturnValue(InstallType.appFolder)
    vi.mocked(h.installer.downloadFile).mockResolvedValue('/tmp/app.tar.gz')

    // The stored `/opt/bad folder` is refused by the grammar, so the builder
    // falls back to the repo-derived name instead of shipping no folder.
    vi.mocked(h.installer.installPackage).mockResolvedValue({
      launchCommand: null,
      packageName: null
    })
    await h.service.install(app, {})

    const forwarded = vi.mocked(h.installer.installPackage).mock.calls[0]?.[2]
    expect(forwarded?.folderName).toBe('repo')
  })

  it('honors an explicit target path instead of deriving /opt/<repo> from the archive asset', async () => {
    // Reproduces the skills-cli failure: a "Not specified" app (installType
    // null) whose release asset is an archive, so identifyAssetType resolves
    // appFolder. The user chose /usr/bin/skills in the binary dialog, which
    // sends targetPath and no folderName. The chosen file target must not be
    // silently replaced by a derived /opt/skills-cli folder.
    const app = trackedApp({ installType: null, repoName: 'skills-cli', displayName: 'Skills CLI' })
    const h = makeService({ apps: [app] })
    vi.mocked(h.github.getLatestReleaseWithPackageInfo).mockResolvedValue({
      release: release('v2.0.0'),
      packageName: 'skills-cli.tar.gz',
      downloadUrl: 'https://example.com/skills-cli.tar.gz',
      releaseDate: null
    })
    vi.mocked(h.installer.identifyAssetType).mockReturnValue(InstallType.appFolder)
    vi.mocked(h.installer.downloadFile).mockResolvedValue('/tmp/skills-cli.tar.gz')
    vi.mocked(h.installer.installPackage).mockResolvedValue({
      launchCommand: '/usr/bin/skills',
      packageName: 'skills'
    })

    const updated = await h.service.install(app, {
      targetPath: '/usr/bin/skills',
      binaryName: 'skills'
    })

    // The archive is routed to the binary installer, which writes exactly the
    // chosen target; no folder name is fabricated and nothing lands in /opt.
    expect(h.installer.installPackage).toHaveBeenCalledWith(
      '/tmp/skills-cli.tar.gz',
      InstallType.binary,
      expect.objectContaining({ targetPath: '/usr/bin/skills' })
    )
    const forwarded = vi.mocked(h.installer.installPackage).mock.calls[0]?.[2]
    expect(forwarded?.folderName).toBeUndefined()
    expect(updated.installType).toBe(InstallType.binary)
    expect(updated.targetPath).toBe('/usr/bin/skills')
    expect(updated.targetPath).not.toBe('/opt/skills-cli')
    expect(h.getApps()[0]?.targetPath).toBe('/usr/bin/skills')
  })

  it('prefers the entered package name over the repo name for the appFolder folder and launcher', async () => {
    // Complaint 2: the user typed package name `skills`, but the repo name
    // `skills-cli` won and the launcher became /usr/bin/skills-cli. A "Not
    // specified" app (installType null) whose asset is an archive resolves to
    // appFolder; with no explicit folder/target the derived folder name must
    // come from packageName, so the /opt folder and /usr/bin launcher are
    // `skills`, never `skills-cli`.
    const app = trackedApp({
      installType: null,
      repoName: 'skills-cli',
      packageName: 'skills',
      displayName: 'Skills CLI'
    })
    const h = makeService({ apps: [app] })
    vi.mocked(h.github.getLatestReleaseWithPackageInfo).mockResolvedValue({
      release: release('v2.0.0'),
      packageName: 'skills-cli.tar.gz',
      downloadUrl: 'https://example.com/skills-cli.tar.gz',
      releaseDate: null
    })
    vi.mocked(h.installer.identifyAssetType).mockReturnValue(InstallType.appFolder)
    vi.mocked(h.installer.downloadFile).mockResolvedValue('/tmp/skills-cli.tar.gz')
    vi.mocked(h.installer.installPackage).mockResolvedValue({
      launchCommand: '/opt/skills/skills',
      packageName: null
    })

    const updated = await h.service.install(app, {})

    expect(h.installer.installPackage).toHaveBeenCalledWith(
      '/tmp/skills-cli.tar.gz',
      InstallType.appFolder,
      expect.objectContaining({ folderName: 'skills' })
    )
    const forwarded = vi.mocked(h.installer.installPackage).mock.calls[0]?.[2]
    expect(forwarded?.folderName).toBe('skills')
    expect(forwarded?.folderName).not.toBe('skills-cli')
    expect(updated.launchCommand).toBe('/opt/skills/skills')
    expect(updated.launchCommand).toContain('/skills')
    expect(updated.launchCommand).not.toContain('skills-cli')
    expect(updated.targetPath).toBe('/opt/skills')
    expect(updated.targetPath).not.toBe('/opt/skills-cli')
  })

  it('falls back to the repo name when the stored package name is whitespace', async () => {
    // A persisted blank package name is not a name: `??` keeps it and the
    // derivation would then read the display name instead of the repo name.
    // Only a trimmed non-empty package name may replace the repo name.
    const app = trackedApp({
      installType: null,
      repoName: 'skills-cli',
      packageName: '   ',
      displayName: 'Fancy Skills Tool'
    })
    const h = makeService({ apps: [app] })
    vi.mocked(h.github.getLatestReleaseWithPackageInfo).mockResolvedValue({
      release: release('v2.0.0'),
      packageName: 'skills-cli.tar.gz',
      downloadUrl: 'https://example.com/skills-cli.tar.gz',
      releaseDate: null
    })
    vi.mocked(h.installer.identifyAssetType).mockReturnValue(InstallType.appFolder)
    vi.mocked(h.installer.downloadFile).mockResolvedValue('/tmp/skills-cli.tar.gz')
    vi.mocked(h.installer.installPackage).mockResolvedValue({
      launchCommand: '/opt/skills-cli/skills',
      packageName: null
    })

    await h.service.install(app, {})

    const forwarded = vi.mocked(h.installer.installPackage).mock.calls[0]?.[2]
    expect(forwarded?.folderName).toBe('skills-cli')
    expect(forwarded?.folderName).not.toBe('fancy-skills-tool')
  })

  it('still derives a folder name when neither a folder name nor a target path is supplied', async () => {
    // The auto-detect path for a "Not specified" app must survive the target
    // guard: with no caller choice at all, the repo name is the only source.
    const app = trackedApp({ installType: null, repoName: 'skills-cli', displayName: 'Skills CLI' })
    const h = makeService({ apps: [app] })
    vi.mocked(h.github.getLatestReleaseWithPackageInfo).mockResolvedValue({
      release: release('v2.0.0'),
      packageName: 'skills-cli.tar.gz',
      downloadUrl: 'https://example.com/skills-cli.tar.gz',
      releaseDate: null
    })
    vi.mocked(h.installer.identifyAssetType).mockReturnValue(InstallType.appFolder)
    vi.mocked(h.installer.downloadFile).mockResolvedValue('/tmp/skills-cli.tar.gz')
    vi.mocked(h.installer.installPackage).mockResolvedValue({
      launchCommand: '/opt/skills-cli/skills',
      packageName: null
    })

    const updated = await h.service.install(app, {})

    expect(h.installer.installPackage).toHaveBeenCalledWith(
      '/tmp/skills-cli.tar.gz',
      InstallType.appFolder,
      expect.objectContaining({ folderName: 'skills-cli' })
    )
    expect(updated.installType).toBe(InstallType.appFolder)
    expect(updated.targetPath).toBe('/opt/skills-cli')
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

  it('hands the installed package name to the auto-pick', async () => {
    const app = trackedApp({ packageName: 'clickhouse-server' })
    const h = makeService({ apps: [app] })
    vi.mocked(h.github.getLatestReleaseWithPackageInfo).mockResolvedValue({
      release: release('v2.0.0'),
      packageName: 'clickhouse-server_26.10.5.57_amd64.deb',
      downloadUrl: 'https://example.com/server.deb',
      releaseDate: null
    })
    vi.mocked(h.installer.identifyAssetType).mockReturnValue(InstallType.deb)
    vi.mocked(h.installer.downloadFile).mockResolvedValue('/tmp/server.deb')
    vi.mocked(h.installer.installPackage).mockResolvedValue({
      launchCommand: null,
      packageName: 'clickhouse-server'
    })

    await h.service.install(app, {})

    expect(h.github.getLatestReleaseWithPackageInfo).toHaveBeenCalledWith('owner', 'repo', {
      assetFilterPattern: null,
      tagPrefix: null,
      architectures: [],
      includePrerelease: false,
      installedPackageName: 'clickhouse-server'
    })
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

  it('uses the stored binary target when no option is given', async () => {
    const target = '/usr/local/bin/app'
    const h = makeService({ apps: [trackedApp({ targetPath: target })] })
    primeInstall(h)

    await h.service.install(trackedApp({ targetPath: target }), {})

    expect(h.installer.installPackage).toHaveBeenCalledWith('/tmp/app.deb', InstallType.deb, {
      targetPath: target,
      binaryName: null
    })
  })

  it('does not reuse a stored /opt/<name> folder root as a file target', async () => {
    // A stale appFolder record must never aim a non-appFolder install at a
    // folder name; that is a directory, not a file.
    const h = makeService({ apps: [trackedApp({ targetPath: '/opt/stored' })] })
    primeInstall(h)

    await h.service.install(trackedApp({ targetPath: '/opt/stored' }), {})

    expect(h.installer.installPackage).toHaveBeenCalledWith('/tmp/app.deb', InstallType.deb, {
      targetPath: null,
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
    const target = '/usr/local/bin/app'
    const h = makeService({ apps: [trackedApp({ targetPath: target })] })
    primeInstall(h)

    await h.service.install(trackedApp({ targetPath: target }), { targetPath: '' })

    expect(h.installer.installPackage).toHaveBeenCalledWith('/tmp/app.deb', InstallType.deb, {
      targetPath: target,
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

  it('persists the explicit option as the app targetPath', async () => {
    const stored = '/usr/local/bin/app'
    const h = makeService({ apps: [trackedApp({ targetPath: stored })] })
    primeInstall(h)

    const updated = await h.service.install(trackedApp({ targetPath: stored }), {
      targetPath: '/usr/local/bin/other'
    })

    expect(updated.targetPath).toBe('/usr/local/bin/other')
    expect(h.getApps()[0]?.targetPath).toBe('/usr/local/bin/other')
  })

  it('keeps the stored targetPath when no option is given', async () => {
    const target = '/usr/local/bin/app'
    const h = makeService({ apps: [trackedApp({ targetPath: target })] })
    primeInstall(h)

    const updated = await h.service.install(trackedApp({ targetPath: target }), {})

    expect(updated.targetPath).toBe(target)
    expect(h.getApps()[0]?.targetPath).toBe(target)
  })

  it('persists null when neither option nor stored target is set', async () => {
    const h = makeService({ apps: [trackedApp()] })
    primeInstall(h)

    const updated = await h.service.install(trackedApp(), {})

    expect(updated.targetPath).toBeNull()
  })

  it('normalises an empty-string stored target to null on install', async () => {
    const h = makeService({ apps: [trackedApp({ targetPath: '' })] })
    primeInstall(h)

    const updated = await h.service.install(trackedApp({ targetPath: '' }), {})

    expect(updated.targetPath).toBeNull()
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

  it('fills and persists a null launch command from the detected dpkg package', async () => {
    const app = trackedApp({ launchCommand: null })
    const h = makeService({ apps: [app] })
    vi.mocked(h.github.getLatestReleaseWithPackageInfo).mockResolvedValue({
      release: release('v3.0.0'),
      packageName: 'app.deb',
      downloadUrl: 'https://example.com/app.deb',
      releaseDate: null
    })
    vi.mocked(h.external.getExternalVersion).mockResolvedValue(null)
    vi.mocked(h.findInstalledPackage).mockResolvedValue('app-pkg')
    vi.mocked(h.resolveLaunchCommand).mockResolvedValue('/usr/bin/app')

    const updated = await h.service.check(app)

    expect(h.findInstalledPackage).toHaveBeenCalledWith(app)
    const passed = vi.mocked(h.resolveLaunchCommand).mock.calls[0]?.[0]
    expect(passed?.packageName).toBe('app-pkg')
    expect(updated.launchCommand).toBe('/usr/bin/app')
    expect(h.getApps()[0]?.launchCommand).toBe('/usr/bin/app')
  })

  it('replaces and persists a stale non-resolving path command', async () => {
    // A stored absolute path that does not exist on disk.
    const app = trackedApp({ launchCommand: '/nonexistent/dir/app' })
    const h = makeService({ apps: [app] })
    vi.mocked(h.github.getLatestReleaseWithPackageInfo).mockResolvedValue({
      release: release('v3.0.0'),
      packageName: 'app.deb',
      downloadUrl: 'https://example.com/app.deb',
      releaseDate: null
    })
    vi.mocked(h.external.getExternalVersion).mockResolvedValue(null)
    vi.mocked(h.findInstalledPackage).mockResolvedValue('app-pkg')
    vi.mocked(h.resolveLaunchCommand).mockResolvedValue('/usr/bin/app')

    const updated = await h.service.check(app)

    expect(updated.launchCommand).toBe('/usr/bin/app')
    expect(h.getApps()[0]?.launchCommand).toBe('/usr/bin/app')
  })

  it('replaces and persists a stale bare name that is not on PATH', async () => {
    const app = trackedApp({ launchCommand: 'stale-command' })
    const h = makeService({ apps: [app] })
    vi.mocked(h.github.getLatestReleaseWithPackageInfo).mockResolvedValue({
      release: release('v3.0.0'),
      packageName: 'app.deb',
      downloadUrl: 'https://example.com/app.deb',
      releaseDate: null
    })
    vi.mocked(h.external.getExternalVersion).mockResolvedValue(null)
    vi.mocked(h.isExecutableOnPath).mockResolvedValue(false)
    vi.mocked(h.findInstalledPackage).mockResolvedValue('app-pkg')
    vi.mocked(h.resolveLaunchCommand).mockResolvedValue('/usr/bin/app')

    const updated = await h.service.check(app)

    expect(h.isExecutableOnPath).toHaveBeenCalledWith('stale-command')
    expect(updated.launchCommand).toBe('/usr/bin/app')
    expect(h.getApps()[0]?.launchCommand).toBe('/usr/bin/app')
  })

  it('leaves a resolvable launch command untouched', async () => {
    const app = trackedApp({ launchCommand: 'resolvable' })
    const h = makeService({ apps: [app] })
    vi.mocked(h.github.getLatestReleaseWithPackageInfo).mockResolvedValue(null)
    vi.mocked(h.external.getExternalVersion).mockResolvedValue(null)
    vi.mocked(h.isExecutableOnPath).mockResolvedValue(true)

    const updated = await h.service.check(app)

    expect(updated).toBe(app)
    expect(h.findInstalledPackage).not.toHaveBeenCalled()
    expect(h.writeApps).not.toHaveBeenCalled()
  })

  it('is a no-op when no dpkg package is detected', async () => {
    const app = trackedApp({ launchCommand: null })
    const h = makeService({ apps: [app] })
    vi.mocked(h.github.getLatestReleaseWithPackageInfo).mockResolvedValue(null)
    vi.mocked(h.external.getExternalVersion).mockResolvedValue(null)
    vi.mocked(h.findInstalledPackage).mockResolvedValue(null)

    const updated = await h.service.check(app)

    expect(updated).toBe(app)
    // The ladder is still consulted (it may resolve a name via PATH) but
    // resolves nothing, so nothing is persisted.
    expect(h.resolveLaunchCommand).toHaveBeenCalled()
    expect(h.writeApps).not.toHaveBeenCalled()
  })

  it('still persists a resolved command on the early-return path', async () => {
    const app = trackedApp({ launchCommand: null })
    const h = makeService({ apps: [app] })
    vi.mocked(h.github.getLatestReleaseWithPackageInfo).mockResolvedValue(null)
    vi.mocked(h.external.getExternalVersion).mockResolvedValue(null)
    vi.mocked(h.findInstalledPackage).mockResolvedValue('app-pkg')
    vi.mocked(h.resolveLaunchCommand).mockResolvedValue('/usr/bin/app')

    const updated = await h.service.check(app)

    expect(updated.launchCommand).toBe('/usr/bin/app')
    expect(h.getApps()[0]?.launchCommand).toBe('/usr/bin/app')
    expect(h.writeApps).toHaveBeenCalledTimes(1)
  })

  it('clears a stale installed version when nothing verifies (self-healing)', async () => {
    // A sigma/spacedrive-shaped row: it reports v1.0.0 but nothing on the
    // system backs the install, so the version must be cleared, not carried.
    const app = trackedApp({ installedVersion: 'v1.0.0', launchCommand: '/opt/gone/app' })
    const h = makeService({ apps: [app] })
    vi.mocked(h.github.getLatestReleaseWithPackageInfo).mockResolvedValue(null)
    vi.mocked(h.external.getExternalVersion).mockResolvedValue(null)
    vi.mocked(h.findInstalledPackage).mockResolvedValue(null)
    vi.mocked(h.isExecutableOnPath).mockResolvedValue(false)

    const updated = await h.service.check(app)

    expect(updated.installedVersion).toBeNull()
    expect(h.getApps()[0]?.installedVersion).toBeNull()
    expect(h.writeApps).toHaveBeenCalledTimes(1)
  })

  it('derives the installed version of a genuinely installed app', async () => {
    const app = trackedApp({
      installedVersion: '1.9.0',
      launchCommand: 'app',
      packageName: 'app-pkg'
    })
    const h = makeService({ apps: [app] })
    vi.mocked(h.github.getLatestReleaseWithPackageInfo).mockResolvedValue(null)
    vi.mocked(h.external.getExternalVersion).mockResolvedValue('2.0.0')
    // The stored command resolves, so the install is verified without a probe.
    vi.mocked(h.isExecutableOnPath).mockResolvedValue(true)

    const updated = await h.service.check(app)

    expect(updated.installedVersion).toBe('2.0.0')
    expect(h.getApps()[0]?.installedVersion).toBe('2.0.0')
  })

  it('writes nothing when the derived version already matches', async () => {
    const app = trackedApp({
      installedVersion: '2.0.0',
      launchCommand: 'app',
      packageName: 'app-pkg'
    })
    const h = makeService({ apps: [app] })
    vi.mocked(h.github.getLatestReleaseWithPackageInfo).mockResolvedValue(null)
    vi.mocked(h.external.getExternalVersion).mockResolvedValue('2.0.0')
    vi.mocked(h.isExecutableOnPath).mockResolvedValue(true)

    const updated = await h.service.check(app)

    expect(updated).toBe(app)
    expect(h.writeApps).not.toHaveBeenCalled()
  })

  it('derives the version from the same package the launch resolution confirmed', async () => {
    const app = trackedApp({ launchCommand: null, packageName: null })
    const h = makeService({ apps: [app] })
    vi.mocked(h.github.getLatestReleaseWithPackageInfo).mockResolvedValue(null)
    vi.mocked(h.findInstalledPackage).mockResolvedValue('app-pkg')
    vi.mocked(h.resolveLaunchCommand).mockResolvedValue('/usr/bin/app')
    vi.mocked(h.external.getExternalVersion).mockResolvedValue('3.1.4')

    const updated = await h.service.check(app)

    // The verified package drives the launch command...
    const launchTarget = vi.mocked(h.resolveLaunchCommand).mock.calls[0]?.[0]
    expect(launchTarget?.packageName).toBe('app-pkg')
    // ...and the SAME package drives the installed-version lookup.
    const versionTarget = vi.mocked(h.external.getExternalVersion).mock.calls[0]?.[0]
    expect(versionTarget?.packageName).toBe('app-pkg')
    expect(updated.launchCommand).toBe('/usr/bin/app')
    expect(updated.installedVersion).toBe('3.1.4')
  })
})

describe('AppService.check launch command resolution', () => {
  let tmp: string

  beforeEach(async () => {
    tmp = await mkdtemp(join(tmpdir(), 'autopacx-appsvc-'))
  })

  afterEach(async () => {
    await rm(tmp, { recursive: true, force: true })
  })

  it('leaves an existing executable path that contains a space untouched', async () => {
    const spaced = join(tmp, 'My App', 'app')
    await mkdir(join(tmp, 'My App'))
    // A real launch command is executable (X_OK); the space is what is under
    // test here, not the execute bit.
    await writeFile(spaced, '#!/bin/sh\n', { mode: 0o755 })

    const app = trackedApp({ launchCommand: spaced })
    const h = makeService({ apps: [app] })
    vi.mocked(h.github.getLatestReleaseWithPackageInfo).mockResolvedValue(null)
    vi.mocked(h.external.getExternalVersion).mockResolvedValue(null)

    const updated = await h.service.check(app)

    expect(updated).toBe(app)
    expect(h.findInstalledPackage).not.toHaveBeenCalled()
    expect(h.writeApps).not.toHaveBeenCalled()
  })

  it('resolves a bare name with arguments via its first token', async () => {
    const app = trackedApp({ launchCommand: 'myapp --flag' })
    const h = makeService({ apps: [app] })
    vi.mocked(h.github.getLatestReleaseWithPackageInfo).mockResolvedValue(null)
    vi.mocked(h.external.getExternalVersion).mockResolvedValue(null)
    vi.mocked(h.isExecutableOnPath).mockResolvedValue(true)

    const updated = await h.service.check(app)

    expect(h.isExecutableOnPath).toHaveBeenCalledWith('myapp')
    expect(updated).toBe(app)
    expect(h.writeApps).not.toHaveBeenCalled()
  })

  it('treats a non-existent path containing a space as unresolvable', async () => {
    const app = trackedApp({ launchCommand: '/opt/My App/bin/app' })
    const h = makeService({ apps: [app] })
    vi.mocked(h.github.getLatestReleaseWithPackageInfo).mockResolvedValue(null)
    vi.mocked(h.external.getExternalVersion).mockResolvedValue(null)
    vi.mocked(h.findInstalledPackage).mockResolvedValue('app-pkg')
    vi.mocked(h.resolveLaunchCommand).mockResolvedValue('/usr/bin/app')

    const updated = await h.service.check(app)

    expect(updated.launchCommand).toBe('/usr/bin/app')
    expect(h.getApps()[0]?.launchCommand).toBe('/usr/bin/app')
  })

  it('treats a stored command pointing at a directory as non-resolving', async () => {
    // A directory is "executable" (searchable) to `access`, so it must not
    // count as a runnable launch command; the ladder heals it.
    const dir = join(tmp, 'not-a-binary')
    await mkdir(dir)
    const app = trackedApp({ launchCommand: dir })
    const h = makeService({ apps: [app] })
    vi.mocked(h.github.getLatestReleaseWithPackageInfo).mockResolvedValue(null)
    vi.mocked(h.external.getExternalVersion).mockResolvedValue(null)
    vi.mocked(h.findInstalledPackage).mockResolvedValue('app-pkg')
    vi.mocked(h.resolveLaunchCommand).mockResolvedValue('/usr/bin/app')

    const updated = await h.service.check(app)

    expect(updated.launchCommand).toBe('/usr/bin/app')
    expect(h.getApps()[0]?.launchCommand).toBe('/usr/bin/app')
  })

  it('treats a stored command pointing at a non-executable file as non-resolving', async () => {
    // A file without the execute bit merely exists; it cannot be launched, so
    // the ladder re-derives a real command.
    const file = join(tmp, 'not-executable')
    await writeFile(file, 'data', { mode: 0o644 })
    const app = trackedApp({ launchCommand: file })
    const h = makeService({ apps: [app] })
    vi.mocked(h.github.getLatestReleaseWithPackageInfo).mockResolvedValue(null)
    vi.mocked(h.external.getExternalVersion).mockResolvedValue(null)
    vi.mocked(h.findInstalledPackage).mockResolvedValue('app-pkg')
    vi.mocked(h.resolveLaunchCommand).mockResolvedValue('/usr/bin/app')

    const updated = await h.service.check(app)

    expect(updated.launchCommand).toBe('/usr/bin/app')
    expect(h.getApps()[0]?.launchCommand).toBe('/usr/bin/app')
  })

  it('keeps an AppImage-shaped row installed when the version is not externally derivable', async () => {
    // An AppImage stores no package name and lives under appSupport/appimages,
    // off PATH, so `getExternalVersion` can never re-derive it. The resolving
    // absolute launch command is the install evidence, so the stored version
    // must be KEPT (the row stays "installed") rather than cleared.
    const appimage = join(tmp, 'MyApp-1.2.3.AppImage')
    await writeFile(appimage, '#!/bin/sh\n', { mode: 0o755 })
    const app = trackedApp({
      displayName: 'MyApp',
      installedVersion: 'v1.2.3',
      launchCommand: appimage,
      packageName: null
    })
    const h = makeService({ apps: [app] })
    vi.mocked(h.github.getLatestReleaseWithPackageInfo).mockResolvedValue({
      release: release('v2.0.0'),
      packageName: 'MyApp.AppImage',
      downloadUrl: 'https://example.com/MyApp.AppImage',
      releaseDate: null
    })
    vi.mocked(h.external.getExternalVersion).mockResolvedValue(null)

    const updated = await h.service.check(app)

    expect(updated.installedVersion).toBe('v1.2.3')
    expect(updated.isInstalled).toBe(true)
    expect(h.getApps()[0]?.installedVersion).toBe('v1.2.3')
    // The stored command still resolves, so no dpkg probe is made.
    expect(h.findInstalledPackage).not.toHaveBeenCalled()
  })
})

describe('AppService.launchApp', () => {
  it('persists the corrected command when the installer re-derives one', async () => {
    const app = trackedApp({ launchCommand: 'old-command', installType: InstallType.deb })
    const h = makeService({ apps: [app] })
    // The ladder confirms the stored command resolves (system evidence), so the
    // install is verifiable even though the installer re-derives a fresher one.
    vi.mocked(h.resolveLaunchCommand).mockResolvedValue('old-command')
    vi.mocked(h.installer.launchApp).mockResolvedValue('/usr/bin/new-command')

    const updated = await h.service.launchApp(app)

    expect(updated.launchCommand).toBe('/usr/bin/new-command')
    expect(h.getApps()[0]?.launchCommand).toBe('/usr/bin/new-command')
    expect(h.writeApps).toHaveBeenCalledTimes(1)
  })

  it('writes nothing when the effective command is null', async () => {
    const app = trackedApp({ launchCommand: 'stored-command', installType: InstallType.binary })
    const h = makeService({ apps: [app] })
    // The ladder confirms the stored command resolves, verifying the install.
    vi.mocked(h.resolveLaunchCommand).mockResolvedValue('stored-command')
    vi.mocked(h.installer.launchApp).mockResolvedValue(null)

    const updated = await h.service.launchApp(app)

    expect(updated).toBe(app)
    expect(h.getApps()[0]?.launchCommand).toBe('stored-command')
    expect(h.writeApps).not.toHaveBeenCalled()
  })

  it('writes nothing when the effective command equals the stored one', async () => {
    const app = trackedApp({ launchCommand: 'same-command', installType: InstallType.deb })
    const h = makeService({ apps: [app] })
    // The ladder confirms the stored command resolves, verifying the install.
    vi.mocked(h.resolveLaunchCommand).mockResolvedValue('same-command')
    vi.mocked(h.installer.launchApp).mockResolvedValue('same-command')

    const updated = await h.service.launchApp(app)

    expect(updated).toBe(app)
    expect(h.getApps()[0]?.launchCommand).toBe('same-command')
    expect(h.writeApps).not.toHaveBeenCalled()
  })

  it('detects the dpkg package when packageName is null and hands it to the installer', async () => {
    // An app installed outside AutoPacX: no stored package name, so the
    // installer's heal has nothing to resolve the launch command from.
    const app = trackedApp({ packageName: null, launchCommand: null })
    const h = makeService({ apps: [app] })
    vi.mocked(h.findInstalledPackage).mockResolvedValue('hermes-desktop')
    vi.mocked(h.installer.launchApp).mockResolvedValue('/opt/Hermes One/hermes-desktop')

    const updated = await h.service.launchApp(app)

    expect(h.findInstalledPackage).toHaveBeenCalledWith(app)
    const passed = vi.mocked(h.installer.launchApp).mock.calls[0]?.[0]
    expect(passed?.packageName).toBe('hermes-desktop')
    expect(updated.packageName).toBe('hermes-desktop')
    expect(updated.launchCommand).toBe('/opt/Hermes One/hermes-desktop')
    expect(h.getApps()[0]?.packageName).toBe('hermes-desktop')
    expect(h.getApps()[0]?.launchCommand).toBe('/opt/Hermes One/hermes-desktop')
  })

  it('does not consult findInstalledPackage when packageName is already set', async () => {
    // The known package's launch command resolves (strong system evidence), so
    // the install verifies without any dpkg probe: an app that already knows
    // its package never pays for the probe — neither to verify it nor in the
    // launch-heal path (the dpkg probe only runs for a blank stored name).
    const app = trackedApp({
      packageName: 'known-pkg',
      launchCommand: 'stored',
      installType: InstallType.deb
    })
    const h = makeService({ apps: [app] })
    vi.mocked(h.resolveLaunchCommand).mockResolvedValue('stored')
    vi.mocked(h.installer.launchApp).mockResolvedValue('stored')

    const updated = await h.service.launchApp(app)

    expect(h.findInstalledPackage).not.toHaveBeenCalled()
    expect(h.installer.launchApp).toHaveBeenCalledWith(app)
    expect(updated).toBe(app)
    expect(h.writeApps).not.toHaveBeenCalled()
  })

  it('leaves the app unchanged when no dpkg package is detected', async () => {
    // The stored bare name resolves on PATH, so the launch is verifiable
    // without any dpkg evidence.
    const app = trackedApp({ packageName: null, launchCommand: 'stored' })
    const h = makeService({ apps: [app] })
    // The ladder resolves the stored bare name (system evidence), so the launch
    // is verifiable without any dpkg package evidence.
    vi.mocked(h.resolveLaunchCommand).mockResolvedValue('stored')
    vi.mocked(h.findInstalledPackage).mockResolvedValue(null)
    vi.mocked(h.installer.launchApp).mockResolvedValue('stored')

    const updated = await h.service.launchApp(app)

    expect(updated).toBe(app)
    expect(h.installer.launchApp).toHaveBeenCalledWith(app)
    expect(h.getApps()[0]?.packageName).toBeNull()
    expect(h.writeApps).not.toHaveBeenCalled()
  })

  it('persists the cleared install state and still throws when no install is verifiable', async () => {
    // Stale tracked state (a spacedrive/sigma/usearch-shaped row): the stored
    // command does not resolve, dpkg reports nothing, no install type is
    // recorded — and the installer is never asked to launch. The Launch attempt
    // self-corrects the row: the cleared state is persisted before the error.
    const app = trackedApp({
      displayName: 'Spacedrive',
      installedVersion: '15.2.0-1',
      installType: InstallType.deb,
      launchCommand: '/opt/spacedrive/spacedrive',
      packageName: 'spacedrive'
    })
    const h = makeService({ apps: [app] })
    vi.mocked(h.findInstalledPackage).mockResolvedValue(null)
    vi.mocked(h.resolveLaunchCommand).mockResolvedValue(null)
    vi.mocked(h.isExecutableOnPath).mockResolvedValue(false)

    await expect(h.service.launchApp(app)).rejects.toThrow('Spacedrive is not installed')

    expect(h.installer.launchApp).not.toHaveBeenCalled()
    const stored = h.getApps()[0]
    expect(stored?.installedVersion).toBeNull()
    expect(stored?.installType).toBeNull()
    expect(stored?.launchCommand).toBeNull()
    expect(stored?.packageName).toBeNull()
    expect(stored?.lastChecked).toBeInstanceOf(Date)
    expect(h.writeApps).toHaveBeenCalledTimes(1)
  })

  it('rethrows the original error when a verifiable app fails to launch', async () => {
    // The dpkg package is installed (verifiable) but the launch itself fails;
    // the original failure must survive, not the not-installed message.
    const app = trackedApp({ launchCommand: 'copyclip', packageName: 'copyclip' })
    const h = makeService({ apps: [app] })
    vi.mocked(h.findInstalledPackage).mockResolvedValue('copyclip')
    vi.mocked(h.installer.launchApp).mockRejectedValue(new Error('spawn EACCES'))

    await expect(h.service.launchApp(app)).rejects.toThrow('spawn EACCES')
  })
})

describe('AppService.uninstallApp', () => {
  it('uninstalls through the installer and clears the tracked state', async () => {
    const app = trackedApp({
      installedVersion: 'v1.0.0',
      installType: InstallType.deb,
      launchCommand: '/usr/bin/app',
      packageName: 'app'
    })
    const h = makeService({ apps: [app] })
    // The known package resolves its launch command (system evidence), so the
    // install verifies without re-detecting the package via dpkg.
    vi.mocked(h.resolveLaunchCommand).mockResolvedValue('/usr/bin/app')

    await h.service.uninstallApp(app)

    expect(h.installer.uninstallPackage).toHaveBeenCalledTimes(1)
    const passed = vi.mocked(h.installer.uninstallPackage).mock.calls[0]?.[0]
    expect(passed).toBeInstanceOf(TrackedApp)
    expect(passed?.packageName).toBe('app')

    const stored = h.getApps()[0]
    expect(stored?.installedVersion).toBeNull()
    expect(stored?.installType).toBeNull()
    expect(stored?.launchCommand).toBeNull()
    expect(stored?.packageName).toBeNull()
    expect(stored?.lastChecked).toBeInstanceOf(Date)
  })

  it('keeps the tracked row after a deb removal (Delete stays a separate operation)', async () => {
    const app = trackedApp({
      id: 7,
      installedVersion: 'v1.0.0',
      installType: InstallType.deb,
      launchCommand: '/usr/bin/app',
      packageName: 'app'
    })
    const h = makeService({ apps: [app] })
    vi.mocked(h.findInstalledPackage).mockResolvedValue('app')

    await h.service.uninstallApp(app)

    // Uninstall clears the install state but never deletes the row: re-adding
    // after Uninstall keeps working, and Delete is the only removal path.
    expect(h.getApps()).toHaveLength(1)
    expect(h.getApps()[0]?.id).toBe(7)
    expect(h.getApps()[0]?.installedVersion).toBeNull()
    // The deb removal reaches the package manager through the installer (whose
    // deb branch is serialised by the shared apt queue).
    expect(h.installer.uninstallPackage).toHaveBeenCalledTimes(1)
    expect(vi.mocked(h.installer.uninstallPackage).mock.calls[0]?.[0]?.installType).toBe(
      InstallType.deb
    )
  })

  it('delegates a detected dpkg package with a null install type and clears state', async () => {
    // A CopyClip-shaped row: the OS package is installed but AutoPacX never
    // recorded an install type, so the uninstall must reach the package
    // manager as a deb removal of the detected package.
    const app = trackedApp({ packageName: null, installType: null, launchCommand: null })
    const h = makeService({ apps: [app] })
    vi.mocked(h.findInstalledPackage).mockResolvedValue('copyclip')

    await h.service.uninstallApp(app)

    const passed = vi.mocked(h.installer.uninstallPackage).mock.calls[0]?.[0]
    expect(passed?.packageName).toBe('copyclip')
    expect(passed?.installType).toBe(InstallType.deb)

    const stored = h.getApps()[0]
    expect(stored?.packageName).toBeNull()
    expect(stored?.installType).toBeNull()
    expect(stored?.installedVersion).toBeNull()
    expect(stored?.launchCommand).toBeNull()
    expect(stored?.lastChecked).toBeInstanceOf(Date)
  })

  it('persists the cleared state and still throws when no install is verifiable', async () => {
    const app = trackedApp({
      displayName: 'USearch',
      installedVersion: '2.0.0',
      launchCommand: '/opt/usearch/usearch',
      packageName: null,
      installType: null
    })
    const h = makeService({ apps: [app] })
    vi.mocked(h.findInstalledPackage).mockResolvedValue(null)

    await expect(h.service.uninstallApp(app)).rejects.toThrow('USearch is not installed')
    expect(h.installer.uninstallPackage).not.toHaveBeenCalled()
    // The attempt self-corrects the row before erroring.
    const stored = h.getApps()[0]
    expect(stored?.installedVersion).toBeNull()
    expect(stored?.launchCommand).toBeNull()
    expect(stored?.packageName).toBeNull()
    expect(stored?.lastChecked).toBeInstanceOf(Date)
    expect(h.writeApps).toHaveBeenCalledTimes(1)
  })
})

describe('AppService.reconcileInstallState', () => {
  it('clears a stale row and leaves a genuinely installed one alone', async () => {
    const stale = trackedApp({
      id: 1,
      displayName: 'Stale',
      installedVersion: '15.2.0-1',
      installType: InstallType.deb,
      launchCommand: '/opt/stale/stale',
      packageName: 'stale'
    })
    const installed = trackedApp({
      id: 2,
      displayName: 'Good',
      installedVersion: '1.0.0',
      installType: InstallType.deb,
      launchCommand: 'good',
      packageName: 'good-pkg'
    })
    const h = makeService({ apps: [stale, installed] })
    // Local evidence: the ladder resolves the installed row only, and dpkg
    // reports nothing for either.
    vi.mocked(h.resolveLaunchCommand).mockImplementation(async (app) =>
      app.id === 2 ? 'good' : null
    )
    vi.mocked(h.findInstalledPackage).mockResolvedValue(null)

    await h.service.reconcileInstallState()

    const stored = h.getApps()
    const staleStored = stored.find((app) => app.id === 1)
    expect(staleStored?.installedVersion).toBeNull()
    expect(staleStored?.installType).toBeNull()
    expect(staleStored?.launchCommand).toBeNull()
    expect(staleStored?.packageName).toBeNull()
    expect(staleStored?.targetPath).toBeNull()
    expect(staleStored?.selectedBinaries).toEqual([])
    expect(staleStored?.linkPaths).toEqual([])
    expect(staleStored?.lastChecked).toBeInstanceOf(Date)

    const goodStored = stored.find((app) => app.id === 2)
    expect(goodStored?.installedVersion).toBe('1.0.0')
    expect(goodStored?.installType).toBe(InstallType.deb)
    expect(goodStored?.launchCommand).toBe('good')
    expect(goodStored?.packageName).toBe('good-pkg')
  })

  it('uses local evidence only (no network)', async () => {
    const stale = trackedApp({
      id: 1,
      installedVersion: '9.9.9',
      launchCommand: '/opt/gone/gone'
    })
    const h = makeService({ apps: [stale] })
    vi.mocked(h.resolveLaunchCommand).mockResolvedValue(null)
    vi.mocked(h.findInstalledPackage).mockResolvedValue(null)

    await h.service.reconcileInstallState()

    expect(h.github.getLatestRelease).not.toHaveBeenCalled()
    expect(h.github.getLatestReleaseWithPackageInfo).not.toHaveBeenCalled()
    expect(h.github.getGithubReleaseAssets).not.toHaveBeenCalled()
    expect(h.github.searchRepositories).not.toHaveBeenCalled()
    expect(h.getApps()[0]?.installedVersion).toBeNull()
  })

  it('clears the appFolder target, selection and links so a later binary install is not aimed at /opt', async () => {
    // A row whose /opt tree was removed out of band: the reconcile pass must
    // converge it to a genuinely clear row, otherwise the stale /opt path
    // becomes the target of the next (binary) install.
    const stale = trackedApp({
      id: 1,
      displayName: 'Gone',
      installedVersion: '1.0.0',
      installType: InstallType.appFolder,
      targetPath: '/opt/gone',
      launchCommand: '/opt/gone/bin/gone',
      selectedBinaries: ['bin/gone', 'bin/helper'],
      linkPaths: ['/usr/bin/gone', '/usr/bin/helper']
    })
    const h = makeService({ apps: [stale] })
    vi.mocked(h.resolveLaunchCommand).mockResolvedValue(null)
    vi.mocked(h.findInstalledPackage).mockResolvedValue(null)

    await h.service.reconcileInstallState()

    const cleared = h.getApps()[0]
    expect(cleared?.installType).toBeNull()
    expect(cleared?.targetPath).toBeNull()
    expect(cleared?.selectedBinaries).toEqual([])
    expect(cleared?.linkPaths).toEqual([])

    // Install right after the clear: the installer receives no appFolder state.
    vi.mocked(h.github.getLatestReleaseWithPackageInfo).mockResolvedValue({
      release: release('v2.0.0'),
      packageName: 'gone.deb',
      downloadUrl: 'https://example.com/gone.deb',
      releaseDate: null
    })
    vi.mocked(h.installer.identifyAssetType).mockReturnValue(InstallType.deb)
    vi.mocked(h.installer.downloadFile).mockResolvedValue('/tmp/gone.deb')
    vi.mocked(h.installer.installPackage).mockResolvedValue({
      launchCommand: '/usr/bin/gone',
      packageName: 'gone'
    })

    await h.service.install(cleared!, {})

    const forwarded = vi.mocked(h.installer.installPackage).mock.calls.at(-1)?.[2]
    expect(forwarded).not.toHaveProperty('folderName')
    expect(forwarded).not.toHaveProperty('selectedBinaries')
    expect(forwarded?.targetPath).toBeNull()
  })
})

describe('AppService.reconcileInstallState version derivation', () => {
  it('derives and persists the version of a verified row whose version is unknown', async () => {
    const app = trackedApp({
      id: 1,
      installedVersion: null,
      packageName: 'app-pkg',
      launchCommand: 'app'
    })
    const h = makeService({ apps: [app] })
    vi.mocked(h.resolveLaunchCommand).mockResolvedValue('app')
    vi.mocked(h.external.getExternalVersion).mockResolvedValue('2.4.1')

    await h.service.reconcileInstallState()

    expect(h.external.getExternalVersion).toHaveBeenCalledWith(app)
    expect(h.getApps()[0]?.installedVersion).toBe('2.4.1')
  })

  it('does not probe or rewrite a verified row that already records a version', async () => {
    const app = trackedApp({
      id: 1,
      installedVersion: '1.9.0',
      packageName: 'app-pkg',
      launchCommand: 'app'
    })
    const h = makeService({ apps: [app] })
    vi.mocked(h.resolveLaunchCommand).mockResolvedValue('app')

    await h.service.reconcileInstallState()

    // A stored version is the evidence; re-probing it is what fanned the
    // dpkg-query processes out at startup.
    expect(h.external.getExternalVersion).not.toHaveBeenCalled()
    expect(h.getApps()[0]?.installedVersion).toBe('1.9.0')
    expect(h.writeApps).not.toHaveBeenCalled()
  })

  it('keeps the stored version of an AppImage row the probe cannot re-derive', async () => {
    // An AppImage lives off PATH at its own path and owns no package, so
    // `getExternalVersion` can never re-derive it. The resolving absolute
    // command is the install evidence, so the stored version must survive.
    const app = trackedApp({
      id: 1,
      displayName: 'MyApp',
      installedVersion: 'v1.2.3',
      launchCommand: '/opt/appimages/MyApp-1.2.3.AppImage',
      packageName: null
    })
    const h = makeService({ apps: [app] })
    vi.mocked(h.findInstalledPackage).mockResolvedValue(null)
    vi.mocked(h.resolveLaunchCommand).mockResolvedValue('/opt/appimages/MyApp-1.2.3.AppImage')

    await h.service.reconcileInstallState()

    const stored = h.getApps()[0]
    expect(stored?.installedVersion).toBe('v1.2.3')
    expect(stored?.launchCommand).toBe('/opt/appimages/MyApp-1.2.3.AppImage')
    expect(h.external.getExternalVersion).not.toHaveBeenCalled()
    expect(h.writeApps).not.toHaveBeenCalled()
  })

  it('leaves the version unknown when the probe finds nothing, keeping the row installed', async () => {
    const app = trackedApp({
      id: 1,
      installedVersion: null,
      packageName: 'app-pkg',
      launchCommand: 'app'
    })
    const h = makeService({ apps: [app] })
    vi.mocked(h.resolveLaunchCommand).mockResolvedValue('app')
    vi.mocked(h.external.getExternalVersion).mockResolvedValue(null)

    await h.service.reconcileInstallState()

    const stored = h.getApps()[0]
    expect(stored?.installedVersion).toBeNull()
    expect(stored?.packageName).toBe('app-pkg')
    expect(stored?.launchCommand).toBe('app')
    // Nothing changed, so nothing is written: a pass must not churn the store.
    expect(h.writeApps).not.toHaveBeenCalled()
  })

  it('persists the detected package and launch command alongside the version', async () => {
    const app = trackedApp({
      id: 1,
      installedVersion: null,
      packageName: null,
      launchCommand: null
    })
    const h = makeService({ apps: [app] })
    vi.mocked(h.findInstalledPackage).mockResolvedValue('detected-pkg')
    vi.mocked(h.resolveLaunchCommand).mockImplementation(async (candidate) =>
      candidate.packageName === 'detected-pkg' ? '/usr/bin/app' : null
    )
    vi.mocked(h.external.getExternalVersion).mockResolvedValue('3.0.0')

    await h.service.reconcileInstallState()

    // The version is derived from the SAME package the launch resolution detected.
    const probed = vi.mocked(h.external.getExternalVersion).mock.calls[0]?.[0]
    expect(probed?.packageName).toBe('detected-pkg')
    const stored = h.getApps()[0]
    expect(stored?.packageName).toBe('detected-pkg')
    expect(stored?.launchCommand).toBe('/usr/bin/app')
    expect(stored?.installedVersion).toBe('3.0.0')
  })

  it('isolates a failing app and still reconciles the rest', async () => {
    const apps = [1, 2, 3].map((id) =>
      trackedApp({
        id,
        displayName: `App ${id}`,
        installedVersion: null,
        packageName: `pkg${id}`,
        launchCommand: `app${id}`
      })
    )
    const h = makeService({ apps })
    vi.mocked(h.resolveLaunchCommand).mockImplementation(async (candidate) => {
      if (candidate.id === 2) throw new Error('launch ladder exploded')
      return `app${candidate.id}`
    })
    vi.mocked(h.external.getExternalVersion).mockResolvedValue('1.0.0')

    await h.service.reconcileInstallState()

    const stored = h.getApps()
    expect(stored.find((app) => app.id === 1)?.installedVersion).toBe('1.0.0')
    expect(stored.find((app) => app.id === 2)?.installedVersion).toBeNull()
    expect(stored.find((app) => app.id === 2)?.packageName).toBe('pkg2')
    expect(stored.find((app) => app.id === 3)?.installedVersion).toBe('1.0.0')
  })

  it('persists both rows when two updates interleave', async () => {
    const apps = [
      trackedApp({ id: 1, installedVersion: null, packageName: 'pkg1', launchCommand: 'app1' }),
      trackedApp({ id: 2, installedVersion: null, packageName: 'pkg2', launchCommand: 'app2' })
    ]
    // The real repository is a read-modify-write of the whole list; the write
    // delay widens the window so concurrent persistence would lose a row.
    const h = makeService({ apps, writeDelayMs: 5 })
    vi.mocked(h.resolveLaunchCommand).mockImplementation(async (candidate) => `app${candidate.id}`)
    vi.mocked(h.external.getExternalVersion).mockResolvedValue('1.0.0')

    await h.service.reconcileInstallState()

    const stored = h.getApps()
    expect(stored.find((app) => app.id === 1)?.installedVersion).toBe('1.0.0')
    expect(stored.find((app) => app.id === 2)?.installedVersion).toBe('1.0.0')
  })

  it(`never probes more than ${RECONCILE_CONCURRENCY} rows at once`, async () => {
    const total = RECONCILE_CONCURRENCY * 2 + 2
    const apps = Array.from({ length: total }, (_unused, index) =>
      trackedApp({
        id: index + 1,
        displayName: `App ${index + 1}`,
        installedVersion: null,
        packageName: `pkg${index + 1}`,
        launchCommand: `app${index + 1}`
      })
    )
    const h = makeService({ apps })
    const releases: Array<() => void> = []
    let inFlight = 0
    let peak = 0
    vi.mocked(h.resolveLaunchCommand).mockImplementation(
      () =>
        new Promise<string>((resolve) => {
          inFlight += 1
          peak = Math.max(peak, inFlight)
          releases.push(() => {
            inFlight -= 1
            resolve('app')
          })
        })
    )
    vi.mocked(h.external.getExternalVersion).mockResolvedValue('1.0.0')

    const pass = h.service.reconcileInstallState()

    // The first window fills to the bound and waits there: an unbatched probe
    // sequence would never reach it.
    await vi.waitFor(() => expect(releases.length).toBe(RECONCILE_CONCURRENCY))
    expect(peak).toBe(RECONCILE_CONCURRENCY)

    for (let released = 0; released < total; released += 1) {
      await vi.waitFor(() => expect(releases.length).toBeGreaterThan(0))
      releases.shift()?.()
    }
    await pass

    expect(h.external.getExternalVersion).toHaveBeenCalledTimes(total)
    expect(peak).toBe(RECONCILE_CONCURRENCY)
    expect(h.getApps().every((app) => app.installedVersion === '1.0.0')).toBe(true)
  })

  it('reconciles in windows of four probes', () => {
    expect(RECONCILE_CONCURRENCY).toBe(4)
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
      includePrerelease: false,
      installedPackageName: null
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

  it('persists the requested targetPath', async () => {
    const h = makeService()

    await h.service.add({
      repoOwner: 'owner',
      repoName: 'binary-repo',
      displayName: 'Binary',
      targetPath: '/usr/local/bin/binary'
    })

    expect(h.getApps().find((app) => app.repoName === 'binary-repo')?.targetPath).toBe(
      '/usr/local/bin/binary'
    )
  })

  it('stores a null targetPath when the input omits it', async () => {
    const h = makeService()

    await h.service.add({ repoOwner: 'owner', repoName: 'plain', displayName: 'Plain' })

    expect(h.getApps().find((app) => app.repoName === 'plain')?.targetPath).toBeNull()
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

    await expect(h.service.remove(99)).rejects.toThrow(/not found/)
    expect(h.getApps().map((app) => app.id)).toEqual([1])
  })

  it('rejects an install type change while the app is installed', async () => {
    const stored = trackedApp({
      id: 1,
      installedVersion: 'v1.0.0',
      installType: InstallType.deb,
      launchCommand: '/usr/bin/app'
    })
    const h = makeService({ apps: [stored] })

    await expect(
      h.service.update(trackedApp({ id: 1, installedVersion: 'v1.0.0', installType: InstallType.binary }))
    ).rejects.toThrow(/install type/i)

    // The rejected edit wrote nothing: the stored type survives.
    expect(h.getApps()[0]?.installType).toBe(InstallType.deb)
    expect(h.writeApps).not.toHaveBeenCalled()
  })

  it('allows an install type change while the app is not installed', async () => {
    const stored = trackedApp({ id: 1, installedVersion: null, installType: InstallType.deb })
    const h = makeService({ apps: [stored] })

    await h.service.update(trackedApp({ id: 1, installedVersion: null, installType: InstallType.binary }))

    expect(h.getApps()[0]?.installType).toBe(InstallType.binary)
  })

  it('clears the appFolder target, selection and links when the type leaves appFolder on a non-installed app', async () => {
    const stored = trackedApp({
      id: 1,
      installedVersion: null,
      installType: InstallType.appFolder,
      targetPath: '/opt/my-app',
      launchCommand: '/opt/my-app/bin/app',
      selectedBinaries: ['bin/app', 'bin/helper'],
      linkPaths: ['/usr/bin/app', '/usr/bin/helper']
    })
    const h = makeService({ apps: [stored] })

    await h.service.update(
      stored.copyWith({
        installType: InstallType.binary,
        targetPath: '/opt/my-app',
        selectedBinaries: ['bin/app'],
        linkPaths: ['/usr/bin/app']
      })
    )

    const persisted = h.getApps()[0]
    expect(persisted?.installType).toBe(InstallType.binary)
    expect(persisted?.targetPath).toBeNull()
    expect(persisted?.selectedBinaries).toEqual([])
    expect(persisted?.linkPaths).toEqual([])
  })

  it('keeps a non-/opt target when the type leaves appFolder', async () => {
    const stored = trackedApp({
      id: 1,
      installedVersion: null,
      installType: InstallType.appFolder,
      targetPath: '/opt/my-app',
      selectedBinaries: ['bin/app'],
      linkPaths: ['/usr/bin/app']
    })
    const h = makeService({ apps: [stored] })

    await h.service.update(
      stored.copyWith({ installType: InstallType.binary, targetPath: '/usr/local/bin/app' })
    )

    const persisted = h.getApps()[0]
    expect(persisted?.installType).toBe(InstallType.binary)
    // A user-chosen file target is not appFolder state and survives.
    expect(persisted?.targetPath).toBe('/usr/local/bin/app')
    expect(persisted?.selectedBinaries).toEqual([])
    expect(persisted?.linkPaths).toEqual([])
  })
})

describe('AppService manifest persistence and virtual anchor', () => {
  const rootManifest: InstalledManifestEntry[] = [
    { path: '/usr/bin/photo', kind: 'file' },
    { path: '/usr/share/applications/photo-app.desktop', kind: 'file' }
  ]
  const rootCreatedDirs = ['/usr/share/applications']

  /** Mocks the release + download + installer flow for an appFolder archive. */
  function mockAppFolderRelease(
    h: ReturnType<typeof makeService>,
    result: {
      launchCommand: string | null
      packageName: string | null
      selectedBinaries?: readonly string[]
      installedManifest?: readonly InstalledManifestEntry[]
      createdDirs?: readonly string[]
    }
  ): void {
    vi.mocked(h.github.getLatestReleaseWithPackageInfo).mockResolvedValue({
      release: release('v2.0.0'),
      packageName: 'app.tar.gz',
      downloadUrl: 'https://example.com/app.tar.gz',
      releaseDate: null
    })
    vi.mocked(h.installer.identifyAssetType).mockReturnValue(InstallType.appFolder)
    vi.mocked(h.installer.downloadFile).mockResolvedValue('/tmp/app.tar.gz')
    vi.mocked(h.installer.installPackage).mockResolvedValue(result)
  }

  it('persists installed_manifest and created_dirs from a root-placed InstallResult', async () => {
    const app = trackedApp({ installType: InstallType.appFolder })
    const h = makeService({ apps: [app] })
    mockAppFolderRelease(h, {
      launchCommand: '/usr/bin/photo',
      packageName: null,
      selectedBinaries: ['usr/bin/photo'],
      installedManifest: rootManifest,
      createdDirs: rootCreatedDirs
    })

    const updated = await h.service.install(app, { folderName: 'photo-app' })

    expect(updated.installedManifest).toEqual(rootManifest)
    expect(updated.createdDirs).toEqual(rootCreatedDirs)
    const stored = h.getApps()[0]
    expect(stored?.installedManifest).toEqual(rootManifest)
    expect(stored?.createdDirs).toEqual(rootCreatedDirs)
  })

  it('clears installed_manifest and created_dirs on uninstall', async () => {
    const app = trackedApp({
      installedVersion: 'v1.0.0',
      installType: InstallType.appFolder,
      launchCommand: '/usr/bin/photo',
      targetPath: '/opt/photo-app',
      installedManifest: rootManifest,
      createdDirs: rootCreatedDirs
    })
    const h = makeService({ apps: [app] })
    vi.mocked(h.resolveLaunchCommand).mockResolvedValue('/usr/bin/photo')

    await h.service.uninstallApp(app)

    const stored = h.getApps()[0]
    expect(stored?.installedManifest).toEqual([])
    expect(stored?.createdDirs).toEqual([])
    expect(stored?.installType).toBeNull()
    expect(stored?.targetPath).toBeNull()
  })

  it('clears installed_manifest and created_dirs when the edit leaves appFolder', async () => {
    const stored = trackedApp({
      id: 1,
      installedVersion: null,
      installType: InstallType.appFolder,
      targetPath: '/opt/photo-app',
      installedManifest: rootManifest,
      createdDirs: rootCreatedDirs
    })
    const h = makeService({ apps: [stored] })

    await h.service.update(stored.copyWith({ installType: InstallType.binary }))

    const persisted = h.getApps()[0]
    expect(persisted?.installType).toBe(InstallType.binary)
    expect(persisted?.installedManifest).toEqual([])
    expect(persisted?.createdDirs).toEqual([])
    expect(persisted?.targetPath).toBeNull()
  })

  it('clears installed_manifest and created_dirs when reconcile clears a stale row', async () => {
    const stale = trackedApp({
      id: 1,
      installedVersion: '1.0.0',
      installType: InstallType.appFolder,
      launchCommand: '/usr/bin/photo',
      targetPath: '/opt/photo-app',
      installedManifest: rootManifest,
      createdDirs: rootCreatedDirs
    })
    const h = makeService({ apps: [stale] })
    vi.mocked(h.resolveLaunchCommand).mockResolvedValue(null)
    vi.mocked(h.findInstalledPackage).mockResolvedValue(null)

    await h.service.reconcileInstallState()

    const cleared = h.getApps()[0]
    expect(cleared?.installedManifest).toEqual([])
    expect(cleared?.createdDirs).toEqual([])
    expect(cleared?.targetPath).toBeNull()
    expect(cleared?.installType).toBeNull()
  })

  it('keeps install_type=appFolder, /usr/bin launchCommand and /opt virtual anchor for a root placement', async () => {
    const app = trackedApp({ installType: InstallType.appFolder })
    const h = makeService({ apps: [app] })
    mockAppFolderRelease(h, {
      launchCommand: '/usr/bin/photo',
      packageName: null,
      selectedBinaries: ['usr/bin/photo'],
      installedManifest: rootManifest,
      createdDirs: rootCreatedDirs
    })

    const updated = await h.service.install(app, { folderName: 'photo-app' })

    expect(updated.installType).toBe(InstallType.appFolder)
    expect(updated.launchCommand).toBe('/usr/bin/photo')
    expect(updated.targetPath).toBe('/opt/photo-app')
    expect(h.getApps()[0]?.targetPath).toBe('/opt/photo-app')
  })

  it('persists install_type=appFolder and launchCommand /usr/bin/bar for root-placed zip and tar records', async () => {
    for (const assetName of ['app.zip', 'app.tar.gz'] as const) {
      const app = trackedApp()
      const h = makeService({ apps: [app] })
      vi.mocked(h.github.getLatestReleaseWithPackageInfo).mockResolvedValue({
        release: release('v2.0.0'),
        packageName: assetName,
        downloadUrl: `https://example.com/${assetName}`,
        releaseDate: null
      })
      vi.mocked(h.installer.identifyAssetType).mockReturnValue(InstallType.appFolder)
      vi.mocked(h.installer.downloadFile).mockResolvedValue(`/tmp/${assetName}`)
      vi.mocked(h.installer.installPackage).mockResolvedValue({
        launchCommand: '/usr/bin/bar',
        packageName: null,
        selectedBinaries: ['usr/bin/bar'],
        installedManifest: [
          { path: '/usr/bin/bar', kind: 'file' },
          { path: '/usr/share/applications/foo.desktop', kind: 'file' }
        ],
        createdDirs: ['/usr/share/applications']
      })

      const updated = await h.service.install(app, { folderName: 'foo' })

      expect(updated.installType, assetName).toBe(InstallType.appFolder)
      expect(updated.launchCommand, assetName).toBe('/usr/bin/bar')
      const stored = h.getApps()[0]
      expect(stored?.installType, assetName).toBe(InstallType.appFolder)
      expect(stored?.launchCommand, assetName).toBe('/usr/bin/bar')
      expect(stored?.targetPath, assetName).toBe('/opt/foo')
      expect(vi.mocked(h.installer.installPackage).mock.calls[0]?.[0], assetName).toBe(
        `/tmp/${assetName}`
      )
      expect(vi.mocked(h.installer.installPackage).mock.calls[0]?.[1], assetName).toBe(
        InstallType.appFolder
      )
    }
  })

  it('recovers the folderName from the virtual anchor on a root-placed update, not from launchCommand', async () => {
    const app = trackedApp({ installType: InstallType.appFolder })
    const h = makeService({ apps: [app] })
    mockAppFolderRelease(h, {
      launchCommand: '/usr/bin/photo',
      packageName: null,
      selectedBinaries: ['usr/bin/photo'],
      installedManifest: rootManifest,
      createdDirs: rootCreatedDirs
    })
    const installed = await h.service.install(app, { folderName: 'photo-app' })

    mockAppFolderRelease(h, {
      launchCommand: '/usr/bin/photo',
      packageName: null,
      selectedBinaries: ['usr/bin/photo'],
      installedManifest: rootManifest,
      createdDirs: rootCreatedDirs
    })
    await h.service.install(installed, {})

    const forwarded = vi.mocked(h.installer.installPackage).mock.calls[1]?.[2]
    // The anchor `/opt/photo-app` names the folder; `/usr/bin/photo` does not.
    expect(forwarded?.folderName).toBe('photo-app')
    expect(forwarded?.folderName).not.toBe('photo')
    // The previous layout reaches the installer for switch cleanup.
    expect(forwarded?.previousManifest).toEqual(rootManifest)
    expect(forwarded?.previousTargetPath).toBe('/opt/photo-app')
  })

  it('falls back to the repo-derived folder name when a root-placed record has no anchor', async () => {
    const app = trackedApp({
      installType: InstallType.appFolder,
      repoName: 'photo-repo',
      launchCommand: '/usr/bin/photo'
    })
    const h = makeService({ apps: [app] })
    mockAppFolderRelease(h, { launchCommand: '/usr/bin/photo', packageName: null })

    await h.service.install(app, {})

    const forwarded = vi.mocked(h.installer.installPackage).mock.calls[0]?.[2]
    expect(forwarded?.folderName).toBe('photo-repo')
  })

  it('forwards the previous layout for a legacy appFolder update', async () => {
    const app = trackedApp({
      installedVersion: 'v1.0.0',
      installType: InstallType.appFolder,
      targetPath: '/opt/photo-app',
      launchCommand: '/opt/photo-app/bin/photo',
      linkPaths: ['/usr/bin/photo']
    })
    const h = makeService({ apps: [app] })
    mockAppFolderRelease(h, {
      launchCommand: '/usr/bin/photo',
      packageName: null,
      installedManifest: rootManifest,
      createdDirs: rootCreatedDirs
    })

    await h.service.install(app, {})

    const forwarded = vi.mocked(h.installer.installPackage).mock.calls[0]?.[2]
    expect(forwarded?.previousManifest).toEqual([])
    expect(forwarded?.previousManifestIncomplete).toBe(false)
    expect(forwarded?.previousTargetPath).toBe('/opt/photo-app')
    expect(forwarded?.previousLaunchCommand).toBe('/opt/photo-app/bin/photo')
    expect(forwarded?.previousLinkPaths).toEqual(['/usr/bin/photo'])
  })

  it('supplies manifestProvider from TrackedRepository with own and all manifests', async () => {
    const ownManifest: InstalledManifestEntry[] = [{ path: '/usr/bin/photo', kind: 'file' }]
    const otherManifest: InstalledManifestEntry[] = [{ path: '/usr/bin/other', kind: 'file' }]
    const stored = trackedApp({
      id: 1,
      installType: InstallType.appFolder,
      installedManifest: ownManifest
    })
    const other = trackedApp({ id: 2, repoName: 'other', installedManifest: otherManifest })
    const h = makeService({ apps: [stored, other] })
    // The passed app differs from the repository record: the provider must read
    // the stored manifest, not the caller's copy.
    const passed = stored.copyWith({
      installedManifest: [{ path: '/usr/bin/stale', kind: 'file' }]
    })
    let supplied: { own: readonly InstalledManifestEntry[]; all: readonly (readonly InstalledManifestEntry[])[] } | null =
      null
    vi.mocked(h.github.getLatestReleaseWithPackageInfo).mockResolvedValue({
      release: release('v2.0.0'),
      packageName: 'app.tar.gz',
      downloadUrl: 'https://example.com/app.tar.gz',
      releaseDate: null
    })
    vi.mocked(h.installer.identifyAssetType).mockReturnValue(InstallType.appFolder)
    vi.mocked(h.installer.downloadFile).mockResolvedValue('/tmp/app.tar.gz')
    vi.mocked(h.installer.installPackage).mockImplementation(async (_file, _type, options) => {
      if (options?.manifestProvider != null) supplied = await options.manifestProvider()
      return { launchCommand: '/usr/bin/photo', packageName: null }
    })

    await h.service.install(passed, { folderName: 'photo-app' })

    expect(supplied).toEqual({ own: ownManifest, all: [ownManifest, otherManifest] })
    expect(h.readApps).toHaveBeenCalled()
  })
})
