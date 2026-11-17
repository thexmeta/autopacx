// SPDX-License-Identifier: MIT
// Copyright (c) 2024 PlebOne

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { TrackedApp } from '@core/models/tracked-app'
import { TrackedDebPackage } from '@core/models/tracked-deb-package'
import { TrackedPacstallPackage } from '@core/models/tracked-pacstall-package'
import { AppService } from './app-service'
import { DebService } from './deb-service'
import { ExternalAppChecker } from './external-app-checker'
import { defaultPrivilegedProcessRunner } from './installer-service'
import { PacstallService } from './pacstall-service'
import { MAX_CONCURRENT_PROCESSES, runProcess } from './process-runner'
import type { InstallerLike, TrackedStoreLike } from './ports'
import { ReleaseSourceRegistry } from './release-source'
import type { ReleaseSource } from './release-source'
import { TrackedRepository } from './tracked-repository'

/**
 * The child-process budget: every spawn in the app — probes, version ladders,
 * privileged helpers, detached launches — shares one limit, because a
 * `dpkg -S` scan costs ~400 MB RSS and unbounded fan-out across concurrent
 * startup/IPC flows OOM-killed the machine (61 live `dpkg-query` children).
 *
 * These tests stand in for `node:child_process.spawn` so the peak number of
 * live children is measured directly, whichever module created them.
 */

/** Counts the fake children this file spawns. */
const children = vi.hoisted(() => ({
  inFlight: 0,
  peak: 0,
  spawned: [] as string[],
  /** How long a child stays open, per executable; the model default applies otherwise. */
  delays: new Map<string, number>(),
  defaultDelayMs: 20
}))

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  const { EventEmitter } = await import('node:events')
  const { Readable } = await import('node:stream')

  /** What the fake child of `executable` prints and the code it exits with. */
  const outcome = (executable: string): { stdout: string; exitCode: number } => {
    // `which` resolves a path, so the version ladder is reached and a binary
    // probe runs; the package lookups miss, as they do for an unowned binary.
    if (executable === 'which') return { stdout: '/opt/fixture/bin/tool\n', exitCode: 0 }
    if (executable === 'dpkg-query' || executable === 'dpkg' || executable === 'rpm') {
      return { stdout: '', exitCode: 1 }
    }
    return { stdout: '1.2.3\n', exitCode: 0 }
  }

  return {
    ...actual,
    spawn: (executable: string): unknown => {
      const child = new EventEmitter()
      const stdout = new Readable({ read: () => {} })
      const stderr = new Readable({ read: () => {} })
      Object.assign(child, {
        stdout,
        stderr,
        pid: children.spawned.length + 1,
        kill: (): void => {},
        unref: (): void => {}
      })

      children.spawned.push(executable)
      children.inFlight += 1
      children.peak = Math.max(children.peak, children.inFlight)

      setTimeout(
        () => {
          const result = outcome(executable)
          if (result.stdout.length > 0) stdout.push(result.stdout)
          // Output reaches a 'data' listener on the next tick, so the close is
          // emitted one turn later: a child that printed and exited must still
          // deliver its output.
          setImmediate(() => {
            children.inFlight -= 1
            child.emit('close', result.exitCode)
          })
        },
        children.delays.get(executable) ?? children.defaultDelayMs
      )

      return child
    }
  }
})

beforeEach(() => {
  children.inFlight = 0
  children.peak = 0
  children.spawned = []
  children.delays.clear()
  children.defaultDelayMs = 20
})

function trackedApp(
  overrides: Partial<ConstructorParameters<typeof TrackedApp>[0]> = {}
): TrackedApp {
  return new TrackedApp({
    id: 1,
    repoOwner: 'owner',
    repoName: 'probe',
    displayName: 'Probe',
    launchCommand: 'probe',
    packageName: 'probe',
    createdAt: new Date('2026-01-01T00:00:00Z'),
    ...overrides
  })
}

function trackedDeb(
  overrides: Partial<ConstructorParameters<typeof TrackedDebPackage>[0]> = {}
): TrackedDebPackage {
  return new TrackedDebPackage({
    id: 1,
    name: 'thing',
    packageUrl: 'https://example.com/thing.deb',
    createdAt: new Date('2026-01-01T00:00:00Z'),
    ...overrides
  })
}

function trackedPacstall(
  overrides: Partial<ConstructorParameters<typeof TrackedPacstallPackage>[0]> = {}
): TrackedPacstallPackage {
  return new TrackedPacstallPackage({
    id: 1,
    name: 'neovim',
    launchCommand: 'neovim',
    createdAt: new Date('2026-01-01T00:00:00Z'),
    registryRepo: 'pacstall/pacstall-programs',
    ...overrides
  })
}

function makeStore(
  init: { apps?: TrackedApp[]; debs?: TrackedDebPackage[] } = {}
): TrackedStoreLike {
  let apps = [...(init.apps ?? [])]
  let debs = [...(init.debs ?? [])]
  return {
    readApps: async () => [...apps],
    writeApps: async (next) => {
      apps = [...next]
    },
    readDebPackages: async () => [...debs],
    writeDebPackages: async (next) => {
      debs = [...next]
    },
    readPacstallPackages: async () => [],
    writePacstallPackages: async () => undefined
  }
}

/** An installer whose launch ladder resolves nothing, so probes decide the outcome. */
function stubInstaller(): InstallerLike {
  return {
    identifyAssetType: () => null,
    downloadFile: async () => '/tmp/file',
    installPackage: async () => ({ launchCommand: null, packageName: null }),
    uninstallPackage: async () => undefined,
    uninstallDebPackage: async () => undefined,
    launchApp: async () => null,
    resolveLaunchCommand: async () => null,
    launchDebPackage: async () => undefined
  }
}

