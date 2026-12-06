// SPDX-License-Identifier: MIT
// Copyright (c) 2024 PlebOne

/**
 * Glob matching and Linux asset selection.
 *
 * Ported 1:1 from `lib/utils/glob_pattern.dart`. Every regex metacharacter is
 * escaped; only `*` and `?` keep their glob meaning.
 */

/**
 * Matches [input] against a comma-separated [pattern] list. An empty pattern
 * matches everything; a non-empty pattern with empty input matches only `*`.
 * A pattern that fails to compile falls back to a case-insensitive substring
 * match instead of throwing.
 */
export function matchesGlobPattern(input: string, pattern: string): boolean {
  if (pattern.length === 0) return true
  if (input.length === 0) return pattern === '*'

  const patterns = pattern
    .split(',')
    .map((p) => p.trim())
    .filter((p) => p.length > 0)

  for (const p of patterns) {
    const regexSource = globToRegex(p)
    let regex: RegExp | null
    try {
      regex = new RegExp(regexSource, 'i')
    } catch {
      // A pattern can never be trusted to compile: fall back to a literal
      // case-insensitive substring match instead of throwing.
      regex = null
    }
    if (regex !== null) {
      if (regex.test(input)) return true
    } else if (input.toLowerCase().includes(p.toLowerCase())) {
      return true
    }
  }
  return false
}

/**
 * The literal text a glob alternative names: every glob metacharacter (`*`,
 * `?`) removed and the result trimmed. `*task*` names `task`; `*` names
 * nothing.
 */
function globLiteralText(pattern: string): string {
  return pattern.replace(/[*?]/g, '').trim()
}

/**
 * Returns `true` when [pattern] names one of [names]: the pattern's literal
 * text (glob metacharacters stripped, case-insensitive) is a whole-token prefix
 * of a name — it equals the name, or the name starts with it and continues with
 * a non-alphanumeric separator. A literal that only sits mid-name (`wire` in
 * `taskwire`) or as a suffix (`taskwire` in `my-taskwire-cli`) does not count.
 * Every comma-separated alternative is checked, matching
 * {@link matchesGlobPattern}'s list semantics.
 *
 * Lets a caller recognise a stored glob that filters by an app's own identity
 * (`taskwire`) rather than by architecture or file format, where a literal
 * glob mismatch is not an intentional exclusion.
 */
export function globNamesAny(pattern: string, names: readonly string[]): boolean {
  const candidates = names
    .map((name) => name.trim().toLowerCase())
    .filter((name) => name.length > 0)
  if (candidates.length === 0) return false

  return pattern.split(',').some((alternative) => {
    const literal = globLiteralText(alternative).toLowerCase()
    if (literal.length === 0) return false
    return candidates.some((name) => hasWholeTokenPrefix(name, literal))
  })
}

/**
 * Returns `true` when [literal] is a whole-token prefix of [name]: the name
 * starts with it and either ends there or continues with a non-alphanumeric
 * separator. `taskwire` is a whole-token prefix of `taskwire-x86_64` but not of
 * `taskwirecli`; `wire` is not a prefix of `taskwire` at all.
 */
function hasWholeTokenPrefix(name: string, literal: string): boolean {
  if (!name.startsWith(literal)) return false
  if (name.length === literal.length) return true
  return !/[a-z0-9]/.test(name[literal.length])
}

/**
 * OS tokens that identify an asset built for a platform other than Linux.
 *
 * Deliberately excludes `android`, `ios` and `apple`: those words appear in
 * product names far more often than they mark a build target, and a whole-token
 * match on them rejects legitimate Linux artifacts. Mobile artifacts are caught
 * by extension instead.
 */
const FOREIGN_OS_TOKENS = new Set([
  'darwin',
  'macos',
  'osx',
  'win32',
  'win64',
  'windows',
  'mingw',
  'msvc',
  'cygwin',
  'freebsd'
])

/** Extensions that mark an artifact as unusable on Linux, whatever the name. */
const FOREIGN_OS_SUFFIXES = [
  '.exe',
  '.msi',
  '.dmg',
  '.pkg',
  '.app', // desktop, other OS
  '.apk',
  '.aab',
  '.ipa' // mobile
]

/**
 * Returns `true` when [fileName] names an artifact built for an OS other than
 * Linux.
 *
 * A filename is foreign when any whole alphanumeric token is a known
 * non-Linux OS marker, or when it carries a platform-specific extension.
 * Comparison is done on a lowercased, punctuation-split form so
 * `br-0.7.3-darwin_amd64.tar.gz` is recognised as a macOS build even though
 * its architecture token (`amd64`) matches the host.
 */
