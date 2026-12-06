// SPDX-License-Identifier: MIT
// Copyright (c) 2024 PlebOne

/**
 * Provider-agnostic release selection.
 *
 * Extracted from `GitHubService` so any release provider (GitHub today, a
 * SourceForge adapter next) can reuse the same glob/architecture filtering,
 * installable-asset classification and "latest release with at least one
 * surviving asset" pick. Everything here operates on the generic
 * {@link Release}/{@link ReleaseAsset} shape and takes the asset classifier as
 * a parameter, so the module stays framework-free and provider-neutral.
 */

import {
  GLOB_ARCH_PROBES,
  denotedArchitectureFamilies,
  globDenotesArchitecture,
  globNamesAny,
  matchesArchitecture,
  matchesGlobPattern
} from './glob-pattern'
import type { GithubAssetOption } from './github/asset-options'
import type { InstallType } from './models/install-type'
import type { Release, ReleaseAsset } from './models/release'
import type { TrackedApp } from './models/tracked-app'

/**
 * Classifies an asset filename into an install format, or `null` when the
 * format is not recognised. Mirrors `InstallerService.identifyAssetType`: the
 * optional app context lets a bare extension-less name matching the app's own
 * executable be recognised as a binary, while every other verdict is
 * app-independent.
 */
export type AssetClassifier = (filename: string, app?: TrackedApp | null) => InstallType | null

/** Asset-level filters (glob pattern plus architecture) for a single release. */
export interface ReleaseFilterOptions {
  readonly assetFilterPattern?: string | null
  readonly architectures?: readonly string[] | null
  /**
   * App context for the per-asset arch leniency in {@link filterAssets}: a
   * bare extension-less name matching the app's own executable is
   * arch-agnostic and survives the architecture filter. Optional: when
   * absent, the arch gate applies to every asset exactly as before.
   */
  readonly app?: TrackedApp | null
}

/** Release-level filters plus the asset filters for a latest-release lookup. */
export interface LatestReleaseOptions extends ReleaseFilterOptions {
  readonly tagPrefix?: string | null
  readonly includePrerelease?: boolean
  /**
   * The package already installed for the app, forwarded to
   * {@link selectPackageInfo} so the pick favours the asset naming it. Absent
   * (or unmatched) leaves the selection unchanged.
   */
  readonly installedPackageName?: string | null
}

/** The newest matching release with its pre-filter asset count. */
export interface ReleaseMatch {
  readonly release: Release
  readonly totalAssets: number
}

/** The asset chosen to install from a release, as wire-ready fields. */
export interface ReleasePackageSelection {
  readonly packageName: string | null
  readonly downloadUrl: string | null
  readonly releaseDate: string | null
}

/**
 * Substring aliases that spell each probed architecture, folded into the
 * pattern's denoted token by {@link normalizeArchTokens}. A glob that names the
 * canonical family (e.g. `*amd64*`) must also keep aliased spellings
 * (`x86_64`, `x64`); the literal-token rescue from the previous version only
 * matched raw arch-token *presence*, which wrongly rescued unrelated same-arch
 * files (`.minisig`, `.sha256`, `linux_musl_amd64`).
 *
 * `x86` is deliberately only an alias of `i386`, never of `amd64`: the amd64
 * branch folds `x86_64`/`x64` first, so a surviving bare `x86` can only name a
 * genuine i386 asset and is never mistaken for the `x86` inside `x86_64`.
 */
const GLOB_ARCH_ALIASES: Record<string, readonly string[]> = {
  amd64: ['x86_64', 'x64', '64-bit'],
  arm64: ['aarch64', 'armv8'],
  arm: ['armhf', 'armv7', 'arm-'],
  i386: ['x86', '32-bit']
}

/**
 * Applies the asset glob pattern and architecture filters to a release's
 * assets. An empty/absent filter matches everything.
 *
 * Architecture leniency is per-asset, not per-release: an asset the classifier
 * recognises only through the app context (a bare extension-less name matching
 * the app's own executable, e.g. `taskwire`) carries no architecture token, so
 * the token-substring gate could never match it — such a name is arch-agnostic
 * and survives. A per-release gate ("lenient when no arch token appears
 * anywhere in the release") would self-defeat on releases like Taskwire v2.0.1,
 * where the coexisting `Taskwire-x86_64.AppImage` carries an `x86_64` token.
 * Typed assets keep the strict gate: anything the classifier recognises on its
 * own stays subject to token matching.
 *
 * The same leniency extends to the glob stage for the dialog default
 * `*<arch>*` combo (see {@link matchesGlobArchLeniency}): a literal glob can
 * never match a token-less bare binary, nor an aliased token (`*amd64*`
 * against `x86_64`), so those survivors are resolved through the alias-aware
 * arch map instead. A glob that names the app itself (`taskwire`) is rescued the
 * same way so it stops dropping the app's own assets, while any other glob
 * mismatch still drops the asset; the arch gate below stays authoritative for
 * every non-app-matched asset.
 */
