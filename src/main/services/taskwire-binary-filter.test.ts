// SPDX-License-Identifier: MIT
// Copyright (c) 2024 PlebOne

/**
 * Permanent regression suite for the Taskwire bare-binary filter fix
 * (plan `20261012-taskwire-binary-filter`).
 *
 * A Taskwire release ships a bare extension-less `taskwire` executable next to
 * typed artifacts (`Taskwire-x86_64.AppImage`, `Taskwire-2.0.1.flatpak`). Two
 * defects hid the binary from the picker: the classifier call backing the
 * picker dropped the requesting app, and the architecture stage ran before
 * the classifier so the token-less name was arch-dropped under stored
 * `[amd64]` filters. These tests pin the fixed behaviour with fixtures only —
 * no live network.
 */

import { describe, expect, it, vi } from 'vitest'
import { choosePreferredAsset, groupAssetsByInstallType } from '@core/github/asset-options'
import { InstallType } from '@core/models/install-type'
import { Release, ReleaseAsset } from '@core/models/release'
import { TrackedApp } from '@core/models/tracked-app'
import { AppService } from './app-service'
import { GitHubService } from './github-service'
import type { HttpClient, HttpRequestInit, HttpResponse } from './http'
import { InstallerService } from './installer-service'
import type { ExternalCheckerLike, GitHubLike, InstallerLike, TrackedStoreLike } from './ports'
import { GitHubReleaseSource, ReleaseSourceRegistry } from './release-source'
import { TrackedRepository } from './tracked-repository'

/** The production classifier: the real installer behind the service adapter. */
const installer = new InstallerService()

function classify(filename: string, app?: TrackedApp | null): InstallType | null {
  return installer.identifyAssetType(filename, { app: app ?? null })
}

/** A tracked Taskwire app whose own executable is the bare `taskwire` name. */
function taskwireApp(
  overrides: Partial<ConstructorParameters<typeof TrackedApp>[0]> = {}
): TrackedApp {
  return new TrackedApp({
    id: 86,
    repoOwner: 'owner',
    repoName: 'taskwire',
    displayName: 'Taskwire',
    createdAt: new Date('2026-01-01T00:00:00Z'),
    ...overrides
  })
}

function releaseAsset(name: string): ReleaseAsset {
  return new ReleaseAsset({
    name,
    browserDownloadUrl: `https://example.com/${name}`,
    contentType: 'application/octet-stream',
    size: 1024
  })
}

function releaseWith(tagName: string, names: readonly string[]): Release {
  return new Release({
    tagName,
    prerelease: false,
    draft: false,
    publishedAt: new Date('2026-02-01T00:00:00Z'),
    assets: names.map(releaseAsset)
  })
}

/** A stub transport answering every request with `response`. */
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
    size: 1024
  }
}

function releaseJson(tag: string, names: readonly string[]): Record<string, unknown> {
  return {
    tag_name: tag,
    name: 'Taskwire release',
    body: null,
    published_at: '2026-02-01T00:00:00Z',
    prerelease: false,
    draft: false,
    assets: names.map(assetJson)
  }
}

describe('taskwire binary-filter regression: classifier matrix', () => {
  const app = taskwireApp()

  it.each([
    // [asset name, app context, expected verdict]
    ['taskwire', null, null],
    ['taskwire', app, InstallType.binary],
    ['Taskwire', null, null],
    ['Taskwire', app, InstallType.binary],
    ['Taskwire-x86_64.AppImage', null, InstallType.appImage],
    ['Taskwire-x86_64.AppImage', app, InstallType.appImage],
    ['prock.x86_64', null, InstallType.binary],
    ['prock.x86_64', app, InstallType.binary],
    ['Taskwire-native', null, null],
    ['Taskwire-native', app, null],
    ['Taskwire_v1.53', null, null],
    ['Taskwire_v1.53', app, null]
  ] as const)('classifies %s with%s app as %s', (name, context, expected) => {
    expect(classify(name, context), name).toBe(expected)
  })
})

describe('taskwire binary-filter regression: architecture filter', () => {
  const app = taskwireApp({ architectures: ['amd64'] })
  const names = [
    'taskwire',
    'Taskwire-x86_64.AppImage',
    'taskwire-darwin-amd64.tar.gz',
    'Taskwire-2.0.1.flatpak'
  ]

  function service(): GitHubService {
    return new GitHubService({
      httpClient: stubHttp(async () => {
        throw new Error('HTTP must not be called by this test')
      }).client,
      identifyAssetType: classify
    })
  }

  it('retains the bare taskwire binary alongside the AppImage under a stored amd64 filter', () => {
    const release = releaseWith('v2.0.1', names)

    const result = service().filterAssets(release, { architectures: ['amd64'], app })

    expect(result.map((asset) => asset.name)).toEqual(['taskwire', 'Taskwire-x86_64.AppImage'])
  })

  it('drops the bare binary without app context, preserving the old behaviour', () => {
    const release = releaseWith('v2.0.1', names)

    const result = service().filterAssets(release, { architectures: ['amd64'] })

    expect(result.map((asset) => asset.name)).toEqual(['Taskwire-x86_64.AppImage'])
  })

  it('still rejects a foreign-OS asset even though it carries an amd64 token', () => {
    const release = releaseWith('v2.0.1', names)

    const result = service().filterAssets(release, { architectures: ['amd64'], app })

    expect(result.map((asset) => asset.name)).not.toContain('taskwire-darwin-amd64.tar.gz')
  })

  it('still arch-drops a token-less typed asset (flatpak) under the amd64 filter', () => {
    const release = releaseWith('v2.0.1', names)

    const result = service().filterAssets(release, { architectures: ['amd64'], app })

    expect(result.map((asset) => asset.name)).not.toContain('Taskwire-2.0.1.flatpak')
  })
})

