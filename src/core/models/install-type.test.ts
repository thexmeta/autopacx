// SPDX-License-Identifier: MIT
// Copyright (c) 2024 PlebOne

import { describe, expect, it } from 'vitest'
import { InstallType, installTypeDisplayName, installTypeFromString } from './install-type'

describe('InstallType', () => {
  it('exposes the appFolder wire value', () => {
    expect(InstallType.appFolder).toBe('appFolder')
  })
})

describe('installTypeFromString', () => {
  it('parses appFolder case-insensitively', () => {
    expect(installTypeFromString('appfolder')).toBe(InstallType.appFolder)
    expect(installTypeFromString('APPFOLDER')).toBe(InstallType.appFolder)
    expect(installTypeFromString('appFolder')).toBe(InstallType.appFolder)
  })

  it('returns null for unknown values', () => {
    expect(installTypeFromString('unknown')).toBeNull()
    expect(installTypeFromString(null)).toBeNull()
    expect(installTypeFromString(undefined)).toBeNull()
  })
})

describe('installTypeDisplayName', () => {
  it('returns "App Folder" for appFolder', () => {
    expect(installTypeDisplayName(InstallType.appFolder)).toBe('App Folder')
  })
})
