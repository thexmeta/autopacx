// SPDX-License-Identifier: MIT
// Copyright (c) 2024 PlebOne

import { spawnSync } from 'node:child_process'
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
  'appfolder-root-install',
  'appfolder-root-remove',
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

/**
 * Roots root-placement verbs may write into. `/bin` is excluded because on
 * usrmerge systems it is a compatibility symlink to `/usr/bin`, so a bare
 * archive's `bin/<x>` sibling would be placed through a shared link instead of
 * a real directory.
 */
export const ROOT_PLACEMENT_INSTALL_ROOTS = SYSTEM_INSTALL_ROOTS.filter(
  (root) => root !== '/bin'
)

/** The only root an app folder tree may be installed under. */
export const APP_FOLDER_ROOT = '/opt'

/** Marker file the helper writes into every tree it installs under /opt. */
export const APP_FOLDER_MARKER = '.autopacx-appfolder'

/**
 * The first helper version that understands the root-follow verbs. Named in
 * every refusal message when the installed helper is too old.
 */
export const MIN_HELPER_VERSION = '0.2.5'

/** Roots under which a root-placement target is always refused. */
export const PROTECTED_INSTALL_ROOTS = [
  '/usr/lib/autopacx',
  '/etc/polkit-1',
  '/usr/share/polkit-1'
] as const

/** Package-manager executables root placement may never overwrite. */
export const PROTECTED_PACKAGE_MANAGER_BINARIES = [
  '/usr/bin/apt',
  '/usr/bin/apt-cache',
  '/usr/bin/apt-get',
  '/usr/bin/dpkg',
  '/usr/bin/dpkg-deb',
  '/usr/bin/dpkg-query',
  '/usr/bin/rpm',
  '/usr/bin/pacstall'
] as const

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

/** Whether `candidate` has an empty or `.` path segment. */
function hasDotOrEmptySegment(candidate: string): boolean {
  return candidate.split('/').some((segment) => segment === '' || segment === '.')
}

/**
 * Why a root-placement target is refused, or `null` when it is allowed.
 *
 * A root-placement target is an absolute path joined under `/` from an archive
 * member. It must live under {@link ROOT_PLACEMENT_INSTALL_ROOTS}, have at least
 * two components (never `/` or a top-level directory) and stay out of the helper,
 * polkit and package-manager paths.
 */
function rootPlacementTargetError(candidate: string): string | null {
  if (!posix.isAbsolute(candidate)) return 'target must be absolute'
  const target = posix.normalize(candidate)
  if (target === '/') return 'target must not be /'
  const segments = target.split('/').filter((segment) => segment.length > 0)
  if (segments.length < 2) return 'target must not be a top-level directory'
  if (PROTECTED_INSTALL_ROOTS.some((root) => isUnderRoot(root, target))) {
    return 'target is under a protected path'
  }
  if ((PROTECTED_PACKAGE_MANAGER_BINARIES as readonly string[]).includes(target)) {
    return 'target is a protected package-manager binary'
  }
  if (!isUnderAny(ROOT_PLACEMENT_INSTALL_ROOTS, target)) {
    return 'target is outside the allowed install directories'
  }
  return null
}

/**
 * Why an `appfolder-root-remove` target is refused, or `null` when allowed.
 *
 * Removal targets are absolute, lexically normalised (no empty, `.` or `..`
 * segments and no trailing slash), never `/` or a top-level directory, under
 * {@link ROOT_PLACEMENT_INSTALL_ROOTS} and outside the protected roots/package
 * managers. The shell helper mirrors these checks without resolving symlinks,
 * so `lstat`-only unlinking can never follow a link out of the allowlist.
 */
