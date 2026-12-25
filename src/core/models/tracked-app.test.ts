// SPDX-License-Identifier: MIT
// Copyright (c) 2024 PlebOne

// Ported 1:1 from `test/models/tracked_app_test.dart`.

import { describe, expect, it, vi } from 'vitest'
import { TrackedApp } from './tracked-app'
import { InstallType } from './install-type'
import { isNewerVersion, looksLikeVersion, normalizeVersion } from '../version'

describe('TrackedApp', () => {
  const app = (opts: { installed?: string | null; latest?: string | null } = {}): TrackedApp =>
    new TrackedApp({
      repoOwner: 'owner',
      repoName: 'repo',
      displayName: 'App',
      installedVersion: opts.installed,
      latestVersion: opts.latest,
      createdAt: new Date('2026-01-01T00:00:00Z')
    })

  it('hasUpdate returns true when latest version is newer', () => {
    expect(app({ installed: '1.0.0', latest: '1.0.1' }).hasUpdate).toBe(true)
  })

  it('hasUpdate returns false when versions are equal', () => {
    expect(app({ installed: '1.0.0', latest: '1.0.0' }).hasUpdate).toBe(false)
  })

  it('hasUpdate returns false when installed version is newer', () => {
    expect(app({ installed: '1.0.1', latest: '1.0.0' }).hasUpdate).toBe(false)
  })

  it('hasUpdate handles v-prefix correctly', () => {
    expect(app({ installed: 'v1.0.0', latest: '1.0.1' }).hasUpdate).toBe(true)
    expect(app({ installed: 'v1.0.0', latest: 'v1.0.1' }).hasUpdate).toBe(true)
    expect(app({ installed: '1.0.0', latest: 'v1.0.1' }).hasUpdate).toBe(true)
  })

  it('hasUpdate handles uppercase V-prefix', () => {
    expect(app({ installed: 'V1.0.0', latest: 'V1.0.1' }).hasUpdate).toBe(true)
  })

  it('hasUpdate compares major/minor/patch numerically', () => {
    expect(app({ installed: '1.0.0', latest: '2.0.0' }).hasUpdate).toBe(true)
    expect(app({ installed: '1.0.0', latest: '1.1.0' }).hasUpdate).toBe(true)
    expect(app({ installed: '1.0.2', latest: '1.0.10' }).hasUpdate).toBe(true)
  })

  it('hasUpdate returns false if installedVersion is null', () => {
    expect(app({ installed: null, latest: '1.0.0' }).hasUpdate).toBe(false)
  })

  it('hasUpdate returns false if latestVersion is null', () => {
    expect(app({ installed: '1.0.0', latest: null }).hasUpdate).toBe(false)
  })

  it('hasUpdate treats a release as newer than a prerelease', () => {
    expect(app({ installed: '1.0.0-alpha', latest: '1.0.0' }).hasUpdate).toBe(true)
  })

  it('isInstalled reflects whether installedVersion is set', () => {
    expect(app({ installed: '1.0.0', latest: '1.0.0' }).isInstalled).toBe(true)
    expect(app({ installed: null, latest: '1.0.0' }).isInstalled).toBe(false)
  })

  it('repoUrl is correct', () => {
    const tracked = new TrackedApp({
      repoOwner: 'owner',
      repoName: 'repo',
      displayName: 'App',
      createdAt: new Date()
    })

    expect(tracked.repoUrl).toBe('https://github.com/owner/repo')
  })

  it('hasUpdate is false when a Debian revision is compared against the same upstream version', () => {
    expect(app({ installed: '2.11.10-1', latest: 'v2.11.10' }).hasUpdate).toBe(false)
  })

  it('REVERSED: hasUpdate is true for an npm release tag because it embeds a real version', () => {
    // This previously asserted `false`, which hid a genuine update: the tag
    // `@biomejs/biome@2.5.15` carries the version 2.5.15, so it compares
    // cleanly against the installed 2.5.10 once the npm prefix is stripped.
    // The raw string is still not version-shaped, so the check must run on
    // the normalised value.
    expect(app({ installed: '2.5.10', latest: '@biomejs/biome@2.5.15' }).hasUpdate).toBe(true)
    // A latest value with no version in it at all is still rejected.
    expect(app({ installed: '2.5.10', latest: 'multiplatform#1' }).hasUpdate).toBe(false)
  })

  it('REGRESSION: hasUpdate stays true for a genuine minor bump', () => {
    expect(app({ installed: '0.6.0', latest: 'v0.7.3' }).hasUpdate).toBe(true)
  })

  it('REGRESSION: hasUpdate stays true for a genuine patch bump', () => {
    expect(app({ installed: '0.0.80', latest: '0.0.84' }).hasUpdate).toBe(true)
  })

  it('REGRESSION: hasUpdate is true for a prefixed release tag, so a real update is not hidden', () => {
    // Real case: bitwarden/clients publishes per-client tags such as
    // `desktop-v2026.9.0`, so the stored latest carries a `desktop-` prefix.
    // That was rejected as "not a version" AND parsed as 0.0.0, so the row
    // never highlighted even though 2026.9.0 was available.
    expect(app({ installed: '2026.8.0', latest: 'desktop-v2026.9.0' }).hasUpdate).toBe(true)
    expect(isNewerVersion('desktop-v2026.9.0', '2026.8.0')).toBe(true)
    expect(isNewerVersion('2026.8.0', 'desktop-v2026.9.0')).toBe(false)
  })

  it('REGRESSION: hasUpdate is true for a prefixed tag that also carries a prerelease suffix', () => {
    // Real case: refactoringhq/tolaria tags releases as
    // `alpha-v2026.9.25-alpha.0006`.
    expect(app({ installed: '2026.5.2', latest: 'alpha-v2026.9.25-alpha.0006' }).hasUpdate).toBe(
      true
    )
  })
})

