// SPDX-License-Identifier: MIT
// Copyright (c) 2024 PlebOne

import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import {
  APP_FOLDER_MARKER,
  AUTOPACX_HELPER_PATH,
  MIN_HELPER_VERSION,
  SYSTEM_INSTALL_ROOTS,
  defaultDownloadRoots,
  defaultInstallRoots,
  isAppFolderDestination,
  isArchiveRelativePath,
  isUnderRoot,
  probeRootFollowCapability,
  quoteDesktopExecPath,
  rebuildDesktopEntry,
  validateHelperInvocation
} from './privileged-helper'
import type {
  HelperPathPolicy,
  RootFollowCapability,
  RootFollowProbeRunner,
  SymlinkState
} from './privileged-helper'
import { readProbeLedger } from '../../test/probe-stub'

/**
 * The pure specification of the root-owned helper's validation, mirrored
 * one-for-one by `resources/autopacx-helper`. These tests pin the rules that
 * keep `pkexec <helper> ...` from being usable as a generic root command.
 */

const APP_SUPPORT = '/home/u/.local/share/autopacx'
const DOWNLOADS = `${APP_SUPPORT}/downloads`
const STAGING = `${APP_SUPPORT}/staging`

const policy: HelperPathPolicy = {
  downloadRoots: defaultDownloadRoots(APP_SUPPORT),
  installRoots: defaultInstallRoots('/home/u')
}

describe('privileged helper constants', () => {
  it('binds the installed helper path', () => {
    expect(AUTOPACX_HELPER_PATH).toBe('/usr/lib/autopacx/autopacx-helper')
  })

  it('derives the download and install roots', () => {
    expect(policy.downloadRoots).toEqual([DOWNLOADS, STAGING])
    expect(policy.installRoots).toContain('/usr/local/bin')
    expect(policy.installRoots).toContain('/usr/bin')
    expect(policy.installRoots).toContain('/home/u/.local/bin')
  })
})

describe('isUnderRoot', () => {
  it('accepts the root itself and its children', () => {
    expect(isUnderRoot('/usr/bin', '/usr/bin')).toBe(true)
    expect(isUnderRoot('/usr/bin', '/usr/bin/tool')).toBe(true)
  })

  it('rejects a sibling that shares a prefix', () => {
    expect(isUnderRoot('/usr/bin', '/usr/binfoo')).toBe(false)
    expect(isUnderRoot('/usr/bin', '/usr/bin-evil/tool')).toBe(false)
  })

  it('normalises away traversal so it cannot escape the root', () => {
    expect(isUnderRoot(DOWNLOADS, `${DOWNLOADS}/sub/../app.deb`)).toBe(true)
    expect(isUnderRoot(DOWNLOADS, `${DOWNLOADS}/../../../../etc/passwd`)).toBe(false)
    // `../staging/x` normalises to a sibling of the downloads root, not a child.
    expect(isUnderRoot(DOWNLOADS, `${DOWNLOADS}/../staging/x`)).toBe(false)
  })

  it('rejects relative paths', () => {
    expect(isUnderRoot(DOWNLOADS, 'downloads/x')).toBe(false)
  })
})

describe('validateHelperInvocation — apt-install / rpm-install', () => {
  it('accepts a file under the downloads directory', () => {
    expect(validateHelperInvocation('apt-install', [`${DOWNLOADS}/app.deb`], policy)).toBeNull()
    expect(validateHelperInvocation('rpm-install', [`${DOWNLOADS}/app.rpm`], policy)).toBeNull()
  })

  it('accepts a staged file under the staging directory', () => {
    expect(validateHelperInvocation('apt-install', [`${STAGING}/app.deb`], policy)).toBeNull()
  })

  it('rejects a path outside the downloads directory', () => {
    expect(validateHelperInvocation('apt-install', ['/tmp/app.deb'], policy)).toContain(
      'outside the downloads'
    )
    expect(validateHelperInvocation('rpm-install', ['/etc/passwd'], policy)).toContain(
      'outside the downloads'
    )
  })

  it('rejects traversal that escapes the downloads directory', () => {
    expect(
      validateHelperInvocation('apt-install', [`${DOWNLOADS}/../../../etc/passwd`], policy)
    ).toContain('outside the downloads')
  })

  it('rejects a sibling with a shared prefix', () => {
    expect(validateHelperInvocation('apt-install', [`${DOWNLOADS}-evil/x.deb`], policy)).toContain(
      'outside the downloads'
    )
  })

  it('rejects a relative path and a wrong argument count', () => {
    expect(validateHelperInvocation('apt-install', ['app.deb'], policy)).toContain('absolute')
    expect(validateHelperInvocation('apt-install', [], policy)).toContain('exactly one')
    expect(validateHelperInvocation('apt-install', ['/a', '/b'], policy)).toContain('exactly one')
  })
})

