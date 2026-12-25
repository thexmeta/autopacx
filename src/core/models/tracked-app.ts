// SPDX-License-Identifier: MIT
// Copyright (c) 2024 PlebOne

import { parseDateOrNull, requireDate } from '../internal/date'
import { optionalBoolean, optionalNumber, optionalString, stringArray } from '../internal/json'
import { installTypeFromString, type InstallType as InstallTypeValue } from './install-type'
import { isNewerVersion, looksLikeVersion, normalizeVersion } from '../version'
import type { ReleaseProvider } from '../github/repo-reference'

const SENTINEL = Symbol('TrackedApp.unset')
type Unset = typeof SENTINEL

export type InstalledManifestKind = 'file' | 'dir' | 'link'

/** One filesystem entry recorded as owned by a root-placed install. */
export interface InstalledManifestEntry {
  /** Absolute on-disk path, root-relative with a leading slash. */
  path: string
  kind: InstalledManifestKind
  role?: string
  /** SHA-256 of the file content at install time (64 hex chars). */
  sha256?: string
  /** Absolute target for a symlink entry. */
  symlinkTarget?: string
}

export interface TrackedAppInit {
  id?: number | null
  /** The release provider this app is tracked against; defaults to `github`. */
  provider?: ReleaseProvider
  repoOwner: string
  repoName: string
  displayName: string
  installedVersion?: string | null
  latestVersion?: string | null
  installType?: InstallTypeValue | null
  launchCommand?: string | null
  packageName?: string | null
  lastChecked?: Date | null
  createdAt: Date
  latestReleaseDate?: Date | null
  fetchedPackage?: string | null
  assetFilterPattern?: string | null
  tagPrefix?: string | null
  assetName?: string | null
  targetPath?: string | null
  /** Archive-relative binaries an appFolder install linked; null for other types. */
  selectedBinaries?: string[] | null
  /**
   * Absolute paths of every link an appFolder install created, primary first.
   * Persisted so an uninstall removes exactly the links that exist: names of
   * non-primary links depend on the archive and cannot be re-derived later.
   */
  linkPaths?: string[] | null
  /** Validated filesystem entries a root-placed install owns. */
  installedManifest?: InstalledManifestEntry[]
  /** Parent directories created by the install; pruned only when empty. */
  createdDirs?: string[]
  /** True when persisted manifest entries were dropped during hydration. */
  manifestIncomplete?: boolean
  architectures?: string[] | null
  includePrerelease?: boolean
}

/**
 * A GitHub repository tracked for releases.
 *
 * Ported 1:1 from `lib/models/tracked_app.dart`. The wire format in
 * `toMap`/`fromMap` is snake_case and must not change.
 */
export class TrackedApp {
  readonly id: number | null
  /**
   * The release provider this app is tracked against. Never null: an absent or
   * legacy value hydrates to `github`, so pre-discriminator rows keep working.
   */
  readonly provider: ReleaseProvider
  readonly repoOwner: string
  readonly repoName: string
  readonly displayName: string
  readonly installedVersion: string | null
  readonly latestVersion: string | null
  readonly installType: InstallTypeValue | null
  readonly launchCommand: string | null
  readonly packageName: string | null
  readonly lastChecked: Date | null
  readonly createdAt: Date
  readonly latestReleaseDate: Date | null
  readonly fetchedPackage: string | null

  // Advanced filtering fields
  readonly assetFilterPattern: string | null
  readonly tagPrefix: string | null
  /** Pinned release asset filename; null means Auto (fall back to filters). */
  readonly assetName: string | null
  /** Chosen install directory; null means the installer default. */
  readonly targetPath: string | null
  /**
   * Archive-relative executables an `appFolder` install linked, in the sorted
   * order the installer resolved them. Persisted so an uninstall and a later
   * update re-use the install's own choice instead of re-deriving it from the
   * launch command. Empty for every other install type.
   */
  readonly selectedBinaries: string[]
  /**
   * Absolute paths of the links an `appFolder` install created (the
   * `/usr/bin/<folderName>` primary first, then one per extra binary). An
   * uninstall passes them verbatim, so every link is removed. Empty for every
   * other install type and for rows installed before this was recorded.
   */
  readonly linkPaths: string[]
  /**
   * Validated filesystem entries a root-placed install owns. Empty for legacy
   * rows and for installs that predate manifest recording.
   */
  readonly installedManifest: InstalledManifestEntry[]
  /** Parent directories created by the install; pruned only when empty. */
  readonly createdDirs: string[]
  /**
   * True when hydration dropped at least one corrupt manifest entry, so
   * uninstall cannot trust a subset manifest as complete.
   */
  readonly manifestIncomplete: boolean
  readonly architectures: string[]
  readonly includePrerelease: boolean

