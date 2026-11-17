// SPDX-License-Identifier: MIT
// Copyright (c) 2024 PlebOne

import { describe, expect, it } from 'vitest'
import { parseVersion } from '@core/index'
import { isNewerVersion, looksLikeVersion } from './version'

describe('parseVersion', () => {
  it('keeps every numeric component of a four-part version', () => {
    // Chromium-style builds publish four components; truncating to
    // major.minor.patch would make 26.10.5.57 and 26.10.5.56 look equal.
    expect(parseVersion('26.10.5.57')).toEqual([26, 10, 5, 57])
  })

  it('pads short versions to four components', () => {
    expect(parseVersion('1.2')).toEqual([1, 2, 0, 0])
    expect(parseVersion('1')).toEqual([1, 0, 0, 0])
  })

  it('parses the numeric run of a prefixed release tag', () => {
    expect(parseVersion('desktop-v2026.9.0')).toEqual([2026, 9, 0, 0])
  })
})

describe('isNewerVersion with four-component versions', () => {
  it('is true when the fourth component is greater', () => {
    expect(isNewerVersion('26.10.5.57', '26.10.5.56')).toBe(true)
  })

  it('is false when the fourth component is smaller', () => {
    expect(isNewerVersion('26.10.5.56', '26.10.5.57')).toBe(false)
  })

  it('is false when all four components match', () => {
    expect(isNewerVersion('26.10.5.57', '26.10.5.57')).toBe(false)
  })
})

describe('isNewerVersion release-channel suffixes', () => {
  it('treats -stable as the same upstream version, in both directions', () => {
    expect(isNewerVersion('26.10.5.57-stable', '26.10.5.57')).toBe(false)
    expect(isNewerVersion('26.10.5.57', '26.10.5.57-stable')).toBe(false)
  })

  it('treats -lts as the same upstream version, in both directions', () => {
    expect(isNewerVersion('26.10.5.57-lts', '26.10.5.57')).toBe(false)
    expect(isNewerVersion('26.10.5.57', '26.10.5.57-lts')).toBe(false)
  })

  it('still reports a newer core even when the suffix marks a release channel', () => {
    // The suffix is only a label: it must not veto a genuine version bump.
    expect(isNewerVersion('26.10.5.58-stable', '26.10.5.57')).toBe(true)
  })

  it('ranks a release channel above a prerelease of the same core', () => {
    expect(isNewerVersion('1.0.0-stable', '1.0.0-beta')).toBe(true)
    expect(isNewerVersion('1.0.0-beta', '1.0.0-stable')).toBe(false)
  })

  it('keeps genuine prereleases below their release', () => {
    expect(isNewerVersion('1.0.0-rc1', '1.0.0')).toBe(false)
    expect(isNewerVersion('1.0.0', '1.0.0-rc1')).toBe(true)
    expect(isNewerVersion('1.0.0-rc10', '1.0.0-rc9')).toBe(true)
  })
})

describe('isNewerVersion lone Debian revision', () => {
  it('is false when only one side carries a numeric revision', () => {
    expect(isNewerVersion('2.11.10-1', '2.11.10')).toBe(false)
    expect(isNewerVersion('2.11.10', '2.11.10-1')).toBe(false)
  })

  it('is false for a four-component version with a lone revision', () => {
    expect(isNewerVersion('26.10.5.57-1', '26.10.5.57')).toBe(false)
    expect(isNewerVersion('26.10.5.57', '26.10.5.57-1')).toBe(false)
  })

  it('still compares revisions when both sides carry one', () => {
    expect(isNewerVersion('1.0.0-2', '1.0.0-1')).toBe(true)
  })
})

describe('looksLikeVersion four-component versions', () => {
  it('accepts plain and v-prefixed four-part versions', () => {
    expect(looksLikeVersion('26.10.5.57')).toBe(true)
    expect(looksLikeVersion('v26.10.5.57')).toBe(true)
  })

  it('accepts a four-part version with a release-channel suffix', () => {
    expect(looksLikeVersion('26.10.5.57-stable')).toBe(true)
    expect(looksLikeVersion('26.10.5.57-lts')).toBe(true)
  })
})