describe('taskwire binary-filter regression: picker grouping and auto neutrality', () => {
  const app = taskwireApp({ architectures: ['amd64'] })
  const names = ['taskwire', 'Taskwire-x86_64.AppImage', 'Taskwire-2.0.1.flatpak'] as const

  function service(): GitHubService {
    const { client } = stubHttp(async () => jsonResponse([releaseJson('v2.0.1', names)]))
    return new GitHubService({
      httpClient: client,
      identifyAssetType: classify,
      // A configured token keeps these asset-classification tests on the
      // authenticated path; anonymous requests are refused before transport.
      getSettings: async () => ({ github_token: '[REDACTED]' })
    })
  }

  it('offers binary, appImage and flatpak as separate groups on the unfiltered path', async () => {
    const result = await service().getGithubReleaseAssets('o', 'r', { app })

    expect(result.assets.map((asset) => `${asset.name}:${asset.installType}`)).toEqual([
      `taskwire:${InstallType.binary}`,
      `Taskwire-x86_64.AppImage:${InstallType.appImage}`,
      `Taskwire-2.0.1.flatpak:${InstallType.flatpak}`
    ])
    const groups = groupAssetsByInstallType(result.assets)
    expect(groups.map((group) => group.installType)).toEqual([
      InstallType.binary,
      InstallType.appImage,
      InstallType.flatpak
    ])
  })

  it('keeps binary selectable next to the AppImage through the stored amd64 filter', async () => {
    const result = await service().getGithubReleaseAssets('o', 'r', {
      architectures: ['amd64'],
      app
    })

    expect(result.assets.map((asset) => `${asset.name}:${asset.installType}`)).toEqual([
      `taskwire:${InstallType.binary}`,
      `Taskwire-x86_64.AppImage:${InstallType.appImage}`
    ])
    expect(result.matchedNames).toEqual(['taskwire', 'Taskwire-x86_64.AppImage'])
    expect(result.totalAssets).toBe(3)
    const groups = groupAssetsByInstallType(result.assets)
    expect(groups.map((group) => group.installType)).toEqual([
      InstallType.binary,
      InstallType.appImage
    ])
  })

  it('returns null from choosePreferredAsset on multi-type candidates, so Auto asks the user', async () => {
    const result = await service().getGithubReleaseAssets('o', 'r', {
      architectures: ['amd64'],
      app
    })

    // The renderer dialog calls choosePreferredAsset with empty architectures;
    // a null verdict keeps Auto neutral instead of silently picking a format.
    expect(choosePreferredAsset(result.assets, [])).toBeNull()
  })
})

describe('taskwire binary-filter regression: explicit assetName bypass', () => {
  it('installs the explicitly chosen bare taskwire binary via the app-context gate', async () => {
    const app = taskwireApp({ architectures: ['amd64'] })
    let apps = [app]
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
      getLatestRelease: vi.fn(async () => releaseWith('v2.0.1', ['taskwire'])),
      getLatestReleaseWithPackageInfo: vi.fn(async () => null),
      getGithubReleaseAssets: vi.fn(async () => ({ tagName: null, assets: [], publishedAt: null })),
      searchRepositories: vi.fn(async () => ({
        total_count: 0,
        incomplete_results: false,
        items: []
      }))
    }
    // The installer is real where it matters (the app-context gate) and
    // stubbed where it touches the machine (download/install).
    const installerStub: InstallerLike = {
      identifyAssetType: (filename, options) => installer.identifyAssetType(filename, options),
      downloadFile: vi.fn(async () => '/tmp/taskwire'),
      installPackage: vi.fn(async () => ({
        launchCommand: '/usr/local/bin/taskwire',
        packageName: 'taskwire'
      })),
      uninstallPackage: vi.fn(async () => undefined),
      uninstallDebPackage: vi.fn(async () => undefined),
      launchApp: vi.fn(async () => null),
      launchDebPackage: vi.fn(async () => undefined)
    }
    const external: ExternalCheckerLike = {
      getExternalVersion: vi.fn(async () => null),
      getExternalDebVersion: vi.fn(async () => null)
    }
    const service = new AppService({
      sources: new ReleaseSourceRegistry([new GitHubReleaseSource(github)]),
      installer: installerStub,
      external,
      repo: new TrackedRepository(store)
    })

    const updated = await service.install(app, { assetName: 'taskwire' })

    // No filters are applied on the explicit path: the auto-pick is untouched.
    expect(github.getLatestReleaseWithPackageInfo).not.toHaveBeenCalled()
    expect(installerStub.downloadFile).toHaveBeenCalledWith(
      'https://example.com/taskwire',
      'taskwire'
    )
    expect(installerStub.installPackage).toHaveBeenCalledWith(
      '/tmp/taskwire',
      InstallType.binary,
      expect.anything()
    )
    expect(updated.installType).toBe(InstallType.binary)
    expect(updated.installedVersion).toBe('v2.0.1')
  })
})