describe('wire round-trip', () => {
  it('fromMap(toMap(x)) preserves the getter-visible values', () => {
    const original = new TrackedApp({
      id: 7,
      repoOwner: 'owner',
      repoName: 'repo',
      displayName: 'App',
      installedVersion: '1.0.0',
      latestVersion: '1.0.1',
      installType: 'deb',
      launchCommand: 'app',
      packageName: 'app',
      lastChecked: new Date('2026-02-01T10:00:00.000Z'),
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
      latestReleaseDate: new Date('2026-02-02T00:00:00.000Z'),
      architectures: ['amd64'],
      includePrerelease: true
    })

    const rehydrated = TrackedApp.fromMap(original.toMap())

    // Getters lost by Electron's structured clone must work again.
    expect(rehydrated.hasUpdate).toBe(true)
    expect(rehydrated.isInstalled).toBe(true)
    expect(rehydrated.repoUrl).toBe('https://github.com/owner/repo')
    // Data fields survive the snake_case wire form.
    expect(rehydrated.id).toBe(7)
    expect(rehydrated.displayName).toBe('App')
    expect(rehydrated.installedVersion).toBe('1.0.0')
    expect(rehydrated.latestVersion).toBe('1.0.1')
    expect(rehydrated.installType).toBe('deb')
    expect(rehydrated.architectures).toEqual(['amd64'])
    expect(rehydrated.includePrerelease).toBe(true)
    expect(rehydrated.lastChecked?.getTime()).toBe(original.lastChecked?.getTime())
    expect(rehydrated.createdAt.getTime()).toBe(original.createdAt.getTime())
    expect(rehydrated.latestReleaseDate?.getTime()).toBe(original.latestReleaseDate?.getTime())
  })

  it('keeps isInstalled false when there is no installed version', () => {
    const original = new TrackedApp({
      repoOwner: 'owner',
      repoName: 'repo',
      displayName: 'App',
      createdAt: new Date('2026-01-01T00:00:00.000Z')
    })

    expect(TrackedApp.fromMap(original.toMap()).isInstalled).toBe(false)
  })
})

describe('assetName persistence', () => {
  const app = (assetName?: string | null): TrackedApp =>
    new TrackedApp({
      repoOwner: 'owner',
      repoName: 'repo',
      displayName: 'App',
      assetName,
      createdAt: new Date('2026-01-01T00:00:00.000Z')
    })

  it('toMap includes asset_name with the constructed value or null', () => {
    expect(app('pkg_1.2.3_amd64.deb').toMap()['asset_name']).toBe('pkg_1.2.3_amd64.deb')
    expect(app().toMap()['asset_name']).toBeNull()
    expect(app(null).toMap()['asset_name']).toBeNull()
  })

  it('fromMap restores assetName from asset_name', () => {
    const map = app('pkg_1.2.3_amd64.deb').toMap()
    expect(TrackedApp.fromMap(map).assetName).toBe('pkg_1.2.3_amd64.deb')
  })

  it('fromMap yields null when asset_name is absent', () => {
    const map = app('pkg_1.2.3_amd64.deb').toMap()
    delete map['asset_name']
    expect(TrackedApp.fromMap(map).assetName).toBeNull()
  })

  it('copyWith({assetName: null}) clears the pin', () => {
    expect(app('pkg_1.2.3_amd64.deb').copyWith({ assetName: null }).assetName).toBeNull()
  })

  it('copyWith omitting assetName leaves it unchanged', () => {
    const pinned = app('pkg_1.2.3_amd64.deb')
    expect(pinned.copyWith({ displayName: 'Renamed' }).assetName).toBe('pkg_1.2.3_amd64.deb')
    expect(app(null).copyWith({ displayName: 'Renamed' }).assetName).toBeNull()
  })
})

