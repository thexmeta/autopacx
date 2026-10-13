// SPDX-License-Identifier: MIT
// Copyright (c) 2024 PlebOne

/**
 * Parsing helpers for GitHub `owner/repo` references.
 *
 * This module is part of the framework-free core: it imports nothing from
 * Electron, Node.js or the DOM. The only ambient global it relies on is the
 * WHATWG `URL`, which exists in every process (the same global is already used
 * by `TrackedDebPackage.filename`).
 */

/** A parsed GitHub repository reference. */
export interface RepoReference {
  readonly owner: string
  readonly name: string
}

/** The release providers the core can parse references for. */
export type ReleaseProvider = 'github' | 'sourceforge'

/** A provider-discriminated GitHub repository reference. */
export interface GithubRepositoryReference {
  readonly provider: 'github'
  readonly owner: string
  readonly name: string
}

/** A provider-discriminated SourceForge repository reference. */
export interface SourceforgeRepositoryReference {
  readonly provider: 'sourceforge'
  readonly name: string
}

/**
 * A repository reference tagged with the provider it belongs to. A SourceForge
 * project has a single slug (no owner), while a GitHub repository is `owner/name`.
 */
export type RepositoryReference = GithubRepositoryReference | SourceforgeRepositoryReference

/**
 * A single GitHub slug part. Mirrors `assertValidRepoPart` in
 * `github-service.ts`: a part may not be blank, may not contain a slash,
 * backslash or whitespace, and must be already trimmed. The allowed character
 * set is the GitHub slug alphabet (alphanumerics plus `.`, `_` and `-`).
 */
const REPO_PART_PATTERN = /^[A-Za-z0-9._-]+$/

/** Hosts accepted for a full URL reference. */
const REPO_HOSTS = new Set(['github.com', 'www.github.com'])

/** Hosts accepted for a full SourceForge URL reference. */
const SOURCEFORGE_HOSTS = new Set(['sourceforge.net', 'www.sourceforge.net'])

/**
 * Parses a repository reference into its `{ owner, name }` parts.
 *
 * Accepts a bare `owner/repo` slug as well as a full `https://github.com/...`
 * URL, and tolerates the shapes a user may paste: a trailing slash, a trailing
 * `.git`, a `?query`, a `#fragment`, and any deeper path such as `/releases` or
 * `/releases/tag/<x>`. Only the first two path segments are used.
 *
 * Returns `null` for anything that is not a well-formed GitHub repository
 * reference (a non-GitHub host, a single segment, a part that fails the slug
 * check, or a host-like first segment such as a schemeless `sourceforge.net/...`).
 */
export function parseRepoReference(input: string): RepoReference | null {
  const trimmed = input.trim()
  if (trimmed.length === 0) return null

  let pathname: string
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    let url: URL
    try {
      url = new URL(trimmed)
    } catch {
      return null
    }
    if (!REPO_HOSTS.has(url.hostname.toLowerCase())) return null
    pathname = url.pathname
  } else {
    // Not a URL: drop the query string and fragment manually.
    pathname = trimmed.split('#')[0].split('?')[0]
  }

  const segments = pathname
    .split('/')
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0)

  if (segments.length < 2) return null

  const owner = segments[0]
  const rawName = segments[1]
  const name = rawName.toLowerCase().endsWith('.git') ? rawName.slice(0, -'.git'.length) : rawName

  // A schemeless provider host (e.g. `sourceforge.net/projects/<slug>`) lands
  // here as owner `sourceforge.net`; that first segment is a URL host, not a
  // GitHub owner, so reject it rather than mis-tracking the project as GitHub.
  if (SOURCEFORGE_HOSTS.has(owner.toLowerCase())) return null

  if (!REPO_PART_PATTERN.test(owner) || !REPO_PART_PATTERN.test(name)) return null

  return { owner, name }
}

/** Formats an `owner`/`name` pair as a canonical `owner/name` reference. */
export function formatRepoReference(owner: string, name: string): string {
  return `${owner}/${name}`
}

/**
 * Formats a provider-tagged reference for display, e.g. as dialog helper text.
 *
 * A GitHub reference renders as `owner/name`; a SourceForge project renders as
 * `sourceforge.net/projects/<slug>` (its canonical, owner-less identity).
 */
export function formatRepositoryReference(reference: RepositoryReference): string {
  if (reference.provider === 'sourceforge') {
    return `sourceforge.net/projects/${reference.name}`
  }
  return formatRepoReference(reference.owner, reference.name)
}

/**
 * Parses a SourceForge project reference into its single project slug.
 *
 * Accepts a full `https://sourceforge.net/projects/<slug>...` URL and the
 * scheme-less form a user may paste (`sourceforge.net/projects/<slug>`): a
 * SourceForge project has no `owner`, so a bare slug cannot be disambiguated
 * from a GitHub `owner/repo` slug and is rejected. A `www.` host, a trailing
 * slash, a `?query`, a `#fragment` and any deeper path (for example
 * `/files/release/<version>/`) are tolerated; only the segment after
 * `/projects/` is used.
 *
 * Returns `null` for anything that is not a well-formed SourceForge project URL
 * (a non-SourceForge host, a missing `/projects/` segment, a blank slug, or a
 * bare slug that is not a URL).
 */
export function parseSourceforgeReference(input: string): SourceforgeRepositoryReference | null {
  const trimmed = input.trim()
  if (trimmed.length === 0) return null

  // A SourceForge project may be pasted without a scheme
  // (`sourceforge.net/projects/<slug>`); prepend one so the host parses.
  const candidate = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed) ? trimmed : `https://${trimmed}`

  let url: URL
  try {
    url = new URL(candidate)
  } catch {
    return null
  }
  if (!SOURCEFORGE_HOSTS.has(url.hostname.toLowerCase())) return null

  const segments = url.pathname
    .split('/')
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0)

  if (segments.length < 2 || segments[0] !== 'projects') return null

  const name = segments[1]
  if (!REPO_PART_PATTERN.test(name)) return null

  return { provider: 'sourceforge', name }
}

/**
 * Parses any supported repository reference, dispatching on the input's host.
 *
 * A SourceForge project URL yields `{ provider: 'sourceforge', name }`; anything
 * else is delegated to {@link parseRepoReference}, which accepts a bare
 * `owner/repo` slug or a GitHub URL and yields
 * `{ provider: 'github', owner, name }`. Returns `null` when neither parser
 * matches, so a bare SourceForge slug is never accepted.
 */
export function parseRepositoryReference(input: string): RepositoryReference | null {
  const sourceforge = parseSourceforgeReference(input)
  if (sourceforge !== null) return sourceforge

  const repo = parseRepoReference(input)
  if (repo !== null) return { provider: 'github', owner: repo.owner, name: repo.name }

  return null
}
