// SPDX-License-Identifier: MIT
// Copyright (c) 2024 PlebOne

/**
 * One ledger per run: a leftover file from an earlier run would make the guard
 * test's "which spawns belong to this run" slice ambiguous, and a fixed path
 * would let a second vitest invocation in this checkout truncate a run that is
 * still appending to it.
 */
import { rmSync } from 'node:fs'
import { PROBE_LEDGER_ENV, probeLedgerPathForRun } from './probe-stub'

export default function setup(): void {
  const ledgerPath = probeLedgerPathForRun()
  // `test.env` in vitest.config.ts hands the same path to every worker; setting
  // it here too keeps the main process reading the file it truncated.
  process.env[PROBE_LEDGER_ENV] = ledgerPath
  rmSync(ledgerPath, { force: true })
}