/** A release source with no releases, so `check` only exercises local probes. */
function stubReleaseSource(): ReleaseSource {
  return {
    provider: 'github',
    getLatestRelease: async () => null,
    getLatestReleaseWithPackageInfo: async () => null,
    listAssets: async () => ({ tagName: null, assets: [], publishedAt: null })
  }
}

describe('process-wide child-process gate', () => {
  it('never runs more than MAX_CONCURRENT_PROCESSES children at once', async () => {
    // Both halves of the bound are literals: lowering the constant must break
    // this test rather than quietly lower the bar with it.
    expect(MAX_CONCURRENT_PROCESSES).toBe(4)

    const burst = Array.from({ length: 20 }, (_unused, index) =>
      runProcess('dpkg-query', ['-W', `pkg-${index}`])
    )
    const results = await Promise.all(burst)

    expect(results).toHaveLength(20)
    expect(results.every((result) => result.exitCode === 1)).toBe(true)
    expect(children.peak).toBeLessThanOrEqual(4)
    // A serialised run would peak at 1; the burst must genuinely saturate.
    expect(children.peak).toBe(4)
    expect(children.inFlight).toBe(0)
  })

  it('caps the version-ladder spawns a probe makes outside runProcess', async () => {
    // The `--version` / `-v` ladder spawns directly instead of through
    // runProcess, so it needs the same slot: without it the ladder children
    // stack on top of the four gated probes.
    children.delays.set('which', 5)
    children.delays.set('dpkg-query', 5)
    children.delays.set('dpkg', 5)
    children.delays.set('rpm', 5)
    children.delays.set('/opt/fixture/bin/tool', 25)
    const checker = new ExternalAppChecker()
    const apps = Array.from({ length: 20 }, (_unused, index) =>
      trackedApp({ id: index + 1, repoName: `probe-${index}`, packageName: null })
    )

    await Promise.all(apps.map((app) => checker.getExternalVersion(app)))

    // The ladder really ran (otherwise the cap assertion below is vacuous).
    expect(
      children.spawned.filter((executable) => executable === '/opt/fixture/bin/tool')
    ).toHaveLength(apps.length)
    expect(children.peak).toBeLessThanOrEqual(MAX_CONCURRENT_PROCESSES)
    expect(children.peak).toBe(MAX_CONCURRENT_PROCESSES)
  })

  it('caps concurrent privileged helper children', async () => {
    // pkexec runs a whole install; it shares the budget so it never competes
    // with the probes it was queued behind.
    const runs = Array.from({ length: 20 }, () =>
      defaultPrivilegedProcessRunner('pkexec', ['/usr/lib/autopacx/helper', 'install'])
    )

    const results = await Promise.all(runs)

    expect(results).toHaveLength(20)
    expect(children.peak).toBe(MAX_CONCURRENT_PROCESSES)
    expect(children.peak).toBeLessThanOrEqual(MAX_CONCURRENT_PROCESSES)
  })

  it('defers a detached pacstall launch until a slot frees', async () => {
    // Detached children outlive their caller, so the slot covers the spawn
    // only — but the spawn still waits behind the probes rather than landing on
    // top of them at the memory peak.
    children.defaultDelayMs = 100
    const busy = Array.from({ length: MAX_CONCURRENT_PROCESSES }, () =>
      runProcess('slow-probe', [])
    )
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(children.spawned.filter((executable) => executable === 'slow-probe')).toHaveLength(
      MAX_CONCURRENT_PROCESSES
    )

    const service = new PacstallService({ metadataDirectory: '/nonexistent-metadata' })
    const launch = service.launch(trackedPacstall())
    await new Promise((resolve) => setTimeout(resolve, 20))

    // Every slot is occupied, so the launch has not spawned yet.
    expect(children.spawned).not.toContain('neovim')

    await Promise.all(busy)
    await launch

    expect(children.spawned).toContain('neovim')
    // Drain the launched child's own timer so it cannot leak into the next test.
    await vi.waitFor(() => expect(children.inFlight).toBe(0))
  })

  it('shares one cap between DebService.reconcileInstalledVersions and AppService.check', async () => {
    // The startup flows that OOM-killed the machine run concurrently: the two
    // services each bound their own loop, but only a shared gate bounds them
    // together.
    const external = new ExternalAppChecker()
    const installer = stubInstaller()
    const debService = new DebService({
      database: {
        fetchDebInfo: async () => ({
          version: null,
          fileSize: null,
          fileDate: null,
          resolvedUrl: null
        })
      },
      installer,
      external,
      repo: new TrackedRepository(
        makeStore({
          debs: Array.from({ length: 8 }, (_unused, index) =>
            trackedDeb({ id: index + 1, name: `thing${index + 1}`, installedVersion: null })
          )
        })
      )
    })
    const apps = Array.from({ length: 3 }, (_unused, index) =>
      trackedApp({ id: index + 100, repoName: `probe-${index}`, packageName: null })
    )
    const appService = new AppService({
      sources: new ReleaseSourceRegistry([stubReleaseSource()]),
      installer,
      external,
      repo: new TrackedRepository(makeStore({ apps }))
    })

    await Promise.all([
      debService.reconcileInstalledVersions(),
      ...apps.map((app) => appService.check(app))
    ])

    // The workload alone would reach 4 deb probes + 3 app probes at once.
    expect(children.peak).toBeLessThanOrEqual(MAX_CONCURRENT_PROCESSES)
    expect(children.peak).toBe(MAX_CONCURRENT_PROCESSES)
    expect(children.inFlight).toBe(0)
  })
})