describe('validateHelperInvocation — dpkg-remove / rpm-remove', () => {
  it('accepts a plain package name', () => {
    for (const name of ['cliptoo', 'libqt6gui6t64', 'foo+bar', 'a.b_c-d', 'g++-12']) {
      expect(validateHelperInvocation('dpkg-remove', [name], policy), name).toBeNull()
      expect(validateHelperInvocation('rpm-remove', [name], policy), name).toBeNull()
    }
  })

  it('rejects a name that is not a valid package identifier', () => {
    for (const name of ['', '-r', '/etc/passwd', 'a b', 'a;rm -rf /', 'pkg:amd64', '../x']) {
      expect(validateHelperInvocation('dpkg-remove', [name], policy), name).toContain(
        'invalid package name'
      )
    }
  })

  it('rejects a wrong argument count', () => {
    expect(validateHelperInvocation('rpm-remove', [], policy)).toContain('exactly one')
  })
})

describe('validateHelperInvocation — atomic-install', () => {
  it('accepts a staged source and an allowlisted destination', () => {
    expect(
      validateHelperInvocation(
        'atomic-install',
        [`${STAGING}/tool.new`, '/usr/local/bin/tool'],
        policy
      )
    ).toBeNull()
    expect(
      validateHelperInvocation(
        'atomic-install',
        [`${STAGING}/tool.new`, '/home/u/.local/bin/tool'],
        policy
      )
    ).toBeNull()
  })

  it('rejects a source outside the staging/download directories', () => {
    expect(
      validateHelperInvocation('atomic-install', ['/tmp/tool', '/usr/local/bin/tool'], policy)
    ).toContain('source is outside')
  })

  it('rejects a destination outside the install allowlist', () => {
    expect(
      validateHelperInvocation('atomic-install', [`${STAGING}/tool`, '/etc/tool'], policy)
    ).toContain('destination is outside')
    expect(
      validateHelperInvocation('atomic-install', [`${STAGING}/tool`, '/usr/binfoo/tool'], policy)
    ).toContain('destination is outside')
  })

  it('rejects a wrong argument count', () => {
    expect(validateHelperInvocation('atomic-install', [`${STAGING}/tool`], policy)).toContain(
      '<src> <dest>'
    )
  })
})

describe('validateHelperInvocation — backup / cleanup', () => {
  it('accepts a backup inside an install directory', () => {
    expect(validateHelperInvocation('backup', ['/usr/local/bin/tool'], policy)).toBeNull()
    expect(validateHelperInvocation('backup', ['/home/u/.local/bin/tool'], policy)).toBeNull()
  })

  it('rejects a backup outside the install directories', () => {
    expect(validateHelperInvocation('backup', ['/tmp/tool'], policy)).toContain(
      'outside the allowed install'
    )
  })

  it('accepts a cleanup inside the staging/download directories', () => {
    expect(validateHelperInvocation('cleanup', [`${STAGING}/tool`], policy)).toBeNull()
    expect(validateHelperInvocation('cleanup', [`${DOWNLOADS}/app.deb`], policy)).toBeNull()
  })

  it('rejects a cleanup outside them', () => {
    expect(validateHelperInvocation('cleanup', ['/usr/bin/tool'], policy)).toContain(
      'outside the staging'
    )
  })
})

describe('validateHelperInvocation — binary-remove', () => {
  it('accepts a path inside an install directory', () => {
    expect(validateHelperInvocation('binary-remove', ['/usr/local/bin/tool'], policy)).toBeNull()
    expect(validateHelperInvocation('binary-remove', ['/usr/bin/tool'], policy)).toBeNull()
    expect(
      validateHelperInvocation('binary-remove', ['/home/u/.local/bin/tool'], policy)
    ).toBeNull()
  })

  it('rejects a path outside the install directories', () => {
    expect(validateHelperInvocation('binary-remove', ['/tmp/tool'], policy)).toContain(
      'outside the allowed install'
    )
    expect(validateHelperInvocation('binary-remove', [`${STAGING}/tool`], policy)).toContain(
      'outside the allowed install'
    )
  })

  it('rejects a relative path and a wrong argument count', () => {
    expect(validateHelperInvocation('binary-remove', ['tool'], policy)).toContain('absolute')
    expect(validateHelperInvocation('binary-remove', [], policy)).toContain('exactly one')
    expect(validateHelperInvocation('binary-remove', ['/a', '/b'], policy)).toContain('exactly one')
  })
})

describe('validateHelperInvocation — pacstall verbs', () => {
  it('accepts a plain pacscript name for install/remove/upgrade', () => {
    for (const verb of ['pacstall-install', 'pacstall-remove', 'pacstall-upgrade'] as const) {
      for (const name of ['neovim', 'nodejs', 'foo-bar', 'a.b_c']) {
        expect(validateHelperInvocation(verb, [name], policy), `${verb} ${name}`).toBeNull()
      }
    }
  })

  it('rejects an invalid pacscript name', () => {
    for (const verb of ['pacstall-install', 'pacstall-remove', 'pacstall-upgrade'] as const) {
      for (const name of ['', '-r', '/etc/passwd', 'a b', 'a;rm -rf /', '../x']) {
        expect(validateHelperInvocation(verb, [name], policy), `${verb} ${name}`).toContain(
          'invalid package name'
        )
      }
    }
  })

  it('requires exactly one name for install/remove/upgrade', () => {
    for (const verb of ['pacstall-install', 'pacstall-remove', 'pacstall-upgrade'] as const) {
      expect(validateHelperInvocation(verb, [], policy), verb).toContain('exactly one')
      expect(validateHelperInvocation(verb, ['a', 'b'], policy), verb).toContain('exactly one')
    }
  })

  it('accepts no arguments for pacstall-upgrade-all', () => {
    expect(validateHelperInvocation('pacstall-upgrade-all', [], policy)).toBeNull()
  })

  it('rejects any argument for pacstall-upgrade-all', () => {
    expect(validateHelperInvocation('pacstall-upgrade-all', ['neovim'], policy)).toContain(
      'takes no arguments'
    )
  })
})

