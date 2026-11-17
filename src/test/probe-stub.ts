// SPDX-License-Identifier: MIT
// Copyright (c) 2024 PlebOne

/**
 * In-process replacement for `node:child_process.spawn`, installed into every
 * vitest worker by `src/test/setup-process-runner.ts`.
 *
 * Why: the probe suites reach real `dpkg-query` / `dpkg -S` / `which` / `stat`
 * calls, and a single `dpkg -S` scans the whole package file database — ~400 MB
 * RSS and up to ~30 s here (see
 * docs/plans/20261117-app-install-investigation/diagnosis/oom-probes.md). A
 * suite that fans those out can push a developer machine into the OOM killer,
 * and its results depend on packages that happen to be installed.
 *
 * Everything is answered in-process and recorded in a run-scoped ledger, with
 * one narrow exception: the archive/permission utilities below still fork, so
 * the install suites keep exercising real `tar`/`unzip` extraction and real
 * `chmod` on temp files. Those touch only the paths they are given — no package
 * database scan, no privileged helper — and every fork is logged with mode
 * `real`, so the guard can prove no *probe* ever took that path.
 */
import { EventEmitter } from 'node:events'
import { appendFileSync, readFileSync } from 'node:fs'
import { stat as statPath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
// No `node:child_process` import, static or type-only, may live in this module:
// `src/test/setup-process-runner.ts` imports it from inside the
// `vi.mock('node:child_process')` factory, and a module that re-enters the
// mocked module there blocks the worker forever. Node's real functions arrive
// as values through `installRealProcessApis` instead.
import type { FixtureArchiveSpec } from './fixture-files'

/**
 * How a `fixture` option is turned into a file on disk.
 *
 * Injected by `src/test/setup-process-runner.ts` once the mock factory has
 * returned: `./fixture-files` imports `node:child_process`, so it cannot be
 * reached from the factory's import graph (see the note on imports above).
 */
export type FixtureWriter = (spec: FixtureArchiveSpec) => {
  readonly archivePath: string
  readonly tarPath: string
  readonly compressor: string | null
  compress(): void
}

let writeFixtureArchive: FixtureWriter | null = null

/** Called once by the setup file, after the module mock is installed. */
export function installFixtureWriter(writer: FixtureWriter): void {
  writeFixtureArchive = writer
}

/** Overrides the ledger path; `globalSetup` truncates it once per test run. */
export const PROBE_LEDGER_ENV = 'AUTOPACX_PROBE_LEDGER'

/** Property stamped on the stub function so the guard test can identify it. */
export const SPAWN_STUB_MARKER = 'autopacxTestSpawnStub'

/**
 * The `node:child_process` exports `src/test/setup-process-runner.ts` replaces.
 *
 * `spawn` covers the production probe paths; the rest are here because a suite
 * (or a dependency) can reach the OS through any of them, and installer tests
 * used real `execFileSync` to build archives. All five now funnel through this
 * file's ledger, so "no real system probe" is a property of the whole module
 * rather than of one function nobody bypassed by accident.
 */
export const STUBBED_CHILD_PROCESS_APIS = [
  'spawn',
  'exec',
  'execFile',
  'execFileSync',
  'spawnSync',
  'fork'
] as const

export type StubbedChildProcessApi = (typeof STUBBED_CHILD_PROCESS_APIS)[number]

/**
 * Fixture utilities allowed to spawn for real.
 *
 * They read or write only the paths the caller passes, so a suite can build a
 * real `.tar.gz`/`.zip` and install a real payload. No system database is
 * scanned and nothing runs as root.
 */
export const REAL_FIXTURE_TOOLS: ReadonlySet<string> = new Set([
  'tar',
  'unzip',
  'zip',
  'gzip',
  'xz',
  'zstd',
  'bzip2',
  'chmod'
])

/** How a recorded attempt was answered. */
export type ProbeMode = 'stub' | 'real'

/** One recorded `spawn` attempt: what was asked for, and how it was answered. */
export interface ProbeLedgerEntry {
  readonly executable: string
  readonly args: readonly string[]
  readonly mode: ProbeMode
}

/** A canned process result, mirroring the fields the callers read. */
interface FakeProcessResult {
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
}

/** The subset of `ChildProcess` the production callers touch. */
interface FakeChild extends EventEmitter {
  stdout: PassThrough
  stderr: PassThrough
  kill(signal?: string): boolean
  unref(): void
}

/**
 * The real spawner, handed over by the setup file's module mock.
 *
 * Typed structurally rather than as `typeof import('node:child_process').spawn`:
 * a type-only import still pulls the module into this file's import graph, which
 * is the deadlock described at the top of the file.
 */
export type RealSpawn = (
  command: string,
  args: readonly string[],
  options?: unknown
) => RealChildProcess

/** The slice of `ChildProcess` a fixture fork needs. */
interface RealChildProcess {
  stdout?: NodeJS.ReadableStream | null
  stderr?: NodeJS.ReadableStream | null
  once(event: 'error', listener: () => void): unknown
  once(event: 'close', listener: (code: number | null) => void): unknown
}

/** Same shape for the un-mocked `execFileSync`, returning its raw bytes. */
export type RealExecFileSync = (
  file: string,
  args: readonly string[],
  options?: { maxBuffer?: number }
) => unknown

/** Node's real functions. */
let realSpawner: RealSpawn | null = null
let realExecFileSync: RealExecFileSync | null = null

/**
 * Called once by `src/test/setup-process-runner.ts` with the un-mocked process
 * APIs, before any test imports the stubs.
 */
export function installRealProcessApis(apis: {
  spawn: RealSpawn
  execFileSync: RealExecFileSync
}): void {
  realSpawner = apis.spawn
  realExecFileSync = apis.execFileSync
}

/**
 * Ledger path for one test run: keyed by the run's main process id so two
 * vitest invocations in this checkout (a developer shell plus an agent's scoped
 * run) cannot truncate or interleave each other's call log.
 */
export function probeLedgerPathForRun(pid: number = process.pid): string {
  return join(tmpdir(), `autopacx-probe-ledger-${pid}.jsonl`)
}

/** Ledger path shared by every worker of the current run. */
export function probeLedgerPath(): string {
  return process.env[PROBE_LEDGER_ENV] ?? probeLedgerPathForRun()
}

/** Appends one attempt. Diagnostics only: a ledger write must never fail a test. */
function recordProbeAttempt(executable: string, args: readonly string[], mode: ProbeMode): void {
  const entry: ProbeLedgerEntry = { executable, args: [...args], mode }
  try {
    appendFileSync(probeLedgerPath(), `${JSON.stringify(entry)}\n`)
  } catch {
    // A read-only temp dir must not turn a probe into a test failure.
  }
}

/** Reads every attempt recorded so far in this run, oldest first. */
export function readProbeLedger(): ProbeLedgerEntry[] {
  let raw: string
  try {
    raw = readFileSync(probeLedgerPath(), 'utf8')
  } catch {
    return []
  }

  const entries: ProbeLedgerEntry[] = []
  for (const line of raw.split('\n')) {
    if (line.trim().length === 0) continue
    try {
      const parsed = JSON.parse(line) as { executable?: unknown; args?: unknown; mode?: unknown }
      if (typeof parsed.executable !== 'string' || !Array.isArray(parsed.args)) continue
      entries.push({
        executable: parsed.executable,
        args: parsed.args.filter((arg): arg is string => typeof arg === 'string'),
        mode: parsed.mode === 'real' ? 'real' : 'stub'
      })
    } catch {
      // A partially written line is skipped rather than failing the reader.
    }
  }
  return entries
}

/** True when `value` is the stub installed by the setup file, not Node's spawn. */
export function isSpawnStub(value: unknown): boolean {
  return (
    typeof value === 'function' &&
    (value as unknown as Record<string, unknown>)[SPAWN_STUB_MARKER] === true
  )
}

/** True when `value` is one of the stubs this module installs. */
export function isStub(value: unknown): boolean {
  return isSpawnStub(value)
}

/**
 * Split Node's flexible argument shape into `(command, args)` for the APIs that
 * take an argv array: `(file, args, options?, callback?)` and the
 * `(file, options, callback?)` shorthand both reduce to the same pair.
 */
function commandAndArgs(
  first: unknown,
  second?: unknown
): { command: string; args: readonly string[] } {
  const command = typeof first === 'string' ? first : String(first)
  return Array.isArray(second)
    ? { command, args: second.map((value) => String(value)) }
    : { command, args: [] }
}

/** Callback form accepted by `exec`, `execFile` and `fork`'s error path. */
type NodeCallback = (error: (Error & { code?: number }) | null, result?: unknown) => void

/** The last argument, when it is the callback. */
function takeCallback(rest: unknown[]): NodeCallback | null {
  const last = rest[rest.length - 1]
  return typeof last === 'function' ? (last as NodeCallback) : null
}

/**
 * Deterministic answer for a stubbed command.
 *
 * `stat -c '%u %g %a' <path>` is the only probe whose answer the suites assert
 * on (writable/read-only directories), so it is emulated from the real
 * filesystem instead of canned. Every package probe answers "nothing installed,
 * not package-owned": `dpkg-query`, `dpkg -S`, `dpkg -L`, `rpm` and `which` exit
 * non-zero, which is the neutral answer the services already treat as unknown.
 */
async function fakeProcessResult(
  executable: string,
  args: readonly string[]
): Promise<FakeProcessResult> {
  if (executable === 'stat' && args[0] === '-c' && args.length >= 3) {
    const target = args[args.length - 1]
    try {
      const info = await statPath(target)
      const mode = (info.mode & 0o7777).toString(8)
      return { exitCode: 0, stdout: `${info.uid} ${info.gid} ${mode}\n`, stderr: '' }
    } catch {
      return { exitCode: 1, stdout: '', stderr: `stat: cannot stat '${target}'` }
    }
  }

  return { exitCode: 1, stdout: '', stderr: '' }
}

function fakeSpawn(executable: string, args: readonly string[] = []): FakeChild {
  const child = new EventEmitter() as FakeChild
  child.stdout = new PassThrough()
  child.stderr = new PassThrough()
  child.kill = () => true
  child.unref = () => {}

  // Answer on a later tick: callers attach their listeners synchronously after
  // spawn returns, exactly as they do with a real child.
  void fakeProcessResult(executable, args).then((result) => {
    if (result.stdout.length > 0) child.stdout.write(result.stdout)
    if (result.stderr.length > 0) child.stderr.write(result.stderr)
    child.stdout.end()
    child.stderr.end()
    child.emit('close', result.exitCode)
  })

  return child
}

/**
 * Drop-in replacement for `node:child_process.spawn`. Exported as the stub
 * reference the setup file's module mock hands to every importer.
 */
export const spawnStub = (() => {
  const stub = (executable: string, args: readonly string[] = [], options?: unknown) => {
    if (realSpawner !== null && REAL_FIXTURE_TOOLS.has(executable)) {
      recordProbeAttempt(executable, args, 'real')
      return realSpawner(executable, [...args], options) as unknown as FakeChild
    }
    recordProbeAttempt(executable, args, 'stub')
    return fakeSpawn(executable, args)
  }
  Object.defineProperty(stub, SPAWN_STUB_MARKER, { value: true })
  return stub as unknown as SpawnSignature
})()
type SpawnSignature = (
  command: string,
  argsOrOptions?: unknown,
  options?: unknown
) => FakeChild

/** Runtime form of the stub marker, shared by every stub below. */
function markStub(stub: object): void {
  Object.defineProperty(stub, SPAWN_STUB_MARKER, { value: true })
}

/** Runs a command for real and collects its output, for the `*Sync` stubs. */
function runRealSync(executable: string, args: readonly string[]): Buffer {
  const real = realExecFileSync
  if (real === null) return Buffer.alloc(0)
  return real(executable, [...args], { maxBuffer: 256 * 1024 * 1024 }) as Buffer
}

/**
 * Answers an `exec`/`execFile` call: forks allowlisted fixture tools for real,
 * otherwise reports the same neutral result the spawn stub gives. The answer is
 * delivered asynchronously through `callback`, as Node does.
 */
function settle(
  executable: string,
  args: readonly string[],
  callback: NodeCallback | null,
  onChild?: (child: FakeChild) => void
): FakeChild {
  const child = new EventEmitter() as FakeChild
  child.stdout = new PassThrough()
  child.stderr = new PassThrough()
  child.kill = () => true
  child.unref = () => {}
  onChild?.(child)

  const real = realSpawner !== null && REAL_FIXTURE_TOOLS.has(executable)
  recordProbeAttempt(executable, args, real ? 'real' : 'stub')

  void (async () => {
    const result = real
      ? await runReal(executable, args)
      : await fakeProcessResult(executable, args)
    if (result.stdout.length > 0) child.stdout.write(result.stdout)
    if (result.stderr.length > 0) child.stderr.write(result.stderr)
    child.stdout.end()
    child.stderr.end()

    if (callback !== null) {
      const error =
        result.exitCode === 0
          ? null
          : Object.assign(new Error(`Command failed: ${executable}`), {
              code: result.exitCode
            })
      callback(error, { stdout: result.stdout, stderr: result.stderr })
    } else if (result.exitCode !== 0) {
      child.emit('error', new Error(`Command failed: ${executable}`))
    }
    child.emit('close', result.exitCode)
  })()

  return child
}

/** Real child output, collected before `settle` answers. */
async function runReal(executable: string, args: readonly string[]): Promise<FakeProcessResult> {
  const spawner = realSpawner
  if (spawner === null) return { exitCode: 1, stdout: '', stderr: '' }
  return await new Promise<FakeProcessResult>((resolve) => {
    const child = spawner(executable, [...args], { stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8')
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8')
    })
    child.once('error', () => resolve({ exitCode: 1, stdout, stderr }))
    child.once('close', (code) => resolve({ exitCode: code ?? 0, stdout, stderr }))
  })
}

/**
 * Call signatures for the stubs.
 *
 * Deliberately loose: the point is that a suite (or a dependency) importing any
 * of these gets a function that exists and is marked as a stub, not that the
 * overload set matches Node's byte for byte. The real typed surface stays with
 * `node:child_process`, which this file must not import (see the note above).
 */
type ExecCallback = (error: Error | null, stdout: string, stderr: string) => void
type ExecSignature = (
  command: string,
  optionsOrCallback?: unknown,
  callback?: ExecCallback
) => FakeChild
type ExecFileSignature = (
  file: string,
  argsOrOptions?: unknown,
  optionsOrCallback?: unknown,
  callback?: ExecCallback
) => FakeChild
type ExecFileSyncSignature = (
  file: string,
  argsOrOptions?: unknown,
  options?: unknown
) => string | Buffer
interface SpawnSyncResult {
  readonly pid: number
  readonly output: readonly [string | Buffer, unknown, string]
  readonly stdout: string | Buffer
  readonly stderr: string | Buffer
  readonly status: number
  readonly signal: string | null
}
type SpawnSyncSignature = (
  file: string,
  argsOrOptions?: unknown,
  options?: unknown
) => SpawnSyncResult
type ForkSignature = (
  modulePath: string | URL,
  argsOrOptions?: unknown,
  optionsOrCallback?: unknown,
  callback?: ExecCallback
) => FakeChild

/**
 * Drop-in replacement for `node:child_process.exec`. The command string goes
 * through a shell in Node, so it is rejected rather than parsed: no test needs
 * it and a shell would be a second way to reach the OS unnoticed.
 */
export const execStub = ((command: unknown, ...rest: unknown[]) => {
  const callback = takeCallback(rest)
  const commandText = typeof command === 'string' ? command : String(command)
  recordProbeAttempt(commandText, [], 'stub')
  const child = settle('sh', ['-c', commandText], callback)
  return child as unknown as FakeChild
}) as unknown as ExecSignature
markStub(execStub)

/**
 * Drop-in replacement for `node:child_process.execFile`. Allowlisted fixture
 * tools still fork for real; everything else is answered in-process.
 */
export const execFileStub = ((file: unknown, ...rest: unknown[]) => {
  const callback = takeCallback(rest)
  const { command, args } = commandAndArgs(file, rest[0])
  const child = settle(command, args, callback)
  return child as unknown as FakeChild
}) as unknown as ExecFileSignature
markStub(execFileStub)

/**
 * Drop-in replacement for `node:child_process.execFileSync`.
 *
 * Allowlisted tools fork for real, which is how the install suites still build
 * and test real archives. A call carrying a `fixture` option gets a generated,
 * content-addressed archive back instead (see `./fixture-files`), so a suite no
 * longer has to fork `tar` or `zip` to make one. Any other command is refused
 * loudly: a synchronous stub cannot fabricate a plausible result, and quietly
 * returning one would let an install test pass for the wrong reason.
 */
export const execFileSyncStub = ((
  file: unknown,
  ...rest: unknown[]
) => {
  const { command, args } = commandAndArgs(file, rest[0])
  const options = (Array.isArray(rest[0]) ? rest[1] : rest[0]) as
    { fixture?: FixtureArchiveSpec; encoding?: string } | undefined

  if (options?.fixture !== undefined) {
    recordProbeAttempt(command, args, 'stub')
    return asOutput(writeFixture(options.fixture), options.encoding)
  }
  if (realSpawner !== null && REAL_FIXTURE_TOOLS.has(command)) {
    recordProbeAttempt(command, args, 'real')
    return runRealSync(command, args)
  }
  recordProbeAttempt(command, args, 'stub')
  throw new Error(
    `autopacx test guard: execFileSync(${command}) was stubbed; only ` +
      `${[...REAL_FIXTURE_TOOLS].join('/')} may fork, or pass a \`fixture\` option`
  )
}) as unknown as ExecFileSyncSignature
markStub(execFileSyncStub)

/**
 * Writes the fixture a `fixture` option asked for and returns the archive path
 * a test should install from.
 */
function writeFixture(spec: FixtureArchiveSpec): string {
  if (writeFixtureArchive === null) {
    throw new Error('autopacx test guard: fixture writer is not installed')
  }
  const written = writeFixtureArchive(spec)
  if (written.compressor !== null) {
    // The allowlisted compressor is the only real fork building a fixture does.
    recordProbeAttempt(written.compressor, [written.tarPath], 'real')
    written.compress()
  }
  return written.archivePath
}

/** `execFileSync`'s `encoding: 'utf8'` returns a string; default is bytes. */
function asOutput(value: string, encoding: string | undefined): string | Buffer {
  return encoding === 'utf8' ? value : Buffer.from(value, 'utf8')
}

/**
 * Drop-in replacement for `node:child_process.spawnSync`. Accepts the same
 * argument shapes as `execFileSync`, including the `fixture` option, and never
 * forks outside the allowlist.
 */
export const spawnSyncStub = ((
  file: unknown,
  ...rest: unknown[]
) => {
  const { command, args } = commandAndArgs(file, rest[0])
  const options = (Array.isArray(rest[0]) ? rest[1] : rest[0]) as
    { fixture?: FixtureArchiveSpec; encoding?: string } | undefined

  if (options?.fixture !== undefined) {
    recordProbeAttempt(command, args, 'stub')
    return syncAnswer(0, writeFixture(options.fixture), options.encoding)
  }
  if (realSpawner !== null && REAL_FIXTURE_TOOLS.has(command)) {
    recordProbeAttempt(command, args, 'real')
    return syncAnswer(0, runRealSync(command, args).toString('utf8'), options?.encoding)
  }
  recordProbeAttempt(command, args, 'stub')
  return syncAnswer(1, '', '')
}) as unknown as SpawnSyncSignature
markStub(spawnSyncStub)

/** Shape `spawnSync` returns. `encoding: 'buffer'` keeps stdout as bytes. */
function syncAnswer(
  status: number,
  stdout: string,
  encoding: string | undefined
): SpawnSyncResult {
  const bytes = Buffer.from(stdout, 'utf8')
  return {
    pid: process.pid,
    output: [encoding === 'buffer' ? bytes : stdout, null, ''],
    stdout: encoding === 'buffer' ? bytes : stdout,
    stderr: encoding === 'buffer' ? Buffer.alloc(0) : '',
    status,
    signal: null
  } as unknown as SpawnSyncResult
}

/**
 * Drop-in replacement for `node:child_process.fork`. The module path is the
 * "executable": allowlisted tools fork for real, every other module is answered
 * in-process, so no second node process and no IPC channel is created.
 */
export const forkStub = ((modulePath: unknown, ...rest: unknown[]) => {
  const callback = takeCallback(rest)
  const { command, args } = commandAndArgs(modulePath, rest[0])
  const child = settle(command, args, callback)
  return child as unknown as FakeChild
}) as unknown as ForkSignature
markStub(forkStub)
