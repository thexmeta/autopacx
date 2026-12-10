// SPDX-License-Identifier: MIT
// Copyright (c) 2024 PlebOne

import { describe, expect, it } from 'vitest'
import { APP_VERSION } from '@core/index'
import packageJson from '../../package.json'

describe('build identity', () => {
  it('derives APP_VERSION from the package.json version', () => {
    // Drift here means the HTTP User-Agent and the preload seed advertise a
    // version other than the one Electron reports through app.getVersion().
    expect(APP_VERSION).toBe(packageJson.version)
  })

  it('keeps APP_VERSION in a shape the User-Agent header regex accepts', () => {
    // github-service/sourceforge tests match `autopacx/<major>.<minor>.<patch> (`.
    expect(APP_VERSION).toMatch(/^\d+\.\d+\.\d+/)
  })
})