  constructor(init: TrackedAppInit) {
    this.id = init.id ?? null
    this.provider = init.provider ?? 'github'
    this.repoOwner = init.repoOwner
    this.repoName = init.repoName
    this.displayName = init.displayName
    this.installedVersion = init.installedVersion ?? null
    this.latestVersion = init.latestVersion ?? null
    this.installType = init.installType ?? null
    this.launchCommand = init.launchCommand ?? null
    this.packageName = init.packageName ?? null
    this.lastChecked = init.lastChecked ?? null
    this.createdAt = init.createdAt
    this.latestReleaseDate = init.latestReleaseDate ?? null
    this.fetchedPackage = init.fetchedPackage ?? null
    this.assetFilterPattern = init.assetFilterPattern ?? null
    this.tagPrefix = init.tagPrefix ?? null
    this.assetName = init.assetName ?? null
    this.targetPath = init.targetPath ?? null
    this.selectedBinaries = init.selectedBinaries ?? []
    this.linkPaths = init.linkPaths ?? []
    this.installedManifest = init.installedManifest ?? []
    this.createdDirs = init.createdDirs ?? []
    this.manifestIncomplete = init.manifestIncomplete ?? false
    this.architectures = init.architectures ?? []
    this.includePrerelease = init.includePrerelease ?? false
  }

  get repoUrl(): string {
    if (this.provider === 'sourceforge') {
      // A SourceForge project has a single slug and no owner.
      return `https://sourceforge.net/projects/${this.repoName}/`
    }
    return `https://github.com/${this.repoOwner}/${this.repoName}`
  }

  get hasUpdate(): boolean {
    if (this.installedVersion == null || this.latestVersion == null) return false
    const installed = normalizeVersion(this.installedVersion)
    const latest = normalizeVersion(this.latestVersion)
    // Shape-check the NORMALISED value. An npm specifier such as
    // `@biomejs/biome@2.5.15` carries a real version after its final `@`, so
    // testing the raw string hid a genuine update; a value that is still not
    // version-shaped after normalising (e.g. `multiplatform#1`) is rejected.
    if (!looksLikeVersion(latest)) return false
    if (installed === latest) return false
    return isNewerVersion(latest, installed)
  }

  get isInstalled(): boolean {
    return this.installedVersion != null
  }

  toMap(): Record<string, unknown> {
    return {
      id: this.id,
      provider: this.provider,
      repo_owner: this.repoOwner,
      repo_name: this.repoName,
      display_name: this.displayName,
      installed_version: this.installedVersion,
      latest_version: this.latestVersion,
      install_type: this.installType,
      launch_command: this.launchCommand,
      package_name: this.packageName,
      last_checked: this.lastChecked?.toISOString() ?? null,
      created_at: this.createdAt.toISOString(),
      latest_release_date: this.latestReleaseDate?.toISOString() ?? null,
      fetched_package: this.fetchedPackage,
      asset_filter_pattern: this.assetFilterPattern,
      tag_prefix: this.tagPrefix,
      asset_name: this.assetName,
      target_path: this.targetPath,
      selected_binaries: this.selectedBinaries,
      link_paths: this.linkPaths,
      installed_manifest: this.installedManifest,
      created_dirs: this.createdDirs,
      manifest_incomplete: this.manifestIncomplete,
      architectures: this.architectures,
      include_prerelease: this.includePrerelease
    }
  }

