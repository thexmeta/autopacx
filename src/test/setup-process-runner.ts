// SPDX-License-Identifier: MIT
// Copyright (c) 2024 PlebOne

/**
 * Test-environment seam wired through `test.setupFiles` in `vitest.config.ts`.
 *
 * Every module that imports a process API from `node:child_process` gets the
 * in-process stub from `./probe-stub` instead of Node's real implementation.
 * `spawn` is the primitive the production probe paths funnel through:
 *
 * - `runProcess` (`src/main/services/process-runner.ts`)
 * - `ExternalAppChecker.runWithTimeout` (`src/main/services/external-app-checker.ts`)
 * - `defaultPrivilegedProcessRunner` and `defaultDetachedSpawner`
 *   (`src/main/services/installer-service.ts`)
 * - `defaultLaunchDetached` (`src/main/services/pacstall-service.ts`)
 *
 * …but a probe must not depend on which of the six an importer happens to call,
 * so `exec`, `execFile`, `execFileSync`, `spawnSync` and `fork` are replaced
 * too. Those five used to stay real, which left `installer-service.test.ts`
 * forking real `tar`/`zip` and any future caller free to bypass the guard.
 *
 * A short allowlist (see `REAL_FIXTURE_TOOLS` in `./probe-stub`) keeps real
 * `tar`/`unzip`/`zip`/`gzip`/`xz`/`zstd`/`bzip2`/`chmod` available for fixtures;
 * every system probe — `dpkg`, `dpkg-query`, `dpkg-deb`, `which`, `rpm`, `stat`,
 * `flatpak`, `apt`, `pkexec`, `pacstall` — is answered in-process and logged.
 *
 * Falsification notes: `src/test/no-real-probes.test.ts` and
 * docs/plans/20261117-app-install-investigation/diagnosis/no-real-probes-guard.md.
 *
 * Implementation constraint, measured: a module imported INSIDE the
 * `vi.mock('node:child_process')` factory must not import `node:child_process`
 * itself. Vitest resolves that nested import against the module currently being
 * mocked and the worker blocks forever with no error. Hence `./probe-stub`
 * carries no `node:child_process` import at all, and `./fixture-files` (which
 * needs the real `execFileSync` for compressors) is loaded here, after the
 * factory has returned.
 */
import { vi } from 'vitest'
import { createFixtureArchive } from './fixture-files'
import type { RealExecFileSync, RealSpawn } from './probe-stub'

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  const {
    installRealProcessApis,
    execStub,
    execFileStub,
    execFileSyncStub,
    forkStub,
    spawnStub,
    spawnSyncStub
  } = await import('./probe-stub')
  installRealProcessApis({
    spawn: actual.spawn as unknown as RealSpawn,
    execFileSync: actual.execFileSync as unknown as RealExecFileSync
  })
  return {
    ...actual,
    spawn: spawnStub,
    exec: execStub,
    execFile: execFileStub,
    execFileSync: execFileSyncStub,
    spawnSync: spawnSyncStub,
    fork: forkStub
  }
})

const { installFixtureWriter } = await import('./probe-stub')
installFixtureWriter(createFixtureArchive)
