// SPDX-License-Identifier: MIT
// Copyright (c) 2024 PlebOne

/**
 * End-to-end regression suite for the add/edit-app dialog default filter combo
 * (plan `20261012-filter-broken`, task `reg-e2e-default-combo`).
 *
 * The dialog seeds `assetFilterPattern: '*<arch>*'` together with
 * `architectures: ['<arch>']`, and the picker IPC resolves its app context by
 * preferring the stored tracked app (case-insensitive owner/name match) and
 * otherwise synthesising a minimal `TrackedApp` from the request
 * (`src/main/services/../ipc-handlers.ts`, `getGithubReleaseAssets`). These
 * tests drive that whole production chain — stored-app lookup plus
 * synthesised fallback, the real `InstallerService` classifier behind the real
 * `GitHubService` filtered branch — over taskwire v2.0.1 and prock v0.6
 * fixtures. Only the HTTP transport is stubbed; the service and the
 * classifier are never mocked.
 */

import { describe, expect, it, vi } from 'vitest'
import { InstallType } from '@core/models/install-type'
import { TrackedApp } from '@core/models/tracked-app'
import { GitHubService } from './github-service'
import type { HttpClient, HttpResponse } from './http'
import { InstallerService } from './installer-service'

/** The dialog default combo on an amd64 host. */
const DEFAULT_COMBO = { assetFilterPattern: '*amd64*', architectures: ['amd64'] } as const

/** Taskwire v2.0.1 ships a bare binary next to typed artifacts. */
const TASKWIRE_TAG = 'v2.0.1'
const TASKWIRE_ASSETS = [
  'taskwire',
  'Taskwire-x86_64.AppImage',
  'taskwire-darwin-amd64.tar.gz',
  'Taskwire-2.0.1.flatpak'
] as const

/** Prock v0.6 ships a single dotted-arch-suffixed binary. */
const PROCK_TAG = 'v0.6'
const PROCK_ASSETS = ['prock.x86_64'] as const

/** Production wiring: the real installer behind the service adapter. */
const installer = new InstallerService()

function realService(client: HttpClient): GitHubService {
  return new GitHubService({
    httpClient: client,
    // Same adapter as production (`src/main/index.ts`): the app context is
    // forwarded, so app-matched bare binaries classify as binaries.
    identifyAssetType: (name, app) => installer.identifyAssetType(name, { app: app ?? null }),
    // Asset-selection tests need real transport calls; anonymous requests are
    // refused before transport, so configure a token to stay authenticated.
    getSettings: async () => ({ github_token: '[REDACTED]' })
  })
}

/** Serves one fixture release from a stub transport (no live network). */
function fixtureClient(tag: string, names: readonly string[]): HttpClient {
  return {
    request: vi.fn(async (): Promise<HttpResponse> => ({
      status: 200,
      headers: {},
      body: JSON.stringify([
        {
          tag_name: tag,
          name: `${tag} release`,
          body: null,
          published_at: '2026-02-01T00:00:00Z',
          prerelease: false,
          draft: false,
          assets: names.map((name) => ({
            name,
            browser_download_url: `https://example.com/${name}`,
            content_type: 'application/octet-stream',
            size: 1024
          }))
        }
      ]),
      url: 'https://api.github.com/repos/o/r/releases'
    })) satisfies HttpClient['request']
  }
}

function storedApp(repoOwner: string, repoName: string): TrackedApp {
  // Round-trip through the wire map so the stored path proves persistence
  // fidelity, the way the JSON store would hand the app back.
  return TrackedApp.fromMap(
    new TrackedApp({
      id: 7,
      repoOwner,
      repoName,
      displayName: repoName,
      createdAt: new Date('2026-01-01T00:00:00Z')
    }).toMap()
  )
}

/**
 * The picker IPC's app resolution (`ipc-handlers.ts getGithubReleaseAssets`):
 * prefer the stored tracked app matched case-insensitively on owner/name,
 * otherwise synthesise a minimal app from the request for a not-yet-tracked
 * (new-app dialog) lookup.
 */
function resolveApp(
  repoOwner: string,
  repoName: string,
  storedApps: readonly TrackedApp[]
): TrackedApp {
  const owner = repoOwner.toLowerCase()
  const name = repoName.toLowerCase()
  const stored =
    storedApps.find(
      (entry) =>
        entry.repoOwner.toLowerCase() === owner && entry.repoName.toLowerCase() === name
    ) ?? null
  return (
    stored ??
    new TrackedApp({ repoOwner, repoName, displayName: repoName, createdAt: new Date() })
  )
}

async function drivePicker(input: {
  readonly repoOwner: string
  readonly repoName: string
  readonly tag: string
  readonly assetNames: readonly string[]
  readonly storedApps: readonly TrackedApp[]
}) {
  const service = realService(fixtureClient(input.tag, input.assetNames))
  const app = resolveApp(input.repoOwner, input.repoName, input.storedApps)
  return service.getGithubReleaseAssets(input.repoOwner, input.repoName, {
    assetFilterPattern: DEFAULT_COMBO.assetFilterPattern,
    architectures: [...DEFAULT_COMBO.architectures],
    app
  })
}

