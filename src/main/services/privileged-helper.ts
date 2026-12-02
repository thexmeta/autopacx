// SPDX-License-Identifier: MIT
// Copyright (c) 2024 PlebOne

import { posix } from 'node:path'

/**
 * The strict contract of the root-owned privileged helper.
 *
 * The helper (`resources/autopacx-helper`, installed to
 * {@link AUTOPACX_HELPER_PATH} by the package post-install script) is the
 * ONLY program bound to the polkit action, so `pkexec` can never be turned into
 * a generic root shell. It accepts a small verb protocol and validates every
 * argument before touching a privileged command.
 *
 * The pure functions below are the canonical specification of that validation;
 * the POSIX `sh` script mirrors them one-for-one. They perform lexical
 * validation only (no filesystem access), so they can be unit-tested and are
 * cheap for the app to call before spawning `pkexec` for a clearer error.
 */

/** Where the post-install script places the helper. */
export const AUTOPACX_HELPER_PATH = '/usr/lib/autopacx/autopacx-helper'

/** The verbs the helper understands. Anything else is exit code 2. */
export const HELPER_VERBS = [
  'apt-install',
  'rpm-install',
  'dpkg-remove',
  'rpm-remove',
  'atomic-install',
  'appfolder-install',
  'appfolder-remove',
  'pacstall-install',
  'pacstall-remove',
  'pacstall-upgrade',
  'pacstall-upgrade-all',
  'backup',
  'binary-remove',
  'cleanup'
] as const

export type HelperVerb = (typeof HELPER_VERBS)[number]

/**
 * A Debian/RPM package name: a leading alphanumeric followed by alphanumerics
 * and `+ . _ -`. This rejects anything that could be read as an option or a
 * path, so a package name can never inject a command.
 */
export const PACKAGE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9+._-]*$/

/**
 * Absolute directories a binary may be installed into (or backed up from)
 * through the helper. `$HOME/.local/bin` and `$HOME/.local/lib` are added per
 * user by {@link defaultInstallRoots}.
 */
export const SYSTEM_INSTALL_ROOTS = [
  '/usr/local/bin',
  '/usr/bin',
  '/bin',
  '/usr/local/lib',
  '/usr/lib',
  '/usr/share',
  '/opt'
] as const

/** The only root an app folder tree may be installed under. */
export const APP_FOLDER_ROOT = '/opt'

/** Marker file the helper writes into every tree it installs under /opt. */
export const APP_FOLDER_MARKER = '.autopacx-appfolder'

/**
 * An app folder destination is exactly `/opt/<one component>`, using the
 * package-name grammar. Nothing nested, no trailing slash and no other install
 * root (`/usr/share`, `/usr/lib`, ...) is accepted, so an install can only ever
 * create or replace one dedicated tree and never another vendor's `/opt/google`.
 */
export const APP_FOLDER_DEST_PATTERN = /^\/opt\/[A-Za-z0-9][A-Za-z0-9+._-]*$/

/** Whether `candidate` is exactly `/opt/<one component>`. */
export function isAppFolderDestination(candidate: string): boolean {
  return APP_FOLDER_DEST_PATTERN.test(candidate)
}

/**
 * What an `appfolder-install` symlink path currently looks like on disk. The
 * helper `lstat`s the link; this is the same observation, so both layers apply
 * one collision rule (never a real file, only a link into this app's tree).
 */
export type SymlinkState =
  | { readonly kind: 'absent' }
  | { readonly kind: 'symlink'; readonly target: string }
  | { readonly kind: 'other' }

/** The `downloads` subdirectory of the app-data directory. */
export const DOWNLOAD_DIR_NAME = 'downloads'

/** The `staging` subdirectory used for privileged binary installs. */
export const STAGING_DIR_NAME = 'staging'

export interface HelperPathPolicy {
  /** Directories a downloaded/staged source file may live under. */
  readonly downloadRoots: readonly string[]
  /** Directories a privileged destination may live under. */
  readonly installRoots: readonly string[]
  /**
   * Optional filesystem probe for the `appfolder-install` symlink paths. The
   * helper `lstat`s each link path; when this is omitted the collision rule is
   * not evaluated, which keeps the rest of the validator purely lexical.
   */
  readonly probeSymlink?: (linkPath: string) => SymlinkState
}

