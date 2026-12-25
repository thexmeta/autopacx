// SPDX-License-Identifier: MIT
// Copyright (c) 2024 PlebOne

import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { constants, lstatSync, promises as fs } from 'node:fs'
import type { Stats } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import * as path from 'node:path'
import { Readable } from 'node:stream'
import { APP_NAME } from '@core/index'
import { InstallType } from '@core/models/install-type'
import type { InstalledManifestEntry, TrackedApp } from '@core/models/tracked-app'
import type { TrackedDebPackage } from '@core/models/tracked-deb-package'
import { extractFetchCause } from './fetch-errors'
import type { FetchCause } from './fetch-errors'
import { collisionPreflight, InstallLocationResolver } from './install-location'
import type { Collision, CollisionCode, ManifestProvider } from './install-location'
import {
  APP_FOLDER_MARKER,
  AUTOPACX_HELPER_PATH,
  PACKAGE_NAME_PATTERN,
  ROOT_PLACEMENT_INSTALL_ROOTS,
  SYSTEM_INSTALL_ROOTS,
  probeRootFollowCapability
} from './privileged-helper'
import type { HelperVerb } from './privileged-helper'
import { acquireProcessSlot, runProcess } from './process-runner'
import type { ProcessResult } from './process-runner'
import { aptQueue as defaultAptQueue, runWithAptLockRetry } from './apt-queue'
import type { AptLockRetryDelay, AptQueue } from './apt-queue'
import { createProxyDispatcher, withDispatcher } from './proxy-dispatcher'
import type { Dispatcher } from 'undici'

/** How the previous record's install layout was classified for an update. */
type PreviousLayout = 'none' | 'root' | 'legacy'

/**
 * Ported from `lib/services/installer_service.dart`.
 *
 * A Node/Electron port of the Flutter installer. Every privileged action goes
 * through `pkexec` with an argv array (never a shell string): the app invokes
 * `pkexec /usr/lib/autopacx/autopacx-helper <verb> <args...>` and the
 * root-owned helper validates the verb and every path before running anything.
 * The polkit policy binds that one helper, so `pkexec` cannot be turned into a
 * generic root shell. Both output streams are always drained.
 */

/** Typed reason a root-placement install was refused (Q-ROOT-5). */
export type InstallFailureCode = CollisionCode | 'MANIFEST_MISSING'

export interface InstallFailureOptions {
  readonly code?: InstallFailureCode
  readonly collisions?: readonly Collision[]
}

/** An install failure whose message is already written for the user to read. */
export class InstallFailure extends Error {
  readonly code?: InstallFailureCode
  readonly collisions: Collision[]

  constructor(message: string, options: InstallFailureOptions = {}) {
    super(message)
    this.name = 'InstallFailure'
    this.code = options.code
    this.collisions = options.collisions != null ? [...options.collisions] : []
  }

  override toString(): string {
    return this.message
  }
}

/** Re-exported so the metadata fetches share the same cause walker (T4). */
export { extractFetchCause }
export type { FetchCause }

/**
 * Codes that signal a transient transport failure worth retrying: DNS, refused
 * or reset connections, timeouts, and undici's own `UND_ERR_*` codes.
 */
const RETRYABLE_FETCH_CODES = new Set([
  'ENOTFOUND',
  'EAI_AGAIN',
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'EPIPE'
])

/** TLS/certificate failures: retrying cannot fix a certificate the server presents. */
const NON_RETRYABLE_FETCH_CODES = new Set([
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'CERT_HAS_EXPIRED',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'ERR_SSL_UNSUPPORTED_PROTOCOL',
  'ERR_SSL_PROTOCOL_ERROR'
])

const RETRYABLE_FETCH_NAMES = new Set(['AbortError', 'TimeoutError'])

/** The `.code` of an Error-like value, or null when it is not a string. */
function fetchErrorCode(error: unknown): string | null {
  const code = (error as { code?: unknown } | null)?.code
  return typeof code === 'string' ? code : null
}

/**
 * Whether failing `error` is a candidate for a retry.
 *
 * Transient network, timeout and `UND_ERR_*` failures are retryable; TLS and
 * certificate errors are not, because the next attempt meets the same cert.
 * When the error has no code of its own, the cause chain is consulted, so the
 * undici `TypeError('fetch failed')` wrapping an `ECONNRESET` still counts.
 */
export function isRetryableFetchError(error: unknown): boolean {
  const code = fetchErrorCode(error) ?? extractFetchCause(error).code
  if (code != null) {
    if (NON_RETRYABLE_FETCH_CODES.has(code)) return false
    if (RETRYABLE_FETCH_CODES.has(code) || code.startsWith('UND_ERR_')) return true
  }
  const name = (error as { name?: unknown } | null)?.name
  return typeof name === 'string' && RETRYABLE_FETCH_NAMES.has(name)
}

/**
 * A failed asset download carrying the underlying cause extracted from the
 * `fetch` failure.
 *
 * The cause text is folded into the message because Electron's structured clone
 * drops custom Error properties across IPC (see {@link GitHubRateLimitError});
 * the fields stay for in-process callers such as the retry logic.
 */
export class DownloadError extends Error {
  readonly url: string
  /** Underlying code (`ENOTFOUND`, a TLS code, `UND_ERR_*`), or null. */
  readonly causeCode: string | null
  /** Underlying message, or null when the chain carried none. */
  readonly causeMessage: string | null
  /** Whether the failure is worth retrying. */
  readonly retryable: boolean

  constructor(url: string, cause: unknown, options: { retryable?: boolean } = {}) {
    const extracted = extractFetchCause(cause)
    super(`Download failed: ${formatCause(extracted)} (${url})`, { cause })
    this.name = 'DownloadError'
    this.url = url
    this.causeCode = extracted.code
    this.causeMessage = extracted.message
    this.retryable = options.retryable ?? isRetryableFetchError(cause)
  }
}

/** Renders a cause as `<code>: <message>` (or the bare message) for the error text. */
function formatCause(cause: FetchCause): string {
  if (cause.code == null) {
    return cause.message.length > 0 && cause.message !== 'fetch failed'
      ? cause.message
      : 'fetch failed (no underlying cause)'
  }
  return cause.message === cause.code ? cause.code : `${cause.code}: ${cause.message}`
}

export interface PrivilegedRunOptions {
  readonly workingDirectory?: string
}

/** Executes the privileged helper; injectable so tests can record the argv. */
export type PrivilegedProcessRunner = (
  executable: string,
  args: readonly string[],
  options?: PrivilegedRunOptions
) => Promise<ProcessResult>

/** Reads the app-data directory; injectable so tests can point it at a temp dir. */
export type AppSupportDirectory = () => Promise<string>

/** Debug sink; a no-op by default so tests stay quiet. */
export type DebugLog = (
  category: string,
  message: string,
  data?: Record<string, unknown>
) => void | Promise<void>

/** Minimal structural view of a spawned detached child. */
export interface DetachedProcess {
  readonly stdout: NodeJS.ReadableStream | null
  readonly stderr: NodeJS.ReadableStream | null
  unref(): void
  /** Emitted once the process has spawned successfully. */
  once(event: 'spawn', listener: () => void): this
  /** Emitted when the process could not be spawned (e.g. ENOENT). */
  once(event: 'error', listener: (error: Error) => void): this
  /** Emitted once the process terminates; `code` is null when signal-killed. */
  once(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): this
}

/** Spawns the detached launch process; injectable so tests can assert the options. */
export type DetachedSpawner = (
  executable: string,
  args: readonly string[],
  options: { readonly detached: true; readonly stdio: ['ignore', 'pipe', 'pipe'] }
) => DetachedProcess

export interface DownloadStreamedResponse {
  readonly statusCode: number
  readonly headers: Readonly<Record<string, string>>
  readonly contentLength: number | null
  readonly isRedirect: boolean
  readonly stream: AsyncIterable<Uint8Array>
}

/** Streaming HTTP transport used by {@link InstallerService.downloadFile}. */
export interface DownloadHttpClient {
  send(url: string, signal: AbortSignal): Promise<DownloadStreamedResponse>
  /** Releases transport resources; optional because the fetch wrapper has none. */
  close?(): void
}

export type DownloadHttpClientFactory = () => DownloadHttpClient

/**
 * The system facts the launch ladder consults. Injectable so tests can drive
 * the ladder from captured real package data (a `dpkg -L` listing and a
 * `.desktop` Exec string) instead of hand-written file lists, and so a test can
 * mark a path executable or non-executable without touching the machine.
 */
export interface LaunchEnvironment {
  /** The file list `dpkg -L <packageName>` prints, or an empty list. */
  packageFileList(packageName: string): Promise<string[]>
  /** The raw value of the first `Exec=` line in `desktopFile`, or null. */
  desktopExec(desktopFile: string): Promise<string | null>
  /** Whether `candidate` is an existing regular file with the execute bit. */
  isExecutable(candidate: string): Promise<boolean>
  /** The absolute path `name` resolves to on PATH, or null. */
  which(name: string): Promise<string | null>
}

export interface InstallResult {
  readonly launchCommand: string | null
  readonly packageName: string | null
  /**
   * `InstallResult.selectedBinaries`: the executables this install linked, in
   * the installer's sorted order. Empty for non-`appFolder` results.
   */
  readonly selectedBinaries?: readonly string[]
  /**
   * `InstallResult.linkPaths`: absolute paths of every link the install
   * created, primary first. Persisted so an uninstall removes exactly them;
   * empty for non-`appFolder` results and for root-placed `appFolder` installs
   * (Q-ROOT-10: no `/usr/bin/<folderName>` symlink at the root).
   */
  readonly linkPaths?: readonly string[]
  /**
   * `InstallResult.installedManifest`: validated filesystem entries the
   * install owns. Optional so legacy installs and install types without a
   * manifest stay valid.
   */
  readonly installedManifest?: readonly InstalledManifestEntry[]
  /**
   * `InstallResult.createdDirs`: parent directories the install created;
   * pruned on uninstall only when empty. Optional for the same reason.
   */
  readonly createdDirs?: readonly string[]
}

/** What {@link InstallerService.inspectArchive} reports about an archive. */
export interface ArchiveInspectionResult {
  /** `binary` only for a zip of nothing but executables; else `appFolder`. */
  readonly installType: InstallType
  /** Sorted archive-relative paths of the executable binaries it ships. */
  readonly binaries: string[]
}

/** One filesystem entry extracted from an archive, with the facts the classifier reads. */
interface ExtractedEntry {
  readonly relativePath: string
  readonly absolutePath: string
  readonly regularFile: boolean
  readonly executable: boolean
}

export interface InstallPackageOptions {
  readonly targetPath?: string | null
  readonly binaryName?: string | null
  /** `/opt/<folderName>` directory an appFolder archive extracts into (REQ-022). */
  readonly folderName?: string | null
  /** Archive-relative paths of the executables to install; required when the archive ships several. */
  readonly selectedBinaries?: readonly string[] | null
  /**
   * Whether `selectedBinaries` came from the record (a stored update) rather
   * than the user. A record-sourced entry the new archive no longer ships is
   * dropped instead of failing the update.
   */
  readonly selectionFromRecord?: boolean
  /**
   * Q-ROOT-5: supplies this app's own installed-file manifest plus every
   * tracked app's manifest. AppService owns the repository read; calls without
   * a provider treat every existing target as untracked.
   */
  readonly manifestProvider?: ManifestProvider
  /** Allow overwriting an existing untracked regular file (explicit opt-in). */
  readonly overwriteUntracked?: boolean
  /**
   * Previous record's installed-file manifest. Non-empty means the previous
   * layout was root-placed; empty needs the anchor/launch hints below to tell a
   * legacy `/opt/<folder>` record from a root record whose manifest is missing.
   */
  readonly previousManifest?: readonly InstalledManifestEntry[]
  /** Previous record's `manifestIncomplete` flag (a corrupt row was dropped). */
  readonly previousManifestIncomplete?: boolean
  /** Previous record's `targetPath`, the `/opt/<folder>` virtual anchor. */
  readonly previousTargetPath?: string | null
  /** Previous record's `launchCommand`; `/opt/<folder>/...` signals legacy. */
  readonly previousLaunchCommand?: string | null
  /** Previous record's `createdDirs`, used to prune dirs on a root→legacy switch. */
  readonly previousCreatedDirs?: readonly string[]
  /** Previous record's `linkPaths`, used to remove old links on a legacy→root switch. */
  readonly previousLinkPaths?: readonly string[]
}

export interface InstallerServiceOptions {
  readonly appSupportDirectory?: AppSupportDirectory
  readonly privilegedProcessRunner?: PrivilegedProcessRunner
  readonly packageLaunchCommandResolver?: (packageName: string | null) => Promise<string | null>
  /** System facts the launch ladder reads; overridable so tests stay hermetic. */
  readonly launchEnvironment?: LaunchEnvironment
  readonly httpClientFactory?: DownloadHttpClientFactory
  readonly debugLog?: DebugLog
  readonly spawnDetached?: DetachedSpawner
  /**
   * How long a launched child may run before its launch counts as successful.
   * A non-zero exit within this window is surfaced as a launch failure;
   * injectable so tests need not wait the production grace period.
   */
  readonly launchExitGraceMs?: number
  readonly maxDownloadBytes?: number
  /**
   * @deprecated No longer aborts anything. Downloads are never interrupted by a
   * wall-clock timer, so this value is ignored by {@link InstallerService.downloadFile};
   * it is kept only so existing configs and tests still type-check.
   */
  readonly downloadTimeoutMs?: number
  /** Absolute path of the root-owned helper; defaults to the installed path. */
  readonly privilegedHelperPath?: string
  /** Whether the helper is installed; injectable so tests need no root. */
  readonly helperInstalled?: () => Promise<boolean>
  /**
   * Parent directory for appFolder installs; `/opt` in production. Injectable so
   * a test can stage a pre-existing destination tree without root.
   */
  readonly appFolderRoot?: string
  /**
   * Filesystem root used to lstat root-placement targets in collision
   * preflight; '' (the real root) in production. Injectable so tests can stage
   * pre-existing target files without root, mirroring `appFolderRoot`.
   */
  readonly rootFilesystemRoot?: string
  /**
   * Serialises the deb/apt critical sections; defaults to the process-wide
   * shared queue so a deb install and a pacstall install never race on the dpkg
   * lock. Injectable so tests control timing without the shared instance.
   */
  readonly aptQueue?: AptQueue
  /**
   * Waits between apt/dpkg-lock retries; injectable so tests run instantly.
   * Defaults to a real timer.
   */
  readonly aptLockRetryDelay?: AptLockRetryDelay
}