function appFolderRootRemoveTargetError(candidate: string): string | null {
  if (!posix.isAbsolute(candidate)) return 'appfolder-root-remove paths must be absolute paths'
  if (candidate === '/') return 'appfolder-root-remove path must not be /'
  const segments = candidate.split('/').slice(1)
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    return 'appfolder-root-remove path must not contain empty, . or .. segments'
  }
  if (segments.length < 2) return 'appfolder-root-remove path must not be a top-level directory'
  if (PROTECTED_INSTALL_ROOTS.some((root) => isUnderRoot(root, candidate))) {
    return 'appfolder-root-remove path is under a protected path'
  }
  if ((PROTECTED_PACKAGE_MANAGER_BINARIES as readonly string[]).includes(candidate)) {
    return 'appfolder-root-remove path is a protected package-manager binary'
  }
  if (!isUnderAny(ROOT_PLACEMENT_INSTALL_ROOTS, candidate)) {
    return 'appfolder-root-remove path is outside the allowed install directories'
  }
  return null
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
      // REQ-071: the strip-prefix positional sits immediately after
      // desktop-dest (contract-t1-detection-strip-transform-t2-helper-mirror-validation).
      // Empty means no strip (whole-tree copy); non-empty must be a valid
      // archive-relative path. The shell twin lives in resources/autopacx-helper.
      const usage =
        'appfolder-install expects <archive> <dest-dir> <desktop-src> <desktop-dest> <strip-prefix-or-empty> <binary-relpath> <symlink> [...]'
      if (args.length < 7 || (args.length - 5) % 2 !== 0) return usage
      const [archiveSrc, destDir, desktopSrc, desktopDest, stripPrefix] = args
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
      if (stripPrefix !== '' && !isArchiveRelativePath(stripPrefix)) {
        return 'appfolder-install strip prefix must be empty or a relative path without .. or backslashes'
      }
      for (let i = 5; i < args.length; i += 2) {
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

    case 'appfolder-root-install': {
      const usage =
        'appfolder-root-install expects <archive> <desktop-src> <desktop-dest> <strip-prefix-or-empty> <file:member-relpath> [...]'
      if (args.length < 5) return usage
      const [archiveSrc, desktopSrc, desktopDest, stripPrefix] = args
      if (!isAbsoluteWithoutLeadingDash(archiveSrc)) {
        return 'appfolder-root-install archive path must be an absolute path'
      }
      if (!isUnderAny(policy.downloadRoots, archiveSrc)) {
        return 'appfolder-root-install archive is outside the downloads directory'
      }
      if (!posix.isAbsolute(desktopSrc) || !isUnderAny(policy.downloadRoots, desktopSrc)) {
        return 'appfolder-root-install desktop source is outside the downloads directory'
      }
      if (!posix.isAbsolute(desktopDest)) {
        return 'appfolder-root-install desktop destination must be an absolute path'
      }
      const desktopError = rootPlacementTargetError(desktopDest)
      if (desktopError !== null) {
        if (desktopError === 'target must not be /') {
          return 'appfolder-root-install desktop destination must not be /'
        }
        if (desktopError === 'target must not be a top-level directory') {
          return 'appfolder-root-install desktop destination must not be a top-level directory'
        }
        if (
          desktopError === 'target is under a protected path' ||
          desktopError === 'target is a protected package-manager binary'
        ) {
          return 'appfolder-root-install desktop destination is under a protected path'
        }
        return 'appfolder-root-install desktop destination is outside the allowed install directories'
      }
      if (
        stripPrefix !== '' &&
        (!isArchiveRelativePath(stripPrefix) || hasDotOrEmptySegment(stripPrefix))
      ) {
        return 'appfolder-root-install strip prefix must be empty or a relative path without .. or backslashes'
      }
      for (let i = 4; i < args.length; i += 1) {
        const fileArg = args[i]
        if (!fileArg.startsWith('file:')) {
          return 'appfolder-root-install file argument must start with file:'
        }
        const member = fileArg.slice('file:'.length)
        if (!isArchiveRelativePath(member) || hasDotOrEmptySegment(member)) {
          return 'appfolder-root-install file path must be relative without .. or backslashes'
        }
        let rel = member
        if (stripPrefix !== '') {
          if (!member.startsWith(`${stripPrefix}/`)) {
            return 'appfolder-root-install member is not under the strip prefix'
          }
          rel = member.slice(stripPrefix.length + 1)
          if (!isArchiveRelativePath(rel) || hasDotOrEmptySegment(rel)) {
            return 'appfolder-root-install file path must be relative without .. or backslashes'
          }
        }
        const error = rootPlacementTargetError(`/${rel}`)
        if (error !== null) {
          if (error === 'target must not be /') {
            return 'appfolder-root-install target must not be /'
          }
          if (error === 'target must not be a top-level directory') {
            return 'appfolder-root-install target must not be a top-level directory'
          }
          if (
            error === 'target is under a protected path' ||
            error === 'target is a protected package-manager binary'
          ) {
            return 'appfolder-root-install target is under a protected path'
          }
          return 'appfolder-root-install target is outside the allowed install directories'
        }
      }
      return null
    }

    case 'appfolder-root-remove': {
      if (args.length < 1) {
        return 'appfolder-root-remove expects at least one <kind>:<path> argument'
      }
      // The group order is fixed: files, then links, then dirs — dir entries
      // last so deepest-first pruning sees their files already unlinked.
      let lastGroupRank = 0
      for (const arg of args) {
        let groupRank: number
        let target: string
        if (arg.startsWith('file:')) {
          groupRank = 1
          target = arg.slice('file:'.length)
        } else if (arg.startsWith('link:')) {
          groupRank = 2
          target = arg.slice('link:'.length)
        } else if (arg.startsWith('dir:')) {
          groupRank = 3
          target = arg.slice('dir:'.length)
        } else {
          return 'appfolder-root-remove argument must start with file:, link: or dir:'
        }
        if (groupRank < lastGroupRank) {
          return 'appfolder-root-remove arguments must be grouped file:, link:, dir: in that order'
        }
        lastGroupRank = groupRank
        const error = appFolderRootRemoveTargetError(target)
        if (error !== null) return error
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

/** What one unprivileged capability probe sees. */
export interface RootFollowProbeOutput {
  readonly status: number | null
  readonly stderr: string
}

/** Outcome of checking whether the installed helper understands the root verb. */
export type RootFollowCapability =
  | { readonly supported: true }
  | {
      readonly supported: false
      readonly code: 'HELPER_UNSUPPORTED'
      readonly minHelperVersion: string
      readonly message: string
    }

/** Injectable runner for {@link probeRootFollowCapability}; defaults to a direct spawn. */
export type RootFollowProbeRunner = (
  helperPath: string,
  args: readonly string[]
) => RootFollowProbeOutput

export interface RootFollowProbeOptions {
  readonly helperPath?: string
  readonly runProbe?: RootFollowProbeRunner
}

/**
 * Direct, unprivileged spawn of the helper (never `pkexec`). The probe runs the
 * root verb with no arguments: an older helper falls into its unknown-verb
 * branch and prints `unknown verb` with exit code 2, while a newer helper
 * answers with a usage error, which exit code alone cannot distinguish.
 */
function defaultRootFollowProbeRunner(
  helperPath: string,
  args: readonly string[]
): RootFollowProbeOutput {
  try {
    const result = spawnSync(helperPath, [...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe']
    })
    return {
      status: result.pid === 0 ? null : result.status,
      stderr: typeof result.stderr === 'string' ? result.stderr : ''
    }
  } catch (error) {
    return { status: null, stderr: error instanceof Error ? error.message : String(error) }
  }
}

/** Memoised results keyed by helper path: the probe runs at most once per install. */
const rootFollowProbeCache = new Map<
  string,
  { readonly runner: RootFollowProbeRunner; readonly result: RootFollowCapability }
>()

/**
 * Checks whether the installed helper supports `appfolder-root-install`.
 *
 * Runs unprivileged with no `pkexec`, at most once for a given helper path and
 * runner. An `unknown verb` stderr (or a helper that cannot be spawned) is a
 * typed refusal naming {@link MIN_HELPER_VERSION}; it is never a legacy-placement
 * signal.
 */
export function probeRootFollowCapability(
  options: RootFollowProbeOptions = {}
): RootFollowCapability {
  const helperPath = options.helperPath ?? AUTOPACX_HELPER_PATH
  const runner = options.runProbe ?? defaultRootFollowProbeRunner
  const cached = rootFollowProbeCache.get(helperPath)
  if (cached !== undefined && cached.runner === runner) return cached.result

  let output: RootFollowProbeOutput
  try {
    output = runner(helperPath, ['appfolder-root-install'])
  } catch (error) {
    output = { status: null, stderr: error instanceof Error ? error.message : String(error) }
  }
  const unsupported = output.status === null || output.stderr.includes('unknown verb')
  const result: RootFollowCapability = unsupported
    ? {
        supported: false,
        code: 'HELPER_UNSUPPORTED',
        minHelperVersion: MIN_HELPER_VERSION,
        message:
          `Root-follow install requires autopacx-helper version ${MIN_HELPER_VERSION} or newer ` +
          'with appfolder-root-install support; the installed helper does not support it. ' +
          'Upgrade AutoPacX so the privileged helper is updated.'
      }
    : { supported: true }
  rootFollowProbeCache.set(helperPath, { runner, result })
  return result
}
