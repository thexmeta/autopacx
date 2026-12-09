// SPDX-License-Identifier: MIT
// Copyright (c) 2024 PlebOne

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { parseSrcInfo } from '@core/index'
import type { PacstallPackageInfo } from '@core/index'
import { TrackedPacstallPackage } from '@core/models/tracked-pacstall-package'
import { AUTOPACX_HELPER_PATH } from './privileged-helper'
import { FifoAptQueue } from './apt-queue'
import type { ProcessResult, ProcessRunner } from './process-runner'
import type { PacstallRegistryLike } from './pacstall-registry'
import { PacstallService, RECONCILE_CONCURRENCY } from './pacstall-service'
import type { PacstallTrackedRepositoryLike } from './pacstall-service'
import type { TrackedStoreLike } from './ports'
import { TrackedRepository } from './tracked-repository'

function trackedPackage(
  overrides: Partial<ConstructorParameters<typeof TrackedPacstallPackage>[0]> = {}
): TrackedPacstallPackage {
  return new TrackedPacstallPackage({
    id: 1,
    name: 'neovim',
    createdAt: new Date('2026-01-01T00:00:00Z'),
    registryRepo: 'pacstall/pacstall-programs',
    ...overrides
  })
}

function registryReturning(info: PacstallPackageInfo): PacstallRegistryLike {
  return { fetchPackageInfo: vi.fn(async () => info) }
}

function info(pkgver: string): PacstallPackageInfo {
  return parseSrcInfo(`pkgname = neovim\npkgver = ${pkgver}\n`)
}

function ok(stdout = ''): ProcessResult {
  return { exitCode: 0, stdout, stderr: '' }
}