/** Records the bytes of a file as they were downloaded, for a TOCTOU re-check. */
interface DownloadedFileRecord {
  readonly size: number
  readonly sha256: string
}

/** Upper bound on a single downloaded asset: 1 GiB. */
const DEFAULT_MAX_DOWNLOAD_BYTES = 1 << 30

/** Resolves after `ms`, honouring vitest's fake timers (same shape as GitHubService). */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** Per-attempt budget retired: downloads are no longer aborted by a wall-clock timer. */
export const DOWNLOAD_TIMEOUT_MS = 30_000

/** Total attempts (the first try plus two retries) for a transient failure. */
const MAX_DOWNLOAD_ATTEMPTS = 3

/** First retry delay; doubles per attempt (`2 ** attempt`) before jitter. */
const BACKOFF_BASE_MS = 1_000

/** Cap on any single wait (exponential or `Retry-After`), so a hostile header cannot stall us. */
const BACKOFF_MAX_MS = 30_000

/** Statuses worth retrying: rate limiting, temporary unavailability, and server errors. */
function isRetryableStatus(statusCode: number): boolean {
  return statusCode === 429 || statusCode === 503 || statusCode >= 500
}

/** `Retry-After` in milliseconds, or null when absent or not a whole number of seconds. */
function retryAfterMs(headers: Readonly<Record<string, string>>): number | null {
  const raw = headers['retry-after']
  if (raw == null) return null
  const seconds = Number.parseInt(raw.trim(), 10)
  if (!Number.isFinite(seconds) || seconds < 0 || String(seconds) !== raw.trim()) return null
  return Math.min(seconds * 1000, BACKOFF_MAX_MS)
}

/** Wait before the next attempt: `Retry-After` when present, else exponential plus jitter, capped. */
function downloadBackoffMs(attempt: number, retryAfter: number | null): number {
  if (retryAfter != null) return retryAfter
  const exponential = BACKOFF_BASE_MS * 2 ** attempt
  const jitter = Math.floor(Math.random() * BACKOFF_BASE_MS)
  return Math.min(exponential + jitter, BACKOFF_MAX_MS)
}

/**
 * How long a launched process may run before we treat the launch as successful.
 * A GUI app that spawns then dies immediately (e.g. a missing shared library)
 * exits well inside this window, so its failure is surfaced instead of being
 * swallowed as a detached success.
 */
const DEFAULT_LAUNCH_EXIT_GRACE_MS = 1_500

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])

/**
 * The archive suffixes the app understands. `identifyAssetType` reports every
 * one of them as `appFolder`, because a filename cannot tell a single-binary
 * archive from an application tree; {@link InstallerService.inspectArchive} is
 * the authoritative classification at install time (REQ-015).
 */
const ARCHIVE_SUFFIXES = [
  '.tar.gz',
  '.tgz',
  '.tar.xz',
  '.txz',
  '.tar.bz2',
  '.tbz2',
  '.tar.zst',
  '.zip'
] as const

const NON_BINARY_BASENAMES = new Set([
  'license',
  'licence',
  'copying',
  'notice',
  'readme',
  'changelog',
  'changes',
  'contributing',
  'authors',
  'install',
  'makefile',
  'sha256sums',
  'sha512sums',
  'checksums',
  'checksum',
  'latest',
  'version',
  'manifest'
])

const BINARY_PLATFORM_TOKENS = new Set([
  'amd64',
  'x86',
  'x64',
  'i386',
  'i686',
  'aarch64',
  'arm64',
  'armv7',
  'armhf',
  'riscv64',
  'ppc64le',
  's390x',
  'linux',
  'musl'
])

const noopDebugLog: DebugLog = () => {}

/**
 * Default app-data directory, mirroring path_provider's Linux behaviour
 * (`$XDG_DATA_HOME/<app>` or `~/.local/share/<app>`). Production wiring injects
 * Electron's `app.getPath('userData')`; tests always inject a temp directory.
 */
function defaultAppSupportDirectory(): Promise<string> {
  const xdg = process.env['XDG_DATA_HOME']
  const base = xdg != null && xdg.length > 0 ? xdg : path.join(homedir(), '.local', 'share')
  return Promise.resolve(path.join(base, APP_NAME))
}

/**
 * Runs `executable` with an argv array — never a shell string — and collects
 * both output streams. Rejects on spawn failure, matching Dart's `Process.run`
 * throwing a `ProcessException` for a missing executable.
 *
 * The child holds a {@link MAX_CONCURRENT_PROCESSES} slot for its whole
 * lifetime, so a `pkexec` install queues behind the probes instead of stacking
 * on top of them at the memory peak.
 */
export async function defaultPrivilegedProcessRunner(
  executable: string,
  args: readonly string[],
  options: PrivilegedRunOptions = {}
): Promise<ProcessResult> {
  const lease = await acquireProcessSlot()
  try {
    return await new Promise<ProcessResult>((resolve, reject) => {
      const child = spawn(executable, [...args], {
        cwd: options.workingDirectory,
        stdio: ['ignore', 'pipe', 'pipe']
      })

      const stdout: Buffer[] = []
      const stderr: Buffer[] = []
      let settled = false

      child.stdout?.on('data', (chunk: Buffer) => stdout.push(chunk))
      child.stderr?.on('data', (chunk: Buffer) => stderr.push(chunk))

      child.once('error', (error) => {
        if (settled) return
        settled = true
        lease.release()
        reject(error)
      })
      child.once('close', (code) => {
        if (settled) return
        settled = true
        lease.release()
        resolve({
          exitCode: code ?? -1,
          stdout: Buffer.concat(stdout).toString('utf8'),
          stderr: Buffer.concat(stderr).toString('utf8')
        })
      })
    })
  } catch (error) {
    // A synchronous spawn throw never reaches an event, so nothing else would
    // free the slot; releasing before rethrowing keeps later calls unblocked.
    lease.release()
    throw error
  }
}

/** Wraps Node's global `fetch` into the streaming download contract. */
export function createNodeDownloadClient(): DownloadHttpClient {
  // One agent per client instance (reused across the retry attempts of a single
  // download), and only when a proxy env var asks for it; otherwise `null` and
  // `fetch` keeps its default dispatcher.
  const dispatcher: Dispatcher | null = createProxyDispatcher()
  return {
    async send(url, signal) {
      const response = await fetch(
        url,
        withDispatcher({ method: 'GET', redirect: 'manual', signal }, dispatcher)
      )

      const headers: Record<string, string> = {}
      response.headers.forEach((value, key) => {
        headers[key.toLowerCase()] = value
      })

      const rawLength = headers['content-length']
      const parsedLength = rawLength != null ? Number.parseInt(rawLength, 10) : Number.NaN

      const body = response.body
      const stream =
        body != null
          ? (Readable.fromWeb(
              body as unknown as Parameters<typeof Readable.fromWeb>[0]
            ) as AsyncIterable<Uint8Array>)
          : emptyStream()

      return {
        statusCode: response.status,
        headers,
        contentLength: Number.isNaN(parsedLength) ? null : parsedLength,
        isRedirect: REDIRECT_STATUSES.has(response.status),
        stream
      }
    },
    close() {
      // Fire-and-forget: the retry loop calls this synchronously in a `finally`,
      // and tearing down idle sockets must not delay the caller. A closed agent
      // is discarded with the client, so nothing else can reach it.
      void dispatcher?.close()
    }
  }
}

function emptyStream(): AsyncIterable<Uint8Array> {
  return Readable.from([]) as AsyncIterable<Uint8Array>
}

/** Default detached spawner over `node:child_process.spawn`. */
const defaultDetachedSpawner: DetachedSpawner = (executable, args, options) =>
  spawn(executable, [...args], options)
async function fileExists(candidate: string): Promise<boolean> {
  try {
    await fs.access(candidate)
    return true
  } catch {
    return false
  }
}

/**
 * `fs.lstat` that treats any failure as "absent", the same way {@link fileExists}
 * does. It never follows a final symlink, so the caller inspects the entry
 * itself rather than whatever it points at.
 */
async function lstatOrNull(candidate: string): Promise<Stats | null> {
  try {
    return await fs.lstat(candidate)
  } catch {
    return null
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Resolves when `stream` reaches EOF (or after a short bound), so a caller can
 * read everything a dead child buffered on its stdio before reporting it. A
 * missing or already-ended stream resolves immediately; the bound keeps a hung
 * stream from stalling the launch verdict.
 */
function whenStdioEnded(stream: NodeJS.ReadableStream | null | undefined): Promise<void> {
  return new Promise((resolve) => {
    if (stream == null) {
      resolve()
      return
    }
    if ((stream as unknown as { readableEnded?: boolean }).readableEnded === true) {
      resolve()
      return
    }
    let done = false
    const finish = (): void => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve()
    }
    const timer: ReturnType<typeof setTimeout> = setTimeout(finish, 200)
    stream.on('end', finish)
    stream.on('close', finish)
    stream.on('error', finish)
  })
}

/** The value of the first `Exec=` line in `desktopFile`, or null. */
async function firstDesktopExecLine(desktopFile: string): Promise<string | null> {
  try {
    const contents = await fs.readFile(desktopFile, 'utf8')
    for (const line of contents.split('\n')) {
      if (line.startsWith('Exec=')) return line.slice('Exec='.length)
    }
  } catch {
    // An unreadable desktop entry simply yields no suggestion.
  }
  return null
}

/** A `.desktop` field code (`%U`, `%F`, ...) or an escaped literal `%%`. */
const DESKTOP_FIELD_CODE = /%[A-Za-z%]/g

/**
 * Extracts the executable token from a `.desktop` `Exec=` value.
 *
 * The value may quote the executable when its path contains spaces
 * (`"/opt/Cherry Studio/CherryStudio" %U`) and always ends with arguments and
 * field codes (`%U`, `%F`, ...). Field codes are dropped, a leading quoted
 * token is unquoted, and the first remaining token is the executable. Splitting
 * naively on whitespace would turn `"/opt/Cherry` into the token, which matches
 * no shipped binary.
 *
 * `%%` is the field-code escape for a literal `%` (freedesktop spec), so it is
 * preserved rather than dropped: replacing every `%x` with a space in a single
 * pass would turn `foo%%bar` into `foo` and lose the real token.
 */
function desktopExecToken(exec: string): string | null {
  const withoutFieldCodes = exec
    .replace(DESKTOP_FIELD_CODE, (code) => (code === '%%' ? '%' : ' '))
    .trim()
  if (withoutFieldCodes.length === 0) return null
  if (withoutFieldCodes.startsWith('"')) {
    const end = withoutFieldCodes.indexOf('"', 1)
    if (end > 0) return withoutFieldCodes.slice(1, end)
  }
  const token = withoutFieldCodes.split(/\s+/)[0]
  return token.length > 0 ? token : null
}

/**
 * Whether `candidate` is an existing regular file carrying the execute bit.
 *
 * `access(X_OK)` alone is not enough: a directory is "executable" (searchable)
 * for its owner, so `/opt/App/resources` would pass. The regular-file check
 * comes first, then the execute bit — the two facts a spawn needs.
 */
async function isExecutableFile(candidate: string): Promise<boolean> {
  try {
    if (!(await fs.stat(candidate)).isFile()) return false
    await fs.access(candidate, constants.X_OK)
    return true
  } catch {
    return false
  }
}

/** Resolves `name` against `PATH`, returning the first executable match. */
async function whichOnPath(name: string): Promise<string | null> {
  if (name.length === 0 || name.includes('/')) return null
  const pathValue = process.env['PATH']
  if (pathValue == null || pathValue.length === 0) return null
  for (const dir of pathValue.split(':')) {
    if (dir.length === 0) continue
    const candidate = path.join(dir, name)
    if (await isExecutableFile(candidate)) return candidate
  }
  return null
}

/** The real system facts: `dpkg -L`, `.desktop` files, the execute bit, PATH. */
function defaultLaunchEnvironment(): LaunchEnvironment {
  return {
    async packageFileList(packageName) {
      try {
        const res = await runProcess('dpkg', ['-L', packageName])
        if (res.exitCode !== 0) return []
        return res.stdout
          .split('\n')
          .map((line) => line.trim())
          .filter((line) => line.length > 0)
      } catch {
        // A package the system does not know simply ships nothing.
        return []
      }
    },
    desktopExec: firstDesktopExecLine,
    isExecutable: isExecutableFile,
    which: whichOnPath
  }
}

/**
 * Executables a self-contained bundle ships beside its entry point but never
 * launches directly (Chromium/Electron helpers).
 */
const OPT_BUNDLE_HELPERS = new Set(['chrome-sandbox', 'chrome_crashpad_handler'])

/** Case- and separator-insensitive key for matching an executable to a package. */
function normalizeExecutableName(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, '')
}

/** The names this app's own executable could plausibly be shipped under. */
function expectedExecutableNames(app: TrackedApp): Set<string> {
  const names = new Set<string>([app.repoName.toLowerCase(), app.displayName.toLowerCase()])
  if (app.packageName != null && app.packageName.length > 0) {
    names.add(path.basename(app.packageName.toLowerCase()))
  }
  const launch = app.launchCommand
  if (launch != null && launch.trim().length > 0) {
    const first = launch.trim().split(/\s+/)[0]
    names.add(path.basename(first).toLowerCase())
  }
  for (const name of [...names]) {
    if (name.length === 0) names.delete(name)
  }
  return names
}

/** True when `basename` affirmatively looks like a raw binary. */
function hasBinaryNameSignal(basename: string, app: TrackedApp | null): boolean {
  const tokens = basename.split(/[^a-z0-9]+/)
  if (tokens.some((token) => BINARY_PLATFORM_TOKENS.has(token))) return true
  if (app == null) return false
  return expectedExecutableNames(app).has(basename)
}

/**
 * REQ-072 / ADR-072-1: position-only all-matches trigger. A binary at
 * `usr/bin/<basename>` (3 segments) requires strip `''`; one at
 * `opt/<one-segment>/usr/bin/<basename>` (5 segments) requires
 * `opt/<one-segment>`. Segments compare case-sensitively and a `.`/`..`
 * wrapper never matches. If every match requires one strip it is returned;
 * differing strips throw InstallFailure naming every matching relpath; no
 * match returns null (legacy `/opt/<folder>` layout). `binaries` is
 * `collectBinaries` output, so denylisted basenames and the exec-bit-or-ELF
 * signal are already applied.
 */