export function filterAssets(
  release: Release,
  options: ReleaseFilterOptions,
  classify: AssetClassifier
): ReleaseAsset[] {
  const { assetFilterPattern, architectures, app } = options

  return release.assets.filter((asset) => {
    const name = asset.name

    if (assetFilterPattern != null && assetFilterPattern.length > 0) {
      if (!matchesGlobPattern(name, assetFilterPattern)) {
        if (!matchesGlobArchLeniency(name, assetFilterPattern, app ?? null, classify)) {
          return false
        }
      }
    }

    if (architectures != null && architectures.length > 0) {
      if (!architectures.some((arch) => matchesArchitecture(name, arch))) {
        if (!isAppMatchedBinary(name, app ?? null, classify)) return false
      }
    }

    return true
  })
}

/**
 * The newest release surviving the release filters that has at least one asset
 * surviving the asset filters, together with the release's *pre-filter* asset
 * count (which the narrowed copy loses). Returns `null` when nothing matches.
 */
export function findLatestMatchingRelease(
  releases: readonly Release[],
  options: LatestReleaseOptions,
  classify: AssetClassifier
): ReleaseMatch | null {
  const { assetFilterPattern, tagPrefix, architectures, includePrerelease = false, app } = options

  const filteredReleases = releases.filter((release) => {
    if (!includePrerelease && release.prerelease) return false
    if (tagPrefix != null && tagPrefix.trim().length > 0) {
      const searchPrefix = tagPrefix.trim().toLowerCase()
      if (!release.tagName.toLowerCase().startsWith(searchPrefix)) return false
    }
    return true
  })

  for (const release of filteredReleases) {
    const filteredAssets = filterAssets(
      release,
      { assetFilterPattern, architectures, app: app ?? null },
      classify
    )
    if (filteredAssets.length > 0) {
      return {
        release: release.copyWith({ assets: filteredAssets }),
        totalAssets: release.assets.length
      }
    }
  }

  return null
}

/**
 * The asset chosen to install from a release. Ported from
 * `getLatestReleaseWithPackageInfo` (~:95-141).
 *
 * The asset is the first one matching any requested architecture; when no
 * architecture filter is set, or none matches, it falls back to the first asset
 * in the (already asset-filtered) release.
 *
 * `installedPackageName` biases the pick towards the asset naming the package
 * already installed: a release that ships both a server and a client package
 * (ClickHouse) would otherwise "upgrade" a server with the alphabetically first
 * client deb. The preference only reorders within the architecture rule — an
 * asset naming the installed package on another architecture never beats an
 * arch-matching one — and an absent/blank name, or no name match at all, leaves
 * the pick exactly as it was.
 */
export function selectPackageInfo(
  release: Release,
  architectures?: readonly string[] | null,
  installedPackageName?: string | null
): ReleasePackageSelection {
  const wanted = installedPackageName?.trim().toLowerCase() ?? ''
  const preferred =
    wanted.length === 0
      ? []
      : release.assets.filter((asset) => asset.name.toLowerCase().includes(wanted))

  const bestAsset =
    pickAssetByArchitecture(preferred, architectures) ??
    pickAssetByArchitecture(release.assets, architectures) ??
    release.assets[0] ??
    null

  return {
    packageName: bestAsset?.name ?? null,
    downloadUrl: bestAsset?.browserDownloadUrl ?? null,
    releaseDate: release.publishedAt?.toISOString() ?? null
  }
}

/**
 * The first asset matching any requested architecture, or the first asset when
 * no architecture filter is set. `null` means "no architecture match" so the
 * caller decides the fallback — that keeps a preference subset from silently
 * widening into the full asset list.
 */
function pickAssetByArchitecture(
  assets: readonly ReleaseAsset[],
  architectures?: readonly string[] | null
): ReleaseAsset | null {
  if (architectures == null || architectures.length === 0) return assets[0] ?? null
  return (
    assets.find((asset) => architectures.some((arch) => matchesArchitecture(asset.name, arch))) ??
    null
  )
}

/** The release's assets whose format the classifier recognises, as wire options. */
export function installableAssets(
  release: Release,
  classify: (filename: string) => InstallType | null
): GithubAssetOption[] {
  const assets: GithubAssetOption[] = []
  for (const asset of release.assets) {
    const installType = classify(asset.name)
    if (installType === null) continue
    assets.push({
      name: asset.name,
      size: asset.size,
      downloadUrl: asset.browserDownloadUrl,
      installType
    })
  }
  return assets
}

/**
 * True when `filename` survives `pattern` even though the literal glob
 * mismatches. Two narrow rescues qualify, and every other mismatch is final:
 *
 * - The glob denotes an architecture (alias-aware, e.g. `*amd64*` denoting
 *   amd64~x86_64): it keeps assets matching that arch, plus app-matched
 *   binaries, which are arch-agnostic bare executables.
 * - The glob names the app itself ({@link matchesAppNameGlobLeniency}), e.g. a
 *   stored `taskwire` filter.
 *
 * A non-arch, non-app-name glob (`*.deb`, `*linux*`, …) denotes nothing, so
 * its mismatches stay final and unrelated files stay filtered.
 */
