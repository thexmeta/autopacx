// SPDX-License-Identifier: MIT
// Copyright (c) 2024 PlebOne

import type { BrowserWindow, IpcMainInvokeEvent } from 'electron'
import { ipcMain } from 'electron'
import { IPC_CHANNEL_PREFIX } from '@core/index'
import { InspectArchiveArgsSchema, InspectArchiveResultSchema } from './ipc-schemas'
import { isTrustedFrame } from './trusted'

/**
 * Archive inspection as the renderer consumes it: a downloaded archive path in,
 * the classified install type and its executable binaries out. Declared
 * structurally because `InstallerLike` only gains `inspectArchive` with T3.
 */
export interface ArchiveInspector {
  readonly inspectArchive?: (filePath: string) => Promise<{
    readonly installType: string | null
    readonly binaries: readonly string[]
  }>
}

/**
 * Registers the `inspect-archive` channel for [window]: the renderer hands over
 * a downloaded archive and gets back the install type it classifies as plus the
 * executable binaries it contains. The call is gated like every allowlisted
 * channel: same window, main frame, allowlisted origin.
 *
 * Lives outside the `IPC_METHODS` allowlist loop, so it re-declares the frame
 * check and the result-schema parse the loop performs for its methods.
 */
export function registerInspectArchiveChannel(
  window: BrowserWindow,
  installer: ArchiveInspector,
  allowedOrigins: readonly string[]
): void {
  const channel = `${IPC_CHANNEL_PREFIX}inspect-archive`

  // Re-registering for a recreated window must not throw "second handler".
  ipcMain.removeHandler(channel)

  ipcMain.handle(channel, async (event: IpcMainInvokeEvent, ...args: unknown[]) => {
    const trusted = isTrustedFrame({
      senderWebContentsId: event.sender.id,
      expectedWebContentsId: window.webContents.id,
      isMainFrame: event.senderFrame === event.sender.mainFrame,
      senderFrameUrl: event.senderFrame?.url ?? '',
      allowedOrigins
    })
    if (!trusted) {
      throw new Error('Blocked IPC call to inspect-archive from an untrusted sender')
    }

    const [filePath] = InspectArchiveArgsSchema.parse(args)
    const inspectArchive = installer.inspectArchive
    if (inspectArchive === undefined) {
      throw new Error('Archive inspection is unavailable')
    }

    return InspectArchiveResultSchema.parse(await inspectArchive.call(installer, filePath))
  })
}