export function detectAppFolderStripPrefix(binaries: readonly string[]): string | null {
  const matches: { relPath: string; strip: string }[] = []
  for (const relPath of binaries) {
    const segments = relPath.split('/')
    let strip: string | null = null
    if (
      segments.length === 3 &&
      segments[0] === 'usr' &&
      segments[1] === 'bin' &&
      segments[2].length > 0
    ) {
      strip = ''
    } else if (
      segments.length === 5 &&
      segments[0] === 'opt' &&
      segments[1].length > 0 &&
      segments[1] !== '.' &&
      segments[1] !== '..' &&
      segments[2] === 'usr' &&
      segments[3] === 'bin' &&
      segments[4].length > 0
    ) {
      strip = path.posix.join('opt', segments[1])
    }
    if (strip != null) matches.push({ relPath, strip })
  }
  const first = matches[0]
  if (first === undefined) return null
  if (matches.every((match) => match.strip === first.strip)) return first.strip
  const named = [...matches]
    .sort((a, b) => compareStrings(a.relPath, b.relPath))
    .map((match) => `${match.relPath} (requires ${match.strip === '' ? 'no strip' : match.strip})`)
    .join(', ')
  throw new InstallFailure(`Archive binaries require differing strip prefixes: ${named}`)
}

export class InstallerService {
  /** Where this user's application data lives. */
  appSupportDirectory: AppSupportDirectory

  /** Executes the privileged helper. */
  privilegedProcessRunner: PrivilegedProcessRunner

  /** Derives the launch command for a just-installed package from its payload. */
  packageLaunchCommandResolver: (packageName: string | null) => Promise<string | null>

  /** System facts the launch ladder reads (package payload, PATH, execute bit). */
  launchEnvironment: LaunchEnvironment

  /** Builds the HTTP client used by {@link downloadFile}. */
  httpClientFactory: DownloadHttpClientFactory

  /** Upper bound on a single downloaded asset. */
  maxDownloadBytes: number

  /** @deprecated Ignored: retained only so the option still type-checks. */
  downloadTimeoutMs: number

  /** Absolute path of the root-owned helper invoked through `pkexec`. */
  privilegedHelperPath: string

  /** Whether the helper is installed; checked before any `pkexec` call. */
  helperInstalled: () => Promise<boolean>

  /** Parent directory appFolder installs extract under; `/opt` in production. */
  readonly appFolderRoot: string

  /** Prefix for collision-preflight lstat lookups; '' (real root) in production. */
  private readonly rootFilesystemRoot: string

  private readonly debugLog: DebugLog
  private readonly spawnDetached: DetachedSpawner
  private readonly launchExitGraceMs: number
  private readonly aptQueue: AptQueue
  private readonly aptLockRetryDelay: AptLockRetryDelay | undefined

  /**
   * Bytes of every file this instance downloaded, keyed by absolute path, so
   * the privileged install can re-verify the file has not changed since it was
   * downloaded (TOCTOU). Files the app did not download are not tracked and are
   * not re-verified; every real install goes through {@link downloadFile}.
   */
  private readonly downloadedFiles = new Map<string, DownloadedFileRecord>()

  constructor(options: InstallerServiceOptions = {}) {
    this.appSupportDirectory = options.appSupportDirectory ?? defaultAppSupportDirectory
    this.privilegedProcessRunner = options.privilegedProcessRunner ?? defaultPrivilegedProcessRunner
    this.packageLaunchCommandResolver =
      options.packageLaunchCommandResolver ?? ((name) => this.resolvePackageLaunchCommand(name))
    this.launchEnvironment = options.launchEnvironment ?? defaultLaunchEnvironment()
    this.httpClientFactory = options.httpClientFactory ?? createNodeDownloadClient
    this.debugLog = options.debugLog ?? noopDebugLog
    this.spawnDetached = options.spawnDetached ?? defaultDetachedSpawner
    this.launchExitGraceMs = options.launchExitGraceMs ?? DEFAULT_LAUNCH_EXIT_GRACE_MS
    this.maxDownloadBytes = options.maxDownloadBytes ?? DEFAULT_MAX_DOWNLOAD_BYTES
    this.downloadTimeoutMs = options.downloadTimeoutMs ?? DOWNLOAD_TIMEOUT_MS
    this.privilegedHelperPath = options.privilegedHelperPath ?? AUTOPACX_HELPER_PATH
    this.helperInstalled = options.helperInstalled ?? (() => fileExists(this.privilegedHelperPath))
    this.appFolderRoot = options.appFolderRoot ?? '/opt'
    this.rootFilesystemRoot = options.rootFilesystemRoot ?? ''
    this.aptQueue = options.aptQueue ?? defaultAptQueue
    this.aptLockRetryDelay = options.aptLockRetryDelay
  }

  private async log(
    category: string,
    message: string,
    data?: Record<string, unknown>
  ): Promise<void> {
    await this.debugLog(category, message, data)
  }

  // --- download -------------------------------------------------------------

  /**
   * Creates a directory with mode 0700.
   *
   * Downloads and staged payloads are installed as root, so they must not be
   * readable or writable by other local users; the explicit `chmod` makes the
   * mode deterministic regardless of the process umask.
   */
  private async ensurePrivateDir(dir: string): Promise<string> {
    await fs.mkdir(dir, { recursive: true, mode: 0o700 })
    try {
      await fs.chmod(dir, 0o700)
    } catch (error) {
      await this.log('InstallerService', `Could not chmod ${dir} to 0700: ${errorMessage(error)}`)
    }
    return dir
  }

  private async downloadsDir(): Promise<string> {
    const dataDir = await this.appSupportDirectory()
    return this.ensurePrivateDir(path.join(dataDir, 'downloads'))
  }

  private async stagingDir(): Promise<string> {
    const dataDir = await this.appSupportDirectory()
    return this.ensurePrivateDir(path.join(dataDir, 'staging'))
  }

  private async appImageDir(): Promise<string> {
    const dataDir = await this.appSupportDirectory()
    const dir = path.join(dataDir, 'appimages')
    await fs.mkdir(dir, { recursive: true })
    return dir
  }

  async downloadFile(url: string, filename: string): Promise<string> {
    const uri = new URL(url)
    // The downloaded bytes become the user's binary, and on an unwritable
    // target they are installed as root, so plaintext transport is not
    // acceptable even when the caller supplies the URL.
    if (uri.protocol !== 'https:') {
      throw new Error(`Refusing to download over ${uri.protocol.replace(/:$/, '')}: ${url}`)
    }

    const dir = await this.downloadsDir()
    const filePath = path.join(dir, this.sanitizeFilename(filename))

    // Created once, outside the retry loop, so a pooled/proxied transport agent
    // is reused across attempts instead of being rebuilt on every try.
    const client = this.httpClientFactory()
    let lastError: unknown
    try {
      for (let attempt = 0; attempt < MAX_DOWNLOAD_ATTEMPTS; attempt++) {
        if (attempt > 0) {
          // Full re-download each attempt: the file is re-opened with 'w', so a
          // partial body from the previous try must not survive to be appended.
          await this.removePartial(filePath)
        }

        // Never aborted: the signal is still handed to the transport so a caller
        // that later wires an explicit cancel keeps working, but no wall-clock
        // timer ever fires it. A slow download must finish, not die on a clock.
        const controller = new AbortController()
        let retryAfter: number | null = null
        try {
          const response = await this.sendFollowingHttpsRedirects(client, uri, controller.signal)
          if (response.statusCode === 200) {
            return await this.streamToFile(uri, filePath, response)
          }
          if (!isRetryableStatus(response.statusCode)) {
            throw new Error(`Failed to download file: ${response.statusCode}`)
          }
          retryAfter = retryAfterMs(response.headers)
          lastError = new Error(`Failed to download file: ${response.statusCode}`)
        } catch (error) {
          if (!isRetryableFetchError(error)) throw error
          lastError = error
        }

        if (attempt < MAX_DOWNLOAD_ATTEMPTS - 1) {
          await sleep(downloadBackoffMs(attempt, retryAfter))
        }
      }

      const finalError = lastError
      if (finalError instanceof Error && finalError.message.startsWith('Failed to download file:')) {
        throw finalError
      }
      throw new DownloadError(url, finalError, { retryable: isRetryableFetchError(finalError) })
    } finally {
      client.close?.()
    }
  }

  /** Deletes a partial download; a truncated file must never be mistaken for a complete one. */
  private async removePartial(filePath: string): Promise<void> {
    if (await fileExists(filePath)) {
      await fs.rm(filePath, { force: true })
    }
  }

  /** Streams a 200 response into `filePath`, enforcing the size cap, and records its bytes. */
  private async streamToFile(
    uri: URL,
    filePath: string,
    response: DownloadStreamedResponse
  ): Promise<string> {
    const url = uri.toString()
    const declared = response.contentLength
    if (declared != null && declared > this.maxDownloadBytes) {
      throw new Error(
        `Refusing to download ${url}: ${declared} bytes exceeds the ` +
          `${this.maxDownloadBytes} byte limit`
      )
    }

    const handle = await fs.open(filePath, 'w')
    let written = 0
    const hash = createHash('sha256')
    try {
      for await (const chunk of response.stream) {
        written += chunk.byteLength
        if (written > this.maxDownloadBytes) {
          throw new Error(
            `Aborting download of ${url}: exceeded the ${this.maxDownloadBytes} byte limit`
          )
        }
        hash.update(chunk)
        await handle.write(chunk)
      }
    } catch (error) {
      await handle.close()
      // A truncated file must never survive to be installed (or resumed onto).
      await this.removePartial(filePath)
      throw error
    }
    await handle.close()
    // Remember the exact bytes so the privileged install can refuse a file
    // that changed on disk after it was downloaded (TOCTOU).
    this.downloadedFiles.set(path.resolve(filePath), {
      size: written,
      sha256: hash.digest('hex')
    })
    return filePath
  }

  /**
   * Sends a GET, following redirects by hand so every hop can be required to be
   * HTTPS. `fetch` follows redirects silently, so a URL that starts as HTTPS
   * can be redirected to plaintext `http://` and the response would still be
   * accepted.
   */
  private async sendFollowingHttpsRedirects(
    client: DownloadHttpClient,
    uri: URL,
    signal: AbortSignal
  ): Promise<DownloadStreamedResponse> {
    let current = uri
    for (let hop = 0; hop <= 5; hop++) {
      const response = await client.send(current.toString(), signal)
      if (!response.isRedirect) return response

      const location = response.headers['location']
      if (location == null) {
        throw new Error(`Redirect without a Location header from ${current}`)
      }
      const next = new URL(location, current)
      if (next.protocol !== 'https:') {
        throw new Error(
          `Refusing to download over ${next.protocol.replace(/:$/, '')}: redirect from ` +
            `${current} downgraded to ${next}`
        )
      }
      current = next
    }
    throw new Error(`Too many redirects downloading ${uri}`)
  }

  /**
   * Reduces `filename` to a single, safe path component.
   *
   * The name can be derived from user-controlled package metadata, so a value
   * such as `../../etc/passwd` must not be allowed to escape the downloads
   * directory. Directory components (both `/` and `\`) are stripped and a name
   * that reduces to nothing, `.` or `..` is rejected.
   */
  private sanitizeFilename(filename: string): string {
    const base = path.basename(filename.replace(/\\/g, '/'))
    const cleaned = base.replace(/[/\\]/g, '').trim()
    if (cleaned.length === 0 || cleaned === '.' || cleaned === '..') {
      throw new Error(`Invalid download filename: "${filename}"`)
    }
    return cleaned
  }

  /**
   * Re-verifies a downloaded file against the bytes recorded at download time,
   * immediately before it is installed as root.
   *
   * The downloads directory is user-writable, so a local process could replace
   * the file between the download and the privileged install. The size and the
   * SHA-256 captured while streaming the response are the reference; any change
   * aborts the install. Files this instance did not download are not tracked
   * (every real install goes through {@link downloadFile}) and are skipped.
   */
  private async verifyDownloadUnchanged(filePath: string): Promise<void> {
    const record = this.downloadedFiles.get(path.resolve(filePath))
    if (record === undefined) return

    let stat
    try {
      stat = await fs.stat(filePath)
    } catch {
      throw new Error(`Refusing to install: downloaded file is missing: ${filePath}`)
    }
    if (stat.size !== record.size) {
      throw new Error(`Refusing to install: ${path.basename(filePath)} changed size after download`)
    }
    const actual = await sha256File(filePath)
    if (actual !== record.sha256) {
      throw new Error(
        `Refusing to install: ${path.basename(filePath)} failed its checksum re-check`
      )
    }
  }

  // --- install --------------------------------------------------------------

  async installPackage(
    filePath: string,
    type: InstallType,
    options: InstallPackageOptions = {}
  ): Promise<InstallResult> {
    switch (type) {
      case InstallType.deb: {
        let pkgName: string | null = null
        try {
          const res = await runProcess('dpkg-deb', ['-f', filePath, 'Package'])
          if (res.exitCode === 0) pkgName = res.stdout.trim()
        } catch {
          // A name that cannot be read simply yields no package name.
        }

        // Pass the ABSOLUTE path. `pkexec` resets the working directory to the
        // target user's home (/root) regardless of the caller's cwd, so a
        // relative "./<basename>" path never resolves and apt-get fails with
        // "E: Unsupported file ./<name>.deb given on commandline" (exit 100).
        await this.verifyDownloadUnchanged(filePath)
        await this.runQueuedApt('apt-install', [filePath])
        await this.deleteTempDownload(filePath)
        // The package's own payload is the only trustworthy source for how to
        // launch it: the command recorded at add time is a guess from the repo
        // name, so `fluxdown` was stored for a deb that ships `fluxdown-desktop`.
        const launch = await this.packageLaunchCommandResolver(pkgName)
        return { launchCommand: launch, packageName: pkgName }
      }

      case InstallType.rpm: {
        let pkgName: string | null = null
        try {
          const res = await runProcess('rpm', ['-qp', '--queryformat', '%{NAME}', filePath])
          if (res.exitCode === 0) pkgName = res.stdout.trim()
        } catch {
          // Best effort.
        }

        await this.verifyDownloadUnchanged(filePath)
        await this.runPrivileged('rpm-install', [filePath])
        await this.deleteTempDownload(filePath)
        return { launchCommand: null, packageName: pkgName }
      }

      case InstallType.flatpak: {
        const flatpakResult = await runProcess('flatpak', ['install', '-y', filePath])
        if (flatpakResult.exitCode !== 0) {
          throw new Error(
            `flatpak install failed (exit code ${flatpakResult.exitCode}): ${flatpakResult.stderr}`.trim()
          )
        }
        await this.deleteTempDownload(filePath)
        return { launchCommand: null, packageName: null }
      }

      case InstallType.appImage: {
        const appImageDir = await this.appImageDir()
        const target = path.join(appImageDir, path.basename(filePath))
        await fs.copyFile(filePath, target)
        const chmodResult = await runProcess('chmod', ['+x', target])
        if (chmodResult.exitCode !== 0) {
          throw new Error(
            `chmod +x failed (exit code ${chmodResult.exitCode}): ${chmodResult.stderr}`.trim()
          )
        }
        await this.deleteTempDownload(filePath)
        return { launchCommand: target, packageName: null }
      }

      case InstallType.binary:
        return this.installBinary(filePath, options)

      case InstallType.appFolder:
        return this.installAppFolder(filePath, options)

      default:
        throw new Error(`Installation not supported for ${type}`)
    }
  }