  static fromMap(map: Record<string, unknown>): TrackedApp {
    // Values may arrive from JSON/SQLite as non-String types, so coerce
    // instead of casting.
    const installedVersion = optionalString(map['installed_version'])
    const latestVersion = optionalString(map['latest_version'])
    const id = optionalNumber(map['id'])
    const manifest = parseInstalledManifest(map['installed_manifest'], id)

    return new TrackedApp({
      id,
      provider: releaseProviderFromString(map['provider']),
      repoOwner: optionalString(map['repo_owner']) ?? '',
      repoName: optionalString(map['repo_name']) ?? '',
      displayName: optionalString(map['display_name']) ?? '',
      installedVersion: nonBlank(installedVersion),
      latestVersion: nonBlank(latestVersion),
      installType: installTypeFromString(optionalString(map['install_type'])),
      launchCommand: optionalString(map['launch_command']),
      packageName: optionalString(map['package_name']),
      lastChecked: parseDateOrNull(map['last_checked']),
      createdAt: requireDate(map['created_at']),
      latestReleaseDate: parseDateOrNull(map['latest_release_date']),
      fetchedPackage: optionalString(map['fetched_package']),
      assetFilterPattern: optionalString(map['asset_filter_pattern']),
      tagPrefix: optionalString(map['tag_prefix']),
      assetName: optionalString(map['asset_name']),
      targetPath: optionalString(map['target_path']),
      selectedBinaries: stringArray(map['selected_binaries']) ?? [],
      linkPaths: stringArray(map['link_paths']) ?? [],
      installedManifest: manifest.entries,
      createdDirs: stringArray(map['created_dirs']) ?? [],
      manifestIncomplete:
        (optionalBoolean(map['manifest_incomplete']) ?? false) || manifest.dropped,
      architectures: stringArray(map['architectures']) ?? [],
      includePrerelease: optionalBoolean(map['include_prerelease']) ?? false
    })
  }

  copyWith(
    init: {
      id?: number | null | Unset
      provider?: ReleaseProvider
      repoOwner?: string
      repoName?: string
      displayName?: string
      installedVersion?: string | null | Unset
      latestVersion?: string | null | Unset
      installType?: InstallTypeValue | null | Unset
      launchCommand?: string | null | Unset
      packageName?: string | null | Unset
      lastChecked?: Date | null | Unset
      createdAt?: Date
      latestReleaseDate?: Date | null | Unset
      fetchedPackage?: string | null | Unset
      assetFilterPattern?: string | null | Unset
      tagPrefix?: string | null | Unset
      assetName?: string | null | Unset
      targetPath?: string | null | Unset
      selectedBinaries?: string[] | null | Unset
      linkPaths?: string[] | null | Unset
      installedManifest?: InstalledManifestEntry[] | null | Unset
      createdDirs?: string[] | null | Unset
      manifestIncomplete?: boolean
      architectures?: string[]
      includePrerelease?: boolean
    } = {}
  ): TrackedApp {
    const {
      id = SENTINEL,
      provider,
      repoOwner,
      repoName,
      displayName,
      installedVersion = SENTINEL,
      latestVersion = SENTINEL,
      installType = SENTINEL,
      launchCommand = SENTINEL,
      packageName = SENTINEL,
      lastChecked = SENTINEL,
      createdAt,
      latestReleaseDate = SENTINEL,
      fetchedPackage = SENTINEL,
      assetFilterPattern = SENTINEL,
      tagPrefix = SENTINEL,
      assetName = SENTINEL,
      targetPath = SENTINEL,
      selectedBinaries = SENTINEL,
      linkPaths = SENTINEL,
      installedManifest = SENTINEL,
      createdDirs = SENTINEL,
      manifestIncomplete,
      architectures,
      includePrerelease
    } = init

    return new TrackedApp({
      id: id === SENTINEL ? this.id : id,
      provider: provider ?? this.provider,
      repoOwner: repoOwner ?? this.repoOwner,
      repoName: repoName ?? this.repoName,
      displayName: displayName ?? this.displayName,
      installedVersion: installedVersion === SENTINEL ? this.installedVersion : installedVersion,
      latestVersion: latestVersion === SENTINEL ? this.latestVersion : latestVersion,
      installType: installType === SENTINEL ? this.installType : installType,
      launchCommand: launchCommand === SENTINEL ? this.launchCommand : launchCommand,
      packageName: packageName === SENTINEL ? this.packageName : packageName,
      lastChecked: lastChecked === SENTINEL ? this.lastChecked : lastChecked,
      createdAt: createdAt ?? this.createdAt,
      latestReleaseDate:
        latestReleaseDate === SENTINEL ? this.latestReleaseDate : latestReleaseDate,
      fetchedPackage: fetchedPackage === SENTINEL ? this.fetchedPackage : fetchedPackage,
      assetFilterPattern:
        assetFilterPattern === SENTINEL ? this.assetFilterPattern : assetFilterPattern,
      tagPrefix: tagPrefix === SENTINEL ? this.tagPrefix : tagPrefix,
      assetName: assetName === SENTINEL ? this.assetName : assetName,
      targetPath: targetPath === SENTINEL ? this.targetPath : targetPath,
      selectedBinaries:
        selectedBinaries === SENTINEL ? this.selectedBinaries : (selectedBinaries ?? []),
      linkPaths: linkPaths === SENTINEL ? this.linkPaths : (linkPaths ?? []),
      installedManifest:
        installedManifest === SENTINEL ? this.installedManifest : (installedManifest ?? []),
      createdDirs: createdDirs === SENTINEL ? this.createdDirs : (createdDirs ?? []),
      manifestIncomplete: manifestIncomplete ?? this.manifestIncomplete,
      architectures: architectures ?? this.architectures,
      includePrerelease: includePrerelease ?? this.includePrerelease
    })
  }

