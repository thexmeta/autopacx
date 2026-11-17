// SPDX-License-Identifier: MIT
// Copyright (c) 2024 PlebOne

/**
 * Guard for the test-environment process stubs.
 *
 * The affected suites (`external-app-checker`, `deb-service`, `install-location`,
 * `pacstall-service`, `installer-service`) drive the real probe code, so without
 * the stubs each run forks real `dpkg-query` / `dpkg -S` / `which` / `stat`
 * children and builds archives with real `tar`/`zip`. This file proves every
 * `node:child_process` entry point reaches the stub, and records the attempts in
 * the runner call log so the claim is measurable instead of a `pgrep` guess:
 * process names and timing are environment-dependent, a ledger entry is not.
 *
 * Falsification, measured per assertion:
 * - drop `setupFiles` from `vitest.config.ts`, or drop the
 *   `node:child_process` mock from `src/test/setup-process-runner.ts` → the
 *   per-API assertions below go red: the import is Node's real function and
 *   carries no stub marker.
 * - delete one entry from the mock's returned object (e.g. stop overriding
 *   `execFileSync`) → only that API's assertion goes red, which is what the
 *   "one assertion per API" split exists for.
 * - add a probe (`dpkg`, `which`, ...) to `REAL_FIXTURE_TOOLS` → the literal
 *   allowlist assertion and the "no probe ran for real" assertion go red.
 *
 * The `stat` fidelity test keeps passing under all of those, as designed: it is
 * the control for a faithful fake, not part of the guard.
 */
import {
  exec,
  execFile,
  execFileSync,
  fork,
  spawn,
  spawnSync as nodeSpawnSyncAlias
} from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { TrackedApp } from '@core/models/tracked-app'
import { ExternalAppChecker } from '../main/services/external-app-checker'
import { InstallLocationResolver } from '../main/services/install-location'
import {
  REAL_FIXTURE_TOOLS,
  isStub,
  readProbeLedger,
  STUBBED_CHILD_PROCESS_APIS
} from './probe-stub'

/**
 * Executables that read the machine's package system. Every one of them must be
 * answered in-process; the fixture utilities in `REAL_FIXTURE_TOOLS` are the
 * only commands allowed to fork for real.
 */
const PROBE_COMMANDS: ReadonlySet<string> = new Set([
  'dpkg',
  'dpkg-query',
  'dpkg-deb',
  'which',
  'rpm',
  'stat',
  'flatpak',
  'apt',
  'apt-get',
  'pkexec',
  'pacstall'
])

/** An app with three distinct identity guesses: pkg-y, cmd-z, repo-x. */
function identityApp(): TrackedApp {
  return new TrackedApp({
    repoOwner: 'owner',
    repoName: 'repo-x',
    displayName: 'Guard',
    launchCommand: 'cmd-z',
    packageName: 'pkg-y',
    createdAt: new Date(2026, 0, 1)
  })
}

/** Resolves on the child's first `error` or `close`, whichever comes first. */
function firstEvent(child: {
  once(event: string, listener: () => void): unknown
}): Promise<string> {
  return new Promise<string>((resolve) => {
    child.once('error', () => resolve('error'))
    child.once('close', () => resolve('close'))
  })
}

describe('no real probe processes: every child_process API is stubbed', () => {
  it('replaces node:child_process.spawn with the in-process stub', () => {
    expect(isStub(spawn)).toBe(true)
  })

  it('replaces node:child_process.exec with the in-process stub', () => {
    expect(isStub(exec)).toBe(true)
  })

  it('replaces node:child_process.execFile with the in-process stub', () => {
    expect(isStub(execFile)).toBe(true)
  })

  it('replaces node:child_process.execFileSync with the in-process stub', () => {
    expect(isStub(execFileSync)).toBe(true)
  })

  it('replaces node:child_process.spawnSync with the in-process stub', () => {
    expect(isStub(nodeSpawnSyncAlias)).toBe(true)
  })

  it('replaces node:child_process.fork with the in-process stub', () => {
    expect(isStub(fork)).toBe(true)
  })

  it('names exactly the six overridden APIs in STUBBED_CHILD_PROCESS_APIS', () => {
    // Positive control for the marker assertions above: a marker on a function
    // nobody routed would be a lie, so the list must match what the setup file
    // actually overrides.
    expect([...STUBBED_CHILD_PROCESS_APIS].sort()).toEqual([
      'exec',
      'execFile',
      'execFileSync',
      'fork',
      'spawn',
      'spawnSync'
    ])
  })

  it('keeps REAL_FIXTURE_TOOLS at the literal fixture-only set', () => {
    // Written out on purpose: adding a probe here turns this red instead of
    // quietly restoring the OOM fan-out.
    expect([...REAL_FIXTURE_TOOLS].sort()).toEqual([
      'bzip2',
      'chmod',
      'gzip',
      'tar',
      'unzip',
      'xz',
      'zip',
      'zstd'
    ])
  })
})

