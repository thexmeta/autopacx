// SPDX-License-Identifier: MIT
// Copyright (c) 2024 PlebOne

import { describe, expect, it, vi } from 'vitest'
import { TrackedDebPackage } from '@core/models/tracked-deb-package'
import { DatabaseService } from './database-service'
import { DebService, RECONCILE_CONCURRENCY } from './deb-service'
import type { HttpClient } from './http'
import type { DatabaseLike, ExternalCheckerLike, InstallerLike, TrackedStoreLike } from './ports'
import { TrackedRepository } from './tracked-repository'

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

function makeService(
  init: { debs?: TrackedDebPackage[]; writeDelayMs?: number; database?: DatabaseLike } = {}
) {
  let debs = [...(init.debs ?? [])]
  const store: TrackedStoreLike = {
    readApps: async () => [],
    writeApps: async () => undefined,
    readDebPackages: async () => [...debs],
    writeDebPackages: async (next) => {
      // A slow write widens the read-modify-write window of `updateDeb`, so a
      // concurrent persist would lose the other row instead of passing anyway.
      if (init.writeDelayMs !== undefined) {
        await new Promise((resolve) => setTimeout(resolve, init.writeDelayMs))
      }
      debs = [...next]
    },
    readPacstallPackages: async () => [],
    writePacstallPackages: async () => undefined
  }
  const database: DatabaseLike = init.database ?? { fetchDebInfo: vi.fn() }
  const installer: InstallerLike = {
    identifyAssetType: vi.fn(),
    downloadFile: vi.fn(),
    installPackage: vi.fn(),
    uninstallPackage: vi.fn(),
    uninstallDebPackage: vi.fn(),
    launchApp: vi.fn(),
    launchDebPackage: vi.fn()
  }
  const external: ExternalCheckerLike = {
    getExternalVersion: vi.fn(),
    getExternalDebVersion: vi.fn()
  }
  const service = new DebService({
    database,
    installer,
    external,
    repo: new TrackedRepository(store)
  })
  return { service, database, installer, external, getDebs: () => debs }
}

describe('DebService.install', () => {
  it('downloads and installs the package, recording the derived version', async () => {
    const h = makeService({ debs: [trackedDeb()] })
    vi.mocked(h.database.fetchDebInfo).mockResolvedValue({
      version: '1.2.3',
      fileSize: null,
      fileDate: null,
      resolvedUrl: null
    })
    vi.mocked(h.installer.downloadFile).mockResolvedValue('/tmp/thing_1.2.3_amd64.deb')
    vi.mocked(h.installer.installPackage).mockResolvedValue({
      launchCommand: '/usr/bin/thing',
      packageName: 'thing'
    })

    const updated = await h.service.install(trackedDeb())

    expect(h.installer.downloadFile).toHaveBeenCalledWith(
      'https://example.com/thing.deb',
      'thing.deb'
    )
    expect(updated.installedVersion).toBe('1.2.3')
  })

  it('downloads the resolved URL instead of the pinned one when the probe redirected', async () => {
    // A pinned `.../latest.deb` that redirects to a versioned build would
    // otherwise re-download the pinned URL forever, re-installing the same
    // older build no matter what the update check reported.
    const h = makeService({ debs: [trackedDeb()] })
    vi.mocked(h.database.fetchDebInfo).mockResolvedValue({
      version: '9.9.9',
      fileSize: null,
      fileDate: null,
      resolvedUrl: 'https://cdn.example.com/thing_9.9.9_amd64.deb'
    })
    vi.mocked(h.installer.downloadFile).mockResolvedValue('/tmp/thing_9.9.9_amd64.deb')
    vi.mocked(h.installer.installPackage).mockResolvedValue({
      launchCommand: '/usr/bin/thing',
      packageName: 'thing'
    })

    const updated = await h.service.install(trackedDeb())

    expect(h.installer.downloadFile).toHaveBeenCalledWith(
      'https://cdn.example.com/thing_9.9.9_amd64.deb',
      'thing.deb'
    )
    expect(updated.installedVersion).toBe('9.9.9')
    expect(updated.packageUrl).toBe('https://cdn.example.com/thing_9.9.9_amd64.deb')
    expect(h.getDebs()[0]?.packageUrl).toBe('https://cdn.example.com/thing_9.9.9_amd64.deb')
  })

  it('keeps the pinned URL when the probe discards an http redirect', async () => {
    // End to end through the real probe: the redirect target is refused there,
    // so install downloads the pinned https URL rather than the plaintext one.
    const http: HttpClient = {
      request: async (url) => ({
        status: 200,
        url:
          url === 'https://example.com/thing.deb'
            ? 'http://cdn.example.com/thing_9.9.9_amd64.deb'
            : url,
        headers: { 'content-length': '10' },
        body: ''
      })
    }
    const h = makeService({
      debs: [trackedDeb()],
      database: new DatabaseService({ httpClient: http })
    })
    vi.mocked(h.installer.downloadFile).mockResolvedValue('/tmp/thing_9.9.9_amd64.deb')
    vi.mocked(h.installer.installPackage).mockResolvedValue({
      launchCommand: '/usr/bin/thing',
      packageName: 'thing'
    })

    const updated = await h.service.install(trackedDeb())

    expect(h.installer.downloadFile).toHaveBeenCalledWith(
      'https://example.com/thing.deb',
      'thing.deb'
    )
    expect(updated.packageUrl).toBe('https://example.com/thing.deb')
  })

  it('refuses a non-HTTPS or credentialed download URL as defense in depth', async () => {
    // The probe already discards such targets; a service that is handed one
    // anyway must not fork bytes into a root install.
    const h = makeService({ debs: [trackedDeb()] })
    vi.mocked(h.database.fetchDebInfo).mockResolvedValue({
      version: '9.9.9',
      fileSize: null,
      fileDate: null,
      resolvedUrl: 'http://cdn.example.com/thing_9.9.9_amd64.deb'
    })

    await expect(h.service.install(trackedDeb())).rejects.toThrow(/non-HTTPS/)
    expect(h.installer.downloadFile).not.toHaveBeenCalled()
    expect(h.getDebs()[0]?.packageUrl).toBe('https://example.com/thing.deb')

    vi.mocked(h.database.fetchDebInfo).mockResolvedValue({
      version: '9.9.9',
      fileSize: null,
      fileDate: null,
      resolvedUrl: 'https://user:secret@cdn.example.com/thing_9.9.9_amd64.deb'
    })

    await expect(h.service.install(trackedDeb())).rejects.toThrow(/credentials/)
    expect(h.installer.downloadFile).not.toHaveBeenCalled()
  })
})

