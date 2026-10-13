// SPDX-License-Identifier: MIT
// Copyright (c) 2024 PlebOne

import { describe, expect, it } from 'vitest'
import {
  formatRepoReference,
  formatRepositoryReference,
  parseRepoReference,
  parseRepositoryReference,
  parseSourceforgeReference,
  type ReleaseProvider
} from './repo-reference'

describe('parseRepoReference', () => {
  it('parses a bare owner/repo slug', () => {
    expect(parseRepoReference('owner/repo')).toEqual({ owner: 'owner', name: 'repo' })
  })

  it('parses a full https GitHub URL', () => {
    expect(parseRepoReference('https://github.com/owner/repo')).toEqual({
      owner: 'owner',
      name: 'repo'
    })
  })

  it('tolerates a trailing slash', () => {
    expect(parseRepoReference('https://github.com/owner/repo/')).toEqual({
      owner: 'owner',
      name: 'repo'
    })
    expect(parseRepoReference('owner/repo/')).toEqual({ owner: 'owner', name: 'repo' })
  })

  it('strips a trailing .git suffix', () => {
    expect(parseRepoReference('owner/repo.git')).toEqual({ owner: 'owner', name: 'repo' })
    expect(parseRepoReference('https://github.com/owner/repo.git')).toEqual({
      owner: 'owner',
      name: 'repo'
    })
  })

  it('ignores a query string and fragment', () => {
    expect(parseRepoReference('https://github.com/owner/repo?tab=readme')).toEqual({
      owner: 'owner',
      name: 'repo'
    })
    expect(parseRepoReference('https://github.com/owner/repo#readme')).toEqual({
      owner: 'owner',
      name: 'repo'
    })
    expect(parseRepoReference('owner/repo?x=1#y')).toEqual({ owner: 'owner', name: 'repo' })
  })

  it('accepts a /releases path and a /releases/tag/<x> path', () => {
    expect(parseRepoReference('https://github.com/owner/repo/releases')).toEqual({
      owner: 'owner',
      name: 'repo'
    })
    expect(parseRepoReference('https://github.com/owner/repo/releases/tag/v1.2.3')).toEqual({
      owner: 'owner',
      name: 'repo'
    })
    expect(parseRepoReference('owner/repo/releases/tag/v1.2.3')).toEqual({
      owner: 'owner',
      name: 'repo'
    })
  })

  it('trims surrounding whitespace before parsing', () => {
    expect(parseRepoReference('  owner/repo  ')).toEqual({ owner: 'owner', name: 'repo' })
  })

  it('collapses empty path segments', () => {
    expect(parseRepoReference('owner//repo')).toEqual({ owner: 'owner', name: 'repo' })
  })

  it('rejects a schemeless SourceForge host as a host-like owner', () => {
    expect(parseRepoReference('sourceforge.net/projects/cudatext')).toBeNull()
    expect(parseRepoReference('www.sourceforge.net/projects/cudatext')).toBeNull()
  })

  it('rejects a non-GitHub host', () => {
    expect(parseRepoReference('https://gitlab.com/owner/repo')).toBeNull()
  })

  it('rejects an empty or whitespace-only input', () => {
    expect(parseRepoReference('')).toBeNull()
    expect(parseRepoReference('   ')).toBeNull()
  })

  it('rejects an input without both owner and name', () => {
    expect(parseRepoReference('owner')).toBeNull()
    expect(parseRepoReference('/releases')).toBeNull()
    expect(parseRepoReference('https://github.com/owner')).toBeNull()
  })

  it('rejects a part containing whitespace or illegal characters', () => {
    expect(parseRepoReference('own er/repo')).toBeNull()
    expect(parseRepoReference('owner/re po')).toBeNull()
    expect(parseRepoReference('owner/repo!')).toBeNull()
  })

  it('returns the first two segments for a deeper path', () => {
    expect(parseRepoReference('owner/repo/issues/5')).toEqual({ owner: 'owner', name: 'repo' })
  })
})

describe('formatRepoReference', () => {
  it('joins owner and name with a slash', () => {
    expect(formatRepoReference('owner', 'repo')).toBe('owner/repo')
  })

  it('round-trips through parseRepoReference', () => {
    const formatted = formatRepoReference('thexmeta', 'autopacx')
    expect(parseRepoReference(formatted)).toEqual({ owner: 'thexmeta', name: 'autopacx' })
  })
})

describe('ReleaseProvider', () => {
  it('is the github | sourceforge union', () => {
    const providers: ReleaseProvider[] = ['github', 'sourceforge']
    expect(providers).toEqual(['github', 'sourceforge'])
  })
})