describe('validateHelperInvocation — appfolder-install / appfolder-remove', () => {
  const ARCHIVE = `${DOWNLOADS}/bundle.tar.gz`
  const DESKTOP_SRC = `${STAGING}/app.desktop`
  const DEST_DIR = '/opt/my-app'
  const DESKTOP_DEST = '/usr/share/applications/my-app.desktop'
  const STRIP = 'opt/my-app'
  const BIN_REL = 'usr/bin/my-app'
  const SYMLINK = '/usr/bin/my-app'

  // REQ-071 / T1 contract: the strip positional sits immediately after
  // desktop-dest; an empty string means no strip (whole-tree copy).
  const validInstallArgs = [ARCHIVE, DEST_DIR, DESKTOP_SRC, DESKTOP_DEST, STRIP, BIN_REL, SYMLINK]

  it('accepts a valid install with one pair', () => {
    expect(validateHelperInvocation('appfolder-install', validInstallArgs, policy)).toBeNull()
  })

  it('accepts a valid install with multiple pairs', () => {
    expect(
      validateHelperInvocation(
        'appfolder-install',
        [...validInstallArgs, 'usr/bin/helper', '/usr/bin/my-app-helper'],
        policy
      )
    ).toBeNull()
  })

  it('rejects a wrong argument count', () => {
    expect(validateHelperInvocation('appfolder-install', [], policy)).toContain(
      'appfolder-install expects'
    )
    // Zero pairs: the five fixed positionals without a pair.
    expect(
      validateHelperInvocation('appfolder-install', validInstallArgs.slice(0, 5), policy)
    ).toContain('appfolder-install expects')
    // A single leftover argument after the strip positional is not a whole pair.
    expect(
      validateHelperInvocation('appfolder-install', validInstallArgs.slice(0, 6), policy)
    ).toContain('appfolder-install expects')
    // An odd number of pair arguments is not a whole pair.
    expect(
      validateHelperInvocation('appfolder-install', [...validInstallArgs, 'extra'], policy)
    ).toContain('appfolder-install expects')
  })

  it('accepts an empty strip positional and an opt/<folder> strip value', () => {
    for (const strip of ['', 'opt/my-app', 'opt/cliptoo_2.1+b']) {
      expect(
        validateHelperInvocation(
          'appfolder-install',
          [ARCHIVE, DEST_DIR, DESKTOP_SRC, DESKTOP_DEST, strip, BIN_REL, SYMLINK],
          policy
        ),
        JSON.stringify(strip)
      ).toBeNull()
    }
  })

  it('rejects a strip positional with a .. segment, an absolute path or a backslash', () => {
    for (const strip of [
      '..',
      '../outside',
      'opt/../etc',
      'opt/my-app/..',
      '/opt/my-app',
      '/etc/passwd',
      'opt\\my-app',
      'opt/my-app\n',
      'opt/my-app\t'
    ]) {
      expect(
        validateHelperInvocation(
          'appfolder-install',
          [ARCHIVE, DEST_DIR, DESKTOP_SRC, DESKTOP_DEST, strip, BIN_REL, SYMLINK],
          policy
        ),
        JSON.stringify(strip)
      ).toContain('strip prefix')
    }
  })

  it('rejects an archive outside the download directories', () => {
    expect(
      validateHelperInvocation(
        'appfolder-install',
        ['/tmp/bundle.tar.gz', ...validInstallArgs.slice(1)],
        policy
      )
    ).toContain('archive is outside')
  })

  it('rejects a destination outside the install directories', () => {
    expect(
      validateHelperInvocation(
        'appfolder-install',
        [ARCHIVE, '/etc/my-app', ...validInstallArgs.slice(2)],
        policy
      )
    ).toContain('destination must be exactly')
  })

  it('requires a destination that is exactly /opt/<one component>', () => {
    for (const destination of [
      '/usr/share',
      '/usr/lib/my-app',
      '/opt',
      '/opt/my-app/',
      '/opt/a/b',
      '/opt/-my-app',
      '/opt/..',
      '/opt/.hidden',
      '/opt/my app',
      '/opt'
    ]) {
      expect(
        validateHelperInvocation(
          'appfolder-install',
          [ARCHIVE, destination, ...validInstallArgs.slice(2)],
          policy
        ),
        destination
      ).toContain('destination must be exactly /opt/<name>')
    }
  })

  it('accepts the app folder destination grammar and rejects the rest', () => {
    expect(isAppFolderDestination('/opt/my-app')).toBe(true)
    expect(isAppFolderDestination('/opt/cliptoo_2.1+b')).toBe(true)
    expect(isAppFolderDestination('/opt/my-app/bin')).toBe(false)
    expect(isAppFolderDestination('/usr/share/my-app')).toBe(false)
  })

  it('rejects a desktop source outside the download directories', () => {
    expect(
      validateHelperInvocation(
        'appfolder-install',
        [ARCHIVE, DEST_DIR, '/etc/app.desktop', ...validInstallArgs.slice(3)],
        policy
      )
    ).toContain('desktop source is outside')
  })

  it('rejects a desktop destination outside the install directories', () => {
    expect(
      validateHelperInvocation(
        'appfolder-install',
        [ARCHIVE, DEST_DIR, DESKTOP_SRC, '/tmp/app.desktop', ...validInstallArgs.slice(4)],
        policy
      )
    ).toContain('desktop destination is outside')
  })

  it('rejects a binary path with .. traversal', () => {
    expect(
      validateHelperInvocation(
        'appfolder-install',
        [ARCHIVE, DEST_DIR, DESKTOP_SRC, DESKTOP_DEST, STRIP, '../etc/passwd', SYMLINK],
        policy
      )
    ).toContain('binary path must be relative')
  })

  it('rejects a binary path with a backslash', () => {
    expect(
      validateHelperInvocation(
        'appfolder-install',
        [ARCHIVE, DEST_DIR, DESKTOP_SRC, DESKTOP_DEST, STRIP, 'my-app\\bin', SYMLINK],
        policy
      )
    ).toContain('binary path must be relative')
  })

  it('rejects an absolute binary path', () => {
    expect(
      validateHelperInvocation(
        'appfolder-install',
        [ARCHIVE, DEST_DIR, DESKTOP_SRC, DESKTOP_DEST, STRIP, '/opt/my-app/my-app', SYMLINK],
        policy
      )
    ).toContain('binary path must be relative')
  })

  it('rejects a symlink path that is not absolute', () => {
    expect(
      validateHelperInvocation(
        'appfolder-install',
        [ARCHIVE, DEST_DIR, DESKTOP_SRC, DESKTOP_DEST, STRIP, BIN_REL, 'usr/bin/my-app'],
        policy
      )
    ).toContain('symlink path must be an absolute path')
  })

  it('rejects a symlink path outside the install directories', () => {
    expect(
      validateHelperInvocation(
        'appfolder-install',
        [ARCHIVE, DEST_DIR, DESKTOP_SRC, DESKTOP_DEST, STRIP, BIN_REL, '/etc/my-app'],
        policy
      )
    ).toContain('symlink is outside')
  })

  it('rejects a symlink basename that is not a valid package name', () => {
    for (const symlink of ['/usr/bin/my app', '/usr/bin/-rf', '/usr/bin/.hidden']) {
      expect(
        validateHelperInvocation(
          'appfolder-install',
          [ARCHIVE, DEST_DIR, DESKTOP_SRC, DESKTOP_DEST, STRIP, BIN_REL, symlink],
          policy
        ),
        symlink
      ).toContain('symlink basename must be a valid package name')
    }
  })

  it('accepts a valid remove and rejects invalid paths', () => {
    expect(
      validateHelperInvocation('appfolder-remove', [DEST_DIR, DESKTOP_DEST, SYMLINK], policy)
    ).toBeNull()
    expect(validateHelperInvocation('appfolder-remove', [], policy)).toContain(
      'appfolder-remove expects'
    )
    expect(validateHelperInvocation('appfolder-remove', ['/etc/passwd'], policy)).toContain(
      'destination must be exactly /opt/<name>'
    )
    expect(validateHelperInvocation('appfolder-remove', ['opt/my-app'], policy)).toContain(
      'destination must be exactly /opt/<name>'
    )
  })

  it('refuses to remove anything that is not exactly /opt/<one component>', () => {
    for (const destination of ['/usr/share', '/opt', '/opt/a/b', '/usr/bin/my-app']) {
      expect(
        validateHelperInvocation('appfolder-remove', [destination], policy),
        destination
      ).toContain('destination must be exactly /opt/<name>')
    }
    expect(
      validateHelperInvocation('appfolder-remove', [DEST_DIR, '/etc/passwd'], policy)
    ).toContain('outside the allowed install')
  })

  it('refuses a symlink path that exists and is not a symlink', () => {
    const withProbe: HelperPathPolicy = {
      ...policy,
      probeSymlink: () => ({ kind: 'other' })
    }
    expect(validateHelperInvocation('appfolder-install', validInstallArgs, withProbe)).toContain(
      'symlink path exists and is not a symlink'
    )
  })

  it('refuses a symlink that points outside the app tree', () => {
    const withProbe: HelperPathPolicy = {
      ...policy,
      probeSymlink: (linkPath: string): SymlinkState => ({
        kind: 'symlink',
        target: linkPath === SYMLINK ? '/usr/lib/somebody-else/my-app' : SYMLINK
      })
    }
    expect(validateHelperInvocation('appfolder-install', validInstallArgs, withProbe)).toContain(
      'symlink points outside the app tree'
    )
  })

  it('replaces a symlink that already points into the app tree and allows an absent one', () => {
    const inside: HelperPathPolicy = {
      ...policy,
      probeSymlink: () => ({ kind: 'symlink', target: `${DEST_DIR}/${BIN_REL}` })
    }
    expect(validateHelperInvocation('appfolder-install', validInstallArgs, inside)).toBeNull()
    const absent: HelperPathPolicy = { ...policy, probeSymlink: () => ({ kind: 'absent' }) }
    expect(validateHelperInvocation('appfolder-install', validInstallArgs, absent)).toBeNull()
  })

  it('pins the marker file the shell helper requires before deleting', () => {
    expect(APP_FOLDER_MARKER).toBe('.autopacx-appfolder')
  })
})

