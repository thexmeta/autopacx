// SPDX-License-Identifier: MIT
// Copyright (c) 2024 PlebOne

import { constants } from 'node:fs'
import { access, stat } from 'node:fs/promises'
import type { AddAppInput, InstallOptions } from '@core/api'
import { InstallType } from '@core/models/install-type'
import { TrackedApp } from '@core/models/tracked-app'
import type { ManifestProvider } from './install-location'
import type { ExternalCheckerLike, InstallerLike } from './ports'
import { PACKAGE_NAME_PATTERN } from './privileged-helper'
import { projectReferenceFor, type ReleaseSourceRegistry } from './release-source'
import type { TrackedRepository } from './tracked-repository'

export interface AppServiceDeps {
  /**
   * Maps a tracked app's `provider` to its release source. The registry is
   * consulted on every install/check, so a SourceForge app always re-resolves
   * its (short-lived) download URL from a fresh fetch rather than a cached one.
   */
  readonly sources: ReleaseSourceRegistry
  readonly installer: InstallerLike
  readonly external: ExternalCheckerLike
  readonly repo: TrackedRepository
}

/**
 * Probes in flight at once during an install-state reconcile.
 *
 * Each probe spawns local `dpkg-query` / `dpkg -S` / `which` processes, so the
 * pass is windowed rather than unbounded — the startup reconcile is one of the
 * paths that fanned those processes out (see the OOM diagnosis).
 */
export const RECONCILE_CONCURRENCY = 4

/**
 * The app-folder install options for one `install` call, or `{}` for every
 * other install type.
 *
 * An explicit `folderName` wins (an empty string counts as absent). An update
 * re-runs install with no options, so the folder is recovered from the stored
 * install: `targetPath` when it is the `/opt` folder itself, else the first
 * segment of the stored launch command (`/opt/<name>/<relpath>`). The binary
 * selection is the caller's, else the record's stored `selectedBinaries`; the
 * latter is flagged record-sourced so the installer can fall back instead of
 * failing an update onto a release that renamed its binaries.
 */
function appFolderInstallOptions(
  options: InstallOptions,
  app: TrackedApp,
  type: string | null
): {
  folderName: string
  selectedBinaries: string[]
  selectionFromRecord: boolean
} | null {
  // Gate on the type RESOLVED from the downloaded asset, not the stored record:
  // a "Not specified" app whose asset is an archive is an appFolder install even
  // though it never collected a folder name (the renderer only sees the stored
  // type). A non-appFolder install still keeps its original two-field call and
  // never receives a folder derived from a stale appFolder record.
  if (type !== InstallType.appFolder) return null
  const chosen = options.folderName
  const explicitTarget = options.targetPath != null && options.targetPath.length > 0
  const stored = storedAppFolder(app)
  // A caller-supplied name wins, then the record's own folder. Only when the
  // caller supplied NEITHER a folder name NOR a target path may a name be
  // derived from the repo: an explicit target is the user's chosen
  // destination and must never be replaced by `/opt/<derived>`. An explicit
  // `/opt/<name>` target is itself the folder root; any other target is a file
  // path that `AppService.install` routes to the binary installer before this
  // builder is reached.
  let folderName: string | null
  if (chosen != null && chosen.length > 0) {
    folderName = chosen
  } else if (stored != null) {
    folderName = stored.folderName
  } else if (explicitTarget) {
    folderName = storedTargetFolder(options.targetPath ?? null)
  } else {
    // A blank stored package name is not a name: `??` would keep it and the
    // helper would then read the display name instead of the repo name.
    const packageName = app.packageName?.trim() ?? ''
    folderName = folderNameFromRepo(
      packageName.length > 0 ? packageName : app.repoName,
      app.displayName
    )
  }
  if (folderName == null) return null
  const explicit =
    options.selectedBinaries != null && options.selectedBinaries.length > 0
      ? [...options.selectedBinaries]
      : null
  if (explicit != null) return { folderName, selectedBinaries: explicit, selectionFromRecord: false }
  const storedSelection =
    app.selectedBinaries.length > 0
      ? [...app.selectedBinaries]
      : stored != null
        ? [stored.primaryBinary]
        : []
  return { folderName, selectedBinaries: storedSelection, selectionFromRecord: true }
}