describe('targetPath persistence', () => {
  const app = (targetPath?: string | null): TrackedApp =>
    new TrackedApp({
      repoOwner: 'owner',
      repoName: 'repo',
      displayName: 'App',
      targetPath,
      createdAt: new Date('2026-01-01T00:00:00.000Z')
    })

  it('toMap includes target_path with the constructed value or null', () => {
    expect(app('/opt/app/bin').toMap()['target_path']).toBe('/opt/app/bin')
    expect(app().toMap()['target_path']).toBeNull()
    expect(app(null).toMap()['target_path']).toBeNull()
  })

  it('fromMap restores targetPath from target_path', () => {
    const map = app('/opt/app/bin').toMap()
    expect(TrackedApp.fromMap(map).targetPath).toBe('/opt/app/bin')
  })

  it('round-trips selectedBinaries through selected_binaries', () => {
    const tagged = new TrackedApp({
      repoOwner: 'owner',
      repoName: 'repo',
      displayName: 'App',
      installType: InstallType.appFolder,
      targetPath: '/opt/app',
      selectedBinaries: ['bin/app', 'bin/helper'],
      createdAt: new Date('2026-01-01T00:00:00.000Z')
    })

    expect(tagged.toMap()['selected_binaries']).toEqual(['bin/app', 'bin/helper'])
    expect(TrackedApp.fromMap(tagged.toMap()).selectedBinaries).toEqual(['bin/app', 'bin/helper'])
  })

  it('fromMap yields an empty selection when selected_binaries is absent', () => {
    const map = app().toMap()
    delete map['selected_binaries']
    expect(TrackedApp.fromMap(map).selectedBinaries).toEqual([])
  })

  it('round-trips linkPaths through link_paths so an uninstall can remove the exact links', () => {
    const tagged = new TrackedApp({
      repoOwner: 'owner',
      repoName: 'repo',
      displayName: 'App',
      installType: InstallType.appFolder,
      targetPath: '/opt/app',
      selectedBinaries: ['bin/app', 'bin/helper'],
      linkPaths: ['/usr/bin/app', '/usr/bin/helper'],
      createdAt: new Date('2026-01-01T00:00:00.000Z')
    })

    expect(tagged.toMap()['link_paths']).toEqual(['/usr/bin/app', '/usr/bin/helper'])
    expect(TrackedApp.fromMap(tagged.toMap()).linkPaths).toEqual([
      '/usr/bin/app',
      '/usr/bin/helper'
    ])
  })

  it('fromMap yields an empty link list when link_paths is absent (legacy row)', () => {
    const map = app().toMap()
    delete map['link_paths']
    expect(TrackedApp.fromMap(map).linkPaths).toEqual([])
    expect(app().toMap()['link_paths']).toEqual([])
  })

  it('copyWith({linkPaths: null}) clears the stored links and omitting it keeps them', () => {
    const tagged = new TrackedApp({
      repoOwner: 'owner',
      repoName: 'repo',
      displayName: 'App',
      linkPaths: ['/usr/bin/app'],
      createdAt: new Date('2026-01-01T00:00:00.000Z')
    })

    expect(tagged.copyWith({ linkPaths: null }).linkPaths).toEqual([])
    expect(tagged.copyWith({ displayName: 'Renamed' }).linkPaths).toEqual(['/usr/bin/app'])
  })

  it('fromMap yields null when target_path is absent', () => {
    const map = app('/opt/app/bin').toMap()
    delete map['target_path']
    expect(TrackedApp.fromMap(map).targetPath).toBeNull()
  })

  it('copyWith({targetPath: null}) clears the stored target', () => {
    expect(app('/opt/app/bin').copyWith({ targetPath: null }).targetPath).toBeNull()
  })

  it('copyWith omitting targetPath leaves it unchanged', () => {
    const stored = app('/opt/app/bin')
    expect(stored.copyWith({ displayName: 'Renamed' }).targetPath).toBe('/opt/app/bin')
    expect(app(null).copyWith({ displayName: 'Renamed' }).targetPath).toBeNull()
  })
})