function matchesGlobArchLeniency(
  filename: string,
  pattern: string,
  app: TrackedApp | null,
  classify: AssetClassifier
): boolean {
  if (!globDenotesArchitecture(pattern)) {
    return matchesAppNameGlobLeniency(filename, pattern, app, classify)
  }
  if (matchesGlobPattern(normalizeArchTokens(filename, pattern), pattern)) return true
  return isAppMatchedBinary(filename, app, classify)
}

/**
 * True when `filename` survives `pattern` because the pattern names the app
 * itself. A stored app-name glob (`taskwire`) documents "this app's files",
 * not a file format or architecture, so its literal mismatch must not drop the
 * app's own assets: the bare executable (recognised only through the app
 * context) and an installable asset whose name still carries the pattern's
 * literal text (`Taskwire-x86_64.AppImage`) both survive.
 *
 * Gated on the pattern naming one of the app's identity values
 * (repoName/displayName/packageName/launchCommand basename), the same set
 * `InstallerService` uses for its executable-name signal, so a non-app-name
 * glob (`*.deb`) keeps its mismatch final. The rescued asset must also be
 * installable, so metadata companions (`taskwire.sha256`) stay filtered.
 *
 * The arch-alias normalization of {@link matchesGlobArchLeniency} does not
 * apply here: this branch runs only for globs denoting no architecture, and
 * the arch decoration of a name (`-x86_64`) never changes whether the name
 * carries the app's.
 */
function matchesAppNameGlobLeniency(
  filename: string,
  pattern: string,
  app: TrackedApp | null,
  classify: AssetClassifier
): boolean {
  if (app == null) return false
  if (!globNamesAny(pattern, appIdentityNames(app))) return false
  if (isAppMatchedBinary(filename, app, classify)) return true
  if (classify(filename, app) === null) return false
  return globNamesAny(pattern, [filename])
}

/**
 * The app identity strings an app-name glob is compared against: the repo and
 * display names plus the basenames of the package name and launch command.
 * Mirrors `InstallerService.expectedExecutableNames`.
 */
function appIdentityNames(app: TrackedApp): string[] {
  const names = [app.repoName, app.displayName]
  if (app.packageName != null && app.packageName.length > 0) {
    names.push(basenameOf(app.packageName))
  }
  const launch = app.launchCommand
  if (launch != null) {
    const command = launch.trim().split(/\s+/)[0]
    if (command.length > 0) names.push(basenameOf(command))
  }
  return names
}

/** The last path segment of [value], for both POSIX and Windows separators. */
function basenameOf(value: string): string {
  return value.split(/[\\/]/).pop() ?? value
}

/**
 * Re-spells [filename] so that same-architecture alias tokens resolve to the
 * glob's denoted arch before the literal glob is re-tested in
 * {@link matchesGlobArchLeniency}.
 *
 * Only tokens naming the SAME architecture as the pattern are rewritten: the
 * denoted family is folded first (e.g. `x86_64` -> `amd64` for an `*amd64*`
 * glob), then any other family the filename also matches is folded in, gated
 * on `matchesArchitecture(filename, denoted[0])` so `matchesArchitecture`'s
 * asymmetry can never turn a foreign-arch file into a survivor. This is what
 * keeps `*amd64*` matching `Taskwire-x86_64.AppImage`/`prock.x86_64` while
 * dropping `*.minisig`, `*.sha256` and `linux_musl_amd64` companions.
 */
function normalizeArchTokens(filename: string, pattern: string): string {
  const denoted = denotedArchitectureFamilies(pattern)
  let out = filename

  // Fold the denoted family's own aliases first so an `x86_64` token becomes
  // `amd64` before the sibling-family pass could misread its inner `x86`.
  for (const alias of GLOB_ARCH_ALIASES[denoted[0]] ?? []) {
    out = out.split(alias).join(denoted[0])
  }

  for (const probe of GLOB_ARCH_PROBES) {
    if (probe === denoted[0]) continue
    if (matchesArchitecture(filename, denoted[0]) && matchesArchitecture(filename, probe)) {
      for (const alias of GLOB_ARCH_ALIASES[probe] ?? []) {
        out = out.split(alias).join(denoted[0])
      }
    }
  }

  return out
}

/**
 * True when `filename` is installable only because `app` identifies it as
 * its own executable. The classifier resolves bare extension-less
 * app-executable names to binary with app context and to null without it,
 * while every other verdict (typed suffixes, platform-token names,
 * denylist, dotted-unknown) is app-independent — so the with/without
 * differential identifies exactly the arch-agnostic bare-binary case
 * without duplicating classifier rules here.
 */
function isAppMatchedBinary(
  filename: string,
  app: TrackedApp | null,
  classify: AssetClassifier
): boolean {
  if (app == null) return false
  if (classify(filename, app) === null) return false
  return classify(filename, null) === null
}