describe('parseSourceforgeReference', () => {
  it('parses a full https sourceforge.net project URL', () => {
    expect(parseSourceforgeReference('https://sourceforge.net/projects/cudatext')).toEqual({
      provider: 'sourceforge',
      name: 'cudatext'
    })
  })

  it('accepts the www host and a trailing slash', () => {
    expect(parseSourceforgeReference('https://www.sourceforge.net/projects/cudatext/')).toEqual({
      provider: 'sourceforge',
      name: 'cudatext'
    })
  })

  it('accepts a schemeless sourceforge.net project URL', () => {
    expect(parseSourceforgeReference('sourceforge.net/projects/cudatext')).toEqual({
      provider: 'sourceforge',
      name: 'cudatext'
    })
    expect(parseSourceforgeReference('www.sourceforge.net/projects/cudatext/')).toEqual({
      provider: 'sourceforge',
      name: 'cudatext'
    })
  })

  it('uses the project slug for a deeper path', () => {
    expect(
      parseSourceforgeReference(
        'https://sourceforge.net/projects/cudatext/files/release/1.237.1.1/'
      )
    ).toEqual({ provider: 'sourceforge', name: 'cudatext' })
  })

  it('ignores a query string and fragment', () => {
    expect(
      parseSourceforgeReference('https://sourceforge.net/projects/cudatext/files?path=/release/#x')
    ).toEqual({ provider: 'sourceforge', name: 'cudatext' })
  })

  it('accepts a slug of letters, digits, dot, underscore and dash', () => {
    expect(parseSourceforgeReference('https://sourceforge.net/projects/my.tool_x-2')).toEqual({
      provider: 'sourceforge',
      name: 'my.tool_x-2'
    })
  })

  it('trims surrounding whitespace before parsing', () => {
    expect(parseSourceforgeReference('  https://sourceforge.net/projects/cudatext  ')).toEqual({
      provider: 'sourceforge',
      name: 'cudatext'
    })
  })

  it('rejects a non-SourceForge host', () => {
    expect(parseSourceforgeReference('https://github.com/projects/cudatext')).toBeNull()
    expect(parseSourceforgeReference('https://gitlab.com/projects/cudatext')).toBeNull()
  })

  it('rejects a URL missing the /projects/ segment', () => {
    expect(parseSourceforgeReference('https://sourceforge.net/')).toBeNull()
    expect(parseSourceforgeReference('https://sourceforge.net/files/cudatext')).toBeNull()
  })

  it('rejects a missing or blank slug', () => {
    expect(parseSourceforgeReference('https://sourceforge.net/projects')).toBeNull()
    expect(parseSourceforgeReference('https://sourceforge.net/projects/')).toBeNull()
  })

  it('rejects a bare slug that is not a URL', () => {
    expect(parseSourceforgeReference('cudatext')).toBeNull()
    expect(parseSourceforgeReference('projects/cudatext')).toBeNull()
  })

  it('rejects an empty or whitespace-only input', () => {
    expect(parseSourceforgeReference('')).toBeNull()
    expect(parseSourceforgeReference('   ')).toBeNull()
  })
})

describe('parseRepositoryReference', () => {
  it('dispatches a bare owner/repo slug to github', () => {
    expect(parseRepositoryReference('owner/repo')).toEqual({
      provider: 'github',
      owner: 'owner',
      name: 'repo'
    })
  })

  it('dispatches a github URL to github', () => {
    expect(parseRepositoryReference('https://github.com/owner/repo/releases/tag/v1.2.3')).toEqual({
      provider: 'github',
      owner: 'owner',
      name: 'repo'
    })
  })

  it('dispatches a sourceforge.net URL to sourceforge', () => {
    expect(parseRepositoryReference('https://sourceforge.net/projects/cudatext')).toEqual({
      provider: 'sourceforge',
      name: 'cudatext'
    })
    expect(
      parseRepositoryReference('https://www.sourceforge.net/projects/cudatext/files/release/')
    ).toEqual({ provider: 'sourceforge', name: 'cudatext' })
  })

  it('dispatches a schemeless sourceforge.net URL to sourceforge', () => {
    expect(parseRepositoryReference('sourceforge.net/projects/cudatext')).toEqual({
      provider: 'sourceforge',
      name: 'cudatext'
    })
    expect(parseRepositoryReference('www.sourceforge.net/projects/cudatext')).toEqual({
      provider: 'sourceforge',
      name: 'cudatext'
    })
  })

  it('never accepts a bare SourceForge slug', () => {
    expect(parseRepositoryReference('cudatext')).toBeNull()
  })

  it('rejects an unsupported host', () => {
    expect(parseRepositoryReference('https://gitlab.com/owner/repo')).toBeNull()
    expect(parseRepositoryReference('https://example.com/projects/cudatext')).toBeNull()
  })

  it('rejects an empty or whitespace-only input', () => {
    expect(parseRepositoryReference('')).toBeNull()
    expect(parseRepositoryReference('   ')).toBeNull()
  })

  it('rejects a malformed sourceforge.net URL', () => {
    expect(parseRepositoryReference('https://sourceforge.net/projects')).toBeNull()
    expect(parseRepositoryReference('https://sourceforge.net/')).toBeNull()
  })
})

describe('formatRepositoryReference', () => {
  it('renders a github reference as owner/name', () => {
    expect(formatRepositoryReference({ provider: 'github', owner: 'owner', name: 'repo' })).toBe(
      'owner/repo'
    )
  })

  it('renders a sourceforge reference as sourceforge.net/projects/<slug>', () => {
    expect(formatRepositoryReference({ provider: 'sourceforge', name: 'cudatext' })).toBe(
      'sourceforge.net/projects/cudatext'
    )
  })
})