describe('DebService.check', () => {
  it('returns the new version and refreshes metadata', async () => {
    const h = makeService({ debs: [trackedDeb()] })
    vi.mocked(h.database.fetchDebInfo).mockResolvedValue({
      version: '2.0.0',
      fileSize: '123',
      fileDate: new Date('2026-03-01T00:00:00Z'),
      resolvedUrl: null
    })
    vi.mocked(h.external.getExternalDebVersion).mockResolvedValue('1.0.0')

    const version = await h.service.check(trackedDeb())

    expect(version).toBe('2.0.0')
    expect(h.getDebs()[0]?.latestVersion).toBe('2.0.0')
  })

  it('returns null when neither probe yields a version', async () => {
    const h = makeService({ debs: [trackedDeb()] })
    vi.mocked(h.database.fetchDebInfo).mockResolvedValue({
      version: null,
      fileSize: null,
      fileDate: null,
      resolvedUrl: null
    })
    vi.mocked(h.external.getExternalDebVersion).mockResolvedValue(null)

    expect(await h.service.check(trackedDeb())).toBeNull()
  })
})

describe('DebService.add / update / remove / launch', () => {
  it('probes metadata, assigns the next id and rejects a duplicate URL', async () => {
    const h = makeService({ debs: [trackedDeb({ id: 3 })] })
    vi.mocked(h.database.fetchDebInfo).mockResolvedValue({
      version: '1.0.0',
      fileSize: '99',
      fileDate: new Date('2026-01-01T00:00:00Z'),
      resolvedUrl: null
    })

    const id = await h.service.add({ name: 'new', packageUrl: 'https://example.com/new.deb' })
    expect(id).toBe(4)
    expect(h.getDebs().find((pkg) => pkg.id === 4)?.fileSize).toBe('99')

    await expect(
      h.service.add({ name: 'dup', packageUrl: 'https://example.com/thing.deb' })
    ).rejects.toThrow(/already exists/)
  })

  it('updates and removes packages', async () => {
    const h = makeService({ debs: [trackedDeb({ id: 1 }), trackedDeb({ id: 2 })] })
    await h.service.update(trackedDeb({ id: 1, displayName: 'Renamed' }))
    await h.service.remove(2)

    expect(h.getDebs().map((pkg) => pkg.id)).toEqual([1])
    expect(h.getDebs()[0]?.displayName).toBe('Renamed')
  })

  it('delegates launch to the installer', async () => {
    const h = makeService()
    await h.service.launch(trackedDeb())
    expect(h.installer.launchDebPackage).toHaveBeenCalledTimes(1)
  })
})