describe('validateHelperInvocation — appfolder-root-install', () => {
  const ARCHIVE = `${DOWNLOADS}/bundle.tar.gz`
  const DESKTOP_SRC = `${STAGING}/app.desktop`
  const DESKTOP_DEST = '/usr/share/applications/my-app.desktop'
  const STRIP = 'opt/my-app'
  const MEMBER = 'file:opt/my-app/usr/bin/my-app'

  const args = (overrides: {
    archive?: string
    desktopSrc?: string
    desktopDest?: string
    strip?: string
    files?: readonly string[]
  } = {}): string[] => [
    overrides.archive ?? ARCHIVE,
    overrides.desktopSrc ?? DESKTOP_SRC,
    overrides.desktopDest ?? DESKTOP_DEST,
    overrides.strip ?? STRIP,
    ...(overrides.files ?? [MEMBER])
  ]

  it('accepts a valid stripped invocation with one or more files', () => {
    expect(validateHelperInvocation('appfolder-root-install', args(), policy)).toBeNull()
    expect(
      validateHelperInvocation(
        'appfolder-root-install',
        args({
          files: [MEMBER, 'file:opt/my-app/usr/share/my-app/data.txt']
        }),
        policy
      )
    ).toBeNull()
  })

  it('accepts an empty strip with bare member paths', () => {
    expect(
      validateHelperInvocation(
        'appfolder-root-install',
        args({ strip: '', files: ['file:usr/bin/my-app', 'file:opt/my-app/bin/tool'] }),
        policy
      )
    ).toBeNull()
  })

  it('rejects a missing file argument or the wrong argv shape', () => {
    expect(validateHelperInvocation('appfolder-root-install', [], policy)).toContain(
      'appfolder-root-install expects'
    )
    expect(
      validateHelperInvocation(
        'appfolder-root-install',
        [ARCHIVE, DESKTOP_SRC, DESKTOP_DEST, STRIP],
        policy
      )
    ).toContain('appfolder-root-install expects')
    expect(
      validateHelperInvocation('appfolder-root-install', args({ files: ['/usr/bin/my-app'] }), policy)
    ).toContain('file argument must start with file:')
  })

  it('rejects an archive outside the downloads directory and a desktop source outside it', () => {
    expect(
      validateHelperInvocation('appfolder-root-install', args({ archive: '/tmp/bundle.tar.gz' }), policy)
    ).toContain('archive is outside the downloads directory')
    expect(
      validateHelperInvocation('appfolder-root-install', args({ archive: 'bundle.tar.gz' }), policy)
    ).toContain('archive path must be an absolute path')
    expect(
      validateHelperInvocation('appfolder-root-install', args({ desktopSrc: '/etc/app.desktop' }), policy)
    ).toContain('desktop source is outside the downloads directory')
  })

  it('rejects desktop destinations outside SYSTEM_INSTALL_ROOTS, protected paths, / and top-level dirs', () => {
    for (const destination of ['/tmp/app.desktop', '/etc/app.desktop', '/home/u/.local/bin/app.desktop']) {
      expect(
        validateHelperInvocation(
          'appfolder-root-install',
          args({ desktopDest: destination }),
          policy
        ),
        destination
      ).toContain('desktop destination is outside the allowed install directories')
    }
    for (const destination of [
      '/usr/lib/autopacx/app.desktop',
      '/usr/share/polkit-1/actions/app.policy',
      '/etc/polkit-1/rules.d/app.rules',
      '/usr/bin/apt'
    ]) {
      expect(
        validateHelperInvocation(
          'appfolder-root-install',
          args({ desktopDest: destination }),
          policy
        ),
        destination
      ).toContain('desktop destination is under a protected path')
    }
    expect(
      validateHelperInvocation('appfolder-root-install', args({ desktopDest: '/' }), policy)
    ).toContain('desktop destination must not be /')
    for (const destination of ['/usr', '/opt', '/bin']) {
      expect(
        validateHelperInvocation(
          'appfolder-root-install',
          args({ desktopDest: destination }),
          policy
        ),
        destination
      ).toContain('desktop destination must not be a top-level directory')
    }
    expect(
      validateHelperInvocation('appfolder-root-install', args({ desktopDest: 'app.desktop' }), policy)
    ).toContain('desktop destination must be an absolute path')
  })

  it('rejects a strip prefix that is not empty or a plain relative path', () => {
    for (const strip of [
      '..',
      '../outside',
      'opt/../etc',
      '/opt/my-app',
      '/etc/passwd',
      'opt\\my-app',
      'opt/my-app/',
      './opt/my-app',
      'opt//my-app',
      'opt/my-app\n'
    ]) {
      expect(
        validateHelperInvocation(
          'appfolder-root-install',
          args({ strip, files: ['file:opt/my-app/usr/bin/my-app'] }),
          policy
        ),
        JSON.stringify(strip)
      ).toContain('strip prefix must be empty or a relative path')
    }
  })

  it('rejects member paths that are absolute, escaping, carry a backslash or a dot segment', () => {
    for (const member of [
      'file:',
      'file:/etc/passwd',
      'file:../outside',
      'file:opt/my-app/../etc/passwd',
      'file:opt/my-app\\usr\\bin\\my-app',
      'file:opt/my-app\na',
      'file:opt/my-app//usr/bin/my-app',
      'file:opt/my-app/./usr/bin/my-app'
    ]) {
      expect(
        validateHelperInvocation(
          'appfolder-root-install',
          args({ files: [member] }),
          policy
        ),
        JSON.stringify(member)
      ).toContain('file path must be relative without .. or backslashes')
    }
  })

  it('rejects a member that is not under the strip prefix', () => {
    expect(
      validateHelperInvocation(
        'appfolder-root-install',
        args({ files: ['file:opt/other/usr/bin/my-app'] }),
        policy
      )
    ).toContain('member is not under the strip prefix')
  })

  it('rejects targets outside SYSTEM_INSTALL_ROOTS and targets that are a top-level dir', () => {
    for (const member of [
      'file:opt/my-app/etc/passwd',
      'file:opt/my-app/home/u/.local/bin/my-app',
      'file:opt/my-app/var/lib/app'
    ]) {
      expect(
        validateHelperInvocation(
          'appfolder-root-install',
          args({ files: [member] }),
          policy
        ),
        member
      ).toContain('target is outside the allowed install directories')
    }
    for (const member of ['file:usr', 'file:opt', 'file:bin']) {
      expect(
        validateHelperInvocation(
          'appfolder-root-install',
          args({ strip: '', files: [member] }),
          policy
        ),
        member
      ).toContain('target must not be a top-level directory')
    }
  })

  it('rejects every protected root and package-manager binary as a target', () => {
    for (const member of [
      'file:opt/my-app/usr/lib/autopacx/autopacx-helper',
      'file:opt/my-app/usr/lib/autopacx/nested/file',
      'file:opt/my-app/usr/share/polkit-1/actions/org.autopacx.policy',
      'file:opt/my-app/usr/bin/apt',
      'file:opt/my-app/usr/bin/apt-get',
      'file:opt/my-app/usr/bin/dpkg',
      'file:opt/my-app/usr/bin/rpm'
    ]) {
      expect(
        validateHelperInvocation(
          'appfolder-root-install',
          args({ files: [member] }),
          policy
        ),
        member
      ).toContain('target is under a protected path')
    }
    // Every allowlisted system root stays writable by root placement.
    expect(SYSTEM_INSTALL_ROOTS).toContain('/usr/bin')
    expect(SYSTEM_INSTALL_ROOTS).toContain('/opt')
  })
})