describe('default-combo e2e regression: taskwire v2.0.1', () => {
  const repo = { repoOwner: 'example', repoName: 'taskwire' } as const

  it('keeps the bare binary and the AppImage for a stored app', async () => {
    const result = await drivePicker({
      ...repo,
      tag: TASKWIRE_TAG,
      assetNames: TASKWIRE_ASSETS,
      storedApps: [storedApp(repo.repoOwner, repo.repoName)]
    })

    expect(result.tagName).toBe(TASKWIRE_TAG)
    expect(result.totalAssets).toBe(4)
    expect(result.matchedNames).toEqual(['taskwire', 'Taskwire-x86_64.AppImage'])
    expect(result.assets.map((asset) => `${asset.name}:${asset.installType}`)).toEqual([
      `taskwire:${InstallType.binary}`,
      `Taskwire-x86_64.AppImage:${InstallType.appImage}`
    ])
  })

  it('keeps the bare binary and the AppImage for a synthesised (new-app) context', async () => {
    const result = await drivePicker({
      ...repo,
      tag: TASKWIRE_TAG,
      assetNames: TASKWIRE_ASSETS,
      storedApps: []
    })

    expect(result.tagName).toBe(TASKWIRE_TAG)
    expect(result.totalAssets).toBe(4)
    expect(result.matchedNames).toEqual(['taskwire', 'Taskwire-x86_64.AppImage'])
    expect(result.assets.map((asset) => `${asset.name}:${asset.installType}`)).toEqual([
      `taskwire:${InstallType.binary}`,
      `Taskwire-x86_64.AppImage:${InstallType.appImage}`
    ])
  })
})

describe('default-combo e2e regression: prock v0.6', () => {
  const repo = { repoOwner: 'example', repoName: 'prock' } as const

  it('offers prock.x86_64 as a binary for a stored app', async () => {
    const result = await drivePicker({
      ...repo,
      tag: PROCK_TAG,
      assetNames: PROCK_ASSETS,
      storedApps: [storedApp(repo.repoOwner, repo.repoName)]
    })

    expect(result.tagName).toBe(PROCK_TAG)
    expect(result.totalAssets).toBe(1)
    expect(result.matchedNames).toEqual(['prock.x86_64'])
    expect(result.assets.map((asset) => `${asset.name}:${asset.installType}`)).toEqual([
      `prock.x86_64:${InstallType.binary}`
    ])
  })

  it('offers prock.x86_64 as a binary for a synthesised (new-app) context', async () => {
    const result = await drivePicker({
      ...repo,
      tag: PROCK_TAG,
      assetNames: PROCK_ASSETS,
      storedApps: []
    })

    expect(result.tagName).toBe(PROCK_TAG)
    expect(result.totalAssets).toBe(1)
    expect(result.matchedNames).toEqual(['prock.x86_64'])
    expect(result.assets.map((asset) => `${asset.name}:${asset.installType}`)).toEqual([
      `prock.x86_64:${InstallType.binary}`
    ])
  })
})

describe('specific filename glob must not over-match same-arch companions', () => {
  const repo = { repoOwner: 'br', repoName: 'br' } as const
  const BR_TAG = 'v0.7.4'
  // A release where the sole real asset is shadowed by same-arch companions:
  // a detached `.minisig`, a `.sha256` checksum, and a `linux_musl_amd64`
  // build. A literal glob must keep exactly the named `.tar.gz`.
  const BR_ASSETS = [
    'br-0.7.4-linux_amd64.tar.gz',
    'br-0.7.4-linux_amd64.tar.gz.minisig',
    'br-0.7.4-linux_amd64.tar.gz.sha256',
    'br-0.7.4-linux_musl_amd64.tar.gz'
  ] as const

  it('A) returns only the exact .tar.gz for glob *linux_amd64.tar.gz + arch amd64', async () => {
    const service = realService(fixtureClient(BR_TAG, BR_ASSETS))
    const app = storedApp(repo.repoOwner, repo.repoName)

    const result = await service.getGithubReleaseAssets(repo.repoOwner, repo.repoName, {
      assetFilterPattern: '*linux_amd64.tar.gz',
      architectures: ['amd64'],
      app
    })

    expect(result.totalAssets).toBe(BR_ASSETS.length)
    expect(result.matchedNames).toEqual(['br-0.7.4-linux_amd64.tar.gz'])
  })

  it('B) keeps the tw-fix-2 rescue: bare binary + x86_64 AppImage under *amd64*', async () => {
    const result = await drivePicker({
      repoOwner: 'example',
      repoName: 'taskwire',
      tag: TASKWIRE_TAG,
      assetNames: TASKWIRE_ASSETS,
      storedApps: [storedApp('example', 'taskwire')]
    })

    expect(result.matchedNames).toEqual(['taskwire', 'Taskwire-x86_64.AppImage'])
  })
})
