// SPDX-License-Identifier: MIT
// Copyright (c) 2024 PlebOne

import { afterEach, describe, expect, it, vi } from 'vitest'
import { IPC_CHANNEL_PREFIX } from '@core/index'
import { registerInspectArchiveChannel } from './inspect-archive-channel'

// The channel module only touches `ipcMain` from Electron: `handle` and
// `removeHandler`. Capture the registered callback so the frame gate and the
// result-schema parse can be driven without a real window.
const { handle, removeHandler } = vi.hoisted(() => ({
  handle: vi.fn<(channel: string, listener: (event: unknown, ...args: unknown[]) => unknown) => void>(),
  removeHandler: vi.fn<(channel: string) => void>()
}))

vi.mock('electron', () => ({ ipcMain: { handle, removeHandler } }))

const CHANNEL = `${IPC_CHANNEL_PREFIX}inspect-archive`
const ORIGIN = 'file://'

/** A window + event triple whose sender passes the trusted-frame gate. */
function trustedWindow(): {
  window: { webContents: { id: number } }
  event: { sender: { id: number; mainFrame: object }; senderFrame: object }
} {
  const senderFrame = { url: `${ORIGIN}/index.html` }
  const sender = { id: 7, mainFrame: senderFrame }
  return {
    window: { webContents: { id: 7 } },
    event: { sender, senderFrame }
  }
}

function registeredListener(): (event: unknown, ...args: unknown[]) => Promise<unknown> {
  const call = handle.mock.calls.at(-1)
  if (call === undefined) throw new Error('inspect-archive handler was not registered')
  return call[1] as (event: unknown, ...args: unknown[]) => Promise<unknown>
}

afterEach(() => {
  handle.mockReset()
  removeHandler.mockReset()
})

describe('registerInspectArchiveChannel', () => {
  it('registers the inspect-archive channel (replacing any previous handler)', () => {
    const { window } = trustedWindow()
    registerInspectArchiveChannel(window as never, { inspectArchive: vi.fn() }, [ORIGIN])

    expect(removeHandler).toHaveBeenCalledWith(CHANNEL)
    expect(handle).toHaveBeenCalledTimes(1)
    expect(handle.mock.calls[0]?.[0]).toBe(CHANNEL)
  })

  it('forwards a trusted call to the installer and returns its parsed result', async () => {
    const inspectArchive = vi.fn().mockResolvedValue({
      installType: 'appFolder',
      binaries: ['bin/tool', 'bin/helper']
    })
    const { window, event } = trustedWindow()
    registerInspectArchiveChannel(window as never, { inspectArchive }, [ORIGIN])

    const result = await registeredListener()(event, '/tmp/app.tar.gz')

    expect(inspectArchive).toHaveBeenCalledWith('/tmp/app.tar.gz')
    expect(result).toEqual({ installType: 'appFolder', binaries: ['bin/tool', 'bin/helper'] })
  })

  it('rejects an untrusted sender before calling the installer', async () => {
    const inspectArchive = vi.fn()
    const { window } = trustedWindow()
    registerInspectArchiveChannel(window as never, { inspectArchive }, [ORIGIN])
    // Same sender id, but from a disallowed origin.
    const untrusted = {
      sender: { id: 7, mainFrame: {} },
      senderFrame: { url: 'https://evil.example/index.html' }
    }

    await expect(registeredListener()(untrusted, '/tmp/app.tar.gz')).rejects.toThrow(/untrusted/)
    expect(inspectArchive).not.toHaveBeenCalled()
  })

  it('rejects when archive inspection is unavailable', async () => {
    const { window, event } = trustedWindow()
    registerInspectArchiveChannel(window as never, {}, [ORIGIN])

    await expect(registeredListener()(event, '/tmp/app.tar.gz')).rejects.toThrow(
      /unavailable/
    )
  })

  it('rejects a malformed argument tuple', async () => {
    const inspectArchive = vi.fn()
    const { window, event } = trustedWindow()
    registerInspectArchiveChannel(window as never, { inspectArchive }, [ORIGIN])

    await expect(registeredListener()(event)).rejects.toThrow()
    expect(inspectArchive).not.toHaveBeenCalled()
  })
})