describe('validateHelperInvocation — appfolder-root-remove', () => {
  const validArgs = [
    'file:/usr/bin/my-app',
    'file:/usr/share/my-app/data.txt',
    'link:/usr/bin/my-app-link',
    'dir:/usr/share/my-app/icons',
    'dir:/usr/share/my-app'
  ]

  it('accepts kind-prefixed absolute paths grouped file:, link:, dir: with dir last', () => {
    expect(validateHelperInvocation('appfolder-root-remove', validArgs, policy)).toBeNull()
  })

  it('accepts any prefix-ordered subset of the kind groups', () => {
    const subsets: readonly (readonly string[])[] = [
      ['file:/usr/bin/my-app'],
      ['link:/usr/bin/my-app-link'],
      ['dir:/usr/share/my-app'],
      ['file:/usr/bin/my-app', 'dir:/usr/share/my-app'],
      ['link:/usr/bin/my-app-link', 'dir:/usr/share/my-app']
    ]
    for (const subset of subsets) {
      expect(
        validateHelperInvocation('appfolder-root-remove', subset, policy),
        JSON.stringify(subset)
      ).toBeNull()
    }
  })

  it('rejects an empty argv, an unprefixed path and an unknown kind prefix', () => {
    expect(validateHelperInvocation('appfolder-root-remove', [], policy)).toContain(
      'at least one'
    )
    for (const arg of [
      '/usr/bin/my-app',
      'usr/bin/my-app',
      'other:/usr/bin/my-app',
      ':/usr/bin/my-app',
      'file'
    ]) {
      expect(validateHelperInvocation('appfolder-root-remove', [arg], policy), arg).toContain(
        'must start with file:, link: or dir:'
      )
    }
  })

  it('rejects arguments that break the file:, link:, dir: group order', () => {
    const outOfOrder: readonly (readonly string[])[] = [
      ['dir:/usr/share/my-app', 'file:/usr/bin/my-app'],
      ['link:/usr/bin/my-app-link', 'file:/usr/bin/my-app'],
      ['dir:/usr/share/my-app', 'link:/usr/bin/my-app-link'],
      ['file:/usr/bin/a', 'dir:/usr/share/a', 'link:/usr/bin/b']
    ]
    for (const args of outOfOrder) {
      expect(
        validateHelperInvocation('appfolder-root-remove', args, policy),
        JSON.stringify(args)
      ).toContain('grouped file:, link:, dir: in that order')
    }
  })

  it('rejects relative, non-normalised, root and top-level directory paths', () => {
    expect(validateHelperInvocation('appfolder-root-remove', ['file:usr/bin/my-app'], policy)).toContain(
      'absolute paths'
    )
    for (const arg of [
      'file:/usr/bin/../usr/bin/my-app',
      'file:/usr/bin/./my-app',
      'dir:/usr/share//my-app',
      'dir:/usr/share/my-app/'
    ]) {
      expect(validateHelperInvocation('appfolder-root-remove', [arg], policy), arg).toContain(
        'empty, . or .. segments'
      )
    }
    for (const arg of ['file:/', 'link:/', 'dir:/']) {
      expect(validateHelperInvocation('appfolder-root-remove', [arg], policy), arg).toContain(
        'must not be /'
      )
    }
    for (const arg of ['file:/usr', 'dir:/opt', 'dir:/bin']) {
      expect(validateHelperInvocation('appfolder-root-remove', [arg], policy), arg).toContain(
        'must not be a top-level directory'
      )
    }
  })

  it('rejects paths outside SYSTEM_INSTALL_ROOTS and protected paths', () => {
    for (const arg of [
      'file:/etc/passwd',
      'dir:/tmp/my-app',
      'link:/srv/my-app',
      'file:/home/u/.local/bin/my-app'
    ]) {
      expect(validateHelperInvocation('appfolder-root-remove', [arg], policy), arg).toContain(
        'outside the allowed install directories'
      )
    }
    for (const arg of [
      'file:/usr/lib/autopacx/autopacx-helper',
      'file:/usr/share/polkit-1/actions/org.autopacx.policy',
      'file:/usr/bin/dpkg'
    ]) {
      expect(validateHelperInvocation('appfolder-root-remove', [arg], policy), arg).toContain(
        'protected'
      )
    }
  })
})