/** The directories {@link InstallerService} downloads and stages files into. */
export function defaultDownloadRoots(appSupportDirectory: string): string[] {
  return [
    posix.join(appSupportDirectory, DOWNLOAD_DIR_NAME),
    posix.join(appSupportDirectory, STAGING_DIR_NAME)
  ]
}

/** The directories the helper may write a binary into. */
export function defaultInstallRoots(home: string): string[] {
  return [
    ...SYSTEM_INSTALL_ROOTS,
    posix.join(home, '.local', 'bin'),
    posix.join(home, '.local', 'lib')
  ]
}

/**
 * Whether `candidate` is exactly `root` or lives beneath it.
 *
 * Both values are lexically normalised first, so `../` segments cannot escape
 * the root and a sibling with a shared prefix (`/usr/binfoo` vs `/usr/bin`) is
 * not mistaken for a child. Paths must be absolute.
 */
export function isUnderRoot(root: string, candidate: string): boolean {
  if (!posix.isAbsolute(root) || !posix.isAbsolute(candidate)) return false
  const normalizedRoot = posix.normalize(root).replace(/\/+$/, '')
  const normalizedCandidate = posix.normalize(candidate)
  if (normalizedRoot === '' || normalizedRoot === '/') {
    return normalizedCandidate.startsWith('/')
  }
  return (
    normalizedCandidate === normalizedRoot || normalizedCandidate.startsWith(`${normalizedRoot}/`)
  )
}

function isUnderAny(roots: readonly string[], candidate: string): boolean {
  return roots.some((root) => isUnderRoot(root, candidate))
}

function isAbsoluteWithoutLeadingDash(candidate: string): boolean {
  if (!posix.isAbsolute(candidate)) return false
  return !posix.basename(candidate).startsWith('-')
}

/** Whether `value` contains a C0 control character or DEL. */
function hasControlCharacter(value: string): boolean {
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0
    if (code < 0x20 || code === 0x7f) return true
  }
  return false
}

/**
 * An archive member path: non-empty, relative, free of control characters and
 * backslashes, and without a `..` path SEGMENT. It is used both for a binary
 * path inside the tree and for the containment check over the archive's member
 * names, so no member can be absolute, inject a desktop-entry line through its
 * name, or climb out of the extraction directory. A `..` inside a component
 * (`a..b/README`) is a legitimate member and stays accepted.
 */
export function isArchiveRelativePath(candidate: string): boolean {
  if (candidate === '') return false
  if (candidate.startsWith('/')) return false
  if (candidate.includes('\\')) return false
  if (hasControlCharacter(candidate)) return false
  return !candidate.split('/').some((segment) => segment === '..')
}

/** The only group a rebuilt desktop entry may carry. */
const DESKTOP_ENTRY_GROUP = '[Desktop Entry]'

/**
 * The allowlist of desktop entry keys the helper keeps when it rebuilds the
 * entry. `Exec` is regenerated, while `TryExec`, `Actions`, `DBusActivatable`
 * and every unknown key are dropped, so a crafted entry cannot add a second
 * launch path that GLib would honour from the menu.
 */
export const DESKTOP_ENTRY_KEYS = [
  'Type',
  'Name',
  'GenericName',
  'Comment',
  'Icon',
  'Categories',
  'Keywords',
  'MimeType',
  'StartupNotify',
  'StartupWMClass',
  'Terminal',
  'Path',
  'NoDisplay'
] as const

/** Quotes an executable path for a desktop entry `Exec=` line. */
export function quoteDesktopExecPath(execPath: string): string {
  return `"${execPath.replace(/[\\"]/g, (char) => `\\${char}`)}"`
}

/**
 * The default `Name=` of a rebuilt entry: the basename of the executable it
 * launches, so a source without a `Name` still yields a usable entry.
 */
