// SPDX-License-Identifier: MIT
// Copyright (c) 2024 PlebOne

/**
 * Global FIFO queue serialising every deb/apt/pacstall critical section.
 *
 * The dpkg `lock-frontend` is one machine-wide resource: two `apt-get`, `dpkg`
 * or `pacstall` runs that overlap fail with "Could not get lock" even when they
 * touch different packages. The process-runner slot cap only bounds how many
 * children may run at once; it does not stop two package managers from running
 * together. This queue is the app-level mutex: the installer's deb branches and
 * every pacstall verb acquire the same slot, so only one package manager acts
 * at a time.
 *
 * The wait timeout covers the WAIT only. Each waiter carries its own timer that
 * is cleared the moment it reaches the front, so a slow install can run as long
 * as it needs; a waiter that spends the whole cap stuck behind it fails with a
 * retryable {@link AptQueueTimeoutError} instead of hanging forever.
 */

/** Default cap on how long a package operation may wait for its turn: 10 min. */
export const DEFAULT_APT_QUEUE_WAIT_MS = 10 * 60 * 1000

/** A held queue slot; `release` must be called exactly once. */
export interface AptQueueLease {
  readonly release: () => void
}

/**
 * The queue contract the installer and pacstall services depend on.
 *
 * Injecting an instance (rather than importing the singleton) lets a test drive
 * the wait cap and barriers without touching the machine-wide queue.
 */
export interface AptQueue {
  /** Waits for the slot and resolves with its lease. */
  acquire(): Promise<AptQueueLease>
  /** Runs `task` while holding the slot; always releases, even when it throws. */
  run<T>(task: () => Promise<T>): Promise<T>
}

/**
 * A waiter hit the queue's wait cap before reaching the front.
 *
 * Retryable by design: the install that blocked it will finish, and the same
 * request succeeds when retried, so this is not a permanent failure. The message
 * is shown to the user, so it names the cause and says retrying is safe.
 */
export class AptQueueTimeoutError extends Error {
  /** Callers may branch on this instead of the wording; always `true`. */
  readonly retryable = true

  constructor(waitCapMs: number) {
    super(
      `Timed out after ${formatWait(waitCapMs)} waiting for another package ` +
        'operation to finish (queued behind long install). This is retryable: ' +
        'try again once the running install completes.'
    )
    this.name = 'AptQueueTimeoutError'
  }
}

/** `ms` as a short human duration for the timeout message. */
function formatWait(ms: number): string {
  if (ms >= 60_000 && ms % 60_000 === 0) return `${ms / 60_000} min`
  if (ms >= 1000) return `${Math.round(ms / 1000)} s`
  return `${ms} ms`
}

/** One queued request, settled exactly once (granted or timed out). */
interface Waiter {
  readonly resolve: (lease: AptQueueLease) => void
  readonly reject: (error: unknown) => void
  settled: boolean
}

export interface FifoAptQueueOptions {
  /**
   * How long a waiter may wait for its turn before failing. Defaults to
   * {@link DEFAULT_APT_QUEUE_WAIT_MS}; `0` or less disables the cap.
   */
  readonly waitCapMs?: number
  /**
   * Called when a request starts waiting behind a running one. The IPC layer
   * turns this into a `queued` phase on the existing OperationProgressEvent, so
   * queued state reuses that event instead of adding an IpcEvent kind.
   */
  readonly onWait?: () => void
}

/**
 * FIFO promise queue: one task runs at a time and waiters are granted in arrival
 * order. The next waiter starts as soon as the running task settles, because its
 * lease is released in `finally` on success, failure and (for the running task)
 * a killed child; a waiter that times out only removes itself from the line and
 * never holds the slot, so the holder still owns it until it releases.
 */
export class FifoAptQueue implements AptQueue {
  /** How long a waiter may wait for its turn; public so tests can assert it. */
  readonly waitCapMs: number
  private onWait: (() => void) | undefined
  private busy = false
  private readonly waiters: Waiter[] = []

  constructor(options: FifoAptQueueOptions = {}) {
    this.waitCapMs = options.waitCapMs ?? DEFAULT_APT_QUEUE_WAIT_MS
    this.onWait = options.onWait
  }

  /** Replaces the wait observer; the IPC layer sets it once per window. */
  setOnWait(onWait: (() => void) | undefined): void {
    this.onWait = onWait
  }