  /**
   * Installs a raw or archived binary.
   *
   * Archives are extracted into a throwaway temp directory; a raw download is
   * validated as ELF so a filter pattern that matched a script or JSON cannot
   * be installed as an executable. The payload selected out of an archive is
   * ELF-validated too. The payload is staged next to the target and atomically
   * renamed into place, with the previous file preserved as `<target>.bak`
   * first so the install is always reversible.
   */
  private async installBinary(
    filePath: string,
    options: InstallPackageOptions
  ): Promise<InstallResult> {
    const { targetPath, binaryName } = options
    // A caller-supplied target is rejected before extracting or writing
    // anything, so a `-`-prefixed or otherwise unsafe path cannot reach the
    // privileged `install` call.
    if (targetPath != null) {
      const error = InstallerService.installTargetError(targetPath)
      if (error != null) throw new Error(error)
    }

    // The downloaded artifact is re-verified before it is read or extracted, so
    // a file swapped on disk after download is never turned into a root install.
    await this.verifyDownloadUnchanged(filePath)

    const isArchive = ARCHIVE_SUFFIXES.some((suffix) => filePath.toLowerCase().endsWith(suffix))
    let tempDir: string | null = null
    try {
      let payload: string
      let effectiveName: string
      if (isArchive) {
        tempDir = await fs.mkdtemp(path.join(tmpdir(), 'autopacx_binary_'))
        await this.extractArchive(filePath, tempDir)
        payload = await this.locatePayload(tempDir, binaryName ?? null, filePath)
        // Archives get the same ELF guarantee raw downloads already have: an
        // archive with no executable in it must never be installed.
        await this.verifyExtractedPayload(payload)
        effectiveName = binaryName ?? path.basename(payload)
      } else {
        await this.verifyElf(filePath)
        payload = filePath
        effectiveName = binaryName ?? path.basename(filePath)
      }

      const target = targetPath ?? this.defaultBinaryTarget(effectiveName)
      const targetError = InstallerService.installTargetError(target)
      if (targetError != null) throw new Error(targetError)
      await this.stageAndInstallBinary(payload, target)

      await this.deleteTempDownload(filePath)
      return { launchCommand: target, packageName: effectiveName }
    } finally {
      if (tempDir != null) {
        try {
          await fs.rm(tempDir, { recursive: true, force: true })
        } catch (error) {
          // Cleanup is best effort: never fail an install that already
          // succeeded because a temp dir could not be removed.
          await this.log(
            'InstallerService',
            `Could not remove temp dir ${tempDir}: ${errorMessage(error)}`
          )
        }
      }
    }
  }

  /**
   * Installs an application bundle.
   *
   * A triggered archive (REQ-072, `stripPrefix !== null`) is placed at the
   * filesystem root through `appfolder-root-install`, returning the manifest of
   * files it owns; a non-trigger archive keeps the legacy `/opt/<folderName>`
   * whole-tree install byte-identically.
   *
   * The archive is extracted into a throwaway temp dir only to enumerate its
   * executables and read a shipped `.desktop` entry. The privileged placement
   * is performed by the helper from the original download, so this process
   * never copies user-writable content into a root-owned tree.
   */
  private async installAppFolder(
    filePath: string,
    options: InstallPackageOptions
  ): Promise<InstallResult> {
    // Validation comes first: `folderName` becomes a segment of a root-owned
    // path, so nothing may be extracted or executed before it is known safe.
    const folderName = InstallerService.folderNameOrThrow(options.folderName)
    // The downloaded artifact is re-verified before it is read or extracted, so
    // a file swapped on disk after download is never turned into a root install.
    await this.verifyDownloadUnchanged(filePath)

    let tempDir: string | null = null
    let stagedDesktop: string | null = null
    try {
      tempDir = await fs.mkdtemp(path.join(tmpdir(), 'autopacx_appfolder_'))
      await this.extractArchive(filePath, tempDir)

      const entries = await listExtractedEntries(tempDir)
      const archiveBinaries = await this.collectBinaries(entries)
      if (archiveBinaries.length === 0) {
        throw new InstallFailure('No executable binary found in archive')
      }
      // REQ-072: position-only detection returns the strip to apply. Transform
      // only when the strip is non-empty; '' is the triggered identity and
      // null keeps the legacy layout.
      const stripPrefix = detectAppFolderStripPrefix(archiveBinaries)
      const binaries =
        stripPrefix == null || stripPrefix === ''
          ? archiveBinaries
          : archiveBinaries
              .filter((relPath) => relPath.startsWith(`${stripPrefix}/`))
              .map((relPath) => relPath.slice(stripPrefix.length + 1))
      const requested = InstallerService.mapRequestedBinaries(
        options.selectedBinaries ?? null,
        stripPrefix,
        binaries
      )
      const selected = InstallerService.resolveSelectedBinaries(
        binaries,
        requested,
        options.selectionFromRecord ?? false
      )
      const primary = selected[0]
      if (primary === undefined) throw new InstallFailure('No executable binary found in archive')

      const previousLayout = InstallerService.classifyPreviousLayout(options, folderName)
      const desktopDest = path.posix.join('/usr/share/applications', `${folderName}.desktop`)

      if (stripPrefix !== null) {
        return await this.installRootPlacedAppFolder({
          filePath,
          options,
          folderName,
          stripPrefix,
          entries,
          selected,
          primary,
          desktopDest,
          tempDir,
          previousLayout
        })
      }

      // Legacy branch (stripPrefix === null): the /opt/<folder> install stays
      // byte-identical, down to its helper verb and argv layout.
      const destDir = InstallerService.appFolderDestination(
        options.targetPath,
        folderName,
        this.appFolderRoot
      )
      // An existing destination AutoPacX did not create must not be written into:
      // doing so would clobber another vendor's tree or adopt an orphan.
      await InstallerService.assertAppFolderDestinationManaged(destDir)

      stagedDesktop = await this.stageDesktopEntry(tempDir, folderName, primary)
      const symlinkPairs = InstallerService.appFolderSymlinkPairs(folderName, selected)
      // Every second element of the argv pairs is a link this install creates;
      // returning them lets the record carry the exact on-disk truth.
      const linkPaths = symlinkPairs.filter((_, index) => index % 2 === 1)

      if (previousLayout === 'root') {
        const capability = probeRootFollowCapability({ helperPath: this.privilegedHelperPath })
        if (!capability.supported) throw new InstallFailure(capability.message)
        await this.cleanupPreviousRootLayout(options)
      }

      // REQ-036: ONE privileged call does the extraction, the symlinks and the
      // desktop entry; each path is validated by both sides before it runs.
      await this.runPrivileged('appfolder-install', [
        filePath,
        destDir,
        stagedDesktop,
        desktopDest,
        stripPrefix ?? '',
        ...symlinkPairs
      ])

      await this.deleteTempDownload(filePath)
      return {
        launchCommand: path.posix.join(destDir, primary),
        packageName: null,
        selectedBinaries: selected,
        linkPaths
      }
    } finally {
      if (stagedDesktop != null) await this.removeIfPresent(stagedDesktop)
      if (tempDir != null) {
        try {
          await fs.rm(tempDir, { recursive: true, force: true })
        } catch (error) {
          await this.log(
            'InstallerService',
            `Could not remove temp dir ${tempDir}: ${errorMessage(error)}`
          )
        }
      }
    }
  }

  /**
   * Root-placement branch (REQ-072): preflight every target, probe the helper,
   * remove a stale legacy layout when switching, then place the stripped
   * remainder at the filesystem root.
   */
  private async installRootPlacedAppFolder(params: {
    readonly filePath: string
    readonly options: InstallPackageOptions
    readonly folderName: string
    readonly stripPrefix: string
    readonly entries: readonly ExtractedEntry[]
    readonly selected: readonly string[]
    readonly primary: string
    readonly desktopDest: string
    readonly tempDir: string
    readonly previousLayout: PreviousLayout
  }): Promise<InstallResult> {
    const {
      filePath,
      options,
      folderName,
      stripPrefix,
      entries,
      selected,
      primary,
      desktopDest,
      tempDir,
      previousLayout
    } = params

    // Q-ROOT-5: a triggered (root-placed) archive is preflighted target by
    // target before any helper call, so a system-owned, protected, cross-app,
    // symlink, untracked or out-of-root sibling target is refused rather than
    // silently written or falling back to the legacy /opt layout.
    const targetPaths = InstallerService.rootPlacementTargets(entries, stripPrefix, desktopDest)
    await InstallerService.assertRootPlacementCollisionFree(targetPaths, {
      manifestProvider: options.manifestProvider,
      overwriteUntracked: options.overwriteUntracked ?? false,
      rootPrefix: this.rootFilesystemRoot
    })

    // The root verbs only exist in a newer helper; probe before any pkexec so
    // an old helper is a typed refusal, never a silent legacy fallback.
    const capability = probeRootFollowCapability({ helperPath: this.privilegedHelperPath })
    if (!capability.supported) throw new InstallFailure(capability.message)

    let stagedDesktop: string | null = null
    try {
      stagedDesktop = await this.stageDesktopEntry(tempDir, folderName, primary, '/')

      if (previousLayout === 'legacy') {
        await this.cleanupPreviousLegacyLayout(options, folderName)
      }

      // Generated from the extracted tree after strip. File entries only:
      // createdDirs is the single source for directory pruning.
      const installedManifest: InstalledManifestEntry[] = targetPaths.map((target) => ({
        path: target,
        kind: 'file'
      }))
      const createdDirs = await InstallerService.rootCreatedDirs(
        targetPaths,
        this.rootFilesystemRoot
      )
      const members = InstallerService.rootPlacementMembers(entries, stripPrefix)

      try {
        await this.runPrivileged('appfolder-root-install', [
          filePath,
          stagedDesktop,
          desktopDest,
          stripPrefix,
          ...members.map((member) => `file:${member}`)
        ])
      } catch (error) {
        // A failed placement leaves the manifest unpersisted; keep the helper's
        // diagnostic text but surface it as a typed install failure.
        throw new InstallFailure(error instanceof Error ? error.message : String(error))
      }

      await this.deleteTempDownload(filePath)
      return {
        launchCommand: path.posix.join('/', primary),
        packageName: null,
        selectedBinaries: selected,
        linkPaths: [],
        installedManifest,
        createdDirs
      }
    } finally {
      if (stagedDesktop != null) await this.removeIfPresent(stagedDesktop)
    }
  }

  /**
   * Pinned layout truth table:
   * - prevIsRoot: the previous manifest is non-empty;
   * - prevIsLegacy: manifest empty, complete, and either the launch command is
   *   under `/opt/<folder>/` or the `/opt/<folder>` anchor is present with a
   *   null launch command;
   * - a root-implied previous layout with an empty or incomplete manifest is a
   *   typed refusal before any removal, since its orphaned files cannot be
   *   safely pruned.
   */
  private static classifyPreviousLayout(
    options: InstallPackageOptions,
    folderName: string
  ): PreviousLayout {
    const hasPrevious =
      options.previousManifest !== undefined ||
      options.previousManifestIncomplete !== undefined ||
      options.previousTargetPath !== undefined ||
      options.previousLaunchCommand !== undefined ||
      options.previousCreatedDirs !== undefined ||
      options.previousLinkPaths !== undefined
    if (!hasPrevious) return 'none'

    if (options.previousManifestIncomplete === true) {
      throw new InstallFailure(
        `Refusing to update ${folderName}: the previous install manifest is incomplete ` +
          'and cannot be safely removed.'
      )
    }

    const manifest = options.previousManifest ?? []
    if (manifest.length > 0) return 'root'

    const launch = options.previousLaunchCommand?.trim() || null
    const anchorFolder = InstallerService.anchorFolder(options.previousTargetPath)
    const folder = anchorFolder ?? folderName
    const launchUnderOpt =
      launch !== null &&
      (launch === `/opt/${folder}` || launch.startsWith(`/opt/${folder}/`))
    if (launchUnderOpt || (anchorFolder !== null && launch === null)) return 'legacy'

    throw new InstallFailure(
      `Refusing to update ${folderName}: the previous root-placed install has no ` +
        'recorded manifest and cannot be safely removed.'
    )
  }

  /** The folder segment of a persisted `/opt/<folder>` virtual anchor, or null. */
  private static anchorFolder(targetPath: string | null | undefined): string | null {
    const stored = targetPath?.trim() ?? ''
    if (!stored.startsWith('/opt/')) return null
    const segment = stored.slice('/opt/'.length)
    if (!PACKAGE_NAME_PATTERN.test(segment) || segment.includes('..')) return null
    return segment
  }

  /** Removes a stale legacy `/opt/<folder>` layout before placing root files. */
  private async cleanupPreviousLegacyLayout(
    options: InstallPackageOptions,
    folderName: string
  ): Promise<void> {
    const folder = InstallerService.anchorFolder(options.previousTargetPath) ?? folderName
    const destDir = path.posix.join('/opt', folder)
    const desktopDest = path.posix.join('/usr/share/applications', `${folder}.desktop`)
    const links =
      options.previousLinkPaths != null && options.previousLinkPaths.length > 0
        ? [...options.previousLinkPaths]
        : [path.posix.join('/usr/bin', folder)]
    await this.runPrivileged('appfolder-remove', [destDir, desktopDest, ...links])
  }

  /** Removes a stale root layout from its tracked manifest and created dirs. */
  private async cleanupPreviousRootLayout(options: InstallPackageOptions): Promise<void> {
    const args = InstallerService.rootRemoveArgs(
      options.previousManifest ?? [],
      options.previousCreatedDirs ?? []
    )
    if (args.length === 0) return
    await this.runPrivileged('appfolder-root-remove', args)
  }

