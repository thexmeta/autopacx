// SPDX-License-Identifier: MIT
// Copyright (c) 2024 PlebOne

import { describe, expect, it, vi } from 'vitest'
import type { IpcEvent } from '@core/api'
import {
  reconcileAtStartup,
  waitForRendererReady,
  type RendererLoadState
} from './startup-reconcile'

/** A promise whose settlement the test drives, plus the resolve handle. */
function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void
  const promise = new Promise<void>((settle) => {
    resolve = settle
  })
  return { promise, resolve }
}

/** Lets every already-queued microtask run before the assertions. */
async function flush(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

describe('reconcileAtStartup', () => {
  it('emits data-changed only after the reconciles finish AND the renderer loaded', async () => {
    const appsPass = deferred()
    const debsPass = deferred()
    const pacstallPass = deferred()
    const rendererReady = deferred()
    const emit = vi.fn<(event: IpcEvent) => void>()

    const run = reconcileAtStartup({
      apps: { reconcileInstallState: () => appsPass.promise },
      debs: { reconcileInstalledVersions: () => debsPass.promise },
      pacstall: { reconcileInstalledVersions: () => pacstallPass.promise },
      rendererReady: rendererReady.promise,
      emit
    })

    // One pass settles while the other two are still probing: the collections
    // are still stale, so nothing may be announced.
    appsPass.resolve()
    await flush()
    expect(emit).not.toHaveBeenCalled()

    // Every pass settled, but the renderer has not subscribed yet: the event
    // would be lost, so it must still not be sent. Red if the reconciliation
    // result is announced without awaiting the load.
    debsPass.resolve()
    pacstallPass.resolve()
    await flush()
    expect(emit).not.toHaveBeenCalled()

    rendererReady.resolve()
    await run
    expect(emit).toHaveBeenCalledTimes(1)
    expect(emit).toHaveBeenCalledWith({
      kind: 'data-changed',
      keys: ['apps', 'debPackages', 'pacstallPackages']
    })
  })

  it('waits for every reconcile when the renderer loaded first', async () => {
    const appsPass = deferred()
    const debsPass = deferred()
    const pacstallPass = deferred()
    const emit = vi.fn<(event: IpcEvent) => void>()

    const run = reconcileAtStartup({
      apps: { reconcileInstallState: () => appsPass.promise },
      debs: { reconcileInstalledVersions: () => debsPass.promise },
      pacstall: { reconcileInstalledVersions: () => pacstallPass.promise },
      rendererReady: Promise.resolve(),
      emit
    })

    await flush()
    // The renderer is ready but the probes are not: red if the emit is sent
    // without waiting for all three passes.
    expect(emit).not.toHaveBeenCalled()

    appsPass.resolve()
    debsPass.resolve()
    pacstallPass.resolve()
    await run
    expect(emit).toHaveBeenCalledTimes(1)
  })

  it('logs a failed pass without aborting the others or the announcement', async () => {
    const logError = vi.fn<(message: string, error: unknown) => void>()
    const emit = vi.fn<(event: IpcEvent) => void>()
    const debsPass = vi.fn(async () => undefined)
    const pacstallPass = vi.fn(async () => undefined)

    // The returned promise must never reject: the caller fires and forgets it.
    await expect(
      reconcileAtStartup({
        apps: {
          reconcileInstallState: async () => {
            throw new Error('dpkg-query failed')
          }
        },
        debs: { reconcileInstalledVersions: debsPass },
        pacstall: { reconcileInstalledVersions: pacstallPass },
        rendererReady: Promise.resolve(),
        emit,
        logError
      })
    ).resolves.toBeUndefined()

    expect(debsPass).toHaveBeenCalledTimes(1)
    expect(pacstallPass).toHaveBeenCalledTimes(1)
    expect(logError).toHaveBeenCalledWith(
      expect.stringContaining('install state'),
      expect.objectContaining({ message: 'dpkg-query failed' })
    )
    expect(emit).toHaveBeenCalledTimes(1)
  })

  it('does not announce anything when the renderer never becomes ready', async () => {
    const logError = vi.fn<(message: string, error: unknown) => void>()
    const emit = vi.fn<(event: IpcEvent) => void>()

    // `rendererReady` is never resolved: the run stays pending, which is what a
    // window destroyed mid-load looks like. The point is that no event is sent
    // to a renderer that cannot receive it.
    void reconcileAtStartup({
      apps: { reconcileInstallState: async () => undefined },
      debs: { reconcileInstalledVersions: async () => undefined },
      pacstall: { reconcileInstalledVersions: async () => undefined },
      rendererReady: new Promise<void>(() => undefined),
      emit,
      logError
    })
    await flush()

    expect(emit).not.toHaveBeenCalled()
    expect(logError).not.toHaveBeenCalled()
  })
})

describe('waitForRendererReady', () => {
  /** A controllable stand-in for `webContents`. */
  function fakeContents(state: { destroyed?: boolean; loading?: boolean }): {
    contents: RendererLoadState
    finishLoad: () => void
    destroy: () => void
  } {
    const listeners = new Map<string, Array<() => void>>()
    const contents: RendererLoadState = {
      isDestroyed: () => state.destroyed === true,
      isLoading: () => state.loading === true,
      on: (event, listener) => {
        const existing = listeners.get(event) ?? []
        existing.push(listener)
        listeners.set(event, existing)
      }
    }
    const fire = (event: string): void => {
      for (const listener of listeners.get(event) ?? []) listener()
    }
    return {
      contents,
      finishLoad: () => {
        state.loading = false
        state.destroyed = true
        fire('did-finish-load')
      },
      destroy: () => {
        state.destroyed = true
        state.loading = false
        fire('destroyed')
      }
    }
  }

  it('resolves only once did-finish-load fires (not while the page loads)', async () => {
    const { contents, finishLoad } = fakeContents({ loading: true })
    const ready = vi.fn()
    const pending = waitForRendererReady(contents).then(ready)

    await flush()
    // Red if the helper resolved on the loading state alone.
    expect(ready).not.toHaveBeenCalled()

    finishLoad()
    await pending
    expect(ready).toHaveBeenCalledTimes(1)
  })

  it('resolves immediately when the page already finished loading', async () => {
    const { contents } = fakeContents({ loading: false })
    const ready = vi.fn()

    await waitForRendererReady(contents).then(ready)

    expect(ready).toHaveBeenCalledTimes(1)
  })

  it('resolves when the window is destroyed before it loads', async () => {
    const { contents, destroy } = fakeContents({ loading: true })
    const ready = vi.fn()
    const pending = waitForRendererReady(contents).then(ready)

    destroy()
    await pending
    expect(ready).toHaveBeenCalledTimes(1)
  })
})
