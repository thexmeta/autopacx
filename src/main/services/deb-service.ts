// SPDX-License-Identifier: MIT
// Copyright (c) 2024 PlebOne

import { isNewerVersion, normalizeVersion } from '@core/index'
import { TrackedDebPackage } from '@core/models/tracked-deb-package'
import type { AddDebPackageInput } from '@core/api'
import { unsafeDebUrlReason } from './database-service'
import type { DatabaseLike, ExternalCheckerLike, InstallerLike } from './ports'
import type { TrackedRepository } from './tracked-repository'

export interface DebServiceDeps {
  readonly database: DatabaseLike
  readonly installer: InstallerLike
  readonly external: ExternalCheckerLike
  readonly repo: TrackedRepository
}

/**
 * Probes in flight at once during a version reconcile.
 *
 * Each probe spawns local `dpkg-query` / PATH processes, so the pass is
 * windowed rather than unbounded while still staying well clear of a serial
 * scan.
 */
export const RECONCILE_CONCURRENCY = 4

function lastSegment(filePath: string): string {
  const parts = filePath.split('/')
  return parts[parts.length - 1] ?? filePath
}

/**
 * Orchestrates tracked-deb-package installs, update checks and CRUD.
 *
 * The counterpart to {@link AppService} for direct-URL `.deb` packages.
 */
export class DebService {
  constructor(private readonly deps: DebServiceDeps) {}

  async install(pkg: TrackedDebPackage): Promise<TrackedDebPackage> {
    const { database, installer, repo } = this.deps
    const filename = pkg.name.endsWith('.deb') ? pkg.name : `${pkg.name}.deb`
    // Re-probe first: a pinned URL that redirects to a versioned file (ClickHouse
    // and friends) would otherwise download the same stale build on every upgrade.
    const info = await database.fetchDebInfo(pkg.packageUrl)
    const downloadUrl = info.resolvedUrl ?? pkg.packageUrl
    // Defense in depth: the probe already discards an unsafe redirect target,
    // but the bytes run as root, so the URL actually handed to the downloader
    // is validated once more instead of trusted.
    const unsafeReason = unsafeDebUrlReason(downloadUrl)
    if (unsafeReason !== null) {
      throw new Error(
        `Refusing to download a deb from an unsafe (${unsafeReason}) URL: ${downloadUrl}`
      )
    }
    const file = await installer.downloadFile(downloadUrl, filename)
    const result = await installer.installPackage(file, 'deb')
    const version = TrackedDebPackage.extractVersionFromFilename(lastSegment(file))

    const updated = pkg.copyWith({
      installedVersion: version ?? pkg.latestVersion,
      launchCommand: result.launchCommand,
      packageName: result.packageName,
      // Same value when nothing redirected, so the pin is only replaced by a
      // URL the host itself chose.
      packageUrl: downloadUrl,
      lastChecked: new Date()
    })
    await repo.updateDeb(updated)
    return updated
  }

  async check(pkg: TrackedDebPackage): Promise<string | null> {
    const { database, external, repo } = this.deps
    const info = await database.fetchDebInfo(pkg.packageUrl)
    const installedVersion = await external.getExternalDebVersion(pkg)

    if (info.version === null && installedVersion === null) return null

    await repo.updateDeb(
      pkg.copyWith({
        latestVersion: info.version ?? pkg.latestVersion,
        installedVersion: installedVersion ?? pkg.installedVersion,
        fileSize: info.fileSize ?? pkg.fileSize,
        fileDate: info.fileDate ?? pkg.fileDate,
        lastChecked: new Date()
      })
    )

    if (
      info.version !== null &&
      installedVersion !== null &&
      isNewerVersion(normalizeVersion(info.version), normalizeVersion(installedVersion))
    ) {
      return info.version
    }
    return null
  }

  /** Registers a new tracked package; throws when the URL is already tracked. */
  async add(input: AddDebPackageInput): Promise<number> {
    const { database, repo } = this.deps
    const packages = await repo.listDebs()
    if (packages.some((pkg) => pkg.packageUrl === input.packageUrl)) {
      throw new Error('Package URL already exists')
    }
    let pkg = new TrackedDebPackage({
      name: input.name,
      packageUrl: input.packageUrl,
      displayName: input.displayName ?? input.name,
      createdAt: new Date(),
      autoUpdate: input.autoUpdate ?? false,
      launchCommand: input.launchCommand ?? null,
      packageName: input.packageName ?? null
    })
    const info = await database.fetchDebInfo(input.packageUrl)
    pkg = pkg.copyWith({ fileSize: info.fileSize, fileDate: info.fileDate })
    return repo.appendDeb(pkg)
  }

  async update(pkg: TrackedDebPackage): Promise<void> {
    await this.deps.repo.updateDeb(pkg)
  }

  async remove(id: number): Promise<void> {
    await this.deps.repo.deleteDeb(id)
  }

  async launch(pkg: TrackedDebPackage): Promise<void> {
    await this.deps.installer.launchDebPackage(pkg)
  }

  /**
   * Populates `installedVersion` for every tracked deb from LOCAL evidence only
   * — {@link ExternalCheckerLike.getExternalDebVersion} (`dpkg-query` / PATH) —
   * with no network access.
   *
   * Probes run in windows of {@link RECONCILE_CONCURRENCY} because each spawns
   * processes; persistence then runs strictly one row at a time because
   * `TrackedRepository.updateDeb` is a read-modify-write of the whole list, so
   * concurrent writes would lose each other's rows. A row that already records
   * an `installedVersion` is not probed at all: the stored version is the
   * evidence, and re-probing every tracked deb is what fanned `dpkg-query` out
   * at startup. A null probe (package not installed on this system) keeps the
   * stored value, and a per-package failure is isolated so one bad row cannot
   * abort the pass.
   */
  async reconcileInstalledVersions(): Promise<void> {
    const { external, repo } = this.deps
    const packages = await repo.listDebs()
    const unknown = packages.filter((pkg) => pkg.installedVersion === null)

    for (let start = 0; start < unknown.length; start += RECONCILE_CONCURRENCY) {
      const window = unknown.slice(start, start + RECONCILE_CONCURRENCY)
      const probed = await Promise.all(
        window.map(async (pkg) => {
          try {
            return { pkg, version: await external.getExternalDebVersion(pkg) }
          } catch {
            // One failing probe must not abort the reconcile of the rest.
            return { pkg, version: null }
          }
        })
      )

      // Sequential on purpose: updateDeb rewrites the whole list.
      for (const { pkg, version } of probed) {
        if (version === null || version === pkg.installedVersion) continue
        try {
          await repo.updateDeb(pkg.copyWith({ installedVersion: version }))
        } catch {
          // A row removed mid-pass must not abort the remaining persists.
        }
      }
    }
  }
}