  /**
   * `appfolder-root-remove` argv grouped file:, link:, dir: in that order, with
   * dirs deepest-first. Manifest entries never contribute dir targets; only
   * `createdDirs` does. `extraFiles` adds tracked desktop entries that a
   * persisted manifest may not carry, without duplicating one already listed.
   */
  private static rootRemoveArgs(
    manifest: readonly InstalledManifestEntry[],
    createdDirs: readonly string[],
    extraFiles: readonly string[] = []
  ): string[] {
    const filePaths = new Set(
      manifest.filter((entry) => entry.kind === 'file').map((entry) => entry.path)
    )
    for (const extra of extraFiles) filePaths.add(extra)
    const files = [...filePaths].sort(compareStrings).map((filePath) => `file:${filePath}`)
    const links = manifest
      .filter((entry) => entry.kind === 'link')
      .map((entry) => `link:${entry.path}`)
      .sort(compareStrings)
    const dirs = [...new Set(createdDirs)]
      .sort(
        (left, right) =>
          directoryDepth(right) - directoryDepth(left) || compareStrings(left, right)
      )
      .map((dir) => `dir:${dir}`)
    return [...files, ...links, ...dirs]
  }

  /**
   * Parent directories a root placement will create: each target's missing
   * parents up to (never including) a SYSTEM_INSTALL_ROOTS entry or a top-level
   * dir, checked with lstat before the placement is privileged. Deepest-first.
   */
  private static async rootCreatedDirs(
    targetPaths: readonly string[],
    rootPrefix: string
  ): Promise<string[]> {
    const installRoots = new Set<string>(SYSTEM_INSTALL_ROOTS)
    const missing = new Set<string>()
    for (const target of targetPaths) {
      let dir = path.posix.dirname(target)
      while (dir !== '/' && dir.length > 0) {
        // Never list an install root itself, and never climb above the floor.
        if (installRoots.has(dir) || directoryDepth(dir) < 2) break
        if (missing.has(dir)) {
          dir = path.posix.dirname(dir)
          continue
        }
        const physical = rootPrefix.length > 0 ? path.join(rootPrefix, dir) : dir
        if ((await lstatOrNull(physical)) != null) break
        missing.add(dir)
        dir = path.posix.dirname(dir)
      }
    }
    return [...missing].sort(
      (left, right) => directoryDepth(right) - directoryDepth(left) || compareStrings(left, right)
    )
  }

  /**
   * Archive-relative pre-strip regular-file members handed to
   * `appfolder-root-install`: every regular file for the bare identity strip,
   * only the stripped wrapper's remainder otherwise. Sorted for determinism.
   */
  private static rootPlacementMembers(
    entries: readonly ExtractedEntry[],
    stripPrefix: string
  ): string[] {
    const prefix = stripPrefix === '' ? null : `${stripPrefix}/`
    const members = new Set<string>()
    for (const entry of entries) {
      if (!entry.regularFile) continue
      if (prefix !== null && !entry.relativePath.startsWith(prefix)) continue
      members.add(entry.relativePath)
    }
    return [...members].sort(compareStrings)
  }

  /**
   * Root-joined target paths a triggered archive places (Q-ROOT-5): the
   * desktop entry plus every regular archive member after the strip transform
   * (`''` is the identity). Non-regular members are dropped by the helper, so
   * they are not placement targets.
   */
  private static rootPlacementTargets(
    entries: readonly ExtractedEntry[],
    stripPrefix: string,
    desktopDest: string
  ): string[] {
    const targets = new Set<string>([desktopDest])
    const prefix = stripPrefix === '' ? null : `${stripPrefix}/`
    for (const entry of entries) {
      if (!entry.regularFile) continue
      let relPath = entry.relativePath
      if (prefix !== null) {
        if (!relPath.startsWith(prefix)) continue
        relPath = relPath.slice(prefix.length)
      }
      if (relPath.length === 0) continue
      targets.add(path.posix.join('/', relPath))
    }
    return [...targets].sort(compareStrings)
  }

  /** Runs the collision preflight and throws a typed refusal naming every path. */
  private static async assertRootPlacementCollisionFree(
    targetPaths: readonly string[],
    options: {
      readonly manifestProvider?: ManifestProvider
      readonly overwriteUntracked: boolean
      readonly rootPrefix: string
    }
  ): Promise<void> {
    const result = await collisionPreflight(targetPaths, {
      ...options,
      installRoots: ROOT_PLACEMENT_INSTALL_ROOTS
    })
    if (result.ok) return
    const details = result.collisions
      .map((collision) =>
        collision.owner != null
          ? `${collision.path} (${collision.reason}, owned by ${collision.owner})`
          : `${collision.path} (${collision.reason})`
      )
      .join(', ')
    throw new InstallFailure(
      `Refusing to install: ${result.collisions.length} target path(s) collide: ${details}`,
      { code: result.collisions[0]?.reason, collisions: result.collisions }
    )
  }

  /**
   * The `/opt/<name>` directory an appFolder install extracts into.
   *
   * A caller-supplied folder name is authoritative and yields `/opt/<name>`.
   * An explicit `/opt/<name>` target is accepted only when it names the same
   * folder — a file target like `/usr/bin/tool` never reaches an appFolder
   * install (`AppService.install` routes that combination to the binary
   * installer) — so the default remains `/opt/<folderName>`.
   */
  private static appFolderDestination(
    targetPath: string | null | undefined,
    folderName: string,
    root: string = '/opt'
  ): string {
    const dest = path.posix.join(root, folderName)
    const target = targetPath?.trim() ?? ''
    // An explicit destination is honoured only when it names this same folder.
    if (target === dest) return target
    return dest
  }

  /**
   * Refuses an existing app-folder destination that AutoPacX does not own.
   *
   * A directory AutoPacX installed carries {@link APP_FOLDER_MARKER}; one a
   * distro package ships is package-owned. Any other pre-existing directory is
   * another vendor's (or an orphan left by an earlier `/opt` default), and
   * writing into it would clobber it. Refusing here turns the helper's late,
   * generic refusal into a typed failure before anything is extracted or run
   * privileged. The check never follows a symlink: a linked destination or a
   * linked marker is refused outright.
   */
  private static async assertAppFolderDestinationManaged(destDir: string): Promise<void> {
    const destStats = await lstatOrNull(destDir)
    if (destStats == null) return
    // lstat never follows a final link, so this is the entry itself. A symlinked
    // destination names some other tree — possibly root-owned, possibly carrying
    // a copied marker — and every check below would then judge the target
    // instead. A non-directory cannot be an installed app folder either.
    if (destStats.isSymbolicLink() || !destStats.isDirectory()) {
      throw new InstallFailure(
        `Refusing to install into ${destDir}: the path is not a directory AutoPacX created. ` +
          'Remove it or choose another name.'
      )
    }
    const markerStats = await lstatOrNull(path.posix.join(destDir, APP_FOLDER_MARKER))
    // A linked marker proves nothing about this directory, so only a real entry counts.
    if (markerStats != null && !markerStats.isSymbolicLink()) return
    if (await InstallLocationResolver.isDirOwnedByPackage(destDir)) return
    throw new InstallFailure(
      `Refusing to install into ${destDir}: the directory already exists and was not ` +
        'created by AutoPacX or installed by a system package. Remove it or choose another name.'
    )
  }

  /** REQ-020: the folder name is user input that must be one safe path segment. */
  private static folderNameOrThrow(raw: string | null | undefined): string {
    const folderName = raw?.trim() ?? ''
    if (folderName.length === 0) {
      throw new InstallFailure('Folder name is required for an app folder install')
    }
    // The pattern already rejects separators and a leading '-'; the explicit
    // '..' check rejects a dot-dot segment that the pattern alone allows.
    if (!PACKAGE_NAME_PATTERN.test(folderName) || folderName.includes('..')) {
      throw new InstallFailure(`Invalid folder name: ${folderName}`)
    }
    return folderName
  }

  /**
   * REQ-071: maps a requested selection onto the stripped archive binaries.
   * A record from a legacy nested install names `opt/<folder>/usr/bin/<elf>`,
   * while a record from a stripped install already names `usr/bin/<elf>`.
   * Keeping the verbatim rel first and only stripping the prefix on a miss lets
   * both forms match, so the record's primary survives an update instead of
   * falling through to resolveSelectedBinaries' re-select-all fallback. Only a
   * null strip (legacy) bypasses the mapping; `''` is the identity trigger and
   * every band matches verbatim.
   */
  private static mapRequestedBinaries(
    requested: readonly string[] | null,
    stripPrefix: string | null,
    binaries: readonly string[]
  ): readonly string[] | null {
    if (requested == null || stripPrefix == null) return requested
    const prefix = `${stripPrefix}/`
    return requested.map((relPath) => {
      if (binaries.includes(relPath)) return relPath
      if (!relPath.startsWith(prefix)) return relPath
      const stripped = relPath.slice(prefix.length)
      return binaries.includes(stripped) ? stripped : relPath
    })
  }

  /**
   * Resolves the executable list to install: the caller's selection when given
   * (validated against the archive), otherwise the archive's binaries.
   * Sorted archive order makes the first entry the primary (REQ-033).
   *
   * `selectionFromRecord` relaxes the strict rule: the record's relpaths may
   * name binaries a new release renamed or moved, and the update path has no
   * picker to re-ask. The missing entries are dropped, and when nothing is left
   * (or the archive ships one binary) the archive auto-selects, so a stale
   * selection never fails an update with a message that blames the archive.
   */
  private static resolveSelectedBinaries(
    binaries: readonly string[],
    requested: readonly string[] | null,
    selectionFromRecord = false
  ): string[] {
    const sorted = [...binaries].sort(compareStrings)
    const wanted = (requested ?? []).filter((candidate) => candidate.length > 0)
    if (wanted.length === 0) {
      if (sorted.length > 1 && !selectionFromRecord) {
        throw new InstallFailure('Binary selection required')
      }
      return sorted
    }
    const present = wanted.filter((candidate) => sorted.includes(candidate))
    if (selectionFromRecord) {
      if (present.length === 0 || sorted.length === 1) return sorted
      return [...new Set(present)].sort(compareStrings)
    }
    for (const candidate of wanted) {
      if (!sorted.includes(candidate)) {
        throw new InstallFailure(`Selected binary is not in the archive: ${candidate}`)
      }
    }
    return [...new Set(wanted)].sort(compareStrings)
  }

  /**
   * Symlink argv pairs for `appfolder-install`: the primary binary is linked as
   * `/usr/bin/<folderName>`, every other selected binary under its own basename.
   * A basename that would collide with the folder link or another selection
   * gains a `-<n>` suffix so no link is silently lost (REQ-033).
   */
  private static appFolderSymlinkPairs(folderName: string, selected: readonly string[]): string[] {
    const pairs: string[] = []
    const used = new Set<string>([folderName])
    for (const [index, relPath] of selected.entries()) {
      if (index === 0) {
        pairs.push(relPath, path.posix.join('/usr/bin', folderName))
        continue
      }
      const base = path.posix.basename(relPath)
      let linkName = base
      let suffix = 2
      while (used.has(linkName)) linkName = `${base}-${suffix++}`
      used.add(linkName)
      pairs.push(relPath, path.posix.join('/usr/bin', linkName))
    }
    return pairs
  }

  /**
   * Writes the desktop entry the helper installs: the first shipped `*.desktop`
   * rewritten per REQ-032, or a minimal generated entry when none ships.
   * `installRoot` is the directory the primary binary is placed under:
   * `/opt/<folder>` for the legacy layout and `/` for root placement, so the
   * Exec targets the stripped primary relpath directly (REQ-072).
   * Staging the content as a file under the download roots keeps it out of the
   * helper's argv (SEC-006).
   */
  private async stageDesktopEntry(
    extractedDir: string,
    folderName: string,
    primaryRelPath: string,
    installRoot: string = path.posix.join('/opt', folderName)
  ): Promise<string> {
    const execLine = `Exec=${path.posix.join(installRoot, primaryRelPath)} %U`
    const shipped = await InstallerService.readShippedDesktopEntry(extractedDir)
    const content =
      shipped == null
        ? [
            '[Desktop Entry]',
            'Type=Application',
            `Name=${folderName}`,
            execLine,
            'Terminal=false',
            ''
          ].join('\n')
        : rewriteDesktopEntry(shipped, execLine)

    const stagingDir = await this.stagingDir()
    const staged = path.join(
      stagingDir,
      `${folderName}.${process.pid}.${randomBytes(8).toString('hex')}.desktop`
    )
    await fs.writeFile(staged, content, 'utf8')
    return staged
  }

  /** Content of the first (sorted) shipped `.desktop` entry, or null. */
  private static async readShippedDesktopEntry(root: string): Promise<string | null> {
    const entries = await listExtractedEntries(root)
    const desktop = entries
      .filter((entry) => entry.regularFile && entry.relativePath.toLowerCase().endsWith('.desktop'))
      .map((entry) => entry.relativePath)
      .sort(compareStrings)[0]
    if (desktop === undefined) return null
    return fs.readFile(path.join(root, desktop), 'utf8')
  }

  private async extractArchive(archivePath: string, destination: string): Promise<void> {
    const isZip = archivePath.toLowerCase().endsWith('.zip')
    const result = isZip
      ? await runProcess('unzip', ['-q', archivePath, '-d', destination])
      : // GNU tar auto-detects gzip/xz/bzip2/zstd when extracting.
        await runProcess('tar', ['-xf', archivePath, '-C', destination])
    if (result.exitCode !== 0) {
      const stderr = result.stderr.trim()
      throw new Error(
        `Failed to extract ${path.basename(archivePath)}` +
          `${stderr.length > 0 ? `: ${stderr}` : ` (exit code ${result.exitCode})`}`
      )
    }
  }

  /** Whether `filePath` starts with the ELF magic bytes. */
  private async isElf(filePath: string): Promise<boolean> {
    const handle = await fs.open(filePath, 'r')
    try {
      const buffer = Buffer.alloc(4)
      const { bytesRead } = await handle.read(buffer, 0, 4, 0)
      return (
        bytesRead >= 4 &&
        buffer[0] === 0x7f &&
        buffer[1] === 0x45 &&
        buffer[2] === 0x4c &&
        buffer[3] === 0x46
      )
    } finally {
      await handle.close()
    }
  }

  /** Verifies that `filePath` starts with the ELF magic bytes. */
  private async verifyElf(filePath: string): Promise<void> {
    if (await this.isElf(filePath)) return
    throw new Error(`Refusing to install ${path.basename(filePath)}: not an ELF executable`)
  }

  /** Fails when an extracted archive contains no executable. */
  private async verifyExtractedPayload(payload: string): Promise<void> {
    if (await this.isElf(payload)) return
    throw new InstallFailure('This entry cant be installable. It doesnt include binary/executable.')
  }

