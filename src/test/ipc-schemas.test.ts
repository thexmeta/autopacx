// SPDX-License-Identifier: MIT
// Copyright (c) 2024 PlebOne

import { describe, expect, it } from 'vitest'
import { TrackedApp } from '@core/models/tracked-app'
import { InstallType } from '@core/models/install-type'
import { TrackedDebPackage } from '@core/models/tracked-deb-package'
import { TrackedPacstallPackage } from '@core/models/tracked-pacstall-package'
import {
  AddAppArgsSchema,
  GetGithubReleaseAssetsArgsSchema,
  InspectArchiveArgsSchema,
  InspectArchiveResultSchema,
  InstallOptionsSchema,
  InstallTypeSchema,
  NoArgs,
  SettingsSchema,
  TrackedAppSchema,
  TrackedDebPackageSchema,
  TrackedPacstallPackageSchema,
  VersionSchema
} from '../main/ipc-schemas'

describe('NoArgs', () => {
  it('accepts an empty argument list', () => {
    expect(NoArgs.safeParse([]).success).toBe(true)
  })

  it('rejects a payload for a read-only method', () => {
    expect(NoArgs.safeParse([{ unexpected: true }]).success).toBe(false)
  })
})

describe('result schemas', () => {
  it('accepts a TrackedApp wire map produced by toMap()', () => {
    const app = new TrackedApp({
      id: 1,
      repoOwner: 'owner',
      repoName: 'repo',
      displayName: 'App',
      installedVersion: '1.0.0',
      latestVersion: '1.0.1',
      createdAt: new Date('2026-01-01T00:00:00Z')
    })

    expect(TrackedAppSchema.safeParse(app.toMap()).success).toBe(true)
  })

  it('retains asset_name from a TrackedApp wire map produced by toMap()', () => {
    const app = new TrackedApp({
      id: 1,
      repoOwner: 'owner',
      repoName: 'repo',
      displayName: 'App',
      assetName: 'app_1.0.0_amd64.deb',
      createdAt: new Date('2026-01-01T00:00:00Z')
    })

    const result = TrackedAppSchema.safeParse(app.toMap())
    expect(result.success).toBe(true)
    if (!result.success) return
    expect(result.data.asset_name).toBe('app_1.0.0_amd64.deb')
  })

  it('treats a missing asset_name like its sibling nullable fields', () => {
    const app = new TrackedApp({
      id: 1,
      repoOwner: 'owner',
      repoName: 'repo',
      displayName: 'App',
      createdAt: new Date('2026-01-01T00:00:00Z')
    })

    // null is the Auto sentinel: accepted and retained, like tag_prefix.
    const nulled = TrackedAppSchema.safeParse({ ...app.toMap(), asset_name: null })
    expect(nulled.success).toBe(true)
    if (nulled.success) expect(nulled.data.asset_name).toBeNull()

    // A missing key is required-nullable, matching a missing tag_prefix.
    const withoutAssetName = { ...app.toMap() }
    delete withoutAssetName['asset_name']
    const withoutTagPrefix = { ...app.toMap() }
    delete withoutTagPrefix['tag_prefix']
    expect(TrackedAppSchema.safeParse(withoutAssetName).success).toBe(false)
    expect(TrackedAppSchema.safeParse(withoutAssetName).success).toBe(
      TrackedAppSchema.safeParse(withoutTagPrefix).success
    )
  })

  it('retains target_path from a TrackedApp wire map produced by toMap()', () => {
    const app = new TrackedApp({
      id: 1,
      repoOwner: 'owner',
      repoName: 'repo',
      displayName: 'App',
      targetPath: '/usr/local/bin',
      createdAt: new Date('2026-01-01T00:00:00Z')
    })

    const result = TrackedAppSchema.safeParse(app.toMap())
    expect(result.success).toBe(true)
    if (!result.success) return
    expect(result.data.target_path).toBe('/usr/local/bin')
  })

  it('rejects a non-string target_path', () => {
    const app = new TrackedApp({
      id: 1,
      repoOwner: 'owner',
      repoName: 'repo',
      displayName: 'App',
      createdAt: new Date('2026-01-01T00:00:00Z')
    })

    expect(TrackedAppSchema.safeParse({ ...app.toMap(), target_path: 42 }).success).toBe(false)
  })

  it('retains selected_binaries from a TrackedApp wire map and defaults it when absent', () => {
    const app = new TrackedApp({
      id: 1,
      repoOwner: 'owner',
      repoName: 'repo',
      displayName: 'App',
      installType: InstallType.appFolder,
      targetPath: '/opt/photo-app',
      selectedBinaries: ['bin/photo'],
      createdAt: new Date('2026-01-01T00:00:00Z')
    })

    const result = TrackedAppSchema.safeParse(app.toMap())
    expect(result.success).toBe(true)
    if (!result.success) return
    expect(result.data.selected_binaries).toEqual(['bin/photo'])

    // A legacy payload written before the field existed still parses.
    const legacy: Record<string, unknown> = { ...app.toMap() }
    delete legacy['selected_binaries']
    const legacyResult = TrackedAppSchema.safeParse(legacy)
    expect(legacyResult.success).toBe(true)
    if (!legacyResult.success) return
    expect(legacyResult.data.selected_binaries).toEqual([])
  })

  it('retains link_paths from a TrackedApp wire map and defaults it when absent', () => {
    const app = new TrackedApp({
      id: 1,
      repoOwner: 'owner',
      repoName: 'repo',
      displayName: 'App',
      installType: InstallType.appFolder,
      targetPath: '/opt/photo-app',
      linkPaths: ['/usr/bin/photo-app', '/usr/bin/helper'],
      createdAt: new Date('2026-01-01T00:00:00Z')
    })

    const result = TrackedAppSchema.safeParse(app.toMap())
    expect(result.success).toBe(true)
    if (!result.success) return
    expect(result.data.link_paths).toEqual(['/usr/bin/photo-app', '/usr/bin/helper'])

    const legacy: Record<string, unknown> = { ...app.toMap() }
    delete legacy['link_paths']
    const legacyResult = TrackedAppSchema.safeParse(legacy)
    expect(legacyResult.success).toBe(true)
    if (!legacyResult.success) return
    expect(legacyResult.data.link_paths).toEqual([])
  })

  it('defaults a legacy TrackedApp payload without a provider to github', () => {
    const app = new TrackedApp({
      id: 1,
      repoOwner: 'owner',
      repoName: 'repo',
      displayName: 'App',
      createdAt: new Date('2026-01-01T00:00:00Z')
    })
    const map = app.toMap()
    delete map['provider']

    const result = TrackedAppSchema.safeParse(map)
    expect(result.success).toBe(true)
    if (!result.success) return
    expect(result.data.provider).toBe('github')
  })

  it('retains an explicit sourceforge provider', () => {
    const app = new TrackedApp({
      id: 1,
      repoOwner: '',
      repoName: 'cudatext',
      displayName: 'CudaText',
      provider: 'sourceforge',
      createdAt: new Date('2026-01-01T00:00:00Z')
    })

    const result = TrackedAppSchema.safeParse(app.toMap())
    expect(result.success).toBe(true)
    if (!result.success) return
    expect(result.data.provider).toBe('sourceforge')
  })

  it('rejects a TrackedApp missing required fields', () => {
    expect(TrackedAppSchema.safeParse({ id: 1 }).success).toBe(false)
  })

  it('rejects a TrackedApp whose date is not an ISO instant', () => {
    const app = new TrackedApp({
      repoOwner: 'owner',
      repoName: 'repo',
      displayName: 'App',
      createdAt: new Date('2026-01-01T00:00:00Z')
    })

    expect(TrackedAppSchema.safeParse({ ...app.toMap(), created_at: 'not-a-date' }).success).toBe(
      false
    )
  })

  it('rejects a TrackedApp whose provider is not a known value', () => {
    const app = new TrackedApp({
      repoOwner: 'owner',
      repoName: 'repo',
      displayName: 'App',
      createdAt: new Date('2026-01-01T00:00:00Z')
    })

    expect(TrackedAppSchema.safeParse({ ...app.toMap(), provider: 'gitlab' }).success).toBe(false)
  })

  it('accepts a TrackedDebPackage wire map produced by toMap()', () => {
    const pkg = new TrackedDebPackage({
      id: 1,
      name: 'thing',
      packageUrl: 'https://example.com/thing.deb',
      createdAt: new Date('2026-01-01T00:00:00Z')
    })

    expect(TrackedDebPackageSchema.safeParse(pkg.toMap()).success).toBe(true)
  })

  it('rejects a TrackedDebPackage missing required fields', () => {
    expect(TrackedDebPackageSchema.safeParse({ id: 1 }).success).toBe(false)
  })

  it('accepts a TrackedPacstallPackage wire map produced by toMap()', () => {
    const pkg = new TrackedPacstallPackage({
      id: 1,
      name: 'neovim',
      createdAt: new Date('2026-01-01T00:00:00Z'),
      registryRepo: 'pacstall/pacstall-programs'
    })

    expect(TrackedPacstallPackageSchema.safeParse(pkg.toMap()).success).toBe(true)
  })

  it('rejects a TrackedPacstallPackage missing required fields', () => {
    expect(TrackedPacstallPackageSchema.safeParse({ id: 1 }).success).toBe(false)
  })

  it('accepts a settings record and a version string', () => {
    expect(SettingsSchema.safeParse({ theme: 'dark', github_releases_per_page: 50 }).success).toBe(
      true
    )
    expect(
      SettingsSchema.safeParse({ pacstall_enabled: true, github_search_sort: 'stars' }).success
    ).toBe(true)
    expect(VersionSchema.safeParse('0.1.0').success).toBe(true)
    expect(VersionSchema.safeParse(1).success).toBe(false)
  })
})

