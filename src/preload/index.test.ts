// SPDX-License-Identifier: MIT
// Copyright (c) 2024 PlebOne

import { describe, expect, it, vi } from 'vitest'
import { IPC_CHANNEL_PREFIX, type AutopacxApi, type InspectArchiveResultWire } from '@core/index'

// The preload runs before any window exists: it only touches `contextBridge`,
// `ipcRenderer` and the core channel constants. Stub Electron so the module can
// be imported in Node and the API it exposes can be driven directly.
const { invoke } = vi.hoisted(() => ({
  invoke: vi.fn<(channel: string, ...args: unknown[]) => Promise<unknown>>()
}))

let exposed: AutopacxApi | undefined

vi.mock('electron', () => ({
  contextBridge: {
    exposeInMainWorld: vi.fn((_key: string, api: AutopacxApi) => {
      exposed = api
    })
  },
  ipcRenderer: {
    invoke,
    on: vi.fn(),
    removeListener: vi.fn()
  }
}))

// Importing the module runs `contextBridge.exposeInMainWorld('autopacx', api)`.
await import('./index')

describe('preload inspectArchive bridge', () => {
  it('exposes inspectArchive on the bridge api', () => {
    expect(exposed?.inspectArchive).toBeTypeOf('function')
  })

  it('invokes the inspect-archive channel with the archive path', async () => {
    const result: InspectArchiveResultWire = { installType: 'appFolder', binaries: ['bin/tool'] }
    invoke.mockResolvedValueOnce(result)

    await expect(exposed!.inspectArchive('/tmp/app.tar.gz')).resolves.toEqual(result)
    expect(invoke).toHaveBeenCalledWith(`${IPC_CHANNEL_PREFIX}inspect-archive`, '/tmp/app.tar.gz')
  })
})
