// SPDX-License-Identifier: MIT
// Copyright (c) 2024 PlebOne

/**
 * Guard for the worker fan-out cap in `vitest.config.ts`.
 *
 * Why: with no `pool`/`maxWorkers` set, vitest derives its pool from
 * `availableParallelism() - 1` — 15 forked workers on this 16-core host — and
 * each worker carries the process-runner setup and its own jsdom heap. A full
 * run then dies to the OOM killer instead of a failing test. The cap only holds
 * while the literals stay put, so the assertions below pin the numbers, not just
 * "some value is set": raising `maxWorkers` back to 15 turns this file red.
 *
 * The config is loaded through vite's `runnerImport`, the pipeline vitest itself
 * uses, rather than a static `import`: a static import of `../../vitest.config`
 * would pick up whatever the test environment already resolved, while this file
 * re-reads the source of truth. Nothing here writes back to the config, so the
 * other suites still run on the real instance.
 *
 * Falsification: delete `maxWorkers: 4` from `vitest.config.ts` and the maxWorkers
 * assertion reports the missing key; set it to 15 and the same assertion reports
 * 15. Both were observed red before the cap was added.
 */
import { resolve } from 'node:path'
import { runnerImport } from 'vite'
import { describe, expect, it } from 'vitest'

const CONFIG_PATH = resolve('vitest.config.ts')

interface LoadedTestConfig {
  pool?: unknown
  maxWorkers?: unknown
  maxConcurrency?: unknown
  testTimeout?: unknown
  teardownTimeout?: unknown
  fileParallelism?: unknown
}

async function loadTestConfig(): Promise<LoadedTestConfig> {
  const loaded = await runnerImport<{ default?: { test?: LoadedTestConfig } }>(CONFIG_PATH, {
    root: process.cwd()
  })
  const test = loaded.module?.default?.test

  // Positive control: a bad path or a broken config surfaces here as a clear
  // failure instead of five green assertions against `undefined`.
  expect(test, `${CONFIG_PATH} must export a config with a test block`).toBeDefined()
  return test!
}

describe('vitest worker fan-out cap', () => {
  it('forks workers instead of sharing the main thread', async () => {
    const config = await loadTestConfig()
    // `forks` isolates each file in its own child, so one leaking suite cannot
    // hoard the whole run's heap, and the spawn stub stays per-worker.
    expect(config.pool).toBe('forks')
  })

  it('caps workers at the literal 4', async () => {
    const config = await loadTestConfig()
    expect(config.maxWorkers).toBe(4)
  })

  it('caps concurrent tests per worker at 4 or fewer', async () => {
    const config = await loadTestConfig()
    expect(typeof config.maxConcurrency).toBe('number')
    expect(config.maxConcurrency).toBeLessThanOrEqual(4)
    expect(config.maxConcurrency).toBeGreaterThan(0)
  })

  it('sets test and teardown timeouts away from the defaults', async () => {
    const config = await loadTestConfig()
    // Vitest defaults are 5 000 ms per test and 10 000 ms teardown; both are
    // inherited by workers, and both are what a loaded fan-out run timed out on.
    expect(typeof config.testTimeout).toBe('number')
    expect(config.testTimeout).not.toBe(5_000)
    expect(typeof config.teardownTimeout).toBe('number')
    expect(config.teardownTimeout).not.toBe(10_000)
  })

  it('keeps file parallelism on', async () => {
    const config = await loadTestConfig()
    // Only `false` serialises files; the worker cap, not serialisation, is the fix.
    expect(config.fileParallelism).not.toBe(false)
  })
})