describe('DebService.reconcileInstalledVersions', () => {
  it('records the probed version and leaves an unknown probe untouched', async () => {
    const h = makeService({
      debs: [
        trackedDeb({ id: 1, installedVersion: null }),
        trackedDeb({ id: 2, installedVersion: null })
      ]
    })
    vi.mocked(h.external.getExternalDebVersion).mockImplementation(async (pkg) =>
      pkg.id === 1 ? '2.0.0' : null
    )

    await h.service.reconcileInstalledVersions()

    const stored = h.getDebs()
    expect(stored.find((pkg) => pkg.id === 1)?.installedVersion).toBe('2.0.0')
    expect(stored.find((pkg) => pkg.id === 2)?.installedVersion).toBeNull()
  })

  it('does not probe a package whose installed version is already known', async () => {
    // Every probe spawns dpkg-query; re-probing rows that already record a
    // version is what fanned the probes out at startup.
    const h = makeService({
      debs: [
        trackedDeb({ id: 1, installedVersion: null }),
        trackedDeb({ id: 2, installedVersion: '1.0.0' })
      ]
    })
    vi.mocked(h.external.getExternalDebVersion).mockResolvedValue('2.0.0')

    await h.service.reconcileInstalledVersions()

    const probedIds = vi.mocked(h.external.getExternalDebVersion).mock.calls.map(([pkg]) => pkg.id)
    expect(probedIds).toEqual([1])
    expect(h.getDebs().find((pkg) => pkg.id === 2)?.installedVersion).toBe('1.0.0')
    expect(h.getDebs().find((pkg) => pkg.id === 1)?.installedVersion).toBe('2.0.0')
  })

  it('keeps reconciling the remaining packages when one probe throws', async () => {
    const h = makeService({
      debs: [
        trackedDeb({ id: 1, installedVersion: null }),
        trackedDeb({ id: 2, installedVersion: null }),
        trackedDeb({ id: 3, installedVersion: null })
      ]
    })
    vi.mocked(h.external.getExternalDebVersion).mockImplementation(async (pkg) => {
      if (pkg.id === 2) throw new Error('dpkg-query exploded')
      return `${pkg.id}.0.0`
    })

    await h.service.reconcileInstalledVersions()

    const stored = h.getDebs()
    expect(stored.find((pkg) => pkg.id === 1)?.installedVersion).toBe('1.0.0')
    expect(stored.find((pkg) => pkg.id === 2)?.installedVersion).toBeNull()
    expect(stored.find((pkg) => pkg.id === 3)?.installedVersion).toBe('3.0.0')
  })

  it('persists both rows when two package updates interleave', async () => {
    const h = makeService({
      debs: [
        trackedDeb({ id: 1, installedVersion: null }),
        trackedDeb({ id: 2, installedVersion: null })
      ],
      writeDelayMs: 5
    })
    vi.mocked(h.external.getExternalDebVersion).mockImplementation(async (pkg) => `${pkg.id}.0.0`)

    await h.service.reconcileInstalledVersions()

    const stored = h.getDebs()
    expect(stored.find((pkg) => pkg.id === 1)?.installedVersion).toBe('1.0.0')
    expect(stored.find((pkg) => pkg.id === 2)?.installedVersion).toBe('2.0.0')
  })

  it('never probes more than 4 packages at once', async () => {
    // The literal bound is what the criterion fixes; the exported constant is
    // asserted separately so lowering it cannot weaken this test.
    expect(RECONCILE_CONCURRENCY).toBe(4)
    const total = 10
    const h = makeService({
      debs: Array.from({ length: total }, (_unused, index) =>
        trackedDeb({ id: index + 1, name: `thing${index + 1}`, installedVersion: null })
      )
    })
    const releases: Array<() => void> = []
    let inFlight = 0
    let peak = 0
    vi.mocked(h.external.getExternalDebVersion).mockImplementation(
      () =>
        new Promise<string | null>((resolve) => {
          inFlight += 1
          peak = Math.max(peak, inFlight)
          releases.push(() => {
            inFlight -= 1
            resolve('1.0.0')
          })
        })
    )

    const pass = h.service.reconcileInstalledVersions()

    // The first window fills to the bound and waits there: a sequence of
    // unbatched probes would never reach it.
    await vi.waitFor(() => expect(releases.length).toBe(4))
    expect(peak).toBe(4)

    for (let released = 0; released < total; released += 1) {
      await vi.waitFor(() => expect(releases.length).toBeGreaterThan(0))
      releases.shift()?.()
    }
    await pass

    expect(h.external.getExternalDebVersion).toHaveBeenCalledTimes(total)
    expect(peak).toBe(4)
    expect(h.getDebs().every((pkg) => pkg.installedVersion === '1.0.0')).toBe(true)
  })
})