describe('PacstallService', () => {
  let dir: string
  let metadataDirectory: string
  let recorded: string[][]

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'autopacx-pacstall-'))
    metadataDirectory = join(dir, 'metadata')
    await mkdir(metadataDirectory, { recursive: true })
    recorded = []
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  function makeService(
    options: {
      runProcess?: ProcessRunner
      helperInstalled?: () => Promise<boolean>
      registry?: PacstallRegistryLike
      pacstallPath?: string
      repository?: PacstallTrackedRepositoryLike
    } = {}
  ): PacstallService {
    return new PacstallService({
      privilegedProcessRunner: async (executable, args) => {
        recorded.push([executable, ...args])
        return ok()
      },
      helperInstalled: options.helperInstalled ?? (async () => true),
      runProcess:
        options.runProcess ??
        (async (executable: string) =>
          executable === 'which' ? { exitCode: 1, stdout: '', stderr: '' } : ok()),
      registry: options.registry,
      metadataDirectory,
      pacstallPath: options.pacstallPath,
      repository: options.repository,
      debugLog: () => {}
    })
  }

  /**
   * The real repository over an in-memory store: `updatePacstallPackage` is a
   * read-modify-write of the whole list, so a lost update is reproduced here
   * instead of being hidden by a map-like fake. A write delay widens the window.
   */
  function makeRepository(
    packages: readonly TrackedPacstallPackage[],
    options: { writeDelayMs?: number } = {}
  ): {
    repository: PacstallTrackedRepositoryLike
    getPackages: () => TrackedPacstallPackage[]
    getWrites: () => number
  } {
    let stored = [...packages]
    let writes = 0
    const store: TrackedStoreLike = {
      readApps: async () => [],
      writeApps: async () => undefined,
      readDebPackages: async () => [],
      writeDebPackages: async () => undefined,
      readPacstallPackages: async () => [...stored],
      writePacstallPackages: async (next) => {
        if (options.writeDelayMs !== undefined) {
          await new Promise((resolve) => setTimeout(resolve, options.writeDelayMs))
        }
        writes += 1
        stored = [...next]
      }
    }
    return {
      repository: new TrackedRepository(store),
      getPackages: () => stored,
      getWrites: () => writes
    }
  }

  describe('status', () => {
    it('reports not-installed when which finds nothing', async () => {
      // A controlled, non-existent binary path keeps the assertion independent
      // of whether pacstall happens to be installed on the host.
      const service = makeService({ pacstallPath: join(dir, 'pacstall-not-installed') })

      const status = await service.status()

      expect(status).toEqual({
        installed: false,
        version: null,
        path: null,
        pathUnexpected: false
      })
    })

    it('flags pathUnexpected when which resolves a different binary', async () => {
      const runProcess = vi.fn(async (executable: string) =>
        executable === 'which'
          ? ok('/usr/local/bin/pacstall\n')
          : ok('\u001b[1m6.2.0\u001b[0m Pacstall')
      )
      const service = makeService({
        runProcess,
        pacstallPath: join(dir, 'pacstall-not-installed')
      })

      const status = await service.status()

      expect(status.path).toBe('/usr/local/bin/pacstall')
      expect(status.pathUnexpected).toBe(true)
      // The controlled path does not exist, so it is not "installed" through it.
      expect(status.installed).toBe(false)
    })

    it('reports installed and the version when the hardcoded binary exists', async () => {
      const pacstallPath = join(dir, 'pacstall')
      await writeFile(pacstallPath, '#!/bin/sh\n')
      const runProcess = vi.fn(async (executable: string) =>
        executable === 'which' ? ok(`${pacstallPath}\n`) : ok('\u001b[1m6.2.0\u001b[0m Pacstall')
      )
      const service = makeService({ runProcess, pacstallPath })

      const status = await service.status()

      expect(status.installed).toBe(true)
      expect(status.path).toBe(pacstallPath)
      expect(status.pathUnexpected).toBe(false)
      expect(status.version).toBe('6.2.0')
    })
  })

  describe('privileged lifecycle', () => {
    it('invokes the pacstall helper verbs with argv arrays', async () => {
      const service = makeService()

      await service.install('neovim')
      await service.remove('neovim')
      await service.upgrade('neovim')
      await service.upgradeAll()

      expect(recorded).toEqual([
        ['pkexec', AUTOPACX_HELPER_PATH, 'pacstall-install', 'neovim'],
        ['pkexec', AUTOPACX_HELPER_PATH, 'pacstall-remove', 'neovim'],
        ['pkexec', AUTOPACX_HELPER_PATH, 'pacstall-upgrade', 'neovim'],
        ['pkexec', AUTOPACX_HELPER_PATH, 'pacstall-upgrade-all']
      ])
    })

    it('acquires the shared apt queue for install/remove/upgrade/upgradeAll', async () => {
      const queue = new FifoAptQueue()
      const runSpy = vi.spyOn(queue, 'run')
      const service = new PacstallService({
        privilegedProcessRunner: async (executable, args) => {
          recorded.push([executable, ...args])
          return ok()
        },
        helperInstalled: async () => true,
        aptQueue: queue,
        metadataDirectory,
        debugLog: () => {}
      })

      await service.install('neovim')
      await service.remove('neovim')
      await service.upgrade('neovim')
      await service.upgradeAll()

      // One acquisition per call: a batch takes the slot per item, never across
      // the whole batch.
      expect(runSpy).toHaveBeenCalledTimes(4)
    })

    it('rejects an invalid package name before any privileged call', async () => {
      const service = makeService()

      await expect(service.install('../evil')).rejects.toThrow(/Invalid pacstall package name/)
      expect(recorded).toEqual([])
    })

    it('fails clearly when the helper is not installed', async () => {
      const service = makeService({ helperInstalled: async () => false })

      await expect(service.install('neovim')).rejects.toThrow(/Privileged helper not found/)
      expect(recorded).toEqual([])
    })

    it('surfaces a non-zero helper exit code', async () => {
      const service = new PacstallService({
        privilegedProcessRunner: async () => ({
          exitCode: 1,
          stdout: 'boom',
          stderr: 'E: failed'
        }),
        helperInstalled: async () => true,
        metadataDirectory,
        debugLog: () => {}
      })

      await expect(service.install('neovim')).rejects.toThrow(/Command failed \(exit code 1\)/)
    })

    it('retries a lock-frontend failure with the injected backoff and then succeeds', async () => {
      const waits: number[] = []
      let calls = 0
      const service = new PacstallService({
        privilegedProcessRunner: async () => {
          calls += 1
          if (calls === 1) {
            // The lock-frontend marker alone (no "Could not get lock" wording)
            // must classify as a lock error too.
            return {
              exitCode: 100,
              stdout: '',
              stderr:
                'dpkg: error: dpkg frontend lock was locked by another process with pid 7: ' +
                '/var/lib/dpkg/lock-frontend'
            }
          }
          return ok()
        },
        helperInstalled: async () => true,
        aptLockRetryDelay: async (ms) => {
          waits.push(ms)
        },
        metadataDirectory,
        debugLog: () => {}
      })

      await expect(service.install('neovim')).resolves.toBeUndefined()

      expect(calls).toBe(2)
      // The injected delay records the real schedule, so the test runs instantly.
      expect(waits).toEqual([2_000])
    })

    it('does not retry a non-lock pacstall failure', async () => {
      const waits: number[] = []
      let calls = 0
      const service = new PacstallService({
        privilegedProcessRunner: async () => {
          calls += 1
          return { exitCode: 1, stdout: '', stderr: 'E: failed' }
        },
        helperInstalled: async () => true,
        aptLockRetryDelay: async (ms) => {
          waits.push(ms)
        },
        metadataDirectory,
        debugLog: () => {}
      })

      await expect(service.install('neovim')).rejects.toThrow(/Command failed \(exit code 1\)/)
      expect(calls).toBe(1)
      expect(waits).toEqual([])
    })
  })

  describe('readInstalledVersion', () => {
    it('reads the _version field from the metadata file', async () => {
      await writeFile(
        join(metadataDirectory, 'neovim'),
        '_name="neovim"\n_version="0.10.0-pacstall1"\n_date="now"\n'
      )
      const service = makeService()

      expect(await service.readInstalledVersion('neovim')).toBe('0.10.0-pacstall1')
    })

    it('returns "unknown" when the metadata file is missing', async () => {
      const service = makeService()

      expect(await service.readInstalledVersion('missing')).toBe('unknown')
    })

    it('tolerates a directory layout holding a version file', async () => {
      await mkdir(join(metadataDirectory, 'neovim'))
      await writeFile(join(metadataDirectory, 'neovim', 'version'), '0.9.5\n')
      const service = makeService()

      expect(await service.readInstalledVersion('neovim')).toBe('0.9.5')
    })

    it('rejects an invalid name without touching the filesystem', async () => {
      const service = makeService()
      expect(await service.readInstalledVersion('a/b')).toBe('unknown')
    })
  })

  describe('checkUpdate', () => {
    it('returns the registry version when it is newer than the installed one', async () => {
      await writeFile(join(metadataDirectory, 'neovim'), '_version="0.10.0"\n')
      const service = makeService({ registry: registryReturning(info('0.11.0')) })

      expect(await service.checkUpdate(trackedPackage())).toBe('0.11.0')
    })

    it('returns null when the versions are equal', async () => {
      await writeFile(join(metadataDirectory, 'neovim'), '_version="0.11.0"\n')
      const service = makeService({ registry: registryReturning(info('0.11.0')) })

      expect(await service.checkUpdate(trackedPackage())).toBeNull()
    })

    it('falls back to the stored installed version when metadata is unreadable', async () => {
      const service = makeService({ registry: registryReturning(info('0.12.0')) })

      expect(await service.checkUpdate(trackedPackage({ installedVersion: '0.11.0' }))).toBe(
        '0.12.0'
      )
    })

    it('returns null when no installed version is known', async () => {
      const service = makeService({ registry: registryReturning(info('0.12.0')) })

      expect(await service.checkUpdate(trackedPackage())).toBeNull()
    })
  })

  describe('reconcileInstalledVersions', () => {
    it('persists the metadata version and leaves unknown probes untouched', async () => {
      await writeFile(join(metadataDirectory, 'neovim'), '_version="0.10.0-pacstall1"\n')
      const h = makeRepository([
        trackedPackage({ id: 1, installedVersion: null }),
        trackedPackage({ id: 2, name: 'gone', installedVersion: '0.9.0' })
      ])
      const service = makeService({ repository: h.repository })

      await service.reconcileInstalledVersions()

      const packages = h.getPackages()
      expect(packages.find((pkg) => pkg.id === 1)?.installedVersion).toBe('0.10.0-pacstall1')
      expect(packages.find((pkg) => pkg.id === 2)?.installedVersion).toBe('0.9.0')
    })

    it('does not probe a package whose installed version is already known', async () => {
      // Every probe reads the metadata directory; rows that already record a
      // version need no read at all.
      await writeFile(join(metadataDirectory, 'neovim'), '_version="0.11.0"\n')
      const h = makeRepository([trackedPackage({ id: 1, installedVersion: '0.10.0' })])
      const service = makeService({ repository: h.repository })
      const readInstalledVersion = vi.spyOn(service, 'readInstalledVersion')

      await service.reconcileInstalledVersions()

      expect(readInstalledVersion).not.toHaveBeenCalled()
      expect(h.getPackages()[0]?.installedVersion).toBe('0.10.0')
      expect(h.getWrites()).toBe(0)
    })

    it('keeps reconciling the remaining packages when one probe throws', async () => {
      await writeFile(join(metadataDirectory, 'a'), '_version="1.0.0"\n')
      await writeFile(join(metadataDirectory, 'c'), '_version="3.0.0"\n')
      const h = makeRepository([
        trackedPackage({ id: 1, name: 'a', installedVersion: null }),
        trackedPackage({ id: 2, name: 'boom', installedVersion: null }),
        trackedPackage({ id: 3, name: 'c', installedVersion: null })
      ])
      const service = makeService({ repository: h.repository })
      const readInstalledVersion = service.readInstalledVersion.bind(service)
      vi.spyOn(service, 'readInstalledVersion').mockImplementation(async (name) => {
        if (name === 'boom') throw new Error('metadata read exploded')
        return readInstalledVersion(name)
      })

      await service.reconcileInstalledVersions()

      const packages = h.getPackages()
      expect(packages.find((pkg) => pkg.id === 1)?.installedVersion).toBe('1.0.0')
      expect(packages.find((pkg) => pkg.id === 2)?.installedVersion).toBeNull()
      expect(packages.find((pkg) => pkg.id === 3)?.installedVersion).toBe('3.0.0')
    })

    it('persists both rows when two package updates interleave', async () => {
      await writeFile(join(metadataDirectory, 'a'), '_version="1.0.0"\n')
      await writeFile(join(metadataDirectory, 'b'), '_version="2.0.0"\n')
      const h = makeRepository(
        [
          trackedPackage({ id: 1, name: 'a', installedVersion: null }),
          trackedPackage({ id: 2, name: 'b', installedVersion: null })
        ],
        { writeDelayMs: 5 }
      )
      const service = makeService({ repository: h.repository })

      await service.reconcileInstalledVersions()

      const packages = h.getPackages()
      expect(packages.find((pkg) => pkg.id === 1)?.installedVersion).toBe('1.0.0')
      expect(packages.find((pkg) => pkg.id === 2)?.installedVersion).toBe('2.0.0')
    })

    it('does not rewrite a row whose stored version already matches', async () => {
      await writeFile(join(metadataDirectory, 'neovim'), '_version="0.10.0"\n')
      const h = makeRepository([trackedPackage({ id: 1, installedVersion: '0.10.0' })])
      const service = makeService({ repository: h.repository })

      await service.reconcileInstalledVersions()

      expect(h.getWrites()).toBe(0)
    })

    it(`never probes more than ${RECONCILE_CONCURRENCY} packages at once`, async () => {
      const total = RECONCILE_CONCURRENCY * 2 + 2
      const h = makeRepository(
        Array.from({ length: total }, (_unused, index) =>
          trackedPackage({ id: index + 1, name: `pkg${index + 1}`, installedVersion: null })
        )
      )
      const service = makeService({ repository: h.repository })
      const releases: Array<() => void> = []
      let inFlight = 0
      let peak = 0
      vi.spyOn(service, 'readInstalledVersion').mockImplementation(
        () =>
          new Promise<string>((resolve) => {
            inFlight += 1
            peak = Math.max(peak, inFlight)
            releases.push(() => {
              inFlight -= 1
              resolve('1.0.0')
            })
          })
      )

      const pass = service.reconcileInstalledVersions()

      // The first window fills to the bound and waits there: an unbatched probe
      // sequence would never reach it.
      await vi.waitFor(() => expect(releases.length).toBe(RECONCILE_CONCURRENCY))
      expect(peak).toBe(RECONCILE_CONCURRENCY)

      for (let released = 0; released < total; released += 1) {
        await vi.waitFor(() => expect(releases.length).toBeGreaterThan(0))
        releases.shift()?.()
      }
      await pass

      expect(service.readInstalledVersion).toHaveBeenCalledTimes(total)
      expect(peak).toBe(RECONCILE_CONCURRENCY)
      expect(h.getPackages().every((pkg) => pkg.installedVersion === '1.0.0')).toBe(true)
    })

    it('refuses to run without a repository instead of silently skipping', async () => {
      const service = makeService()

      await expect(service.reconcileInstalledVersions()).rejects.toThrow(/requires a repository/)
    })
  })
})