/**
 * The `/opt/<name>` folder an appFolder install is anchored to, plus the
 * primary binary path when it can be read from the stored launch command.
 */
function storedAppFolder(app: TrackedApp): { folderName: string; primaryBinary: string } | null {
  const launcher = app.launchCommand?.trim() ?? ''
  const launchFolder =
    launcher.startsWith('/opt/') ? launcher.slice('/opt/'.length).split('/')[0] : null
  for (const folderName of [storedTargetFolder(app.targetPath), launchFolder]) {
    const trimmed = folderName?.trim() ?? ''
    // The same grammar the helper enforces on /opt/<name>, so a malformed
    // stored name is refused here rather than at the privileged call.
    if (trimmed.length === 0 || trimmed.includes('..')) continue
    if (!PACKAGE_NAME_PATTERN.test(trimmed)) continue
    const stored =
      app.launchCommand != null && app.launchCommand.startsWith(`/opt/${trimmed}/`)
        ? app.launchCommand.slice(`/opt/${trimmed}/`.length)
        : ''
    return { folderName: trimmed, primaryBinary: stored.length > 0 ? stored : trimmed }
  }
  return null
}

/**
 * The folder name a `/opt` root path names, or null when the stored value is
 * not exactly one such path (`/opt/stored`: a binary target like
 * `/opt/app/bin/tool` is not a folder root and yields null).
 */
function storedTargetFolder(targetPath: string | null): string | null {
  const trimmed = targetPath?.trim() ?? ''
  if (!trimmed.startsWith('/opt/')) return null
  const rest = trimmed.slice('/opt/'.length)
  return rest.length > 0 && !rest.includes('/') ? rest : null
}

/**
 * The folder name an appFolder install starts with when nothing was collected:
 * the repo name, else the display name, lower-cased with every character
 * outside `[a-z0-9+._-]` replaced by `-`. A result the `/opt` grammar still
 * refuses (e.g. a leading `-`, or `..`) falls back to `app`. Mirrors the
 * renderer's `folderNameFromRepo`; the main process is the authority.
 */
function folderNameFromRepo(repoName: string, displayName: string): string {
  const source = (repoName.trim().length > 0 ? repoName : displayName).trim()
  const sanitized = source.toLowerCase().replace(/[^a-z0-9+._-]/g, '-')
  const valid = PACKAGE_NAME_PATTERN.test(sanitized) && !sanitized.includes('..')
  return valid ? sanitized : 'app'
}

/** Locale-independent string ordering: the installer's selection is sorted this way. */
function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

/**
 * Orchestrates tracked-app installs, update checks and CRUD.
 *
 * Extracted from the IPC handlers so the transport layer only validates its
 * arguments and delegates; every business step (release lookup, download,
 * install, persist) lives here and is unit-testable without Electron.
 */
export class AppService {
  constructor(private readonly deps: AppServiceDeps) {}