  /**
   * Finds the executable inside the archive extracted into `dir`.
   *
   * Only two signals are trusted: an exact `binaryName` match, then the first
   * regular file carrying an execute bit. Candidates are sorted so the choice
   * does not depend on filesystem listing order. Only the first 3 directory
   * levels are searched.
   */
  private async locatePayload(
    dir: string,
    binaryName: string | null,
    archivePath: string
  ): Promise<string> {
    const candidates = await listFilesWithinDepth(dir, 3)
    // Filesystem listing order is not stable; sort so the pick is stable.
    candidates.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))

    if (binaryName != null && binaryName.length > 0) {
      for (const candidate of candidates) {
        if (path.basename(candidate) === binaryName) return candidate
      }
    }

    for (const candidate of candidates) {
      const stat = await fs.stat(candidate)
      if ((stat.mode & 0o111) !== 0) return candidate
    }

    const names = candidates.map((candidate) => path.relative(dir, candidate)).join(', ')
    throw new Error(
      `No installable executable found in ${path.basename(archivePath)}` +
        `${names.length === 0 ? '' : ` (candidates: ${names})`}`
    )
  }

  /** Default install location when the caller does not choose one. */
  private defaultBinaryTarget(binaryName: string): string {
    const home = process.env['HOME']
    if (home == null || home.length === 0) {
      throw new Error(
        'Cannot determine install location: HOME is not set. Pass an explicit target path.'
      )
    }
    return path.join(home, '.local', 'bin', binaryName)
  }

  /**
   * Stages `payload` beside `target` and moves it into place.
   *
   * The existing target is copied to `<target>.bak` before it is replaced. If
   * the target directory is not writable the backup is made beside the target
   * with a privileged copy and the install falls back to a privileged atomic
   * install.
   */
  private async stageAndInstallBinary(payload: string, target: string): Promise<void> {
    const targetDir = path.dirname(target)
    let writable = await InstallLocationResolver.isDirWritable(targetDir)
    if (!writable) {
      // A missing directory (e.g. ~/.local/bin) may still be creatable.
      try {
        await fs.mkdir(targetDir, { recursive: true })
        writable = await InstallLocationResolver.isDirWritable(targetDir)
      } catch {
        writable = false
      }
    }

    if (writable) {
      const staging = `${target}.tmp`
      try {
        await fs.copyFile(payload, staging)
        const chmodResult = await runProcess('chmod', ['755', staging])
        if (chmodResult.exitCode !== 0) {
          const stderr = chmodResult.stderr.trim()
          throw new Error(
            `chmod 755 failed on ${staging}` +
              `${stderr.length > 0 ? `: ${stderr}` : ` (exit code ${chmodResult.exitCode})`}`
          )
        }
        // The new payload is safely staged; only now is the old file backed up.
        await this.backupExistingTarget(target, true)
        // rename(2) replaces the destination atomically on Linux.
        await fs.rename(staging, target)
      } finally {
        // A successful rename consumed the staging path; on any failure this
        // removes the half-written file so nothing is left behind.
        await this.removeIfPresent(staging)
      }
    } else {
      const backup = await this.backupExistingTarget(target, false)
      if (backup != null) {
        // Record where the backup went; the user needs this path to restore.
        await this.log(
          'InstallerService',
          `Target ${target} not writable; backed it up to ${backup}`
        )
      }
      // Stage the payload in the app's private staging directory, then let the
      // root helper install it atomically (`install` to a sibling + `mv`), so
      // the target is either the old binary or the new one — never absent,
      // never half-written. ONE privileged invocation does both steps.
      const stagingDir = await this.stagingDir()
      const staging = path.join(
        stagingDir,
        `${path.basename(target)}.${process.pid}.${randomBytes(8).toString('hex')}.new`
      )
      try {
        await fs.copyFile(payload, staging)
        await this.runPrivileged('atomic-install', [staging, target])
      } finally {
        // The staging directory is user-owned, so a plain removal suffices and
        // needs no second prompt.
        await this.removeIfPresent(staging)
      }
    }
  }

  private async removeIfPresent(filePath: string): Promise<void> {
    try {
      if (await fileExists(filePath)) await fs.rm(filePath, { force: true })
    } catch (error) {
      await this.log(
        'InstallerService',
        `Could not remove temporary file ${filePath}: ${errorMessage(error)}`
      )
    }
  }

  /**
   * Returns a human-readable reason why `target` is not a valid install
   * destination, or null when it is acceptable.
   */
  static installTargetError(target: string): string | null {
    if (!path.isAbsolute(target)) {
      return `Install path must be absolute: ${target}`
    }
    const normalized = path.normalize(target)
    for (const forbidden of ['/dev', '/proc', '/sys']) {
      if (normalized === forbidden || normalized.startsWith(`${forbidden}/`)) {
        return `Refusing to install into ${forbidden}: ${target}`
      }
    }
    if (path.basename(target).startsWith('-')) {
      return `Install path must not start with "-": ${target}`
    }
    // lstat does not follow, so a symlink is detected even when it points at a
    // regular file (which we would otherwise happily replace).
    let stat
    try {
      stat = lstatSync(target)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw error
    }
    if (stat.isSymbolicLink()) {
      return `Install path is a symbolic link: ${target}`
    }
    if (stat.isDirectory()) {
      return `Install path is a directory: ${target}`
    }
    if (stat.isFile()) {
      return null
    }
    return `Install path is not a regular file: ${target}`
  }

  /**
   * Backup filename used when the target directory is not writable and even a
   * privileged copy beside the target failed.
   *
   * Keyed by a hash of the full path, not just the basename, so two targets
   * with the same name in different directories cannot clobber each other.
   */
  static appDataBackupName(target: string): string {
    const absolute = path.resolve(target)
    // FNV-1a 32-bit over the absolute path. Dart iterates UTF-16 `codeUnits`,
    // so use `charCodeAt`; JS `*`/`+` lose precision on 32-bit values, so the
    // multiply must go through `Math.imul` and stay unsigned.
    let hash = 0x811c9dc5
    for (let index = 0; index < absolute.length; index++) {
      hash ^= absolute.charCodeAt(index)
      hash = Math.imul(hash, 0x01000193) >>> 0
    }
    const hex = hash.toString(16).padStart(8, '0')
    return `${path.basename(target)}.${hex}.bak`
  }

  /**
   * Copies an existing `target` to a backup, or returns null when there is
   * nothing to back up.
   *
   * On the writable path the backup sits beside the target. When the target
   * directory is not writable the backup is still created beside the target via
   * the helper's `backup` verb, so it stays discoverable at a predictable path;
   * only if that fails does it fall back to the app data directory.
   */
  private async backupExistingTarget(
    target: string,
    targetDirWritable: boolean
  ): Promise<string | null> {
    if (!(await fileExists(target))) return null

    if (targetDirWritable) {
      const backupPath = `${target}.bak`
      await fs.copyFile(target, backupPath)
      return backupPath
    }

    const besidePath = `${target}.bak`
    try {
      await this.runPrivileged('backup', [target])
      return besidePath
    } catch (error) {
      await this.log(
        'InstallerService',
        `Privileged backup of ${target} failed (${errorMessage(error)}); using app data directory`
      )
    }

    const dataDir = await this.appSupportDirectory()
    const backupDir = path.join(dataDir, 'binary_backups')
    await fs.mkdir(backupDir, { recursive: true })
    const backupPath = path.join(backupDir, InstallerService.appDataBackupName(target))
    await fs.copyFile(target, backupPath)
    return backupPath
  }

  // --- uninstall ------------------------------------------------------------

  async uninstallPackage(app: TrackedApp): Promise<void> {
    const type = app.installType
    if (type === InstallType.appImage && app.launchCommand != null) {
      const filePath = app.launchCommand
      if (await fileExists(filePath)) await fs.rm(filePath, { force: true })
    } else if (type === InstallType.deb && app.packageName != null) {
      await this.runQueuedApt('dpkg-remove', [app.packageName])
    } else if (type === InstallType.rpm && app.packageName != null) {
      await this.runPrivileged('rpm-remove', [app.packageName])
    } else if (type === InstallType.flatpak) {
      const ref = app.packageName
      if (ref == null || ref.length === 0) {
        throw new Error(
          'Cannot uninstall Flatpak: no application ID is stored for this app. ' +
            'Set it in the app settings or remove it manually with ' +
            '"flatpak uninstall <app-id>".'
        )
      }
      const result = await runProcess('flatpak', ['uninstall', '-y', ref])
      if (result.exitCode !== 0) {
        const stderr = result.stderr.trim()
        throw new Error(
          `flatpak uninstall failed (exit code ${result.exitCode})` +
            `${stderr.length > 0 ? `: ${stderr}` : ''}`
        )
      }
    } else if (type === InstallType.snap) {
      throw new Error(
        'Uninstall is not supported for snap; remove it with ' +
          `"snap remove ${app.packageName ?? '<package-name>'}".`
      )
    } else if (type === InstallType.binary) {
      await this.uninstallBinary(app)
    } else if (type === InstallType.appFolder) {
      await this.uninstallAppFolder(app)
    } else if (type === InstallType.source) {
      throw new Error(
        `Uninstall is not supported for ${type}; remove it with the ` +
          'same method used to install it.'
      )
    } else {
      throw new Error('Uninstall is not supported for this app.')
    }
  }

  async uninstallDebPackage(pkg: TrackedDebPackage): Promise<void> {
    if (pkg.packageName != null) {
      await this.runQueuedApt('dpkg-remove', [pkg.packageName])
    } else {
      throw new Error('Uninstall not supported for this package (missing package name)')
    }
  }

  /**
   * Uninstalls a binary installed by {@link installBinary}.
   *
   * The installed path is the app's stored `launchCommand`. When the install
   * replaced an existing file, that file was saved as `<target>.bak` beside the
   * target (or, if even a privileged copy beside it failed, under the app-data
   * `binary_backups/` directory); uninstalling puts the saved file back, so
   * removing an app never destroys a binary it overwrote. A missing target with
   * no backup is a no-op, so uninstalling twice is safe.
   */
  private async uninstallBinary(app: TrackedApp): Promise<void> {
    const target = app.launchCommand?.trim()
    if (target == null || target.length === 0) {
      throw new Error('Cannot uninstall this binary: no installed path is stored for this app.')
    }

    const backup = await this.binaryBackupPath(target)
    const targetExists = await fileExists(target)
    if (!targetExists && backup == null) return

    const targetDirWritable = await InstallLocationResolver.isDirWritable(path.dirname(target))
    if (targetDirWritable) {
      if (backup != null) {
        await this.restoreBinaryBackup(backup, target, true)
      } else {
        await fs.rm(target, { force: true })
      }
      return
    }

    // The target directory is root-owned: removal and any restore go through
    // the helper, whose `binary-remove` verb validates the path against the
    // install allowlist.
    if (targetExists) await this.runPrivileged('binary-remove', [target])
    if (backup != null) await this.restoreBinaryBackup(backup, target, false)
  }

  /**
   * Uninstalls an appFolder app through a THREE-way branch keyed on the
   * persisted manifest, never on `targetPath` alone (legacy and root records
   * both carry the `/opt/<folder>` virtual anchor):
   *
   * 1. root-placed: a non-empty, valid AND complete manifest
   *    (`manifestIncomplete === false`) is removed by ONE
   *    `appfolder-root-remove` call built from its `file:`/`link:` entries,
   *    `createdDirs` deepest-first, and the desktop entry. No `/opt` tree is
   *    ever removed here.
   * 2. manifest-less or corrupt records: when the manifest is empty or
   *    incomplete and the record is not legacy-shaped, the install refuses
   *    with a typed `MANIFEST_MISSING` failure naming conservative manual
   *    cleanup paths, and issues no privileged call at all.
   * 3. legacy `/opt/<folder>` records keep the existing `appfolder-remove`
   *    tree removal byte-identical, including the `/usr/bin` links the install
   *    persisted (a row from before `linkPaths` fell back to the primary link).
   */
  private async uninstallAppFolder(app: TrackedApp): Promise<void> {
    const manifest = app.installedManifest
    const manifestComplete =
      app.manifestIncomplete !== true &&
      manifest.every((entry) => InstallerService.isValidManifestEntry(entry))
    if (manifest.length > 0 && manifestComplete) {
      await this.removeRootPlacedAppFolder(app, manifest)
      return
    }
    if (
      app.installType === InstallType.appFolder &&
      (manifest.length === 0 || !manifestComplete) &&
      !InstallerService.isLegacyShaped(app)
    ) {
      throw InstallerService.manifestMissingFailure(app)
    }

    const folderName = InstallerService.appFolderName(app)
    if (folderName == null) {
      throw new Error('Cannot uninstall this app: no installed path is stored for this app.')
    }
    const links =
      app.linkPaths.length > 0 ? app.linkPaths : [path.posix.join('/usr/bin', folderName)]
    await this.runPrivileged('appfolder-remove', [
      path.posix.join('/opt', folderName),
      path.posix.join('/usr/share/applications', `${folderName}.desktop`),
      ...links
    ])
  }

  /** Removes a root-placed app from its tracked manifest through one helper call. */
  private async removeRootPlacedAppFolder(
    app: TrackedApp,
    manifest: readonly InstalledManifestEntry[]
  ): Promise<void> {
    const folderName = InstallerService.appFolderName(app)
    const desktopDest =
      folderName !== null
        ? path.posix.join('/usr/share/applications', `${folderName}.desktop`)
        : null
    const args = InstallerService.rootRemoveArgs(
      manifest,
      app.createdDirs,
      desktopDest !== null ? [desktopDest] : []
    )
    if (args.length === 0) return
    await this.runPrivileged('appfolder-root-remove', args)
  }

  /** Whether one persisted manifest entry passed `fromMap` validation. */
  private static isValidManifestEntry(entry: InstalledManifestEntry): boolean {
    if (entry == null || typeof entry.path !== 'string') return false
    if (!entry.path.startsWith('/') || entry.path.split('/').includes('..')) return false
    return entry.kind === 'file' || entry.kind === 'dir' || entry.kind === 'link'
  }

  /**
   * Whether a manifest-less record is shaped like a legacy `/opt/<folder>`
   * install: its launch command points into `/opt/<folder>/`, or its target
   * anchor is `/opt/<folder>` with a null launch command. A null launch
   * command with a non-`/opt` anchor is not legacy-shaped and refuses instead.
   */
  private static isLegacyShaped(app: TrackedApp): boolean {
    const launch = app.launchCommand?.trim() || null
    const anchor = InstallerService.anchorFolder(app.targetPath)
    if (anchor !== null && launch === null) return true
    if (launch === null) return false
    const folder = anchor ?? InstallerService.launchOptFolder(launch)
    if (folder === null) return false
    return launch === `/opt/${folder}` || launch.startsWith(`/opt/${folder}/`)
  }

  /** The first `/opt/<folder>` segment of a launch command, or null. */
  private static launchOptFolder(launch: string): string | null {
    const token = launch.split(/\s+/)[0] ?? ''
    if (!token.startsWith('/opt/')) return null
    const segment = token.slice('/opt/'.length).split('/')[0] ?? ''
    if (!PACKAGE_NAME_PATTERN.test(segment) || segment.includes('..')) return null
    return segment
  }

  /** Conservative paths a user can remove manually for a manifest-less record. */
  private static manualCleanupPaths(app: TrackedApp): string[] {
    const paths = new Set<string>()
    const launch = app.launchCommand?.trim() ?? ''
    if (launch.length > 0) {
      const token = launch.split(/\s+/)[0] ?? ''
      if (token.startsWith('/') && !token.split('/').includes('..')) paths.add(token)
    }
    for (const binary of app.selectedBinaries) {
      const relative = binary.trim().replace(/^\/+/, '')
      if (relative.length === 0 || relative.split('/').includes('..')) continue
      paths.add(path.posix.join('/', relative))
    }
    return [...paths].sort(compareStrings)
  }

  /** Typed refusal for a manifest-less or incomplete root-placed record. */
  private static manifestMissingFailure(app: TrackedApp): InstallFailure {
    const cleanupPaths = InstallerService.manualCleanupPaths(app)
    const state = app.manifestIncomplete ? 'incomplete' : 'missing'
    const cleanup =
      cleanupPaths.length > 0
        ? `Remove the files it installed manually: ${cleanupPaths.join(', ')}.`
        : 'No installed file list is stored; remove any files it installed manually.'
    return new InstallFailure(
      `Cannot uninstall ${app.displayName}: its install manifest is ${state}, so the ` +
        `installed files cannot be removed safely. ${cleanup}`,
      { code: 'MANIFEST_MISSING' }
    )
  }

  /**
   * The `/opt/<name>` folder an appFolder install recorded as its `targetPath`.
   *
   * `installAppFolder` stores the destination the privileged extraction used,
   * so the folder is read straight from the record; the launch command is a
   * hint, never a source (removing a folder guessed from it could delete a
   * tree the install never created). The name must be one safe path segment
   * before it becomes an argument to the root-owned helper.
   */
  private static appFolderName(app: TrackedApp): string | null {
    const stored = app.targetPath?.trim() ?? ''
    if (!stored.startsWith('/opt/')) return null
    const segment = stored.slice('/opt/'.length)
    if (!PACKAGE_NAME_PATTERN.test(segment) || segment.includes('..')) return null
    return segment
  }

  /** Path of the file the last install replaced, or null when there is none. */
  private async binaryBackupPath(target: string): Promise<string | null> {
    const beside = `${target}.bak`
    if (await fileExists(beside)) return beside
    const dataDir = await this.appSupportDirectory()
    const appDataBackup = path.join(
      dataDir,
      'binary_backups',
      InstallerService.appDataBackupName(target)
    )
    return (await fileExists(appDataBackup)) ? appDataBackup : null
  }

  /**
   * Puts `backup` back at `target` and removes the consumed backup.
   *
   * On a writable target directory a sibling backup is renamed into place
   * (atomic, and its mode is preserved); a backup that lives elsewhere is
   * copied. When the target directory is not writable the backup is staged in
   * the app's private directory and moved into place by the helper's
   * `atomic-install`, one privileged call; the sibling backup itself is then
   * dropped with `binary-remove`.
   */
  private async restoreBinaryBackup(
    backup: string,
    target: string,
    targetDirWritable: boolean
  ): Promise<void> {
    const beside = backup === `${target}.bak`
    if (targetDirWritable && beside) {
      await fs.rename(backup, target)
      return
    }
    if (targetDirWritable) {
      await fs.copyFile(backup, target)
      await fs.chmod(target, 0o755)
      await fs.rm(backup, { force: true })
      return
    }

    const stagingDir = await this.stagingDir()
    const staging = path.join(
      stagingDir,
      `${path.basename(target)}.${process.pid}.${randomBytes(8).toString('hex')}.restore`
    )
    try {
      await fs.copyFile(backup, staging)
      await this.runPrivileged('atomic-install', [staging, target])
    } finally {
      await this.removeIfPresent(staging)
    }
    if (beside) {
      try {
        await this.runPrivileged('binary-remove', [backup])
      } catch (error) {
        // The binary is already restored; a leftover backup must not fail it.
        await this.log(
          'InstallerService',
          `Could not remove binary backup ${backup}: ${errorMessage(error)}`
        )
      }
    } else {
      await fs.rm(backup, { force: true })
    }
  }

  // --- launch ---------------------------------------------------------------

  /**
   * Resolves the command that actually launches `app`, or null when nothing on
   * this system can run it.
   *
   * ONE deterministic ladder, shared by {@link launchApp}, AppService's install
   * gate and {@link installPackage}. Every rung is a candidate that is CONFIRMED
   * usable before it is returned, so a stored path that no longer exists, or a
   * bundle entry without the execute bit, is skipped instead of being spawned
   * into an ENOENT/EACCES:
   *
   *  1. the stored `launchCommand` (a bare name must answer on PATH, an
   *     absolute path must be an existing executable file);
   *  2. the owning package's `.desktop` Exec, parsed, when it names a shipped,
   *     executable program;
   *  3. the package payload's executables, matched uniquely against the
   *     package/repo/display name;
   *  4. `which` over the plausible package names.
   *
   * The ladder runs for a null `launchCommand` too — that is the hermes-desktop
   * / tolaria case, where the stored command is absent but the package ships a
   * perfectly good entry point.
   */
  async resolveLaunchCommand(app: TrackedApp): Promise<string | null> {
    // 1. A stored command that still resolves wins, arguments and all.
    const stored = app.launchCommand
    if (stored != null && stored.trim().length > 0 && (await this.commandUsable(stored))) {
      return stored
    }

    const packageName =
      app.packageName != null && app.packageName.trim().length > 0 ? app.packageName.trim() : null
    return this.resolvePackageCommand(packageName, app)
  }

  /**
   * The ONE X_OK-verified package-resolution primitive, shared by the launch
   * path ({@link resolveLaunchCommand}) and the install-time resolver
   * ({@link resolvePackageLaunchCommand}, used by {@link installPackage}).
   *
   * The ladder is ordered and deterministic — the package's `.desktop` Exec
   * (parsed), then the package payload's executables, then `which` over the
   * plausible names — and every absolute candidate is confirmed an existing
   * EXECUTABLE file (X_OK), never a mere regular file. A self-contained `/opt`
   * bundle entry that carries no execute bit (the `/opt/Wave/waveterm` class) is
   * therefore skipped rather than persisted as a launch command.
   *
   * `app` supplies the repo/display name hints for the payload step; the install
   * gate has no tracked app and passes null. `packageName` may be null — that is
   * the hermes-desktop / tolaria case, where a stored command is absent and only
   * the PATH step remains.
   */
  private async resolvePackageCommand(
    packageName: string | null,
    app: TrackedApp | null
  ): Promise<string | null> {
    const env = this.launchEnvironment

    if (packageName != null) {
      const files = await env.packageFileList(packageName)

      // 2. The package's own desktop entry names its GUI entry point.
      for (const desktop of files.filter((file) => file.endsWith('.desktop'))) {
        const exec = await env.desktopExec(desktop)
        if (exec == null) continue
        const token = desktopExecToken(exec)
        if (token == null) continue
        if (path.isAbsolute(token)) {
          if (files.includes(token) && (await env.isExecutable(token))) return token
          continue
        }
        // A bare Exec token names a program the package must itself ship. A
        // wrapper such as `env` (from `Exec=env VAR=1 app %U`) names nothing the
        // package ships and is skipped, so it can never be launched as itself.
        const shipped = files.filter(
          (file) => path.isAbsolute(file) && path.basename(file) === token
        )
        const executable: string[] = []
        for (const candidate of shipped) {
          if (await env.isExecutable(candidate)) executable.push(candidate)
        }
        if (executable.length === 1) return executable[0]
      }

      // 3. No usable desktop entry: pick the package's own executable payload.
      const fromPayload = await this.packagePayloadCommand(files, app, packageName, env)
      if (fromPayload != null) return fromPayload
    }

    // 4. A plausible name that answers on PATH.
    for (const name of this.launchNameCandidates(app, packageName)) {
      if (await env.which(name)) return name
    }
    return null
  }

  /**
   * Whether a stored command is usable: an absolute (or slash-bearing) path
   * must be an existing executable file, a bare name must answer on PATH. A
   * command may carry arguments (`code --no-sandbox`), so the executable token
   * is checked when the whole string is not itself a path.
   */
  private async commandUsable(command: string): Promise<boolean> {
    const trimmed = command.trim()
    if (trimmed.length === 0) return false
    const env = this.launchEnvironment
    if (trimmed.includes('/')) {
      if (await env.isExecutable(trimmed)) return true
      const token = trimmed.split(/\s+/)[0]
      return token !== trimmed && (await env.isExecutable(token))
    }
    const name = trimmed.split(/\s+/)[0]
    return (await env.which(name)) != null
  }

  /**
   * The package's own executable, chosen from the executables its payload
   * ships. Shared libraries (`.so...`), data files (any basename with a dot)
   * and the Chromium bundle helpers are excluded. A single candidate is the
   * answer; several are disambiguated by matching the basename against the
   * package name, repo name and display name — never guessed.
   */
  private async packagePayloadCommand(
    files: readonly string[],
    app: TrackedApp | null,
    packageName: string,
    env: LaunchEnvironment
  ): Promise<string | null> {
    const candidates: string[] = []
    for (const file of files) {
      if (!path.isAbsolute(file)) continue
      const basename = path.basename(file)
      if (basename.length === 0 || basename.includes('.')) continue
      if (OPT_BUNDLE_HELPERS.has(basename)) continue
      if (await env.isExecutable(file)) candidates.push(file)
    }

    if (candidates.length === 0) return null
    if (candidates.length === 1) return candidates[0]

    const wanted = new Set<string>()
    const hints =
      app != null
        ? [packageName, app.repoName, app.displayName.split(/\s+/)[0] ?? '']
        : [packageName]
    for (const value of hints) {
      const normalized = normalizeExecutableName(value)
      if (normalized.length > 0) wanted.add(normalized)
    }
    const matches = candidates.filter((candidate) =>
      wanted.has(normalizeExecutableName(path.basename(candidate)))
    )
    return matches.length === 1 ? matches[0] : null
  }

  /**
   * The plausible bare command names, in ladder order: the repo name, its
   * lowercase form, the package name, then the display name's first token.
   * The `.desktop` Exec is deliberately absent: a bare Exec token is matched
   * against the package payload in step 2 instead, so a launcher wrapper such
   * as `env` can never be returned as the command itself.
   */
  private launchNameCandidates(app: TrackedApp | null, packageName: string | null): string[] {
    const names: string[] = []
    const add = (value: string | null | undefined): void => {
      const name = value?.trim()
      if (name != null && name.length > 0 && !names.includes(name)) names.push(name)
    }
    if (app != null) {
      add(app.repoName)
      add(app.repoName.toLowerCase())
    }
    add(packageName)
    if (app != null) add(app.displayName.split(/\s+/)[0])
    return names
  }

  /**
   * Launches `app` through the ladder and returns the command that was used.
   *
   * The ladder resolves a usable command for both a null and a non-null stored
   * `launchCommand`; if it finds none the launch fails with a clear message
   * rather than spawning a guess into an ENOENT/EACCES. An old AppImage with no
   * stored path falls back to the app-images directory.
   */
  async launchApp(app: TrackedApp): Promise<string | null> {
    const command = await this.resolveLaunchCommand(app)
    if (command != null) {
      await this.startDetached(command)
      return command
    }

    if (app.installType === InstallType.appImage && app.installedVersion != null) {
      // Fallback for old AppImages without a stored path.
      const appImageDir = await this.appImageDir()
      const entries = await fs.readdir(appImageDir)
      for (const entry of entries) {
        if (entry.toLowerCase().includes(app.repoName.toLowerCase())) {
          const fallback = path.join(appImageDir, entry)
          await this.startDetached(fallback)
          return fallback
        }
      }
      throw new Error('Could not find AppImage to launch')
    }

    throw new Error(`Could not launch ${app.repoName}: no executable could be resolved`)
  }

  async launchDebPackage(pkg: TrackedDebPackage): Promise<void> {
    if (pkg.launchCommand != null) {
      await this.startDetached(pkg.launchCommand)
    } else {
      try {
        await this.startDetached(pkg.name)
      } catch (error) {
        throw new Error(`Could not launch ${pkg.name}: ${errorMessage(error)}`, { cause: error })
      }
    }
  }

  /**
   * Starts `command` detached, resolving once the child has spawned and
   * rejecting if it cannot be spawned (e.g. the executable is missing) or dies
   * immediately with a non-zero exit.
   *
   * A launch command may be a bare executable path that itself contains spaces
   * (e.g. `/opt/My App/bin/app`), or a command with arguments (e.g.
   * `code --no-sandbox`). Splitting on whitespace would corrupt the former, so
   * the whole string is used verbatim when the launch environment reports it as
   * an executable file; otherwise it is split into executable + arguments.
   * Both output streams are drained so a chatty child cannot deadlock once the
   * pipe buffer fills up, and stderr is kept so a fast failure can report why.
   *
   * A process that spawns successfully but exits non-zero within a short grace
   * window (e.g. a missing shared library) is a failed launch, not a detached
   * success, so it rejects with the exit code and the captured stderr. An exit
   * 0 inside the window resolves (a legitimately fast CLI is not an error), as
   * does a child still running when the window closes, which is then unref'd.
   */
  private async startDetached(command: string): Promise<void> {
    const trimmed = command.trim()
    if (trimmed.length === 0) {
      throw new Error('Cannot launch: empty launch command')
    }
    let executable: string
    let args: string[]
    if (await this.launchEnvironment.isExecutable(trimmed)) {
      executable = trimmed
      args = []
    } else {
      const parts = trimmed.split(/\s+/)
      executable = parts[0]
      args = parts.slice(1)
    }
    const child = this.spawnDetached(executable, args, {
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe']
    })
    child.stdout?.on('data', () => {})
    let stderr = ''
    child.stderr?.on('data', (chunk: Buffer | string) => {
      stderr += chunk.toString()
    })
    await new Promise<void>((resolve, reject) => {
      let settled = false
      let timer: ReturnType<typeof setTimeout> | null = null
      const settle = (fn: () => void): void => {
        if (settled) return
        settled = true
        if (timer != null) clearTimeout(timer)
        fn()
      }
      child.once('spawn', () => {
        // Give the child a short window to fail; a still-running process is
        // treated as launched and detached. A settle may already have happened
        // (e.g. an exit emitted before spawn), in which case do nothing.
        if (settled) return
        timer = setTimeout(() => {
          settle(() => {
            child.unref()
            resolve()
          })
        }, this.launchExitGraceMs)
      })
      child.once('exit', (code) => {
        settle(async () => {
          if (code === 0) {
            resolve()
            return
          }
          // A dead child's stderr reaches EOF, so wait for it to flush before
          // reporting: 'data' events buffered when 'exit' fires are still queued
          // and would otherwise truncate the captured detail.
          await whenStdioEnded(child.stderr)
          const detail = stderr.trim()
          const cause = code === null ? 'terminated by a signal' : `exited with code ${code}`
          reject(
            new Error(
              `Could not launch ${executable}: ${cause}` +
                `${detail.length > 0 ? `: ${detail}` : ''}`
            )
          )
        })
      })
      child.once('error', (error) => {
        settle(() => {
          reject(
            new Error(`Could not launch ${executable}: ${errorMessage(error)}`, { cause: error })
          )
        })
      })
    })
  }

  // --- asset identification -------------------------------------------------

  /**
   * Returns the install type for `filename`, or null when it is not something
   * this app can install.
   */
  identifyAssetType(
    filename: string,
    options: { readonly app?: TrackedApp | null } = {}
  ): InstallType | null {
    const lower = filename.toLowerCase()
    // Package formats are checked first so they keep winning over the generic
    // binary fallback below.
    if (lower.endsWith('.deb')) return InstallType.deb
    if (lower.endsWith('.rpm')) return InstallType.rpm
    if (lower.endsWith('.appimage')) return InstallType.appImage
    if (lower.endsWith('.flatpak')) return InstallType.flatpak
    if (lower.endsWith('.snap')) return InstallType.snap
    if (ARCHIVE_SUFFIXES.some((suffix) => lower.endsWith(suffix))) {
      // Archives are listed as appFolder even when they hold a single binary:
      // only the contents can tell, and identifyAssetType must stay synchronous
      // and file-read free. inspectArchive reclassifies at install time.
      return InstallType.appFolder
    }
    // An extension-less asset name carries no format information, so "has no
    // dot" is not evidence of anything. Require positive evidence instead: a
    // platform token in the name, or the name being the executable we expect
    // for this app. A name with an unrecognised extension is never a binary.
    const basename = lower.split('/').pop() ?? lower
    // Hidden files and documentation/metadata names are never binaries.
    if (basename.startsWith('.')) return null
    if (NON_BINARY_BASENAMES.has(basename)) return null
    // Dotted arch-suffixed binaries (e.g. `prock.x86_64`): a trailing
    // platform token from the closed set is the binary signal. The stem must
    // otherwise be extensionless and not denylisted, so metadata such as
    // `latest.json` or `latest.x86_64` still returns null. The signal is
    // evaluated through hasBinaryNameSignal on the hyphen-joined stem+token
    // (`basename` is already lowercased, so the match is case-insensitive),
    // keeping a single binary-name rule.
    const archSuffix = basename.match(/^(.+)\.(x86_64|x86-64|amd64|aarch64|arm64)$/)
    if (archSuffix != null) {
      const stem = archSuffix[1]
      if (
        stem.length > 0 &&
        !stem.includes('.') &&
        !stem.startsWith('.') &&
        !NON_BINARY_BASENAMES.has(stem) &&
        hasBinaryNameSignal(`${stem}-${archSuffix[2]}`, options.app ?? null)
      ) {
        return InstallType.binary
      }
      return null
    }
    if (!basename.includes('.')) {
      return hasBinaryNameSignal(basename, options.app ?? null) ? InstallType.binary : null
    }
    return null
  }

  /**
   * Inspects a downloaded archive and reports the install flow it fits plus the
   * executable binaries it ships.
   *
   * This is the authoritative classification that `identifyAssetType` cannot
   * make from a filename: a `.zip` of one ELF executable is a `binary` install,
   * while a `.zip` holding directories, symlinks or data files is an
   * `appFolder`. The tar family is always `appFolder`. The archive is extracted
   * into a throwaway temp dir — the same tools the install itself uses — so
   * entries are judged as real filesystem entries, where symlinks, execute bits
   * and ELF magic are all observable.
   *
   * Never throws: a corrupt, encrypted or unreadable archive (or a missing
   * extractor) is reported as `appFolder` with no binaries, the conservative
   * fallback.
   */
  async inspectArchive(filePath: string): Promise<ArchiveInspectionResult> {
    let tempDir: string | null = null
    try {
      tempDir = await fs.mkdtemp(path.join(tmpdir(), 'autopacx_inspect_'))
      await this.extractArchive(filePath, tempDir)
      const entries = await listExtractedEntries(tempDir)
      const binaries = await this.collectBinaries(entries)

      // REQ-011: a zip is a `binary` only when EVERY entry is a regular,
      // non-documentation executable; one directory, symlink or data file makes
      // it an application folder.
      const isZip = filePath.toLowerCase().endsWith('.zip')
      const everyEntryIsBinary =
        isZip &&
        entries.length > 0 &&
        entries.every((entry) => entry.regularFile) &&
        binaries.length === entries.length

      return {
        installType: everyEntryIsBinary ? InstallType.binary : InstallType.appFolder,
        binaries
      }
    } catch {
      return { installType: InstallType.appFolder, binaries: [] }
    } finally {
      if (tempDir != null) {
        try {
          await fs.rm(tempDir, { recursive: true, force: true })
        } catch {
          // Best effort: inspection result must not fail on cleanup.
        }
      }
    }
  }

  /**
   * Sorted archive-relative paths of the executable binaries among `entries`.
   * Shared by the archive classifier and the appFolder install, so both agree
   * on exactly what counts as an installable binary.
   */
  private async collectBinaries(entries: readonly ExtractedEntry[]): Promise<string[]> {
    const binaries: string[] = []
    for (const entry of entries) {
      if (!entry.regularFile) continue
      if (NON_BINARY_BASENAMES.has(path.basename(entry.relativePath).toLowerCase())) continue
      if (entry.executable || (await this.isElf(entry.absolutePath))) {
        binaries.push(entry.relativePath)
      }
    }
    return binaries.sort(compareStrings)
  }

  // --- launch command resolution -------------------------------------------

  /**
   * The install-time launch-command resolver: derives the command for a
   * just-installed package from its payload.
   *
   * It is a thin wrapper over the ONE shared resolution primitive
   * ({@link resolvePackageCommand}) — the same X_OK-verified ladder the launch
   * path uses — so an install can never persist a command the launch path would
   * reject (a shipped-but-not-executable `/opt` bundle entry, say). There is no
   * tracked app at install time, so only the package name drives the payload
   * disambiguation.
   */
  private async resolvePackageLaunchCommand(packageName: string | null): Promise<string | null> {
    if (packageName == null || packageName.length === 0) return null
    try {
      return await this.resolvePackageCommand(packageName, null)
    } catch (error) {
      await this.log(
        'InstallerService',
        `Could not derive a launch command for ${packageName}: ${errorMessage(error)}`
      )
      return null
    }
  }

  // --- privileged execution -------------------------------------------------

  /**
   * Runs one deb/apt helper verb while holding the shared apt queue.
   *
   * The deb verbs all contend on the machine-wide dpkg lock-frontend, so they
   * are serialised through the same queue the pacstall service uses. The slot is
   * acquired and released per call: an auto-update batch that installs several
   * packages takes the slot once per package, never across the whole batch. A
   * waiter behind a long install fails with a retryable {@link AptQueueTimeoutError}.
   * `runPrivileged`'s apt-lock retry runs inside this slot, so no other package
   * operation can interleave between its attempts.
   */
  private runQueuedApt(verb: HelperVerb, args: readonly string[]): Promise<void> {
    return this.aptQueue.run(() => this.runPrivileged(verb, args))
  }

  /**
   * Runs one helper verb as root.
   *
   * The argv is always `pkexec <helper> <verb> <args...>`; `pkexec` is never
   * asked to run a shell, `cp`, `rm` or a package manager directly. If the
   * helper is not installed (dev/unpackaged run) this fails with a clear error
   * instead of falling back to a generic root command.
   *
   * A failure that names the apt/dpkg lock (`Could not get lock` or
   * `lock-frontend`) is retried after [2,4,8,8]s. The queued deb verbs call
   * this from inside `aptQueue.run`, so those retries hold the slot for their
   * whole backoff; a non-lock failure is never retried.
   */
  private async runPrivileged(
    verb: HelperVerb,
    args: readonly string[],
    options?: PrivilegedRunOptions
  ): Promise<void> {
    const helper = this.privilegedHelperPath
    if (!(await this.helperInstalled())) {
      throw new Error(
        `Privileged helper not found at ${helper}. AutoPacX must be installed ` +
          'from its package so the root-owned helper and polkit policy are present; ' +
          'running from a source checkout cannot perform privileged installs.'
      )
    }

    const printable = `pkexec ${helper} ${verb} ${args.join(' ')}`

    // Log the command before it runs, so the in-app log viewer shows what was
    // attempted even if the command then fails.
    await this.log('InstallerService', `Running privileged command: ${printable}`)

    let result: ProcessResult
    try {
      result = await runWithAptLockRetry(
        () => this.privilegedProcessRunner('pkexec', [helper, verb, ...args], options),
        {
          delay: this.aptLockRetryDelay,
          onRetry: ({ attempt, waitMs }) =>
            this.log(
              'InstallerService',
              `apt/dpkg lock busy; retry ${attempt} in ${waitMs} ms: ${printable}`
            )
        }
      )
    } catch (error) {
      await this.log('InstallerService', `Failed to run privileged command: ${errorMessage(error)}`)
      throw new Error(`Failed to run privileged command: ${errorMessage(error)}`, { cause: error })
    }

    // Checked outside the try so a failing command is not wrapped twice.
    if (result.exitCode !== 0) {
      // apt writes the actionable diagnosis to stdout and only terse "E:" lines
      // to stderr. Surface both, stdout first, so the message reads in the same
      // order the command actually produced it.
      const stdout = result.stdout.trim()
      const stderr = result.stderr.trim()
      const details = [stdout, stderr].filter((part) => part.length > 0).join('\n')
      await this.log(
        'InstallerService',
        `Privileged command failed (exit code ${result.exitCode}): ${printable}`,
        { stdout, stderr }
      )
      throw new Error(
        `Command failed (exit code ${result.exitCode})${details.length > 0 ? `: ${details}` : ''}`
      )
    }

    await this.log('InstallerService', `Privileged command succeeded: ${printable}`)
  }

  /** Removes the downloaded file once it has been installed successfully. */
  private async deleteTempDownload(filePath: string): Promise<void> {
    this.downloadedFiles.delete(path.resolve(filePath))
    try {
      if (await fileExists(filePath)) await fs.rm(filePath, { force: true })
    } catch (error) {
      // Cleanup is best effort: never fail an install that already succeeded.
      await this.log(
        'InstallerService',
        `Could not remove temporary download ${filePath}: ${errorMessage(error)}`
      )
    }
  }
}

