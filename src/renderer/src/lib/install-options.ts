// SPDX-License-Identifier: MIT
// Copyright (c) 2024 PlebOne

import { InstallType } from '@core/models/install-type'
import type { TrackedApp } from '@core/models/tracked-app'

/**
 * The executable name a release installs as, ported from `_executableName` in
 * `lib/ui/upgrade_flow.dart`: the basename of the first token of the stored
 * launch command, else the stored package name, else the repo name lower-cased
 * (matching the GitHub binary naming convention).
 */
export function executableName(app: TrackedApp): string {
  const token = firstToken(app.launchCommand)
  if (token !== null && token.length > 0) return basename(token)
  if (app.packageName !== null && app.packageName.length > 0) return app.packageName
  return app.repoName.toLowerCase()
}

/**
 * The pattern a `/opt/<folder-name>` app-folder install accepts. Mirrors
 * `PACKAGE_NAME_PATTERN` in `src/main/services/privileged-helper.ts`; the main
 * process re-checks it, the renderer needs it only to fail fast.
 */
const FOLDER_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9+._-]*$/

/**
 * Whether `value` can name the `/opt/<folder-name>` directory of an app-folder
 * install. `..` is rejected explicitly on top of the pattern, so a name can
 * never climb out of `/opt`.
 */
export function isValidFolderName(value: string): boolean {
  return FOLDER_NAME_PATTERN.test(value) && !value.includes('..')
}

/**
 * The folder name an app-folder install starts with (REQ-021): the repo name,
 * else the display name, lower-cased with every character outside
 * `[a-z0-9+._-]` replaced by `-`. Anything the pattern still refuses (e.g. a
 * leading `-`, or `..`) falls back to `app`.
 */
export function folderNameFromRepo(repoName: string, displayName: string): string {
  const source = (repoName.trim().length > 0 ? repoName : displayName).trim()
  const sanitized = source.toLowerCase().replace(/[^a-z0-9+._-]/g, '-')
  return isValidFolderName(sanitized) ? sanitized : 'app'
}

/** The error shown when a typed folder name cannot be installed under `/opt`. */
export const FOLDER_NAME_ERROR = 'Use only letters, digits and + . _ -; no slashes or ".."'

/**
 * Whether the user must choose a destination for `type`.
 *
 * Only a raw binary install needs one: the package-managed types (deb, rpm,
 * flatpak) and AppImage place their own files and ignore the path, while an
 * appFolder install is fixed to `/opt/<folder-name>`. Mirrors
 * `needsInstallTarget` in `upgrade_flow.dart`.
 */
export function needsInstallTarget(type: string | null): boolean {
  return type === InstallType.binary
}

/**
 * Whether installing `app` has to open the install-options dialog first.
 *
 * A binary install asks for its destination unless the record already stores
 * one (`targetPath`); an appFolder install asks for the folder name unless the
 * record already stores its `/opt/<name>` folder. Every other type installs
 * without any input. The backend reuses the stored target when no option is
 * passed (`AppService.install`), so a stored target makes the prompt redundant.
 */
export function needsInstallOptions(app: TrackedApp): boolean {
  if (app.installType === InstallType.binary) {
    return !hasStoredBinaryTarget(app.targetPath)
  }
  if (app.installType === InstallType.appFolder) {
    return !isStoredAppFolderTarget(app.targetPath)
  }
  return false
}

/** Whether `targetPath` is a non-blank absolute file target a binary install can reuse. */
function hasStoredBinaryTarget(targetPath: string | null): boolean {
  const trimmed = targetPath?.trim() ?? ''
  return trimmed.startsWith('/')
}

/**
 * Whether `targetPath` is a stored appFolder root (`/opt/<name>`), the folder
 * an appFolder install can reuse without asking. Mirrors the main process's
 * `storedTargetFolder`: a deeper path like `/opt/app/bin/tool` is a file, not a
 * folder root, so it does not suppress the prompt.
 */
function isStoredAppFolderTarget(targetPath: string | null): boolean {
  const trimmed = targetPath?.trim() ?? ''
  if (!trimmed.startsWith('/opt/')) return false
  const rest = trimmed.slice('/opt/'.length)
  return rest.length > 0 && !rest.includes('/') && !rest.includes('..')
}

/**
 * The persisted absolute install path for `app`, or `null` when it has none.
 *
 * Only `binary`, `appImage` and `appFolder` installs store an absolute path in
 * `launchCommand`; every other install type either stores a command name (deb)
 * or nothing at all. The add-time repo-name guess is not a path either, so the
 * app must additionally be installed.
 */
export function installedPath(app: TrackedApp): string | null {
  if (!app.isInstalled) return null
  if (
    app.installType !== InstallType.binary &&
    app.installType !== InstallType.appImage &&
    app.installType !== InstallType.appFolder
  ) {
    return null
  }
  const token = firstToken(app.launchCommand)
  return token !== null && token.startsWith('/') ? token : null
}

function firstToken(command: string | null): string | null {
  if (command === null) return null
  const trimmed = command.trim()
  if (trimmed.length === 0) return null
  return trimmed.split(/\s+/)[0]
}

/** Dart's `p.basename`, without pulling `node:path` into the renderer. */
function basename(filePath: string): string {
  const parts = filePath.split('/')
  return parts[parts.length - 1] ?? filePath
}

/** Strips trailing slashes so two spellings of a directory compare equal. */
function trimTrailingSlashes(filePath: string): string {
  return filePath.trim().replace(/\/+$/, '')
}

/**
 * Joins a candidate directory and a binary name into a full target path,
 * without pulling `node:path` into the renderer. A trailing slash on the
 * directory is tolerated; an empty name yields `''` so the caller can fall back
 * to "no explicit target".
 */
export function joinInstallTarget(dir: string, binaryName: string): string {
  const name = binaryName.trim()
  if (name.length === 0) return ''
  const trimmedDir = trimTrailingSlashes(dir)
  return trimmedDir.length === 0 ? name : `${trimmedDir}/${name}`
}

/**
 * The final path component of a POSIX path. A path that ends in a slash (or is
 * empty) has no basename, so it yields `''` — which is how a bare directory is
 * detected.
 */
export function installTargetBasename(filePath: string): string {
  const trimmed = filePath.trim()
  if (trimmed.length === 0) return ''
  return basename(trimmed)
}

/**
 * Whether `candidatePath` is the directory named by `configuredDir`.
 *
 * The renderer has no `HOME`, so a `~`-prefixed configured path (e.g.
 * `~/.local/bin`) matches any absolute candidate ending in that suffix.
 */
export function candidateMatchesDir(candidatePath: string, configuredDir: string): boolean {
  const target = trimTrailingSlashes(configuredDir)
  if (target.length === 0) return false
  const candidate = trimTrailingSlashes(candidatePath)
  if (candidate === target) return true
  if (target.startsWith('~/')) return candidate.endsWith(`/${target.slice(2)}`)
  return false
}