describe('AddAppArgsSchema', () => {
  const github = { repoOwner: 'owner', repoName: 'repo', displayName: 'App' }

  it('accepts an omitted provider (defaulting to github)', () => {
    const result = AddAppArgsSchema.safeParse([github])
    expect(result.success).toBe(true)
  })

  it('accepts a sourceforge provider with an empty owner', () => {
    const result = AddAppArgsSchema.safeParse([
      { provider: 'sourceforge', repoOwner: '', repoName: 'cudatext', displayName: 'CudaText' }
    ])
    expect(result.success).toBe(true)
  })

  it('rejects an empty owner for a github app', () => {
    expect(AddAppArgsSchema.safeParse([{ ...github, repoOwner: '' }]).success).toBe(false)
  })

  it('requires a non-empty repo name', () => {
    expect(AddAppArgsSchema.safeParse([{ ...github, repoName: '' }]).success).toBe(false)
  })
})

describe('GetGithubReleaseAssetsArgsSchema', () => {
  const github = { repoOwner: 'o', repoName: 'r' }

  it('accepts an omitted provider (defaulting to github)', () => {
    expect(GetGithubReleaseAssetsArgsSchema.safeParse([github]).success).toBe(true)
  })

  it('accepts a sourceforge provider with an empty owner', () => {
    expect(
      GetGithubReleaseAssetsArgsSchema.safeParse([
        { provider: 'sourceforge', repoOwner: '', repoName: 'cudatext' }
      ]).success
    ).toBe(true)
  })

  it('rejects an empty owner for a github lookup', () => {
    expect(GetGithubReleaseAssetsArgsSchema.safeParse([{ ...github, repoOwner: '' }]).success).toBe(
      false
    )
  })
})