/** Streaming SHA-256 of a file, used for the pre-install TOCTOU re-check. */
async function sha256File(filePath: string): Promise<string> {
  const handle = await fs.open(filePath, 'r')
  try {
    const hash = createHash('sha256')
    const buffer = Buffer.alloc(64 * 1024)
    let position = 0
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, position)
      if (bytesRead === 0) break
      hash.update(buffer.subarray(0, bytesRead))
      position += bytesRead
    }
    return hash.digest('hex')
  } finally {
    await handle.close()
  }
}

/** Locale-independent string ordering, so sorted choices never depend on the host. */
function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

/** Number of non-empty path segments (`/` is 0, `/usr` is 1). */
function directoryDepth(candidate: string): number {
  return candidate.split('/').filter((segment) => segment.length > 0).length
}

/**
 * Rewrites a shipped desktop entry (REQ-032): the first `Exec=` line becomes
 * `execLine`, every `TryExec=` line is dropped, and every other line is kept
 * verbatim. When the entry has no `Exec=` line, one is inserted directly after
 * the `[Desktop Entry]` header.
 */
function rewriteDesktopEntry(content: string, execLine: string): string {
  const kept: string[] = []
  let replaced = false
  for (const line of content.split('\n')) {
    if (line.startsWith('TryExec=')) continue
    if (!replaced && line.startsWith('Exec=')) {
      kept.push(execLine)
      replaced = true
      continue
    }
    kept.push(line)
  }
  if (!replaced) {
    const header = kept.findIndex((line) => line.trim() === '[Desktop Entry]')
    kept.splice(header >= 0 ? header + 1 : 0, 0, execLine)
  }
  return kept.join('\n')
}

