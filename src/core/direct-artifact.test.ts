// SPDX-License-Identifier: MIT
// Copyright (c) 2024 PlebOne

/**
 * Direct tests for the direct-artifact URL detector.
 *
 * The detector is what lets the renderer route a pasted plain URL to the deb
 * tracker instead of the repository tracker, so the boundary cases matter:
 * only a real `https` download link whose file name is a `.deb` may be
 * classified, and every other shape must stay on the repository path.
 */

import { describe, expect, it } from 'vitest'
import { InstallType } from '@core/models/install-type'
import { isDirectArtifactUrl } from './index'
import { isDirectArtifactUrl as fromModule } from './direct-artifact'

describe('isDirectArtifactUrl', () => {
  it('classifies an https .deb URL as a direct deb artifact', () => {
    expect(fromModule('https://download.qoder.com/releases/Qoder-linux-amd64.deb')).toEqual({
      url: 'https://download.qoder.com/releases/Qoder-linux-amd64.deb',
      filename: 'Qoder-linux-amd64.deb',
      installType: 'deb'
    })
  })

  it('uses the InstallType.deb value that identifyAssetType returns', () => {
    const result = fromModule('https://example.com/tool_1.2.3_amd64.deb')
    expect(result?.installType).toBe(InstallType.deb)
  })

  it('matches the extension case-insensitively', () => {
    expect(fromModule('https://example.com/Tool.DEB')?.filename).toBe('Tool.DEB')
  })

  it('keeps a signed query string on the url but out of the filename', () => {
    expect(fromModule('https://example.com/tool.deb?token=abc#frag')).toEqual({
      url: 'https://example.com/tool.deb?token=abc#frag',
      filename: 'tool.deb',
      installType: 'deb'
    })
  })

  it('tolerates surrounding whitespace', () => {
    expect(fromModule('  https://example.com/tool.deb  ')?.url).toBe('https://example.com/tool.deb')
  })

  it('tolerates a trailing slash after the file name', () => {
    expect(fromModule('https://example.com/tool.deb/')?.filename).toBe('tool.deb')
  })

  it('rejects http URLs', () => {
    expect(fromModule('http://example.com/tool.deb')).toBeNull()
  })

  it('rejects strings that are not URLs', () => {
    expect(fromModule('')).toBeNull()
    expect(fromModule('   ')).toBeNull()
    expect(fromModule('owner/repo')).toBeNull()
    expect(fromModule('example.com/tool.deb')).toBeNull()
    expect(fromModule('not a url')).toBeNull()
  })

  it('rejects non-https schemes', () => {
    expect(fromModule('ftp://example.com/tool.deb')).toBeNull()
  })

  it('rejects GitHub and SourceForge repository URLs', () => {
    expect(fromModule('https://github.com/thexmeta/autopacx')).toBeNull()
    expect(fromModule('https://www.github.com/thexmeta/autopacx/releases')).toBeNull()
    expect(fromModule('https://sourceforge.net/projects/prock')).toBeNull()
    expect(fromModule('https://sourceforge.net/projects/prock/files/release/1.0/')).toBeNull()
  })

  it('rejects artifact URLs that are not .deb', () => {
    expect(fromModule('https://example.com/tool.rpm')).toBeNull()
    expect(fromModule('https://example.com/Tool.AppImage')).toBeNull()
    expect(fromModule('https://example.com/tool.flatpak')).toBeNull()
    expect(fromModule('https://example.com/tool.snap')).toBeNull()
    expect(fromModule('https://example.com/tool.tar.gz')).toBeNull()
    expect(fromModule('https://example.com/tool.tar.xz')).toBeNull()
    expect(fromModule('https://example.com/tool.deb.sha256')).toBeNull()
  })

  it('rejects a URL without a file name', () => {
    expect(fromModule('https://example.com/')).toBeNull()
    expect(fromModule('https://example.com/releases/')).toBeNull()
  })

  it('is re-exported from the core barrel', () => {
    expect(isDirectArtifactUrl('https://example.com/tool.deb')?.installType).toBe('deb')
  })
})