describe('no real probe processes: stub behaviour', () => {
  it('answers a missing executable with a canned exit instead of ENOENT', async () => {
    const child = spawn('autopacx-test-binary-that-does-not-exist', [])

    // Node's real spawner reports ENOENT for this command; the stub never forks.
    expect(await firstEvent(child)).toBe('close')
  })

  it('answers exec with a canned callback error instead of running a shell', async () => {
    const outcome = await new Promise<string>((resolve) => {
      exec('dpkg-query -W pkg-y', (error) => resolve(error === null ? 'ok' : 'error'))
    })

    expect(outcome).toBe('error')
  })

  it('answers execFile with a canned callback error instead of forking', async () => {
    const outcome = await new Promise<string>((resolve) => {
      execFile('dpkg-query', ['-W', 'pkg-y'], (error) => resolve(error === null ? 'ok' : 'error'))
    })

    expect(outcome).toBe('error')
  })

  it('answers spawnSync with a canned exit status instead of forking', () => {
    const result = nodeSpawnSyncAlias('dpkg-query', ['-W', 'pkg-y'])

    expect(result.status).toBe(1)
    expect(result.stdout).toBe('')
  })

  it('answers fork with a canned failure instead of starting node', async () => {
    const child = fork('/nonexistent/guard-child.js', [], {})

    // Node's real fork would start a second process for that path; the stub
    // reports the failure on the child's own event stream.
    expect(await firstEvent(child)).toBe('error')
  })

  it('refuses a non-allowlisted execFileSync loudly instead of guessing', () => {
    // A synchronous stub cannot fake a package result honestly, so it throws;
    // the assertion is that it throws rather than reaching the OS.
    expect(() => execFileSync('dpkg-query', ['-W', 'pkg-y'])).toThrow(/execFileSync\(dpkg-query\)/)
  })

  it('builds a fixture archive in-process when execFileSync is given a fixture', async () => {
    const source = execFileSync('archive-fixture', [], {
      encoding: 'utf8',
      fixture: { kind: 'zip', entries: [{ path: 'hello', content: 'hi' }] }
    })

    // A real zip starts with PK\x03\x04 and only ever lives under the cache dir.
    const bytes = await readFile(source)
    expect(bytes.subarray(0, 2).toString('utf8')).toBe('PK')
    expect(source).toContain('autopacx-test-fixtures')
  })
})

describe('no real probe processes: real probe paths', () => {
  it('records every probe attempt from the real probe paths in the runner call log', async () => {
    const ledgerBefore = readProbeLedger().length
    const tmp = await mkdtemp(join(tmpdir(), 'autopacx-guard-'))

    try {
      // Default runner on purpose: this is the path the suites take.
      const checker = new ExternalAppChecker()

      await expect(checker.findInstalledPackage(identityApp())).resolves.toBeNull()
      await expect(checker.isExecutableOnPath('cmd-z')).resolves.toBe(false)
      await expect(InstallLocationResolver.isDirOwnedByPackage(tmp)).resolves.toBe(false)
      await expect(InstallLocationResolver.isDirWritable(tmp)).resolves.toBe(true)
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }

    const attempts = readProbeLedger().slice(ledgerBefore)
    const requested = new Set(attempts.map((entry) => entry.executable))

    // Positive control: the probe paths above really did reach the spawn seam,
    // so an empty ledger means the seam was bypassed rather than unused.
    expect(requested.has('dpkg-query')).toBe(true)
    expect(requested.has('which')).toBe(true)
    expect(requested.has('dpkg')).toBe(true)
    expect(requested.has('stat')).toBe(true)

    // ...and every one of those attempts was answered in-process. A probe entry
    // with mode `real` means a stub forked the very command this guard exists to
    // keep out; only the fixture utilities in `REAL_FIXTURE_TOOLS` may fork.
    const probes = attempts.filter((entry) => PROBE_COMMANDS.has(entry.executable))
    expect(probes.length).toBeGreaterThan(0)
    expect(probes.filter((entry) => entry.mode !== 'stub')).toEqual([])
  })

  it('keeps the real-spawn branch reachable for fixture tools only', async () => {
    const ledgerBefore = readProbeLedger().length

    // `tar` is on the fixture allowlist because the install suites need real
    // extraction. Forking it here is the positive control that the `real` mode
    // in the log is reachable rather than dead code.
    const child = spawn('tar', ['--version'])
    await new Promise<void>((resolve) => {
      child.once('close', () => resolve())
      child.once('error', () => resolve())
    })

    const [fixtureAttempt] = readProbeLedger().slice(ledgerBefore)
    expect(fixtureAttempt?.executable).toBe('tar')
    expect(fixtureAttempt?.mode).toBe('real')
  })

  it('never lets a system probe reach a real child', () => {
    const realProbes = readProbeLedger().filter(
      (entry) => entry.mode === 'real' && PROBE_COMMANDS.has(entry.executable)
    )

    // Ledger-wide, not just this file: another suite that forked a probe leaves
    // an entry here too.
    expect(realProbes).toEqual([])
  })

  it('keeps stat answers faithful so permission assertions stay meaningful', async () => {
    const root = await mkdtemp(join(tmpdir(), 'autopacx-guard-mode-'))
    const writable = join(root, 'writable')
    const readOnly = join(root, 'read-only')

    try {
      await mkdir(writable)
      await mkdir(readOnly)
      await chmod(readOnly, 0o555)

      expect(await InstallLocationResolver.isDirWritable(writable)).toBe(true)
      expect(await InstallLocationResolver.isDirWritable(readOnly)).toBe(false)
    } finally {
      await chmod(readOnly, 0o755).catch(() => {})
      await rm(root, { recursive: true, force: true })
    }
  })
})
