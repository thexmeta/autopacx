// SPDX-License-Identifier: MIT
// Copyright (c) 2024 PlebOne

import type { DataChangedEvent, IpcEvent } from '@core/api'

/**
 * The collections the startup reconcile can correct. The renderer invalidates
 * exactly these query keys when it receives the announcement.
 */
export const STARTUP_DATA_CHANGED_KEYS: DataChangedEvent['keys'] = [
  'apps',
  'debPackages',
  'pacstallPackages'
]

/** The `webContents` surface {@link waitForRendererReady} needs. */
export interface RendererLoadState {
  isDestroyed(): boolean
  isLoading(): boolean
  on(event: string, listener: () => void): unknown
}

export interface StartupReconcileDeps {
  /** `AppService.reconcileInstallState`: tracked apps' install state. */
  readonly apps: { reconcileInstallState(): Promise<void> }
  /** `DebService.reconcileInstalledVersions`: tracked debs' installed versions. */
  readonly debs: { reconcileInstalledVersions(): Promise<void> }
  /** `PacstallService.reconcileInstalledVersions`: tracked pacstall packages. */
  readonly pacstall: { reconcileInstalledVersions(): Promise<void> }
  /**
   * Resolves once the renderer finished its first load and therefore
   * subscribed to the event channel. See {@link waitForRendererReady}.
   */
  readonly rendererReady: Promise<void>
  /** Sends one event to the renderer; drops it when the window is gone. */
  readonly emit: (event: IpcEvent) => void
  /** Sink for a failed pass; `console.error` by default. */
  readonly logError?: (message: string, error: unknown) => void
}

/**
 * Resolves once the renderer has loaded, i.e. once its script ran and
 * subscribed to IPC events — or immediately when the page already finished
 * loading, and when the window is destroyed before it loads (nothing can be
 * delivered then, so waiting would only leak the promise).
 *
 * Call this only after the page load was issued (`loadURL` starts the
 * navigation synchronously, so `isLoading()` is already true; it cannot turn
 * false before the event loop lets the load finish), otherwise a not-yet-started
 * load would look finished.
 */
export function waitForRendererReady(contents: RendererLoadState): Promise<void> {
  if (contents.isDestroyed() || !contents.isLoading()) return Promise.resolve()
  return new Promise<void>((resolve) => {
    const settle = (): void => resolve()
    contents.on('did-finish-load', settle)
    contents.on('destroyed', settle)
  })
}

/**
 * Corrects every tracked collection against LOCAL evidence once per launch
 * (no network), then tells the renderer to refetch.
 *
 * Never rejects and never blocks startup: the caller fires it without awaiting
 * it. Each pass is guarded on its own, so one failing service cannot stop the
 * others, and a failure is still announced — the collections that did reconcile
 * are worth refetching. Every pass probes through the shared process gate, so
 * running them together stays within `MAX_CONCURRENT_PROCESSES`.
 *
 * The announcement is gated on {@link StartupReconcileDeps.rendererReady}: a
 * `data-changed` sent before `did-finish-load` reaches a renderer that has not
 * subscribed yet and is lost. The renderer also refetches on mount, so a lost
 * event only costs an extra fetch.
 */
export async function reconcileAtStartup(deps: StartupReconcileDeps): Promise<void> {
  const logError =
    deps.logError ?? ((message: string, error: unknown) => console.error(message, error))

  await Promise.all([
    runPass('install state', () => deps.apps.reconcileInstallState(), logError),
    runPass('deb package versions', () => deps.debs.reconcileInstalledVersions(), logError),
    runPass('pacstall package versions', () => deps.pacstall.reconcileInstalledVersions(), logError)
  ])

  await deps.rendererReady
  deps.emit({ kind: 'data-changed', keys: [...STARTUP_DATA_CHANGED_KEYS] })
}

async function runPass(
  label: string,
  run: () => Promise<void>,
  logError: (message: string, error: unknown) => void
): Promise<void> {
  try {
    await run()
  } catch (error) {
    logError(`Failed to reconcile ${label} at startup:`, error)
  }
}