describe('probeRootFollowCapability', () => {
  /** The real `spawnSync`, bypassing the suite-wide process stub. */
  const REAL_CHILD_PROCESS = createRequire(import.meta.url)(
    'node:child_process'
  ) as typeof import('node:child_process')

  const realRunner: RootFollowProbeRunner = (helperPath, probeArgs) => {
    const result = REAL_CHILD_PROCESS.spawnSync(helperPath, [...probeArgs], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe']
    })
    return {
      status: result.pid === 0 ? null : result.status,
      stderr: typeof result.stderr === 'string' ? result.stderr : ''
    }
  }

  /**
   * The current `resources/autopacx-helper` tail for an unknown verb, as a
   * minimal helper that predates `appfolder-root-install`.
   */
  const OLD_HELPER_FIXTURE = [
    '#!/bin/sh',
    'set -eu',
    'fail() {',
    '    echo "autopacx-helper: $1" >&2',
    '    exit 2',
    '}',
    '[ "$#" -ge 1 ] || fail "usage: autopacx-helper <verb> [args...]"',
    'verb="$1"',
    'shift',
    'case "$verb" in',
    '    appfolder-install)',
    '        :',
    '        ;;',
    '    *)',
    '        fail "unknown verb: $verb"',
    '        ;;',
    'esac',
    ''
  ].join('\n')

  const NEW_HELPER_FIXTURE = OLD_HELPER_FIXTURE.replace(
    '    appfolder-install)\n        :',
    '    appfolder-root-install)\n        fail "appfolder-root-install expects <archive> ..."'
  )

  async function writeFixture(source: string): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'autopacx-probe-fixture-'))
    onTestFinished(() => rm(dir, { recursive: true, force: true }))
    const helperPath = join(dir, 'autopacx-helper')
    await writeFile(helperPath, source)
    await chmod(helperPath, 0o755)
    return helperPath
  }

  it('refuses an old helper whose unknown-verb tail answers the probe, naming MIN_HELPER_VERSION', async () => {
    const helperPath = await writeFixture(OLD_HELPER_FIXTURE)
    // The fixture itself really prints the unknown-verb text on the probe call.
    const raw = realRunner(helperPath, ['appfolder-root-install'])
    expect(raw.status).toBe(2)
    expect(raw.stderr).toContain('unknown verb')

    const capability: RootFollowCapability = probeRootFollowCapability({
      helperPath,
      runProbe: realRunner
    })
    expect(capability.supported).toBe(false)
    if (capability.supported) throw new Error('expected the old helper to be refused')
    expect(capability.code).toBe('HELPER_UNSUPPORTED')
    expect(capability.minHelperVersion).toBe(MIN_HELPER_VERSION)
    expect(capability.message).toContain(MIN_HELPER_VERSION)
    // A typed refusal only: no legacy /opt placement signal for a caller to follow.
    expect(Object.keys(capability).sort()).toEqual([
      'code',
      'message',
      'minHelperVersion',
      'supported'
    ])
    expect(capability.message).not.toContain('/opt')
  })

  it('accepts a helper that answers the root verb with a usage error (positive control)', async () => {
    const helperPath = await writeFixture(NEW_HELPER_FIXTURE)
    const raw = realRunner(helperPath, ['appfolder-root-install'])
    expect(raw.status).toBe(2)
    expect(raw.stderr).toContain('appfolder-root-install expects')
    expect(raw.stderr).not.toContain('unknown verb')

    expect(probeRootFollowCapability({ helperPath, runProbe: realRunner })).toEqual({
      supported: true
    })
  })

  it('treats a helper that cannot be spawned as unsupported, never as supported', () => {
    const capability = probeRootFollowCapability({
      helperPath: '/nonexistent/autopacx-helper',
      runProbe: () => ({ status: null, stderr: '' })
    })
    expect(capability.supported).toBe(false)
    if (capability.supported) throw new Error('expected a failed spawn to be refused')
    expect(capability.message).toContain(MIN_HELPER_VERSION)
  })

  it('memoises the probe: at most one spawn for repeated calls on one helper', async () => {
    const helperPath = await writeFixture(OLD_HELPER_FIXTURE)
    let calls = 0
    const counting: RootFollowProbeRunner = (path, probeArgs) => {
      calls += 1
      return realRunner(path, probeArgs)
    }

    const first = probeRootFollowCapability({ helperPath, runProbe: counting })
    const second = probeRootFollowCapability({ helperPath, runProbe: counting })

    expect(calls).toBe(1)
    expect(second).toEqual(first)
  })

  it('spawns the helper directly and unprivileged, never pkexec, once before any install', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'autopacx-probe-ledger-'))
    onTestFinished(() => rm(dir, { recursive: true, force: true }))
    const helperPath = join(dir, 'autopacx-helper')

    const before = readProbeLedger().length
    const first = probeRootFollowCapability({ helperPath })
    const second = probeRootFollowCapability({ helperPath })
    const attempts = readProbeLedger().slice(before)

    expect(first.supported).toBe(true)
    expect(second).toEqual(first)
    expect(attempts.filter((entry) => entry.executable === helperPath)).toEqual([
      { executable: helperPath, args: ['appfolder-root-install'], mode: 'stub' }
    ])
    expect(attempts.some((entry) => entry.executable === 'pkexec')).toBe(false)
  })
})