  async install(app: TrackedApp, options: InstallOptions): Promise<TrackedApp> {
    const { sources, installer, repo } = this.deps
    // Resolve the provider's release source by the app's discriminator; a
    // missing/unknown provider falls back to GitHub inside the registry.
    const source = sources.resolve(app.provider)
    const reference = projectReferenceFor(app)

    // Selection precedence: an explicit option wins, then the app's stored
    // pin, then the filter auto-pick. An empty string is treated as absent.
    const assetName =
      options.assetName != null && options.assetName.length > 0
        ? options.assetName
        : app.assetName != null && app.assetName.length > 0
          ? app.assetName
          : null

    // Install-target precedence mirrors assetName: an explicit option wins,
    // then the app's stored target, then null (the installer default). An empty
    // string is treated as absent.
    //
    // A stored target that is an appFolder folder root (`/opt/<name>`) is only
    // reused by an appFolder install: for any other type it is stale state from
    // a removed folder install, and targeting a file install at a /opt folder
    // name would aim it at a directory.
    const storedTargetPath =
      app.targetPath != null && app.targetPath.length > 0 ? app.targetPath : null
    const storedAppFolderPath =
      storedTargetPath != null &&
      storedTargetFolder(storedTargetPath) != null &&
      app.installType !== InstallType.appFolder
    const targetPath =
      options.targetPath != null && options.targetPath.length > 0
        ? options.targetPath
        : storedAppFolderPath
          ? null
          : storedTargetPath
    let packageName: string
    let downloadUrl: string
    let tagName: string
    let publishedAt: Date | null

    if (assetName != null) {
      // An explicit choice bypasses the auto-pick: look the asset up by its
      // exact name in the latest release. No asset/architecture filters are
      // applied, because the user's pick is authoritative.
      const release = await source.getLatestRelease(reference, {
        includePrerelease: app.includePrerelease
      })
      const asset = release?.assets.find((entry) => entry.name === assetName) ?? null
      if (release === null || asset === null) {
        throw new Error(
          `Selected package "${assetName}" is no longer available for ${app.displayName}`
        )
      }
      packageName = asset.name
      downloadUrl = asset.browserDownloadUrl
      tagName = release.tagName
      publishedAt = release.publishedAt
    } else {
      const info = await source.getLatestReleaseWithPackageInfo(reference, {
        assetFilterPattern: app.assetFilterPattern,
        tagPrefix: app.tagPrefix,
        architectures: app.architectures,
        includePrerelease: app.includePrerelease,
        // Keep an already-installed package on its own asset: without this the
        // auto-pick takes the alphabetically first asset, so a ClickHouse server
        // install would be "upgraded" with a clickhouse-client deb.
        installedPackageName: app.packageName
      })
      if (info === null || info.packageName === null || info.downloadUrl === null) {
        throw new Error(`No installable asset found for ${app.displayName}`)
      }
      packageName = info.packageName
      downloadUrl = info.downloadUrl
      tagName = info.release.tagName
      publishedAt = info.release.publishedAt
    }

    const type = installer.identifyAssetType(packageName, { app })
    if (type === null) {
      throw new Error(`No installable asset found for ${app.displayName}`)
    }

    // An archive asset resolves to `appFolder`, but a user-chosen file target
    // (e.g. `/usr/bin/skills`) cannot be honoured by an app-folder install,
    // which only writes under `/opt`. Route that combination to the binary
    // installer, which writes exactly `targetPath`, instead of silently
    // re-homing the install to `/opt/<repo>`. A `/opt/<name>` folder root is a
    // folder target, not a file, so it stays an appFolder install.
    const explicitFolderName = options.folderName != null && options.folderName.length > 0
    const routesArchiveToFileTarget =
      type === InstallType.appFolder &&
      !explicitFolderName &&
      targetPath != null &&
      storedTargetFolder(targetPath) == null
    const installType = routesArchiveToFileTarget ? InstallType.binary : type

    const file = await installer.downloadFile(downloadUrl, packageName)
    // Q-ROOT-5: the installer never reads the repository directly. This app's
    // stored manifest and every tracked app's manifest come from the repository
    // at preflight time so a concurrent edit is reflected.
    const manifestProvider: ManifestProvider = async () => {
      const apps = await repo.listApps()
      const stored = apps.find((candidate) => candidate.id === app.id) ?? app
      return {
        own: [...stored.installedManifest],
        all: apps.map((candidate) => [...candidate.installedManifest])
      }
    }
    // An appFolder install needs /opt/<name> on every run, and an update
    // re-runs install with no options, so the stored folder and primary binary
    // stand in for the original choice. Only an app-folder install carries
    // these, so the binary/deb call keeps its original two-field shape.
    const appFolderOptions = appFolderInstallOptions(options, app, installType)
    // The previous appFolder layout drives cleanup on a layout switch (legacy
    // /opt tree <-> root placement). Only an installed appFolder record has a
    // previous layout; a never-installed row must not be classified as one.
    const previousLayout =
      installType === InstallType.appFolder &&
      app.installType === InstallType.appFolder &&
      app.isInstalled
        ? {
            previousManifest: [...app.installedManifest],
            previousManifestIncomplete: app.manifestIncomplete,
            previousTargetPath: app.targetPath,
            previousLaunchCommand: app.launchCommand,
            previousCreatedDirs: [...app.createdDirs],
            previousLinkPaths: [...app.linkPaths]
          }
        : {}
    const result = await installer.installPackage(file, installType, {
      targetPath,
      binaryName: options.binaryName ?? null,
      ...(installType === InstallType.appFolder ? { manifestProvider } : {}),
      ...previousLayout,
      ...(appFolderOptions ?? {})
    })

    // An appFolder install is anchored by `/opt/<folderName>`: the extraction
    // folder for a legacy install, and a VIRTUAL anchor for a root-placed one
    // (whose files live at `/`) so update/uninstall still recover the folder
    // when `launchCommand` is root-absolute (`/usr/bin/<elf>`). NOT `targetPath`,
    // which is the binary target and must be null here. The selection the
    // installer actually linked is stored
    // too, and so is the exact list of links it created: an uninstall passes
    // those paths verbatim, because a non-primary link's name is derived from
    // the archive and cannot be re-derived from the record later.
    const persistedFolder =
      installType === InstallType.appFolder
        ? (appFolderOptions?.folderName ?? storedAppFolder(app)?.folderName ?? null)
        : null
    const persistTargetPath =
      installType === InstallType.appFolder && persistedFolder != null
        ? `/opt/${persistedFolder}`
        : installType === InstallType.appFolder
          ? app.targetPath
          : targetPath
    const selectedBinaries =
      installType === InstallType.appFolder
        ? [...(result.selectedBinaries ?? appFolderOptions?.selectedBinaries ?? [])].sort(
            compareStrings
          )
        : []
    const linkPaths =
      installType === InstallType.appFolder ? [...(result.linkPaths ?? [])] : []
    // A root-placed install returns its manifest and created dirs; a legacy
    // appFolder install returns neither, which clears any stale root state on a
    // root->legacy layout switch. A freshly persisted manifest is complete.
    const installedManifest = [...(result.installedManifest ?? [])]
    const createdDirs = [...(result.createdDirs ?? [])]

    const updated = app.copyWith({
      installedVersion: tagName,
      installType,
      launchCommand: result.launchCommand,
      packageName: result.packageName,
      targetPath: persistTargetPath,
      selectedBinaries,
      linkPaths,
      installedManifest,
      createdDirs,
      manifestIncomplete: false,
      latestReleaseDate: publishedAt ?? app.latestReleaseDate,
      lastChecked: new Date()
    })
    await repo.updateApp(updated)
    return updated
  }