  async acquire(): Promise<AptQueueLease> {
    if (!this.busy && this.waiters.length === 0) {
      this.busy = true
      return this.createLease()
    }

    let timer: ReturnType<typeof setTimeout> | undefined
    const waited = new Promise<AptQueueLease>((resolve, reject) => {
      const waiter: Waiter = { resolve, reject, settled: false }
      this.waiters.push(waiter)
      this.onWait?.()
      if (this.waitCapMs > 0) {
        timer = setTimeout(() => this.expire(waiter), this.waitCapMs)
      }
    })

    try {
      return await waited
    } finally {
      // The cap covers only the wait; once granted (or timed out) the timer must
      // not outlive this call and fire spuriously against a settled promise.
      if (timer !== undefined) clearTimeout(timer)
    }
  }

  async run<T>(task: () => Promise<T>): Promise<T> {
    const lease = await this.acquire()
    try {
      return await task()
    } finally {
      lease.release()
    }
  }

  /** Fails a waiter that spent the whole cap in line, leaving the holder alone. */
  private expire(waiter: Waiter): void {
    if (waiter.settled) return
    waiter.settled = true
    const index = this.waiters.indexOf(waiter)
    if (index >= 0) this.waiters.splice(index, 1)
    waiter.reject(new AptQueueTimeoutError(this.waitCapMs))
  }

  /** A held slot; releasing it hands the slot to the next waiter in line. */
  private createLease(): AptQueueLease {
    let released = false
    return {
      release: (): void => {
        // A double release would hand the same slot to two waiters at once.
        if (released) return
        released = true
        this.busy = false
        this.drain()
      }
    }
  }

  /** Grants the slot to the oldest settled-not waiter, if the slot is free. */
  private drain(): void {
    if (this.busy) return
    const next = this.waiters.shift()
    if (next === undefined) return
    if (next.settled) {
      this.drain()
      return
    }
    next.settled = true
    this.busy = true
    next.resolve(this.createLease())
  }
}

/**
 * The process-wide queue every installer and pacstall call shares.
 *
 * Both services default to this instance, so a deb install and a pacstall
 * install race on the same slot instead of on the dpkg lock. Tests inject their
 * own {@link FifoAptQueue} so they can control timing without touching it.
 */
export const aptQueue = new FifoAptQueue()

/**
 * Waits before each apt-lock retry: 2, 4, 8 and 8 s — four retries, 22 s in
 * total, comfortably inside the 30 s budget.
 */
export const APT_LOCK_RETRY_DELAYS_MS: readonly number[] = [2_000, 4_000, 8_000, 8_000]

/** The parts of a finished privileged attempt the lock classifier reads. */
export interface AptAttemptResult {
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
}

/** Waits `ms` before the next attempt; injectable so tests run instantly. */
export type AptLockRetryDelay = (ms: number) => Promise<void>

/** Default delay: a real timer. */
const defaultAptLockRetryDelay: AptLockRetryDelay = (ms) =>
  new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Whether `result` is apt/dpkg lock contention rather than a real failure.
 *
 * apt-get reports it as exit 100 ("E: Could not get lock ..."); dpkg's own
 * lock errors name `lock-frontend`. Both streams are searched because apt
 * writes its diagnosis to stdout while dpkg writes to stderr.
 */
export function isAptLockFailure(result: AptAttemptResult): boolean {
  if (result.exitCode === 0) return false
  const text = `${result.stdout}\n${result.stderr}`
  return text.includes('Could not get lock') || text.includes('lock-frontend')
}

export interface AptLockRetryOptions {
  /** Defaults to a real timer; tests inject one that only records the wait. */
  readonly delay?: AptLockRetryDelay
  /** Called before each retry, for logging. */
  readonly onRetry?: (retry: {
    readonly attempt: number
    readonly waitMs: number
    readonly result: AptAttemptResult
  }) => void | Promise<void>
}

/**
 * Runs `attempt` and retries ONLY while it fails on an apt/dpkg lock, waiting
 * {@link APT_LOCK_RETRY_DELAYS_MS} between tries (four retries, 22 s total).
 *
 * The caller drives this from inside its queue slot (`aptQueue.run`), so every
 * retry happens while the slot is held: no other package operation can slip in
 * between attempts, which is the whole point of serialising on the lock. A
 * failure that is not lock contention is returned on the first attempt.
 */
export async function runWithAptLockRetry<T extends AptAttemptResult>(
  attempt: () => Promise<T>,
  options: AptLockRetryOptions = {}
): Promise<T> {
  const delay = options.delay ?? defaultAptLockRetryDelay
  for (let index = 0; ; index += 1) {
    const result = await attempt()
    if (!isAptLockFailure(result) || index >= APT_LOCK_RETRY_DELAYS_MS.length) return result
    const waitMs = APT_LOCK_RETRY_DELAYS_MS[index]
    await options.onRetry?.({ attempt: index + 1, waitMs, result })
    await delay(waitMs)
  }
}
