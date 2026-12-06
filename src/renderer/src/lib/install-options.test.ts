// SPDX-License-Identifier: MIT
// Copyright (c) 2024 PlebOne

import { describe, expect, it } from 'vitest'
import { InstallType } from '@core/models/install-type'
import { TrackedApp, type TrackedAppInit } from '@core/models/tracked-app'
import {
  candidateMatchesDir,
  executableName,
  folderNameFromRepo,
  installTargetBasename,
  installedPath,
  isValidFolderName,
  joinInstallTarget,
  needsInstallOptions,
  needsInstallTarget
} from './install-options'

function app(overrides: Partial<TrackedAppInit> = {}): TrackedApp {
  return new TrackedApp({
    repoOwner: 'owner',
    repoName: 'MyRepo',
    displayName: 'My App',
    createdAt: new Date('2026-01-01T00:00:00Z'),
    ...overrides
  })
}

describe('executableName', () => {
  it('uses the basename of the first token of the launch command', () => {
    expect(executableName(app({ launchCommand: '/usr/bin/tool --flag' }))).toBe('tool')
  })

  it('falls back to the package name', () => {
    expect(executableName(app({ packageName: 'my-pkg' }))).toBe('my-pkg')
  })

  it('falls back to the lower-cased repo name', () => {
    expect(executableName(app())).toBe('myrepo')
  })
})

describe('needsInstallTarget', () => {
  it('is true only for a raw binary install', () => {
    expect(needsInstallTarget('binary')).toBe(true)
    expect(needsInstallTarget('deb')).toBe(false)
    expect(needsInstallTarget('appImage')).toBe(false)
    expect(needsInstallTarget(null)).toBe(false)
  })

  it('is false for an appFolder install (the destination is /opt/<name>)', () => {
    expect(needsInstallTarget(InstallType.appFolder)).toBe(false)
  })
})

describe('needsInstallOptions', () => {
  it('asks for install options for a binary or appFolder install with no stored target', () => {
    expect(needsInstallOptions(app({ installType: InstallType.binary }))).toBe(true)
    expect(needsInstallOptions(app({ installType: InstallType.appFolder }))).toBe(true)
  })

  it('does not ask for a binary install whose target is already stored', () => {
    expect(
      needsInstallOptions(app({ installType: InstallType.binary, targetPath: '/usr/bin/myrepo' }))
    ).toBe(false)
  })

  it('does not ask for an appFolder install that stores its /opt folder', () => {
    expect(
      needsInstallOptions(app({ installType: InstallType.appFolder, targetPath: '/opt/my-repo' }))
    ).toBe(false)
  })

  it('installs package-managed and AppImage types without asking', () => {
    expect(needsInstallOptions(app({ installType: InstallType.deb }))).toBe(false)
    expect(needsInstallOptions(app({ installType: InstallType.appImage }))).toBe(false)
    expect(needsInstallOptions(app())).toBe(false)
  })
})

describe('isValidFolderName', () => {
  it('accepts names the /opt directory pattern allows', () => {
    expect(isValidFolderName('my-app')).toBe(true)
    expect(isValidFolderName('App_1.0+x')).toBe(true)
  })

  it('rejects empty names, path separators, a leading separator and ..', () => {
    expect(isValidFolderName('')).toBe(false)
    expect(isValidFolderName('a/b')).toBe(false)
    expect(isValidFolderName('../x')).toBe(false)
    expect(isValidFolderName('-foo')).toBe(false)
    expect(isValidFolderName('a..b')).toBe(false)
  })
})

describe('folderNameFromRepo', () => {
  it('lower-cases the repo name', () => {
    expect(folderNameFromRepo('CodeGraph', 'Code Graph')).toBe('codegraph')
  })

  it('replaces characters the pattern forbids with a dash', () => {
    expect(folderNameFromRepo('My@App', 'My App')).toBe('my-app')
  })

  it('keeps the pattern-allowed punctuation as-is', () => {
    expect(folderNameFromRepo('My_App', 'My App')).toBe('my_app')
  })

  it('falls back to the display name when the repo name is blank', () => {
    expect(folderNameFromRepo('  ', 'My App')).toBe('my-app')
  })

  it('falls back to app when the sanitized name is unusable', () => {
    expect(folderNameFromRepo('_weird', 'Weird')).toBe('app')
    expect(folderNameFromRepo('a..b', 'Dots')).toBe('app')
    expect(folderNameFromRepo('', '')).toBe('app')
  })
})

