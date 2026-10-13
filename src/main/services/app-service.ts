// SPDX-License-Identifier: MIT
// Copyright (c) 2024 PlebOne

import type { AddAppInput, InstallOptions } from '@core/api'
import type { InstallType } from '@core/models/install-type'
import { TrackedApp } from '@core/models/tracked-app'
import type { ExternalCheckerLike, InstallerLike } from './ports'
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
    const targetPath =
      options.targetPath != null && options.targetPath.length > 0
        ? options.targetPath
        : app.targetPath != null && app.targetPath.length > 0
          ? app.targetPath
          : null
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
        includePrerelease: app.includePrerelease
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

    const file = await installer.downloadFile(downloadUrl, packageName)
    const result = await installer.installPackage(file, type, {
      targetPath,
      binaryName: options.binaryName ?? null
    })

    const updated = app.copyWith({
      installedVersion: tagName,
      installType: type,
      launchCommand: result.launchCommand,
      packageName: result.packageName,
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

    const extVersion = await external.getExternalVersion(app)
    if (latestTag === null && extVersion === null) return app

    const updated = app.copyWith({
      latestVersion: latestTag ?? app.latestVersion,
      installedVersion: extVersion ?? app.installedVersion,
      latestReleaseDate: publishedAt ?? app.latestReleaseDate,
      fetchedPackage: packageName ?? app.fetchedPackage,
      lastChecked: new Date()
    })
    await repo.updateApp(updated)
    return updated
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
      installType: (input.installType ?? null) as InstallType | null
    })
    return repo.appendApp(newApp)
  }

  async update(app: TrackedApp): Promise<void> {
    await this.deps.repo.updateApp(app)
  }

  async remove(id: number): Promise<void> {
    await this.deps.repo.deleteApp(id)
  }
}
