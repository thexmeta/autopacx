// SPDX-License-Identifier: MIT
// Copyright (c) 2024 PlebOne

import { spawn } from 'node:child_process'

/** Mirrors Dart's `ProcessResult` for the fields the ported services consume. */
export interface ProcessResult {
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
}

/**
 * Runs an executable with an argv array and resolves with its result.
 *
 * Never a shell string: every call passes `spawn(executable, args)`, so no
 * value is ever re-parsed by a shell.
 */
export type ProcessRunner = (executable: string, args: readonly string[]) => Promise<ProcessResult>

/**
 * How many child processes this process may run at once.
 *
 * Every spawn shares this one budget — probes, privileged helpers, version
 * ladders — because a `dpkg -S` scan costs ~400 MB RSS on a large package
 * database and unbounded fan-out across concurrent startup/IPC flows is what
 * OOM-killed the machine. Four is the measured safe ceiling (see
 * `docs/plans/20261117-app-install-investigation/diagnosis/oom-probes.md`).
 */
export const MAX_CONCURRENT_PROCESSES = 4

/** A held child-process slot; `release` must be called exactly once. */
export interface ProcessSlotLease {
  readonly release: () => void
}

/** Slots currently in use. */
let activeProcessSlots = 0

/** Waiters handed a slot when one frees, FIFO so no caller starves. */
const pendingProcessSlots: Array<() => void> = []

/**
 * Waits for a free child-process slot and returns its lease.
 *
 * A caller that acquires a slot must release it as soon as its child is gone:
 * a slot held for a detached child's lifetime would starve every probe.
 */
export function acquireProcessSlot(): Promise<ProcessSlotLease> {
  return new Promise<ProcessSlotLease>((resolve) => {
    const grant = (): void => {
      activeProcessSlots += 1
      let released = false
      resolve({
        release: (): void => {
          // A double release would hand the same slot to two waiters and let
          // the cap drift above its limit.
          if (released) return
          released = true
          activeProcessSlots -= 1
          pendingProcessSlots.shift()?.()
        }
      })
    }
    if (activeProcessSlots < MAX_CONCURRENT_PROCESSES) grant()
    else pendingProcessSlots.push(grant)
  })
}

/** Runs `task` while holding one child-process slot for the task's duration. */
export async function withProcessSlot<T>(task: () => Promise<T>): Promise<T> {
  const lease = await acquireProcessSlot()
  try {
    return await task()
  } finally {
    lease.release()
  }
}

/**
 * Spawns `spawnChild` inside a process slot, releasing the slot as soon as
 * `spawnChild` returns.
 *
 * For spawns whose child outlives the call (a detached launch): the slot
 * bounds the spawn itself, but holding it until the child exits would block
 * every probe on a GUI app that runs for hours.
 */
export async function spawnInProcessSlot<T>(spawnChild: () => T): Promise<T> {
  const lease = await acquireProcessSlot()
  try {
    return spawnChild()
  } finally {
    lease.release()
  }
}

/**
 * Runs `executable` with an argv array — never a shell string — and collects
 * both output streams.
 *
 * Both stdout and stderr are drained: a child that fills the pipe buffer while
 * only one stream is read would block forever. `stdin` is ignored so a tool
 * that would otherwise wait for input cannot hang the caller. A failed spawn
 * (e.g. `ENOENT`) resolves with exit code `-1` rather than rejecting, matching
 * the callers' "treat any failure as no answer" handling.
 *
 * The child runs inside a {@link MAX_CONCURRENT_PROCESSES} slot, so a burst of
 * callers queues instead of multiplying memory by spawning every probe at
 * once.
 */
export function runProcess(executable: string, args: readonly string[]): Promise<ProcessResult> {
  return withProcessSlot(
    () =>
      new Promise<ProcessResult>((resolve) => {
        let child: ReturnType<typeof spawn>
        try {
          child = spawn(executable, [...args], { stdio: ['ignore', 'pipe', 'pipe'] })
        } catch (error) {
          resolve({ exitCode: -1, stdout: '', stderr: toMessage(error) })
          return
        }

        const stdout: Buffer[] = []
        const stderr: Buffer[] = []
        let settled = false

        child.stdout?.on('data', (chunk: Buffer) => stdout.push(chunk))
        child.stderr?.on('data', (chunk: Buffer) => stderr.push(chunk))

        const finish = (exitCode: number): void => {
          if (settled) return
          settled = true
          resolve({
            exitCode,
            stdout: Buffer.concat(stdout).toString('utf8'),
            stderr: Buffer.concat(stderr).toString('utf8')
          })
        }

        child.once('error', () => finish(-1))
        child.once('close', (code) => finish(code ?? -1))
      })
  )
}

/** Best-effort human-readable form of an unknown thrown value. */
function toMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