describe('installedPath', () => {
  it('returns the path for an installed binary app', () => {
    const app_ = app({
      installType: InstallType.binary,
      installedVersion: '1.0.0',
      launchCommand: '/home/u/.local/bin/tool'
    })
    expect(installedPath(app_)).toBe('/home/u/.local/bin/tool')
  })

  it('returns the path for an installed appImage app', () => {
    const app_ = app({
      installType: InstallType.appImage,
      installedVersion: '1.0.0',
      launchCommand: '/home/u/Applications/App.AppImage'
    })
    expect(installedPath(app_)).toBe('/home/u/Applications/App.AppImage')
  })

  it('returns the primary binary path for an installed appFolder app', () => {
    const app_ = app({
      installType: InstallType.appFolder,
      installedVersion: '1.0.0',
      launchCommand: '/opt/my-app/bin/my-app'
    })
    expect(installedPath(app_)).toBe('/opt/my-app/bin/my-app')
  })

  it('returns null for an installed deb app even with a launchCommand', () => {
    const app_ = app({
      installType: InstallType.deb,
      installedVersion: '1.0.0',
      launchCommand: '/usr/bin/thing'
    })
    expect(installedPath(app_)).toBeNull()
  })

  it('returns null for rpm/flatpak apps with a null launchCommand', () => {
    expect(
      installedPath(
        app({ installType: InstallType.rpm, installedVersion: '1.0.0', launchCommand: null })
      )
    ).toBeNull()
    expect(
      installedPath(
        app({ installType: InstallType.flatpak, installedVersion: '1.0.0', launchCommand: null })
      )
    ).toBeNull()
  })

  it('returns null for a binary app that is not installed', () => {
    const app_ = app({
      installType: InstallType.binary,
      launchCommand: '/home/u/.local/bin/tool'
    })
    expect(installedPath(app_)).toBeNull()
  })

  it('returns null for an installed binary app with a blank launchCommand', () => {
    const app_ = app({
      installType: InstallType.binary,
      installedVersion: '1.0.0',
      launchCommand: '   '
    })
    expect(installedPath(app_)).toBeNull()
  })

  it('drops trailing arguments from an installed binary launchCommand', () => {
    const app_ = app({
      installType: InstallType.binary,
      installedVersion: '1.0.0',
      launchCommand: '/usr/bin/tool --flag'
    })
    expect(installedPath(app_)).toBe('/usr/bin/tool')
  })

  it('returns null for an installed binary app with a bare command', () => {
    const app_ = app({
      installType: InstallType.binary,
      installedVersion: '1.0.0',
      launchCommand: 'my-tool'
    })
    expect(installedPath(app_)).toBeNull()
  })

  it('returns null for an installed binary app with a relative path', () => {
    const app_ = app({
      installType: InstallType.binary,
      installedVersion: '1.0.0',
      launchCommand: './tool'
    })
    expect(installedPath(app_)).toBeNull()
  })
})

describe('joinInstallTarget', () => {
  it('joins a directory and a binary name into a full path', () => {
    expect(joinInstallTarget('/usr/bin', 'codegraph')).toBe('/usr/bin/codegraph')
  })

  it('tolerates a trailing slash on the directory', () => {
    expect(joinInstallTarget('/usr/bin/', 'codegraph')).toBe('/usr/bin/codegraph')
  })

  it('returns an empty string when the name is blank', () => {
    expect(joinInstallTarget('/usr/bin', '  ')).toBe('')
  })
})

describe('installTargetBasename', () => {
  it('returns the final path component', () => {
    expect(installTargetBasename('/usr/bin/codegraph')).toBe('codegraph')
  })

  it('returns an empty string for a bare directory path', () => {
    expect(installTargetBasename('/usr/bin/')).toBe('')
    expect(installTargetBasename('')).toBe('')
  })
})

describe('candidateMatchesDir', () => {
  it('matches an exact absolute path', () => {
    expect(candidateMatchesDir('/opt/apps/bin', '/opt/apps/bin')).toBe(true)
  })

  it('matches a ~-prefixed configured path against an absolute candidate', () => {
    expect(candidateMatchesDir('/home/u/.local/bin', '~/.local/bin')).toBe(true)
  })

  it('does not match an unrelated or empty configured directory', () => {
    expect(candidateMatchesDir('/usr/bin', '~/.local/bin')).toBe(false)
    expect(candidateMatchesDir('/usr/bin', '')).toBe(false)
  })
})