describe('installed manifest', () => {
  const base = (init: Partial<ConstructorParameters<typeof TrackedApp>[0]> = {}): TrackedApp =>
    new TrackedApp({
      id: 42,
      repoOwner: 'owner',
      repoName: 'repo',
      displayName: 'App',
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
      ...init
    })

  const hash = 'a'.repeat(64)

  it('round-trips installed_manifest entries (file/dir/link) and created_dirs through toMap/fromMap/copyWith', () => {
    const manifest = [
      { path: '/usr/bin/app', kind: 'file' as const, role: 'binary', sha256: hash },
      { path: '/usr/share/app', kind: 'dir' as const },
      { path: '/usr/bin/app-link', kind: 'link' as const, symlinkTarget: '/usr/bin/app' }
    ]
    const createdDirs = ['/usr/share/app', '/usr/share/app/icons']
    const original = base({ installedManifest: manifest, createdDirs })

    expect(original.toMap()['installed_manifest']).toEqual(manifest)
    expect(original.toMap()['created_dirs']).toEqual(createdDirs)

    const rehydrated = TrackedApp.fromMap(original.toMap())
    expect(rehydrated.installedManifest).toEqual(manifest)
    expect(rehydrated.createdDirs).toEqual(createdDirs)

    const copied = original.copyWith({
      installedManifest: [{ path: '/usr/bin/next', kind: 'file' }],
      createdDirs: ['/usr/share/next']
    })
    expect(copied.installedManifest).toEqual([{ path: '/usr/bin/next', kind: 'file' }])
    expect(copied.createdDirs).toEqual(['/usr/share/next'])
    expect(TrackedApp.fromMap(copied.toMap()).installedManifest).toEqual(copied.installedManifest)
    expect(TrackedApp.fromMap(copied.toMap()).createdDirs).toEqual(copied.createdDirs)

    const unchanged = original.copyWith({ displayName: 'Renamed' })
    expect(unchanged.installedManifest).toEqual(manifest)
    expect(unchanged.createdDirs).toEqual(createdDirs)

    const cleared = original.copyWith({ installedManifest: null, createdDirs: null })
    expect(cleared.installedManifest).toEqual([])
    expect(cleared.createdDirs).toEqual([])
  })

  it('legacy map without installed_manifest hydrates installedManifest=[] and createdDirs=[]', () => {
    const map = base().toMap()
    delete map['installed_manifest']
    delete map['created_dirs']
    delete map['manifest_incomplete']

    const legacy = TrackedApp.fromMap(map)
    expect(legacy.installedManifest).toEqual([])
    expect(legacy.createdDirs).toEqual([])
    expect(legacy.manifestIncomplete).toBe(false)
    expect(base().toMap()['installed_manifest']).toEqual([])
    expect(base().toMap()['created_dirs']).toEqual([])
  })

  it('drops corrupt entries on fromMap while valid siblings survive and no exception is thrown', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const valid = { path: '/usr/share/app/app', kind: 'file', sha256: hash }
      const map = {
        ...base().toMap(),
        installed_manifest: [
          valid,
          { path: 'usr/bin/app', kind: 'file' },
          { path: '/usr/share/../etc/passwd', kind: 'file' },
          { path: '/usr/bin/app', kind: 'socket' },
          { path: '/usr/bin/bad-hash', kind: 'file', sha256: 'abc123' },
          { path: '/usr/bin/short-hash', kind: 'file', sha256: 'a'.repeat(63) },
          { path: '/usr/bin/non-hex', kind: 'file', sha256: 'z'.repeat(64) },
          'not-an-object'
        ]
      }

      let parsed: TrackedApp | undefined
      expect(() => {
        parsed = TrackedApp.fromMap(map)
      }).not.toThrow()

      expect(parsed?.installedManifest).toEqual([valid])
      expect(warn).toHaveBeenCalled()
      expect(warn.mock.calls.some((call) => call.some((arg) => String(arg).includes('42')))).toBe(
        true
      )
    } finally {
      warn.mockRestore()
    }
  })

  it('marks manifestIncomplete=true for a manifest with one corrupt entry and round-trips the flag', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const corrupt = TrackedApp.fromMap({
        ...base().toMap(),
        installed_manifest: [
          { path: '/usr/bin/ok', kind: 'file' },
          { path: 'relative/path', kind: 'file' }
        ]
      })

      expect(corrupt.manifestIncomplete).toBe(true)
      expect(corrupt.toMap()['manifest_incomplete']).toBe(true)
      expect(TrackedApp.fromMap(corrupt.toMap()).manifestIncomplete).toBe(true)
      expect(corrupt.copyWith({ displayName: 'Renamed' }).manifestIncomplete).toBe(true)
      expect(corrupt.copyWith({ manifestIncomplete: false }).manifestIncomplete).toBe(false)
    } finally {
      warn.mockRestore()
    }
  })

  it('keeps manifestIncomplete false for clean and legacy rows', () => {
    const clean = TrackedApp.fromMap({
      ...base().toMap(),
      installed_manifest: [{ path: '/usr/bin/ok', kind: 'file', sha256: hash }]
    })
    expect(clean.manifestIncomplete).toBe(false)
    expect(clean.toMap()['manifest_incomplete']).toBe(false)

    const legacyMap = base().toMap()
    delete legacyMap['installed_manifest']
    delete legacyMap['manifest_incomplete']
    expect(TrackedApp.fromMap(legacyMap).manifestIncomplete).toBe(false)
  })
})