  async check(app: TrackedApp): Promise<TrackedApp> {
    const { sources, external, repo } = this.deps
    const source = sources.resolve(app.provider)
    const reference = projectReferenceFor(app)
    // A stored pin is authoritative: resolve that exact asset in the latest
    // release instead of the filter auto-pick.
    const pinned = app.assetName != null && app.assetName.length > 0 ? app.assetName : null

    let latestTag: string | null = null
    let packageName: string | null = null
    let publishedAt: Date | null = null

    if (pinned != null) {
      const release = await source.getLatestRelease(reference, {
        includePrerelease: app.includePrerelease
      })
      const asset = release?.assets.find((entry) => entry.name === pinned) ?? null
      if (release != null && asset != null) {
        latestTag = release.tagName
        packageName = asset.name
        publishedAt = release.publishedAt
      }
    } else {
      const info = await source.getLatestReleaseWithPackageInfo(reference, {
        assetFilterPattern: app.assetFilterPattern,
        tagPrefix: app.tagPrefix,
        architectures: app.architectures,
        includePrerelease: app.includePrerelease
      })
      latestTag = info?.release.tagName ?? null
      packageName = info?.packageName ?? null
      publishedAt = info?.release.publishedAt ?? null
    }

    // ONE verification: the launch ladder resolves the app's command and, for
    // a row without a package name, detects the owning package. The returned
    // app carries that detected package so the SAME verified package drives
    // both the launch resolution and the installed-version lookup below.
    const {
      launchCommand,
      app: verified,
      verified: verifiedInstalled
    } = await this.resolveInstallEvidence(app)
    // The installed version is DERIVED from verified evidence only. A version
    // the system can re-derive (`externalVersion`) is authoritative and itself
    // proves the install. When it cannot be re-derived, the stored version is
    // KEPT only if the install still verifies — a resolving launch command
    // (incl. an absolute AppImage path) or an owning dpkg package — and is
    // otherwise CLEARED to null, so a row whose app was removed self-heals on
    // the next check. `latest*` stay the remote's last-known values; those
    // legitimately persist.
    const externalVersion = await external.getExternalVersion(verified)
    const installedVersion = externalVersion ?? (verifiedInstalled ? app.installedVersion : null)

    const changed =
      latestTag !== null || installedVersion !== app.installedVersion || launchCommand !== null
    if (!changed) return app

    const updated = app.copyWith({
      latestVersion: latestTag ?? app.latestVersion,
      installedVersion,
      latestReleaseDate: publishedAt ?? app.latestReleaseDate,
      fetchedPackage: packageName ?? app.fetchedPackage,
      launchCommand: launchCommand ?? app.launchCommand,
      lastChecked: new Date()
    })
    await repo.updateApp(updated)
    return updated
  }

