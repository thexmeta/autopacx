// SPDX-License-Identifier: MIT
// Copyright (c) 2024 PlebOne

/**
 * Unit tests for the trip rule behind `pnpm test:safe`.
 *
 * The rule is the only part of the watchdog that can be exercised without
 * starting the suite: `scripts/test-watchdog.sh` spawns `pnpm test`, and a full
 * run is exactly what OOM-kills this machine (see
 * `docs/plans/20261117-app-install-investigation/diagnosis/oom-probes.md`). All
 * input here is synthetic `ps` text; nothing is spawned and no suite is run.
 *
 * Why the assertions matter: a watchdog that misses one `dpkg-query` row lets
 * the 61-process, ~400 MB-each fan-out run to completion (the incident), and a
 * watchdog that trips on a clean tree makes `test:safe` unusable. Both failure
 * modes are asserted below, and the negatives have positive controls in the
 * same fixture (`grep dpkg-query` must NOT trip, `dpkg-query` itself MUST).
 */
import { describe, expect, it } from 'vitest'
import {
  decide,
  isForbiddenProcess,
  parsePsOutput,
  processesInGroup
} from '../../scripts/watchdog-decision.mjs'

/** Header shape of `ps -eo pid=,ppid=,rss=,args=`; RSS in KB. */
function psRow(pid: number, ppid: number, rssKb: number, command: string): string {
  return `${String(pid).padStart(6)} ${String(ppid).padStart(6)} ${String(rssKb).padStart(8)} ${command}`
}

const CLEAN_TREE = [
  psRow(100, 1, 120_000, 'bash scripts/test-watchdog.sh'),
  psRow(101, 100, 80_000, 'node /repo/node_modules/vitest/vitest.mjs run'),
  psRow(102, 101, 420_000, 'node /repo/node_modules/vitest/workers/worker.mjs')
].join('\n')

describe('parsePsOutput', () => {
  it('reads pid, ppid, rss (KB -> MB) and the full command line', () => {
    const parsed = parsePsOutput(psRow(73186, 70447, 414432, 'dpkg-query --search -- /usr/bin'))

    expect(parsed.rows).toEqual([
      { pid: 73186, ppid: 70447, rssMb: 414432 / 1024, command: 'dpkg-query --search -- /usr/bin' }
    ])
    expect(parsed.unparseableLines).toBe(0)
  })

  it('sums RSS across the whole tree and skips blank lines', () => {
    const parsed = parsePsOutput(`\n${CLEAN_TREE}\n\n`)

    expect(parsed.rows).toHaveLength(3)
    expect(parsed.totalRssMb).toBeCloseTo((120_000 + 80_000 + 420_000) / 1024)
  })

  it('counts a malformed line instead of inventing a row', () => {
    const parsed = parsePsOutput(`${CLEAN_TREE}\nnot a ps line`)

    expect(parsed.rows).toHaveLength(3)
    expect(parsed.unparseableLines).toBe(1)
  })
})

describe('isForbiddenProcess', () => {
  it.each([
    ['dpkg-query --search -- /opt/x/bin', true],
    ['/usr/bin/dpkg-query --search -- /usr/bin', true],
    ['dpkg -S /usr/bin/foo', true],
    ['dpkg-deb --info pkg.deb', true],
    ['rpm -qf /usr/bin/foo', true],
    ['apt-get install -y foo', true],
    ['apt cache show foo', true],
    ['pkexec /usr/lib/autopacx/autopacx-helper', true],
    ['pacstall -I foo', true],
    ['bash -c dpkg-query --search -- /usr/bin', true],
    ['node /repo/node_modules/vitest/vitest.mjs run', false],
    ['grep dpkg-query /tmp/log.txt', false],
    ['bash scripts/test-watchdog.sh --dry-run dpkg-query-fanout.txt', false]
  ])('%s -> %s', (command, expected) => {
    expect(isForbiddenProcess(command)).toBe(expected)
  })
})

describe('processesInGroup', () => {
  it('returns only the rows whose pgid matches, because a killed leader name is not a pid', () => {
    // Three rows share group 4242; pid 9999 is the watchdog's own `ps`.
    const snapshot = [
      '4242 4242 node vitest',
      '4243 4242 sh -c exit',
      '9999 9999 ps -eo pid=,pgid=,args='
    ].join('\n')

    expect(processesInGroup(snapshot, 4242)).toEqual([
      { pid: 4242, groupId: 4242, command: 'node vitest' },
      { pid: 4243, groupId: 4242, command: 'sh -c exit' }
    ])
  })
})

describe('decide', () => {
  it('stays quiet on a clean tree under the limit', () => {
    const result = decide(CLEAN_TREE)

    expect(result.trip).toBe(false)
    expect(result.reasons).toEqual([])
    expect(result.report).toBe('')
    expect(result.limitMb).toBe(8192)
  })

  it('trips on a forbidden child and names its pid, rss and command', () => {
    const tree = `${CLEAN_TREE}\n${psRow(73186, 102, 414_432, 'dpkg-query --search -- /usr/bin')}`
    const result = decide(tree)

    expect(result.trip).toBe(true)
    expect(result.reasons[0]).toContain('forbidden-child')
    expect(result.reasons[0]).toContain('dpkg-query')
    expect(result.offenders.map((row) => row.pid)).toEqual([73186])
    expect(result.report).toContain('pid=73186')
    expect(result.report).toContain('dpkg-query --search -- /usr/bin')
    expect(result.report).toContain('405MB')
  })

  it('trips on the memory limit alone and reports the tree total', () => {
    const tree = [
      psRow(100, 1, 120_000, 'bash scripts/test-watchdog.sh'),
      ...Array.from({ length: 3 }, (_, index) =>
        psRow(200 + index, 100, 3_000_000, `node worker-${index}.mjs`)
      )
    ].join('\n')
    const result = decide(tree)

    expect(result.trip).toBe(true)
    expect(result.reasons).toEqual([expect.stringContaining('rss-limit')])
    expect(result.totalRssMb).toBeGreaterThan(8192)
    expect(result.report).toContain('heaviest processes')
  })

  it('honours a lowered limit so tests and CI can prove the boundary', () => {
    expect(decide(CLEAN_TREE, { limitMb: 500 }).trip).toBe(true)
    expect(decide(CLEAN_TREE, { limitMb: 1000 }).trip).toBe(false)
  })

  it('does not trip on 50 concurrent dpkg-query children under 4 GB', () => {
    const tree = [
      psRow(100, 1, 120_000, 'bash scripts/test-watchdog.sh'),
      ...Array.from({ length: 50 }, (_, index) =>
        psRow(300 + index, 100, 60_000, `dpkg-query --search -- /opt/app-${index}/bin`)
      )
    ].join('\n')
    const result = decide(tree)

    expect(result.trip).toBe(true)
    expect(result.offenders).toHaveLength(50)
    expect(result.totalRssMb).toBeLessThan(8192)
    expect(result.reasons.join(' ')).not.toContain('rss-limit')
  })

  it('trips when ps output cannot be parsed, because a trip must never hide memory', () => {
    const result = decide(`${CLEAN_TREE}\n???`)

    expect(result.trip).toBe(true)
    expect(result.reasons.join(' ')).toContain('unparseable-ps')
  })
})