function defaultDesktopName(execPath: string): string {
  const name = posix.basename(execPath)
  return name === '' || name === '.' || name === '/' ? 'Application' : name
}

/**
 * Rebuilds a desktop entry from {@link DESKTOP_ENTRY_KEYS} (REQ-032): the
 * `[Desktop Entry]` header, one quoted `Exec="<execPath>" %U`, then the allowed
 * keys of the `[Desktop Entry]` group in source order. Every other group, every
 * `Exec`/`TryExec`/`Actions` line and every comment is discarded.
 *
 * `Type`, `Name` and `Terminal` are required for a menu entry to work, so a
 * source that omits one gets the same defaults the shell helper supplies:
 * `Type=Application`, `Name=<executable basename>` and `Terminal=false`.
 */
export function rebuildDesktopEntry(content: string, execPath: string): string {
  const kept: string[] = []
  const seen = new Set<string>()
  let inDesktopEntry = false
  for (const rawLine of content.split('\n')) {
    const line = rawLine.replace(/\r$/, '')
    if (line.startsWith('[')) {
      inDesktopEntry = line.trim() === DESKTOP_ENTRY_GROUP
      continue
    }
    if (!inDesktopEntry || line === '' || line.startsWith('#')) continue
    const separator = line.indexOf('=')
    if (separator <= 0) continue
    const key = line.slice(0, separator)
    if (!(DESKTOP_ENTRY_KEYS as readonly string[]).includes(key)) continue
    kept.push(line)
    seen.add(key)
  }
  const defaults: string[] = []
  if (!seen.has('Type')) defaults.push('Type=Application')
  if (!seen.has('Name')) defaults.push(`Name=${defaultDesktopName(execPath)}`)
  if (!seen.has('Terminal')) defaults.push('Terminal=false')
  // Order is fixed so the same source always yields the same file.
  return [
    DESKTOP_ENTRY_GROUP,
    `Exec=${quoteDesktopExecPath(execPath)} %U`,
    ...kept,
    ...defaults,
    ''
  ].join('\n')
}

/**
 * Validates a helper invocation, returning `null` when it is acceptable or a
 * human-readable reason when it is not. The helper enforces exactly these
 * rules; this function exists so the rules are specified and tested in one
 * place.
 */
