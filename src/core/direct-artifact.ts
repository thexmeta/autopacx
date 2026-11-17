// SPDX-License-Identifier: MIT
// Copyright (c) 2024 PlebOne

/**
 * Detection of plain download URLs for directly installable artifacts.
 *
 * A user may paste a link that already points at the file to install (for
 * example a vendor's `Qoder-linux-amd64.deb`) rather than at a repository. Such
 * a link cannot be tracked by the repository path, so the renderer needs a way
 * to tell the two apart before it validates the input as `owner/repo`.
 *
 * This module is part of the framework-free core: it imports nothing from
 * Electron, Node.js or the DOM. Its only ambient global is the WHATWG `URL`.
 *
 * Only `.deb` is recognised. `InstallerService.identifyAssetType` owns the full
 * extension table, and the only service that can track a direct URL
 * (`DebService`) is deb-only, so duplicating the other extensions here would
 * create a second table that could drift.
 */

import { InstallType } from './models/install-type'

/** A URL that points straight at an installable artifact. */
export interface DirectArtifactUrl {
  /** The URL as pasted (trimmed), query and fragment included. */
  readonly url: string
  /** The final path segment, e.g. `Qoder-linux-amd64.deb`. */
  readonly filename: string
  /** The tracker that installs this artifact. Only deb is supported. */
  readonly installType: 'deb'
}

/** The one extension a direct URL may end in. */
const DIRECT_ARTIFACT_EXTENSION = '.deb'

/**
 * Classifies `input` as a direct `.deb` download URL.
 *
 * Returns `{ url, filename, installType: 'deb' }` for an `https` URL whose final
 * path segment ends in `.deb` (case-insensitively, matching
 * `InstallerService.identifyAssetType`). A query string or fragment is kept on
 * `url` but ignored for the filename check, so signed download links work.
 *
 * Returns `null` for anything else: an empty or whitespace-only string, a value
 * that is not an absolute URL, a non-`https` scheme, a URL with no final path
 * segment, and any extension other than `.deb` — including repository URLs such
 * as `https://github.com/owner/repo`, which have no artifact filename.
 */
export function isDirectArtifactUrl(input: string): DirectArtifactUrl | null {
  const trimmed = input.trim()
  if (trimmed.length === 0) return null

  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    return null
  }
  if (url.protocol !== 'https:') return null

  const segments = url.pathname.split('/').filter((segment) => segment.length > 0)
  const filename = segments[segments.length - 1] ?? ''
  if (!filename.toLowerCase().endsWith(DIRECT_ARTIFACT_EXTENSION)) return null

  return { url: trimmed, filename, installType: InstallType.deb }
}