export function isForeignOsAsset(fileName: string): boolean {
  const lower = fileName.toLowerCase()
  if (FOREIGN_OS_SUFFIXES.some((suffix) => lower.endsWith(suffix))) {
    return true
  }
  const tokens = lower.split(/[^a-z0-9]+/)
  return tokens.some((token) => FOREIGN_OS_TOKENS.has(token))
}

/** Returns `true` when [fileName] matches the requested [architecture]. */
export function matchesArchitecture(fileName: string, architecture: string): boolean {
  // This app targets Linux, so an architecture match on a macOS/Windows (or
  // any other non-Linux) asset is never actionable. Reject foreign-OS
  // artifacts before the architecture switch so a macOS build such as
  // `br-0.7.3-darwin_amd64.tar.gz` is never selected for `amd64`.
  if (isForeignOsAsset(fileName)) return false

  const lowerName = fileName.toLowerCase()
  const lowerArch = architecture.toLowerCase()

  switch (lowerArch) {
    case 'amd64':
    case 'x86_64':
      return (
        lowerName.includes('amd64') ||
        lowerName.includes('x86_64') ||
        lowerName.includes('x64') ||
        lowerName.includes('64-bit')
      )
    case 'arm64':
    case 'aarch64':
      return (
        lowerName.includes('arm64') || lowerName.includes('aarch64') || lowerName.includes('armv8')
      )
    case 'arm':
    case 'armhf':
    case 'armv7':
      return (
        lowerName.includes('armhf') || lowerName.includes('armv7') || lowerName.includes('arm-')
      )
    case 'i386':
    case 'x86':
      return lowerName.includes('i386') || lowerName.includes('x86') || lowerName.includes('32-bit')
    default:
      return lowerName.includes(lowerArch)
  }
}

/**
 * One probe per architecture family {@link matchesArchitecture} distinguishes.
 * Probing the canonical name is enough: the alias map (amd64~x86_64~x64,
 * arm64~aarch64, …) resolves every spelling to its family, so this is the
 * single source of the family list.
 */
export const GLOB_ARCH_PROBES = ['amd64', 'arm64', 'arm', 'i386'] as const

/**
 * Every architecture family [pattern] denotes, in probe order; empty when the
 * pattern names no architecture. A pattern is probed like an asset name, so
 * `matchesArchitecture`'s alias folding lets `*x86_64*` denote amd64 and
 * `*armhf*` denote arm.
 */
export function denotedArchitectureFamilies(pattern: string): string[] {
  return GLOB_ARCH_PROBES.filter((arch) => matchesArchitecture(pattern, arch))
}

/**
 * Returns `true` when [pattern] denotes an architecture: one of its
 * comma-separated alternatives names a family {@link matchesArchitecture}
 * distinguishes, or a spelling alias of one (`*x86_64*` for amd64, `*armhf*`
 * for arm). A non-arch glob (`*.deb`, an app name) denotes nothing.
 */
export function globDenotesArchitecture(pattern: string): boolean {
  return denotedArchitectureFamilies(pattern).length > 0
}

/** Returns every architecture in [architectures] that [fileName] matches. */
export function findMatchingArchitectures(fileName: string, architectures: string[]): string[] {
  return architectures.filter((arch) => matchesArchitecture(fileName, arch))
}

/** Converts a glob pattern into an anchored, case-insensitive regex source. */
function globToRegex(pattern: string): string {
  let buffer = ''
  const trimmed = pattern.trim()

  for (let i = 0; i < trimmed.length; i++) {
    const char = trimmed[i]
    if (char === '*') {
      buffer += '.*'
    } else if (char === '?') {
      buffer += '.'
    } else {
      buffer += escapeRegexChar(char)
    }
  }

  return `^${buffer}$`
}

/** Regex metacharacters escaped by Dart's `RegExp.escape` for a single char. */
const REGEX_SPECIAL = new Set([
  '.',
  '*',
  '+',
  '?',
  '^',
  '$',
  '{',
  '}',
  '(',
  ')',
  '|',
  '[',
  ']',
  '\\'
])

/** Escapes [char] when it is a regex metacharacter. */
function escapeRegexChar(char: string): string {
  return REGEX_SPECIAL.has(char) ? `\\${char}` : char
}