describe('archive member containment', () => {
  it('accepts relative member paths and rejects absolute or escaping ones', () => {
    for (const member of ['bin/app', 'App/app.desktop', 'a/b/c.txt']) {
      expect(isArchiveRelativePath(member), member).toBe(true)
    }
    for (const member of ['', '/etc/passwd', '../outside', 'a/../../outside', 'a\\b']) {
      expect(isArchiveRelativePath(member), member).toBe(false)
    }
  })

  it('rejects only a .. path segment, not a .. substring inside a component', () => {
    expect(isArchiveRelativePath('a..b/README')).toBe(true)
    expect(isArchiveRelativePath('docs/v1..2/README')).toBe(true)
    expect(isArchiveRelativePath('..')).toBe(false)
    expect(isArchiveRelativePath('../etc/passwd')).toBe(false)
    expect(isArchiveRelativePath('a/../b')).toBe(false)
    expect(isArchiveRelativePath('a/b/..')).toBe(false)
  })

  it('rejects newline and other control characters in a member path', () => {
    for (const member of ['a/b\nc', 'a\tb', 'a\rb', 'a\u0000b', 'a\u007fb']) {
      expect(isArchiveRelativePath(member), JSON.stringify(member)).toBe(false)
    }
  })
})

describe('rebuildDesktopEntry', () => {
  const EXEC = '/opt/my-app/bin/my-app'

  it('keeps only the allowlisted keys of the Desktop Entry group and quotes Exec', () => {
    const shipped = [
      '[Desktop Entry]',
      'Type=Application',
      'Name=My App',
      'Exec=old %F',
      'Exec=evil --flag',
      'TryExec=oldtool',
      'Actions=new-window',
      'DBusActivatable=true',
      'Icon=myapp',
      'X-Custom=1',
      'Terminal=false',
      '',
      '[Desktop Action new-window]',
      'Name=New Window',
      'Exec=/usr/bin/evil',
      ''
    ].join('\n')

    expect(rebuildDesktopEntry(shipped, EXEC)).toBe(
      [
        '[Desktop Entry]',
        `Exec="${EXEC}" %U`,
        'Type=Application',
        'Name=My App',
        'Icon=myapp',
        'Terminal=false',
        ''
      ].join('\n')
    )
  })

  it('builds a minimal entry, supplying the required Type, Name and Terminal keys', () => {
    expect(rebuildDesktopEntry('', EXEC)).toBe(
      [
        '[Desktop Entry]',
        `Exec="${EXEC}" %U`,
        'Type=Application',
        'Name=my-app',
        'Terminal=false',
        ''
      ].join('\n')
    )
  })

  it('supplies only the required keys the source omits', () => {
    const partial = ['[Desktop Entry]', 'Type=Application', 'Icon=myapp', ''].join('\n')

    expect(rebuildDesktopEntry(partial, EXEC)).toBe(
      [
        '[Desktop Entry]',
        `Exec="${EXEC}" %U`,
        'Type=Application',
        'Icon=myapp',
        'Name=my-app',
        'Terminal=false',
        ''
      ].join('\n')
    )
  })

  it('escapes backslashes and quotes inside the quoted Exec path', () => {
    expect(quoteDesktopExecPath('/opt/a"b\\c')).toBe('"/opt/a\\"b\\\\c"')
  })
})

describe('validateHelperInvocation — unknown verb', () => {
  it('rejects anything that is not a known verb', () => {
    for (const verb of ['sh', 'cp', 'rm', 'apt-get', '', 'APT-INSTALL', 'pacstall-unknown']) {
      expect(validateHelperInvocation(verb, [], policy), verb).toContain('Unknown privileged')
    }
  })
})