describe('InstallTypeSchema', () => {
  it('accepts the appFolder wire value', () => {
    expect(InstallTypeSchema.safeParse('appFolder').success).toBe(true)
  })

  it('still accepts every pre-existing wire value', () => {
    for (const value of ['deb', 'rpm', 'appImage', 'flatpak', 'snap', 'binary', 'source']) {
      expect(InstallTypeSchema.safeParse(value).success, value).toBe(true)
    }
  })

  it('rejects an unknown install type', () => {
    // The wire value is camelCase, so the lowercase spelling is not a known type.
    expect(InstallTypeSchema.safeParse('appfolder').success).toBe(false)
    expect(InstallTypeSchema.safeParse('msi').success).toBe(false)
  })
})

describe('InspectArchiveArgsSchema', () => {
  it('accepts a single archive path', () => {
    expect(InspectArchiveArgsSchema.safeParse(['/tmp/app.tar.gz']).success).toBe(true)
  })

  it('rejects a missing, non-string or over-long argument list', () => {
    expect(InspectArchiveArgsSchema.safeParse([]).success).toBe(false)
    expect(InspectArchiveArgsSchema.safeParse([42]).success).toBe(false)
    expect(InspectArchiveArgsSchema.safeParse(['/tmp/a.zip', '/tmp/b.zip']).success).toBe(false)
  })
})