  /**
   * Resolves the install evidence `check` needs: the launch command to persist
   * (or null when the stored one still resolves), the app carrying the detected
   * owning package, and whether the install verifies.
   *
   * A stored command that still resolves — an executable regular file, or a
   * bare name found on PATH — is left untouched and the app is returned as-is.
   * Otherwise the installer's launch ladder re-derives the real command from
   * the owning package's payload (so an app installed outside AutoPacX, or one
   * whose binary was renamed, heals on the next check). A row without a package
   * name is probed for its owning dpkg package first, so the ladder has a
   * payload to consult; that detected name is returned on the app so the caller
   * derives the installed version from the SAME package (one source of truth).
   *
   * `verified` is the launch path's rule (see `probeInstall`), so `check` clears
   * a stored version only when the install is not verifiable.
   */
  private async resolveInstallEvidence(
    app: TrackedApp
  ): Promise<{ launchCommand: string | null; app: TrackedApp; verified: boolean }> {
    const stored = app.launchCommand
    if (stored != null && stored.length > 0 && (await this.commandResolves(stored))) {
      return { launchCommand: null, app, verified: true }
    }

    const { app: target, verified, command } = await this.probeInstall(app)
    const launchCommand = command != null && command !== stored ? command : null
    return { launchCommand, app: target, verified }
  }

  /**
   * Whether `command`'s executable resolves to a runnable file (or a PATH
   * name): an executable regular file, matching the installer ladder's
   * `commandUsable`. A directory is "executable" (searchable) and a merely
   * present file is not runnable, so neither counts — a stored command pointing
   * at one is treated as non-resolving and healed on the next check.
   */
  private async commandResolves(command: string): Promise<boolean> {
    const trimmed = command.trim()
    if (trimmed.length === 0) return false
    // Mirror the ladder: a path that itself contains spaces
    // (`/opt/My App/bin/app`) is checked whole; a command carrying arguments
    // (`code --no-sandbox`) is checked by its executable token; a bare name is
    // resolved on PATH.
    if (trimmed.includes('/')) {
      if (await this.isExecutableFile(trimmed)) return true
      const token = trimmed.split(/\s+/)[0]
      return token !== trimmed && (await this.isExecutableFile(token))
    }
    const name = trimmed.split(/\s+/)[0]
    return (await this.deps.external.isExecutableOnPath?.(name)) ?? false
  }

  /**
   * Whether `candidate` is an existing executable regular file (X_OK) — the
   * same rule the installer ladder applies, so a directory or a non-executable
   * file never resolves.
   */
  private async isExecutableFile(candidate: string): Promise<boolean> {
    try {
      if (!(await stat(candidate)).isFile()) return false
      await access(candidate, constants.X_OK)
      return true
    } catch {
      return false
    }
  }