describe('provider discriminator', () => {
  const app = (init: Partial<ConstructorParameters<typeof TrackedApp>[0]> = {}): TrackedApp =>
    new TrackedApp({
      repoOwner: 'owner',
      repoName: 'repo',
      displayName: 'App',
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
      ...init
    })

  it('defaults to github when the provider is omitted', () => {
    expect(app().provider).toBe('github')
  })

  it('toMap emits the provider', () => {
    expect(app().toMap()['provider']).toBe('github')
    expect(app({ provider: 'sourceforge' }).toMap()['provider']).toBe('sourceforge')
  })

  it('fromMap restores the provider', () => {
    expect(TrackedApp.fromMap(app({ provider: 'sourceforge' }).toMap()).provider).toBe('sourceforge')
  })

  it('fromMap defaults a missing provider to github (legacy rows)', () => {
    const map = app().toMap()
    delete map['provider']
    expect(TrackedApp.fromMap(map).provider).toBe('github')
  })

  it('fromMap defaults an invalid provider to github', () => {
    expect(TrackedApp.fromMap({ ...app().toMap(), provider: 'gitlab' }).provider).toBe('github')
  })

  it('copyWith threads the provider', () => {
    expect(app().copyWith({ provider: 'sourceforge' }).provider).toBe('sourceforge')
    expect(app({ provider: 'sourceforge' }).copyWith({ displayName: 'Renamed' }).provider).toBe(
      'sourceforge'
    )
  })

  it('repoUrl is provider-correct', () => {
    expect(app().repoUrl).toBe('https://github.com/owner/repo')
    // A SourceForge project has no owner; only the slug is used.
    expect(app({ provider: 'sourceforge', repoOwner: '', repoName: 'cudatext' }).repoUrl).toBe(
      'https://sourceforge.net/projects/cudatext/'
    )
  })
})

describe('normalizeVersion', () => {
  it('drops an npm specifier prefix so a dist-tag compares as its bare version', () => {
    expect(normalizeVersion('@biomejs/biome@2.5.14')).toBe('2.5.14')
    expect(normalizeVersion('biome@2.5.14')).toBe('2.5.14')
  })
})

describe('looksLikeVersion', () => {
  it('accepts real version shapes so genuine upgrades still compare', () => {
    expect(looksLikeVersion('1')).toBe(true)
    expect(looksLikeVersion('2.5.14')).toBe(true)
    expect(looksLikeVersion('v2.11.10')).toBe(true)
    expect(looksLikeVersion('2.11.10-1')).toBe(true)
  })

  it('accepts a prefixed tag whose version part is dotted', () => {
    // `desktop-v2026.9.0` is a version tag with a product prefix, not a label.
    expect(looksLikeVersion('desktop-v2026.9.0')).toBe(true)
    expect(looksLikeVersion('cli-v2026.9.0')).toBe(true)
    expect(looksLikeVersion('desktop-2026.9.0')).toBe(true)
    // …including when it carries a prerelease suffix.
    expect(looksLikeVersion('alpha-v2026.9.25-alpha.0006')).toBe(true)
  })

  it('rejects non-version labels so they cannot masquerade as an upgrade', () => {
    expect(looksLikeVersion('@biomejs/biome@2.5.14')).toBe(false)
    expect(looksLikeVersion('multiplatform#1')).toBe(false)
    expect(looksLikeVersion('download_cli.sh')).toBe(false)
    expect(looksLikeVersion('latest.json')).toBe(false)
    // A prefix alone is not enough: the version part must be dotted, so a
    // bare-number tag with a junk separator still fails.
    expect(looksLikeVersion('release-build')).toBe(false)
  })
})

describe('isNewerVersion Debian revision semantics', () => {
  it('treats a lone Debian revision as the same upstream version, not a prerelease', () => {
    expect(isNewerVersion('2.11.10', '2.11.10-1')).toBe(false)
    expect(isNewerVersion('2.11.10-1', '2.11.10')).toBe(false)
  })
})
