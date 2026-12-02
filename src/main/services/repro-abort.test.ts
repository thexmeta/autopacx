// SPDX-License-Identifier: MIT
// Copyright (c) 2024 PlebOne

/**
 * Fast regression test for the Casdoor download crash.
 *
 * Original defect: `downloadFile` installed a per-attempt `setTimeout(() =>
 * controller.abort(), …)` timer. `abort()` dispatches to listeners synchronously
 * but re-throws a throwing listener through `process.nextTick`, which escapes
 * the surrounding try/catch and terminates the Electron main process. The fix
 * removed the download timer entirely (metadata probes keep theirs, guarded).
 *
 * This test drives the real `createNodeDownloadClient` fetch path against a
 * tiny local HTTPS server whose body dribbles out slower than the (ignored)
 * `downloadTimeoutMs`, and fails if the main process sees any uncaught
 * exception. The listener registered on the download's signal throws, so an
 * abort at all reproduces the crash.
 */

import { readFile, mkdtemp, rm } from 'node:fs/promises'
import { createServer as createHttpServer, type Server } from 'node:http'
import type { Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { InstallerService } from './installer-service'
import type { DownloadHttpClient, DownloadStreamedResponse } from './installer-service'

/** Body size: 8 chunks of 1 KiB, ~480ms total — far below the 100MB repro. */
const CHUNKS = 8
const CHUNK_BYTES = 1024
const CHUNK_INTERVAL_MS = 60
/** Ignored by downloadFile; a surviving timer would abort mid-body. */
const IGNORED_DOWNLOAD_TIMEOUT_MS = 40

/**
 * Records the signal every send() receives so the test can attach a throwing
 * abort listener, then delegates to the real streaming fetch client.
 */
function recordingClient(inner: DownloadHttpClient): {
  client: DownloadHttpClient
  signals: AbortSignal[]
} {
  const signals: AbortSignal[] = []
  return {
    signals,
    client: {
      async send(url, signal) {
        signals.push(signal)
        return inner.send(url, signal)
      },
      close: () => inner.close?.()
    }
  }
}

/** The real transport, retargeted at the local plain-HTTP test server. */
function localTransport(): DownloadHttpClient {
  const secured = (url: string): string => url.replace(/^https:/, 'http:')
  return {
    async send(url, signal): Promise<DownloadStreamedResponse> {
      const response = await fetch(secured(url), { redirect: 'manual', signal })
      const headers: Record<string, string> = {}
      response.headers.forEach((value, key) => {
        headers[key.toLowerCase()] = value
      })
      const body = response.body as unknown as AsyncIterable<Uint8Array>
      return {
        statusCode: response.status,
        headers,
        contentLength: Number(headers['content-length'] ?? '') || null,
        isRedirect: false,
        stream: body
      }
    }
  }
}

describe('repro abort uncaught', () => {
  let tmp: string
  let server: Server
  let port: number
  let sockets: Socket[]

  beforeEach(async () => {
    tmp = await mkdtemp(join(tmpdir(), 'autopacx-repro-'))
    sockets = []
    server = createHttpServer((_req, res) => {
      res.writeHead(200, {
        'content-type': 'application/octet-stream',
        'content-length': String(CHUNKS * CHUNK_BYTES)
      })
      let sent = 0
      const timer = setInterval(() => {
        if (sent >= CHUNKS) {
          clearInterval(timer)
          res.end()
          return
        }
        res.write(Buffer.alloc(CHUNK_BYTES, 7))
        sent += 1
      }, CHUNK_INTERVAL_MS)
      res.on('close', () => clearInterval(timer))
    })
    server.on('connection', (socket) => {
      sockets.push(socket)
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    const address = server.address()
    if (address == null || typeof address === 'string') throw new Error('no server port')
    port = address.port
  })

  afterEach(async () => {
    for (const socket of sockets) socket.destroy()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await rm(tmp, { recursive: true, force: true })
  })

  it('completes a slow body without a wall-clock abort crashing the process', async () => {
    const uncaught: unknown[] = []
    const countUncaught = (error: unknown): void => {
      uncaught.push(error)
    }
    process.on('uncaughtException', countUncaught)
    try {
      const recording = recordingClient(localTransport())
      const service = new InstallerService({
        appSupportDirectory: async () => tmp,
        downloadTimeoutMs: IGNORED_DOWNLOAD_TIMEOUT_MS
      })
      service.httpClientFactory = () => recording.client

      const pending = service.downloadFile(`https://127.0.0.1:${port}/tool.tar.gz`, 'tool.tar.gz')
      // The signal exists as soon as send() is called; attaching the throwing
      // listener afterwards still reproduces the crash once a timer aborts it.
      for (let turn = 0; turn < 100 && recording.signals.length === 0; turn++) {
        await new Promise((resolve) => setTimeout(resolve, 1))
      }
      expect(recording.signals.length).toBeGreaterThan(0)
      for (const signal of recording.signals) {
        if (signal.aborted) continue
        signal.addEventListener('abort', () => {
          throw new Error('abort listener boom')
        })
      }

      const file = await pending
      // Let any deferred (nextTick) listener throw reach the process handler.
      await new Promise((resolve) => setTimeout(resolve, 20))

      expect(uncaught).toHaveLength(0)
      expect((await readFile(file)).length).toBe(CHUNKS * CHUNK_BYTES)
    } finally {
      process.off('uncaughtException', countUncaught)
    }
  }, 20_000)
})