  /**
   * One dpkg probe and one ladder pass, shared by the launch gate
   * (`verifyInstall`) and `check`'s heal so both apply the identical rule.
   *
   * Detects `app`'s owning dpkg package (when the row lacks one) and whether its
   * install is backed by evidence on this system: the installer's launch ladder
   * resolves a usable command for it, or the system reports an owning dpkg
   * package as installed. Returns the app carrying the detected package name so
   * the caller reuses it instead of probing dpkg a second time (the launch-heal
   * path needs the same name), the command the ladder resolved (null when
   * nothing resolved), and whether the install verifies. A stale row (an
   * `installedVersion`/`installType` left over from a removed install) resolves
   * nothing and names no installed package, so Launch/Uninstall can fail with a
   * clear "<displayName> is not installed" instead of a raw ENOENT or a
   * "missing package info" message.
   */
  private async probeInstall(
    app: TrackedApp
  ): Promise<{ app: TrackedApp; verified: boolean; command: string | null }> {
    const { external, installer } = this.deps
    // Give the ladder the owning package name when the row lacks one, so its
    // payload can be consulted; the same probe is package evidence below.
    let target = app
    let detected: string | null = null
    let probed = false
    if (
      external.findInstalledPackage != null &&
      (app.packageName == null || app.packageName.length === 0)
    ) {
      probed = true
      detected = await external.findInstalledPackage(app)
      if (detected != null && detected.length > 0) {
        target = app.copyWith({ packageName: detected })
      }
    }

    let command: string | null = null
    if (installer.resolveLaunchCommand != null) {
      command = (await installer.resolveLaunchCommand(target)) ?? null
      if (command != null) return { app: target, verified: true, command }
    }
    // Nothing resolves; an owning dpkg package the system still reports is the
    // remaining evidence. Only probe if the first pass did not already.
    if (!probed && external.findInstalledPackage != null) {
      detected = await external.findInstalledPackage(app)
    }
    return { app: target, verified: detected != null && detected.length > 0, command }
  }

  /** The launch gate's view of `probeInstall`: the app and whether it verifies. */
  private async verifyInstall(app: TrackedApp): Promise<{ app: TrackedApp; verified: boolean }> {
    const { app: target, verified } = await this.probeInstall(app)
    return { app: target, verified }
  }

  /**
   * The cleared install state for a row whose install is not verifiable on this
   * system: every install-derived field a removed install leaves behind is
   * nulled and `lastChecked` refreshed, so a Launch/Uninstall attempt (or the
   * startup reconcile) self-corrects the row instead of only reporting the
   * error.
   *
   * Null for a row that is already clear, so a tracked-but-never-installed app
   * never churns the store on every reconcile pass.
   */
  private clearedApp(app: TrackedApp): TrackedApp | null {
    if (
      app.installedVersion === null &&
      app.installType === null &&
      app.launchCommand === null &&
      app.packageName === null &&
      app.targetPath === null &&
      app.selectedBinaries.length === 0 &&
      app.linkPaths.length === 0 &&
      app.installedManifest.length === 0 &&
      app.createdDirs.length === 0 &&
      !app.manifestIncomplete
    ) {
      return null
    }
    return app.copyWith({
      installedVersion: null,
      installType: null,
      launchCommand: null,
      packageName: null,
      // An appFolder record is the only source of these, so a row with no
      // install type left must not keep them: a stale `/opt/<name>` would
      // otherwise become the target of the next binary install.
      targetPath: null,
      selectedBinaries: null,
      linkPaths: null,
      installedManifest: null,
      createdDirs: null,
      manifestIncomplete: false,
      lastChecked: new Date()
    })
  }

  /** Persists the cleared install state for a row that no longer verifies. */
  private async clearInstallState(app: TrackedApp): Promise<void> {
    const cleared = this.clearedApp(app)
    if (cleared === null) return
    await this.deps.repo.updateApp(cleared)
  }

  /**
   * Reconciles every tracked app's persisted install state against LOCAL
   * evidence only — the launch ladder and dpkg via {@link probeInstall} — with
   * no network access.
   *
   * An install that no longer verifies on this system has its install-derived
   * state cleared (see {@link clearedApp}). A verified row whose
   * `installedVersion` is still unknown gets it derived from
   * {@link ExternalCheckerLike.getExternalVersion} and persisted, together with
   * the package and command the probe detected, so a row adopted from the OS
   * fills itself in. A stored version is never re-probed — it IS the evidence,
   * and re-probing every row is what fanned `dpkg-query` out at startup — while
   * a probe that finds nothing (an AppImage, a bare binary off PATH) keeps the
   * stored version so the row stays installed.
   *
   * Probes run in windows of {@link RECONCILE_CONCURRENCY}, then persistence
   * runs strictly one row at a time because `TrackedRepository.updateApp` is a
   * read-modify-write of the whole list, so concurrent writes would lose each
   * other's rows. A per-app failure is isolated so one bad row cannot abort the
   * pass, and the whole pass is best-effort so it can never block startup.
   */
  async reconcileInstallState(): Promise<void> {
    const apps = await this.deps.repo.listApps()
    for (let start = 0; start < apps.length; start += RECONCILE_CONCURRENCY) {
      const window = apps.slice(start, start + RECONCILE_CONCURRENCY)
      const reconciled = await Promise.all(window.map((app) => this.reconcileApp(app)))

      // Sequential on purpose: updateApp rewrites the whole app list.
      for (const updated of reconciled) {
        if (updated === null) continue
        try {
          await this.deps.repo.updateApp(updated)
        } catch {
          // A row removed mid-pass must not abort the remaining persists.
        }
      }
    }
  }

