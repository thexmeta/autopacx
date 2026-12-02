// SPDX-License-Identifier: MIT
// Copyright (c) 2024 PlebOne

import { describe, expect, it } from 'vitest'
import {
  APP_FOLDER_MARKER,
  AUTOPACX_HELPER_PATH,
  defaultDownloadRoots,
  defaultInstallRoots,
  isAppFolderDestination,
  isArchiveRelativePath,
  isUnderRoot,
  quoteDesktopExecPath,
  rebuildDesktopEntry,
  validateHelperInvocation
} from './privileged-helper'
import type { HelperPathPolicy, SymlinkState } from './privileged-helper'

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
  const BIN_REL = 'my-app/my-app'
  const SYMLINK = '/usr/bin/my-app'

  const validInstallArgs = [ARCHIVE, DEST_DIR, DESKTOP_SRC, DESKTOP_DEST, BIN_REL, SYMLINK]

  it('accepts a valid install with one pair', () => {
    expect(validateHelperInvocation('appfolder-install', validInstallArgs, policy)).toBeNull()
  })

  it('accepts a valid install with multiple pairs', () => {
    expect(
      validateHelperInvocation(
        'appfolder-install',
        [...validInstallArgs, 'my-app/helper', '/usr/bin/my-app-helper'],
        policy
      )
    ).toBeNull()
  })

  it('rejects a wrong argument count', () => {
    expect(validateHelperInvocation('appfolder-install', [], policy)).toContain(
      'appfolder-install expects'
    )
    expect(
      validateHelperInvocation('appfolder-install', validInstallArgs.slice(0, 5), policy)
    ).toContain('appfolder-install expects')
    // An odd number of pair arguments is not a whole pair.
    expect(
      validateHelperInvocation('appfolder-install', [...validInstallArgs, 'extra'], policy)
    ).toContain('appfolder-install expects')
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
        [ARCHIVE, DEST_DIR, DESKTOP_SRC, DESKTOP_DEST, '../etc/passwd', SYMLINK],
        policy
      )
    ).toContain('binary path must be relative')
  })

  it('rejects a binary path with a backslash', () => {
    expect(
      validateHelperInvocation(
        'appfolder-install',
        [ARCHIVE, DEST_DIR, DESKTOP_SRC, DESKTOP_DEST, 'my-app\\bin', SYMLINK],
        policy
      )
    ).toContain('binary path must be relative')
  })

  it('rejects an absolute binary path', () => {
    expect(
      validateHelperInvocation(
        'appfolder-install',
        [ARCHIVE, DEST_DIR, DESKTOP_SRC, DESKTOP_DEST, '/opt/my-app/my-app', SYMLINK],
        policy
      )
    ).toContain('binary path must be relative')
  })

  it('rejects a symlink path that is not absolute', () => {
    expect(
      validateHelperInvocation(
        'appfolder-install',
        [ARCHIVE, DEST_DIR, DESKTOP_SRC, DESKTOP_DEST, BIN_REL, 'usr/bin/my-app'],
        policy
      )
    ).toContain('symlink path must be an absolute path')
  })

  it('rejects a symlink path outside the install directories', () => {
    expect(
      validateHelperInvocation(
        'appfolder-install',
        [ARCHIVE, DEST_DIR, DESKTOP_SRC, DESKTOP_DEST, BIN_REL, '/etc/my-app'],
        policy
      )
    ).toContain('symlink is outside')
  })

  it('rejects a symlink basename that is not a valid package name', () => {
    for (const symlink of ['/usr/bin/my app', '/usr/bin/-rf', '/usr/bin/.hidden']) {
      expect(
        validateHelperInvocation(
          'appfolder-install',
          [ARCHIVE, DEST_DIR, DESKTOP_SRC, DESKTOP_DEST, BIN_REL, symlink],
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