/**
 * Lists every entry extracted under `root`, recording what the archive
 * classifier needs: whether it is a regular file (not a directory or symlink,
 * both of which are recorded so a zip can reject them) and whether its mode
 * carries an execute bit. Paths are relative to `root` with the platform
 * separator, which is `/` on the supported platform.
 */
async function listExtractedEntries(
  root: string,
  current: string = root
): Promise<ExtractedEntry[]> {
  const found: ExtractedEntry[] = []
  let entries
  try {
    entries = await fs.readdir(current, { withFileTypes: true })
  } catch {
    return found
  }
  for (const entry of entries) {
    const absolutePath = path.join(current, entry.name)
    const relativePath = path.relative(root, absolutePath)
    if (entry.isDirectory()) {
      found.push({ relativePath, absolutePath, regularFile: false, executable: false })
      found.push(...(await listExtractedEntries(root, absolutePath)))
      continue
    }
    let executable = false
    if (entry.isFile()) {
      try {
        executable = ((await fs.stat(absolutePath)).mode & 0o111) !== 0
      } catch {
        // An entry whose mode cannot be read counts as not executable.
      }
    }
    found.push({ relativePath, absolutePath, regularFile: entry.isFile(), executable })
  }
  return found
}

/**
 * Lists regular files under `root` whose relative path has at most `maxDepth`
 * components, following the same depth rule as Dart's `_locatePayload`.
 * Symlinks are not followed (`followLinks: false` in the original).
 */
async function listFilesWithinDepth(root: string, maxDepth: number): Promise<string[]> {
  const files: string[] = []

  async function walk(dir: string, depth: number): Promise<void> {
    let entries
    try {
      entries = await fs.readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) {
        if (depth < maxDepth) await walk(full, depth + 1)
        continue
      }
      if (!entry.isFile()) continue
      if (path.relative(root, full).split(path.sep).length > maxDepth) continue
      files.push(full)
    }
  }

  await walk(root, 1)
  return files
}