  /**
   * One app's reconcile pass, without persisting: the row to write, or null
   * when nothing changed (or the probe failed). See
   * {@link reconcileInstallState}.
   */
  private async reconcileApp(app: TrackedApp): Promise<TrackedApp | null> {
    try {
      const { app: target, verified, command } = await this.probeInstall(app)
      if (!verified) return this.clearedApp(app)

      // Only an unknown version pays for a probe; a null result keeps the
      // stored one, so an install the system cannot version stays installed.
      const probed =
        app.installedVersion === null ? await this.deps.external.getExternalVersion(target) : null
      const installedVersion = probed ?? app.installedVersion
      const packageName = target.packageName !== app.packageName ? target.packageName : undefined
      const launchCommand = command != null && command !== app.launchCommand ? command : undefined
      if (
        installedVersion === app.installedVersion &&
        packageName === undefined &&
        launchCommand === undefined
      ) {
        return null
      }
      return app.copyWith({ installedVersion, packageName, launchCommand, lastChecked: new Date() })
    } catch {
      // One unverifiable row must not abort the reconcile of the rest.
      return null
    }
  }

  /**
   * Launches `app` through the installer and persists a corrected command.
   *
   * The installer self-heals a stored command that no longer resolves by
   * re-deriving it from the package's own payload, and returns the command it
   * actually used. When that effective command is non-null and differs from
   * the one the app stores, the correction is persisted so the next launch is
   * a direct hit. A null result and an unchanged command both write nothing,
   * so a plain successful launch never churns the store.
   *
   * An app installed outside AutoPacX carries no package name, so the heal
   * would have nothing to resolve the command from. The owning dpkg package is
   * detected here and handed to the installer (and persisted when it changes)
   * so the heal can resolve the real binary via the package's `.desktop` Exec.
   *
   * An app with no verifiable install self-corrects first: the cleared install
   * state is persisted (see {@link clearInstallState}) and only then is
   * `<displayName> is not installed` thrown, so a Launch attempt heals a stale
   * row without a manual Check. Once the install verifies, a launch failure is
   * rethrown unchanged (the installer already surfaces why the spawn failed).
   */
  async launchApp(app: TrackedApp): Promise<TrackedApp> {
    const { installer, repo } = this.deps
    // ONE dpkg probe: `verifyInstall` detects the owning package (when the row
    // lacks one) and returns the app carrying it, so the launch heal reuses the
    // same name instead of probing again.
    const { app: target, verified } = await this.verifyInstall(app)
    if (!verified) {
      // Persist the cleared state so the row self-corrects without a manual
      // Check, then surface the not-installed error.
      await this.clearInstallState(app)
      throw new Error(`${app.displayName} is not installed`)
    }
    const effective = await installer.launchApp(target)
    const launchCommandChanged = effective != null && effective !== app.launchCommand
    const packageNameChanged = target.packageName !== app.packageName
    if (!launchCommandChanged && !packageNameChanged) return app
    const updated = app.copyWith({
      launchCommand: launchCommandChanged ? effective : undefined,
      packageName: packageNameChanged ? target.packageName : undefined
    })
    await repo.updateApp(updated)
    return updated
  }