describe('InspectArchiveResultSchema', () => {
  it('accepts an appFolder classification with its binaries', () => {
    expect(
      InspectArchiveResultSchema.safeParse({ installType: 'appFolder', binaries: ['bin/tool'] })
        .success
    ).toBe(true)
  })

  it('accepts an unknown classification with no binaries', () => {
    expect(InspectArchiveResultSchema.safeParse({ installType: null, binaries: [] }).success).toBe(
      true
    )
  })

  it('rejects an unknown install type', () => {
    expect(
      InspectArchiveResultSchema.safeParse({ installType: 'appfolder', binaries: [] }).success
    ).toBe(false)
  })

  it('rejects a non-string binary entry or a missing binaries list', () => {
    expect(
      InspectArchiveResultSchema.safeParse({ installType: 'appFolder', binaries: [1] }).success
    ).toBe(false)
    expect(InspectArchiveResultSchema.safeParse({ installType: 'appFolder' }).success).toBe(false)
  })
})

describe('InstallOptionsSchema', () => {
  it('accepts an appFolder folder name that is one safe /opt segment', () => {
    expect(
      InstallOptionsSchema.safeParse({
        folderName: 'My_App-1.0+x',
        selectedBinaries: ['bin/app', 'bin/helper']
      }).success
    ).toBe(true)
  })

  it('rejects a folder name the /opt segment pattern forbids', () => {
    for (const folderName of ['', 'a/b', '../x', '-foo', '.hidden', 'a b']) {
      expect(InstallOptionsSchema.safeParse({ folderName }).success, folderName).toBe(false)
    }
  })

  it('rejects a dot-dot segment that the character pattern alone would allow', () => {
    expect(InstallOptionsSchema.safeParse({ folderName: 'a..b' }).success).toBe(false)
  })

  it('rejects a non-string binary selection', () => {
    expect(InstallOptionsSchema.safeParse({ selectedBinaries: [1] }).success).toBe(false)
  })

  it('accepts archive-relative binary selections, including a .. inside a component', () => {
    expect(
      InstallOptionsSchema.safeParse({ selectedBinaries: ['bin/app', 'a..b/README'] }).success
    ).toBe(true)
  })

  it('rejects a selection that is absolute, traversing or carries control characters', () => {
    for (const selected of [
      '/etc/passwd',
      '../etc/passwd',
      'a/../b',
      'a\\b',
      'a\nb',
      ''
    ]) {
      expect(
        InstallOptionsSchema.safeParse({ selectedBinaries: [selected] }).success,
        JSON.stringify(selected)
      ).toBe(false)
    }
  })
})
