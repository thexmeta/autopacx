// SPDX-License-Identifier: MIT
// Copyright (c) 2024 PlebOne

import { resolve } from 'node:path'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vitest/config'
import { PROBE_LEDGER_ENV, probeLedgerPathForRun } from './src/test/probe-stub'

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      '@core': resolve('src/core'),
      '@renderer': resolve('src/renderer')
    }
  },
  test: {
    // Node is the default so the main-process/core suites stay lightweight;
    // renderer suites opt into jsdom with a `@vitest-environment` docblock.
    environment: 'node',
    // Fan-out cap, deliberately pinned by src/test/vitest-config.test.ts: with
    // no pool/maxWorkers set, vitest derives `availableParallelism() - 1` workers
    // (15 on this 16-core host) and a full run OOM-killed the machine. `forks`
    // with 4 workers keeps each file's heap in its own process and bounds the
    // total. Do not raise these without re-running the full suite under the
    // watchdog — the guard test fails first.
    pool: 'forks',
    maxWorkers: 4,
    maxConcurrency: 4,
    // Both are raised off vitest's defaults (5 s / 10 s): a 4-worker run still
    // spends its wall time in fewer, slower slots, and the teardown path is what
    // times out when a worker leaks a handle.
    testTimeout: 30_000,
    teardownTimeout: 30_000,
    // No suite may fork a real system probe (dpkg-query, dpkg -S, which, stat):
    // one `dpkg -S` scan is ~400 MB RSS and the fan-out has OOM-killed this
    // machine. The setup file swaps `node:child_process.spawn` for an in-process
    // stub in every worker; the guard test proves it and records the call log.
    // Setup files run per worker, so the replacement cannot race a real spawn.
    setupFiles: [resolve('src/test/setup-process-runner.ts')],
    globalSetup: [resolve('src/test/global-setup-process-runner.ts')],
    // The call log lives in a file because workers are separate processes. One
    // path per run keeps concurrent vitest invocations in this checkout from
    // truncating each other's log; `globalSetup` truncates this exact path
    // before any worker starts.
    env: { [PROBE_LEDGER_ENV]: probeLedgerPathForRun() },
    include: [
      'src/test/**/*.test.ts',
      'src/main/**/*.test.ts',
      'src/preload/**/*.test.ts',
      'src/core/**/*.test.ts',
      'src/renderer/**/*.test.{ts,tsx}'
    ]
  }
})
