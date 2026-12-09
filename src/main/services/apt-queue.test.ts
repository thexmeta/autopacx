// SPDX-License-Identifier: MIT
// Copyright (c) 2024 PlebOne

import { afterEach, describe, expect, it, vi } from 'vitest'
import { AptQueueTimeoutError, DEFAULT_APT_QUEUE_WAIT_MS, FifoAptQueue } from './apt-queue'

/** Lets the microtask/task queues drain so a held lease is definitely granted. */
function tick(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

/** A promise plus its externally controlled resolution. */
function deferred<T = void>(): {
  readonly promise: Promise<T>
  readonly resolve: (value: T) => void
  readonly reject: (error: unknown) => void
} {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('FifoAptQueue', () => {
  it('defaults the wait cap to 10 minutes', () => {
    expect(DEFAULT_APT_QUEUE_WAIT_MS).toBe(600_000)
    expect(new FifoAptQueue().waitCapMs).toBe(DEFAULT_APT_QUEUE_WAIT_MS)
  })

  it('runs tasks one at a time in FIFO order', async () => {
    const queue = new FifoAptQueue()
    const order: string[] = []
    const gate = deferred()

    const first = queue.run(async () => {
      order.push('first-start')
      await gate.promise
      order.push('first-end')
    })
    const second = queue.run(async () => {
      order.push('second')
    })

    await tick()
    // The second task must not start while the first holds the slot.
    expect(order).toEqual(['first-start'])

    gate.resolve()
    await Promise.all([first, second])
    expect(order).toEqual(['first-start', 'first-end', 'second'])
  })

  it('advances the queue when the running task fails, so the next waiter proceeds', async () => {
    const queue = new FifoAptQueue()

    await expect(
      queue.run(async () => {
        throw new Error('privileged child killed')
      })
    ).rejects.toThrow('privileged child killed')

    // The failed holder released its slot in `finally`, so this resolves.
    await expect(queue.run(async () => 'next')).resolves.toBe('next')
  })

  it('notifies the wait observer only when a request actually has to queue', async () => {
    const onWait = vi.fn()
    const queue = new FifoAptQueue({ onWait })
    const gate = deferred()

    const holder = queue.run(() => gate.promise)
    await tick()
    // An immediately-granted request never waited.
    expect(onWait).not.toHaveBeenCalled()

    const waiter = queue.run(async () => 'next')
    await tick()
    expect(onWait).toHaveBeenCalledTimes(1)

    gate.resolve()
    await Promise.all([holder, waiter])
  })

  it('times out a waiter behind a long install with a retryable message', async () => {
    vi.useFakeTimers()
    const queue = new FifoAptQueue({ waitCapMs: 1_000 })
    const gate = deferred()
    const holder = queue.run(() => gate.promise)
    await vi.advanceTimersByTimeAsync(0)

    let ran = false
    const waiter = queue
      .run(async () => {
        ran = true
        return 'never'
      })
      .catch((error: unknown) => error)
    await vi.advanceTimersByTimeAsync(0)
    await vi.advanceTimersByTimeAsync(1_000)

    const error = await waiter
    expect(error).toBeInstanceOf(AptQueueTimeoutError)
    const timeout = error as AptQueueTimeoutError
    expect(timeout.retryable).toBe(true)
    expect(timeout.message).toContain('queued behind long install')
    // The timed-out waiter never ran its task.
    expect(ran).toBe(false)

    gate.resolve()
    await holder
  })

  it('clears each waiter timeout when it is granted, so no stale timer fires', async () => {
    vi.useFakeTimers()
    const queue = new FifoAptQueue({ waitCapMs: 1_000 })
    const gate = deferred()
    const holder = queue.run(() => gate.promise)
    await vi.advanceTimersByTimeAsync(0)

    const waiter = queue.run(async () => 'ran')
    await vi.advanceTimersByTimeAsync(0)
    // The holder finishes before the waiter's cap: grant the waiter.
    gate.resolve()
    await holder
    await expect(waiter).resolves.toBe('ran')
    // The waiter's cap timer was cleared in `finally`; nothing is left armed.
    expect(vi.getTimerCount()).toBe(0)

    // Advancing past the original cap does not resurrect a rejection.
    await vi.advanceTimersByTimeAsync(2_000)
  })

  it('advances the queue when a waiter times out, so a later waiter still runs', async () => {
    vi.useFakeTimers()
    const queue = new FifoAptQueue({ waitCapMs: 200 })
    const gate = deferred()
    const holder = queue.run(() => gate.promise)
    await vi.advanceTimersByTimeAsync(0)

    const timedOut = queue.run(async () => 'timed-out').catch((error: unknown) => error)
    // The later waiter arrives halfway through the first waiter's cap, so its
    // own deadline is later and it survives the first one's timeout.
    await vi.advanceTimersByTimeAsync(100)
    let laterRan = false
    const later = queue.run(async () => {
      laterRan = true
      return 'later'
    })
    await vi.advanceTimersByTimeAsync(100)

    expect(await timedOut).toBeInstanceOf(AptQueueTimeoutError)
    expect(laterRan).toBe(false)

    // Releasing the holder advances past the timed-out waiter to the later one.
    gate.resolve()
    await holder
    await expect(later).resolves.toBe('later')
    expect(laterRan).toBe(true)
  })
})