  /** Validates the asset filter pattern (glob pattern). */
  static isValidFilterPattern(pattern: string | null | undefined): boolean {
    if (pattern == null || pattern.length === 0) return true
    // Wildcards, extensions and plain literal filenames are all valid
    // glob patterns, so only whitespace-only input is rejected.
    return pattern.trim().length > 0
  }

  /** Validates the tag prefix. */
  static isValidTagPrefix(prefix: string | null | undefined): boolean {
    if (prefix == null || prefix.length === 0) return true
    // Tag prefix should not contain special characters
    return /^[a-zA-Z0-9_-]+$/.test(prefix)
  }

  /** Validates all filter settings. */
  static validateFilterSettings(
    init: {
      assetFilterPattern?: string | null
      tagPrefix?: string | null
      architectures?: string[] | null
    } = {}
  ): string | null {
    const { assetFilterPattern, tagPrefix } = init

    if (
      assetFilterPattern != null &&
      assetFilterPattern.length > 0 &&
      !TrackedApp.isValidFilterPattern(assetFilterPattern)
    ) {
      return 'Invalid asset filter pattern. Use wildcards like * or ?'
    }

    if (tagPrefix != null && !TrackedApp.isValidTagPrefix(tagPrefix)) {
      return 'Invalid tag prefix. Use only alphanumeric characters, hyphens, and underscores.'
    }

    return null
  }
}

/** Returns `null` for a null/blank string, otherwise the original value. */
function nonBlank(value: string | null): string | null {
  if (value == null) return null
  return value.trim().length === 0 ? null : value
}

const SHA256_PATTERN = /^[0-9a-fA-F]{64}$/

/** Accepts only a well-formed manifest entry; anything malformed yields null. */
function parseManifestEntry(raw: unknown): InstalledManifestEntry | null {
  if (typeof raw !== 'object' || raw === null) return null
  const record = raw as Record<string, unknown>
  const path = record['path']
  if (typeof path !== 'string' || !path.startsWith('/') || path.split('/').includes('..')) {
    return null
  }
  const kind = record['kind']
  if (kind !== 'file' && kind !== 'dir' && kind !== 'link') return null
  const sha256 = record['sha256']
  if (sha256 != null && (typeof sha256 !== 'string' || !SHA256_PATTERN.test(sha256))) return null

  const entry: InstalledManifestEntry = { path, kind }
  const role = record['role']
  if (typeof role === 'string') entry.role = role
  if (typeof sha256 === 'string') entry.sha256 = sha256
  const symlinkTarget = record['symlinkTarget']
  if (typeof symlinkTarget === 'string') entry.symlinkTarget = symlinkTarget
  return entry
}

/**
 * Hydrates a persisted manifest, dropping every corrupt entry with a warning
 * naming the row so a bad record never throws or reaches uninstall silently.
 */
function parseInstalledManifest(
  value: unknown,
  rowId: number | null
): { entries: InstalledManifestEntry[]; dropped: boolean } {
  if (value == null) return { entries: [], dropped: false }
  const label = rowId ?? 'unknown'
  if (!Array.isArray(value)) {
    console.warn(`TrackedApp ${label}: installed_manifest is not an array; dropping it`)
    return { entries: [], dropped: true }
  }
  const entries: InstalledManifestEntry[] = []
  let dropped = false
  value.forEach((raw, index) => {
    const entry = parseManifestEntry(raw)
    if (entry === null) {
      dropped = true
      console.warn(
        `TrackedApp ${label}: dropped corrupt installed_manifest entry at index ${index}`
      )
      return
    }
    entries.push(entry)
  })
  return { entries, dropped }
}

/**
 * Coerces a raw persisted value to a known provider. A missing or unrecognised
 * value (a legacy row, or a hand-edited one) hydrates to `github`.
 */
function releaseProviderFromString(value: unknown): ReleaseProvider {
  return value === 'sourceforge' ? 'sourceforge' : 'github'
}