  /**
   * Uninstalls `app` through the installer and clears the tracked install
   * state.
   *
   * The IPC layer used to own these steps; they live here now so the
   * verification gate and the message match `launchApp` exactly. An app with
   * no verifiable install self-corrects first — the cleared state is persisted
   * (see {@link clearInstallState}) — and then throws
   * `<displayName> is not installed` instead of reaching the installer's
   * "missing package info" error.
   *
   * A system package detected via dpkg whose install type was never recorded
   * (e.g. an app adopted from the OS) is uninstalled as a deb: the detected
   * package name is handed to the installer with the deb type so the package
   * manager removes it.
   */
  async uninstallApp(app: TrackedApp): Promise<void> {
    const { installer, repo } = this.deps
    // ONE dpkg probe, shared by the verification gate and the deb fallback.
    const { app: target, verified } = await this.verifyInstall(app)
    if (!verified) {
      // Persist the cleared state so the row self-corrects without a manual
      // Check, then surface the not-installed error.
      await this.clearInstallState(app)
      throw new Error(`${app.displayName} is not installed`)
    }
    const uninstallTarget =
      target.installType == null && target.packageName != null
        ? target.copyWith({ installType: InstallType.deb })
        : target
    await installer.uninstallPackage(uninstallTarget)
    // Clear the persisted install state so the row no longer reports the
    // package as installed (restores the Dart `home_screen.dart` behaviour).
    const updated = app.copyWith({
      installedVersion: null,
      installType: null,
      launchCommand: null,
      packageName: null,
      targetPath: null,
      selectedBinaries: null,
      linkPaths: null,
      installedManifest: null,
      createdDirs: null,
      manifestIncomplete: false,
      lastChecked: new Date()
    })
    await repo.updateApp(updated)
  }

  /** Registers a new tracked app; throws when the repo is already tracked. */
  async add(input: AddAppInput): Promise<number> {
    const { repo } = this.deps
    const provider = input.provider ?? 'github'
    const apps = await repo.listApps()
    // Dedup on the full provider-tagged identity: the same slug may legitimately
    // exist on two providers (e.g. `owner/name` on GitHub and a SourceForge
    // project), so a bare owner/name match would wrongly reject one of them.
    if (
      apps.some(
        (app) =>
          app.provider === provider &&
          app.repoOwner === input.repoOwner &&
          app.repoName === input.repoName
      )
    ) {
      throw new Error('App already exists')
    }
    const newApp = new TrackedApp({
      provider,
      repoOwner: input.repoOwner,
      repoName: input.repoName,
      displayName: input.displayName,
      createdAt: new Date(),
      assetFilterPattern: input.assetFilterPattern ?? null,
      tagPrefix: input.tagPrefix ?? null,
      architectures: input.architectures ?? [],
      includePrerelease: input.includePrerelease ?? false,
      launchCommand: input.launchCommand ?? null,
      packageName: input.packageName ?? null,
      installType: (input.installType ?? null) as InstallType | null,
      targetPath: input.targetPath ?? null
    })
    return repo.appendApp(newApp)
  }

  /**
   * Persists an edited tracked app.
   *
   * An installed app's install type is immutable: changing it would leave the
   * recorded type describing an install the system does not have, so the edit is
   * refused. A non-installed app may change type, and leaving `appFolder`
   * discards the appFolder-only state it carried — an `/opt/<name>` folder root
   * would otherwise become the target of the next file install — while a
   * user-chosen file target survives.
   */
  async update(app: TrackedApp): Promise<void> {
    const stored = (await this.deps.repo.listApps()).find((candidate) => candidate.id === app.id)
    if (stored != null && stored.isInstalled && app.installType !== stored.installType) {
      throw new Error('Cannot change install type while the app is installed')
    }
    const leavesAppFolder =
      stored != null &&
      !stored.isInstalled &&
      stored.installType === InstallType.appFolder &&
      app.installType !== InstallType.appFolder
    if (leavesAppFolder) {
      await this.deps.repo.updateApp(
        app.copyWith({
          targetPath: storedTargetFolder(app.targetPath) != null ? null : undefined,
          selectedBinaries: null,
          linkPaths: null,
          installedManifest: null,
          createdDirs: null,
          manifestIncomplete: false
        })
      )
      return
    }
    await this.deps.repo.updateApp(app)
  }

  async remove(id: number): Promise<void> {
    await this.deps.repo.deleteApp(id)
  }
}

