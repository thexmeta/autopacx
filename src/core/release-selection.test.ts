// SPDX-License-Identifier: MIT
// Copyright (c) 2024 PlebOne

/**
 * Direct tests for the provider-agnostic release-selection module.
 *
 * These exercise the exported pure functions with a stand-in classifier and no
 * HTTP transport, proving the logic is reusable by any provider adapter. The
 * GitHub adapter's own behavioural fidelity is pinned separately by
 * `github-service.test.ts`, `default-combo-regression.test.ts` and
 * `taskwire-binary-filter.test.ts`.
 */

import { describe, expect, it } from 'vitest'
import { InstallType } from '@core/models/install-type'
import { Release, ReleaseAsset } from '@core/models/release'
import { TrackedApp } from '@core/models/tracked-app'
import {
  filterAssets,
  findLatestMatchingRelease,
  installableAssets,
  selectPackageInfo
} from './release-selection'
import type { AssetClassifier } from './release-selection'

function asset(name: string, size = 1000): ReleaseAsset {
  return new ReleaseAsset({
    name,
    browserDownloadUrl: `https://example.com/${name}`,
    contentType: 'application/octet-stream',
    size
  })
}

function release({
  tagName = 'v1.0.0',
  assets = [] as ReleaseAsset[],
  prerelease = false,
  publishedAt = new Date('2026-01-02T03:04:05Z')
} = {}): Release {
  return new Release({ tagName, publishedAt, prerelease, draft: false, assets })
}

/** A provider-neutral classifier: only typed archives are installable. */
const classify: AssetClassifier = (name) => {
  if (name.endsWith('.deb')) return InstallType.deb
  if (name.endsWith('.tar.gz')) return InstallType.binary
  return null
}

describe('release-selection filterAssets', () => {
  it('matches everything when no filters are set', () => {
    const r = release({ assets: [asset('app-amd64.deb'), asset('notes.txt')] })
    expect(filterAssets(r, {}, classify)).toHaveLength(2)
  })

  it('applies the glob and architecture filters together', () => {
    const r = release({
      assets: [asset('app-amd64.deb'), asset('app-amd64.tar.gz'), asset('app-arm64.deb')]
    })
    const result = filterAssets(
      r,
      { assetFilterPattern: '*.deb', architectures: ['amd64'] },
      classify
    )
    expect(result.map((a) => a.name)).toEqual(['app-amd64.deb'])
  })

  it('keeps an app-matched bare binary through the arch gate (classifier supplied)', () => {
    const appAware: AssetClassifier = (name, app) => {
      if (name === 'taskwire') return app == null ? null : InstallType.binary
      if (name.endsWith('.deb')) return InstallType.deb
      return null
    }
    const app = new TrackedApp({
      repoOwner: 'o',
      repoName: 'taskwire',
      displayName: 'Taskwire',
      createdAt: new Date('2026-01-01T00:00:00Z')
    })
    const r = release({ assets: [asset('taskwire'), asset('tool-arm64.deb')] })

    expect(filterAssets(r, { architectures: ['amd64'], app }, appAware).map((a) => a.name)).toEqual(
      ['taskwire']
    )
    expect(filterAssets(r, { architectures: ['amd64'] }, appAware)).toEqual([])
  })

  /**
   * Classifier for the app-name glob cases: the bare executable is a binary
   * only through the app context, an `.AppImage` is always an AppImage, and
   * every other name (e.g. `taskwire.sha256`) is unrecognised.
   */
  const appNameClassify: AssetClassifier = (name, app) => {
    if (name === 'taskwire') return app == null ? null : InstallType.binary
    if (name.toLowerCase().endsWith('.appimage')) return InstallType.appImage
    return null
  }

  function taskwireApp(): TrackedApp {
    return new TrackedApp({
      repoOwner: 'majoraexp',
      repoName: 'Taskwire',
      displayName: 'Taskwire',
      launchCommand: '/usr/bin/taskwire',
      createdAt: new Date('2026-01-01T00:00:00Z')
    })
  }

  it("keeps both assets when the filter glob names the app's own name", () => {
    const r = release({
      assets: [asset('taskwire'), asset('Taskwire-x86_64.AppImage'), asset('taskwire.sha256')]
    })

    const result = filterAssets(
      r,
      { assetFilterPattern: 'taskwire', app: taskwireApp() },
      appNameClassify
    )

    // The stored app-name glob documents "this app's files": the bare binary
    // and the app-named AppImage both survive, while the `.sha256` companion
    // is still dropped because it is not installable.
    expect(result.map((a) => a.name)).toEqual(['taskwire', 'Taskwire-x86_64.AppImage'])
  })

  it('keeps a non-app-name glob mismatch final', () => {
    const r = release({ assets: [asset('taskwire'), asset('app-amd64.deb')] })

    const result = filterAssets(
      r,
      { assetFilterPattern: '*.deb', app: taskwireApp() },
      appNameClassify
    )

    expect(result.map((a) => a.name)).toEqual(['app-amd64.deb'])
  })

  it('does not rescue an app-name glob that names a different app', () => {
    const otherApp = new TrackedApp({
      repoOwner: 'matrohin',
      repoName: 'prock',
      displayName: 'prock',
      createdAt: new Date('2026-01-01T00:00:00Z')
    })
    const r = release({ assets: [asset('Taskwire-x86_64.AppImage')] })

    expect(
      filterAssets(r, { assetFilterPattern: 'taskwire', app: otherApp }, appNameClassify)
    ).toEqual([])
  })
})