export function validateHelperInvocation(
  verb: string,
  args: readonly string[],
  policy: HelperPathPolicy
): string | null {
  if (!(HELPER_VERBS as readonly string[]).includes(verb)) {
    return `Unknown privileged helper verb: ${verb}`
  }

  switch (verb as HelperVerb) {
    case 'apt-install':
    case 'rpm-install': {
      if (args.length !== 1) return `${verb} expects exactly one path`
      const [filePath] = args
      if (!isAbsoluteWithoutLeadingDash(filePath)) {
        return `${verb} path must be an absolute path`
      }
      if (!isUnderAny(policy.downloadRoots, filePath)) {
        return `${verb} path is outside the downloads directory`
      }
      return null
    }

    case 'dpkg-remove':
    case 'rpm-remove':
    case 'pacstall-install':
    case 'pacstall-remove':
    case 'pacstall-upgrade': {
      if (args.length !== 1) return `${verb} expects exactly one package name`
      const [packageName] = args
      if (!PACKAGE_NAME_PATTERN.test(packageName)) {
        return `${verb} received an invalid package name`
      }
      return null
    }

    case 'pacstall-upgrade-all': {
      if (args.length !== 0) return 'pacstall-upgrade-all takes no arguments'
      return null
    }

    case 'atomic-install': {
      if (args.length !== 2) return 'atomic-install expects <src> <dest>'
      const [src, dest] = args
      if (!isAbsoluteWithoutLeadingDash(src) || !isAbsoluteWithoutLeadingDash(dest)) {
        return 'atomic-install paths must be absolute'
      }
      if (!isUnderAny(policy.downloadRoots, src)) {
        return 'atomic-install source is outside the staging directory'
      }
      if (!isUnderAny(policy.installRoots, dest)) {
        return 'atomic-install destination is outside the allowed install directories'
      }
      return null
    }

    case 'appfolder-install': {
      const usage =
        'appfolder-install expects <archive> <dest-dir> <desktop-src> <desktop-dest> <binary-relpath> <symlink> [...]'
      if (args.length < 6 || (args.length - 4) % 2 !== 0) return usage
      const [archiveSrc, destDir, desktopSrc, desktopDest] = args
      if (!isAbsoluteWithoutLeadingDash(archiveSrc)) {
        return 'appfolder-install archive path must be an absolute path'
      }
      if (!isUnderAny(policy.downloadRoots, archiveSrc)) {
        return 'appfolder-install archive is outside the downloads directory'
      }
      if (!isAppFolderDestination(destDir)) {
        return 'appfolder-install destination must be exactly /opt/<name>'
      }
      if (!posix.isAbsolute(desktopSrc) || !isUnderAny(policy.downloadRoots, desktopSrc)) {
        return 'appfolder-install desktop source is outside the downloads directory'
      }
      if (!posix.isAbsolute(desktopDest) || !isUnderAny(policy.installRoots, desktopDest)) {
        return 'appfolder-install desktop destination is outside the allowed install directories'
      }
      for (let i = 4; i < args.length; i += 2) {
        const binaryRelPath = args[i]
        const symlinkPath = args[i + 1]
        if (!isArchiveRelativePath(binaryRelPath)) {
          return 'appfolder-install binary path must be relative without .. or backslashes'
        }
        if (!posix.isAbsolute(symlinkPath)) {
          return 'appfolder-install symlink path must be an absolute path'
        }
        if (!PACKAGE_NAME_PATTERN.test(posix.basename(symlinkPath))) {
          return 'appfolder-install symlink basename must be a valid package name'
        }
        if (!isUnderAny(policy.installRoots, symlinkPath)) {
          return 'appfolder-install symlink is outside the allowed install directories'
        }
        const linkState = policy.probeSymlink?.(symlinkPath)
        if (linkState?.kind === 'other') {
          return 'appfolder-install symlink path exists and is not a symlink'
        }
        if (linkState?.kind === 'symlink' && !isUnderRoot(destDir, linkState.target)) {
          return 'appfolder-install symlink points outside the app tree'
        }
      }
      return null
    }

    case 'appfolder-remove': {
      if (args.length < 1) return 'appfolder-remove expects at least one path'
      const [destDir, ...removals] = args
      if (!isAppFolderDestination(destDir)) {
        return 'appfolder-remove destination must be exactly /opt/<name>'
      }
      for (const filePath of removals) {
        if (!posix.isAbsolute(filePath)) {
          return 'appfolder-remove paths must be absolute paths'
        }
        if (!isUnderAny(policy.installRoots, filePath)) {
          return 'appfolder-remove path is outside the allowed install directories'
        }
      }
      return null
    }

    case 'backup': {
      if (args.length !== 1) return 'backup expects exactly one path'
      const [filePath] = args
      if (!isAbsoluteWithoutLeadingDash(filePath)) {
        return 'backup path must be an absolute path'
      }
      if (!isUnderAny(policy.installRoots, filePath)) {
        return 'backup path is outside the allowed install directories'
      }
      return null
    }

    case 'binary-remove': {
      if (args.length !== 1) return 'binary-remove expects exactly one path'
      const [filePath] = args
      if (!isAbsoluteWithoutLeadingDash(filePath)) {
        return 'binary-remove path must be an absolute path'
      }
      if (!isUnderAny(policy.installRoots, filePath)) {
        return 'binary-remove path is outside the allowed install directories'
      }
      return null
    }

    case 'cleanup': {
      if (args.length !== 1) return 'cleanup expects exactly one path'
      const [filePath] = args
      if (!isAbsoluteWithoutLeadingDash(filePath)) {
        return 'cleanup path must be an absolute path'
      }
      if (!isUnderAny(policy.downloadRoots, filePath)) {
        return 'cleanup path is outside the staging directory'
      }
      return null
    }
  }
}