describe('release-selection findLatestMatchingRelease', () => {
  it('picks the newest release with a surviving asset and reports the pre-filter count', () => {
    const releases = [
      release({ tagName: 'v2.0.0', assets: [asset('app.sha256')] }),
      release({ tagName: 'v1.0.0', assets: [asset('app-amd64.deb'), asset('app.sha256')] })
    ]
    const match = findLatestMatchingRelease(releases, { architectures: ['amd64'] }, classify)

    expect(match?.release.tagName).toBe('v1.0.0')
    expect(match?.release.assets.map((a) => a.name)).toEqual(['app-amd64.deb'])
    expect(match?.totalAssets).toBe(2)
  })

  it('excludes prereleases unless requested and honours the tag prefix', () => {
    const releases = [
      release({ tagName: 'v2.0.0-beta', prerelease: true, assets: [asset('a.deb')] }),
      release({ tagName: 'app-1.0.0', assets: [asset('b.deb')] })
    ]
    expect(findLatestMatchingRelease(releases, {}, classify)?.release.tagName).toBe('app-1.0.0')
    expect(
      findLatestMatchingRelease(releases, { tagPrefix: 'app' }, classify)?.release.tagName
    ).toBe('app-1.0.0')
    expect(
      findLatestMatchingRelease(releases, { includePrerelease: true }, classify)?.release.tagName
    ).toBe('v2.0.0-beta')
  })

  it('returns null when nothing matches', () => {
    expect(
      findLatestMatchingRelease(
        [release({ assets: [asset('a.rpm')] })],
        { assetFilterPattern: '*.deb' },
        classify
      )
    ).toBeNull()
  })
})

describe('release-selection selectPackageInfo', () => {
  it('picks the first architecture-matching asset', () => {
    const r = release({ assets: [asset('app-amd64.deb'), asset('app-arm64.deb')] })
    expect(selectPackageInfo(r, ['arm64']).packageName).toBe('app-arm64.deb')
  })

  it('falls back to the first asset without an architecture filter', () => {
    const r = release({ assets: [asset('first.deb'), asset('second.deb')] })
    expect(selectPackageInfo(r, []).packageName).toBe('first.deb')
  })

  it('reports the release date and a null selection for an empty release', () => {
    expect(selectPackageInfo(release(), ['amd64'])).toEqual({
      packageName: null,
      downloadUrl: null,
      releaseDate: '2026-01-02T03:04:05.000Z'
    })
  })

  it('prefers the asset naming the installed package over the first asset', () => {
    const r = release({
      assets: [
        asset('clickhouse-client_26.10.5.57_amd64.deb'),
        asset('clickhouse-server_26.10.5.57_amd64.deb')
      ]
    })

    // Without the installed name the first asset wins, so the preference is
    // what moves the pick — not an accident of ordering.
    expect(selectPackageInfo(r, ['amd64']).packageName).toBe(
      'clickhouse-client_26.10.5.57_amd64.deb'
    )
    expect(selectPackageInfo(r, ['amd64'], 'clickhouse-server').packageName).toBe(
      'clickhouse-server_26.10.5.57_amd64.deb'
    )
  })

  it('keeps the current pick when the installed package matches no asset', () => {
    const r = release({
      assets: [
        asset('clickhouse-client_26.10.5.57_amd64.deb'),
        asset('clickhouse-server_26.10.5.57_amd64.deb')
      ]
    })

    expect(selectPackageInfo(r, ['amd64'], 'postgresql-16').packageName).toBe(
      'clickhouse-client_26.10.5.57_amd64.deb'
    )
    expect(selectPackageInfo(r, ['amd64'], '').packageName).toBe(
      'clickhouse-client_26.10.5.57_amd64.deb'
    )
  })

  it('applies the architecture preference inside the installed-package matches', () => {
    const r = release({
      assets: [
        asset('clickhouse-server_26.10.5.57_arm64.deb'),
        asset('clickhouse-server_26.10.5.57_amd64.deb'),
        asset('clickhouse-client_26.10.5.57_amd64.deb')
      ]
    })

    expect(selectPackageInfo(r, ['amd64'], 'clickhouse-server').packageName).toBe(
      'clickhouse-server_26.10.5.57_amd64.deb'
    )
  })

  it('never lets a name match on another architecture override the arch gate', () => {
    const r = release({
      assets: [
        asset('clickhouse-client_26.10.5.57_amd64.deb'),
        asset('clickhouse-server_26.10.5.57_arm64.deb')
      ]
    })

    expect(selectPackageInfo(r, ['amd64'], 'clickhouse-server').packageName).toBe(
      'clickhouse-client_26.10.5.57_amd64.deb'
    )
  })
})

describe('release-selection installableAssets', () => {
  it('keeps only classified assets and maps them to wire options', () => {
    const r = release({ assets: [asset('app-amd64.deb'), asset('app.tar.gz'), asset('notes.txt')] })
    expect(installableAssets(r, (name) => classify(name))).toEqual([
      {
        name: 'app-amd64.deb',
        size: 1000,
        downloadUrl: 'https://example.com/app-amd64.deb',
        installType: InstallType.deb
      },
      {
        name: 'app.tar.gz',
        size: 1000,
        downloadUrl: 'https://example.com/app.tar.gz',
        installType: InstallType.binary
      }
    ])
  })
})
