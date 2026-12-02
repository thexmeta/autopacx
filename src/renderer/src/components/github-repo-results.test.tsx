// @vitest-environment jsdom
// SPDX-License-Identifier: MIT
// Copyright (c) 2024 PlebOne

import { afterEach, describe, expect, it, vi } from 'vitest'
import { QueryClient } from '@tanstack/react-query'
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'
import { TrackedApp } from '@core/models/tracked-app'
import { GithubRepoResults } from './github-repo-results'
import { installMockApi, renderWithProviders } from '@renderer/src/test-utils'

afterEach(cleanup)

function repoItem(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    full_name: 'facebook/react',
    description: 'The library for web and native user interfaces',
    stargazers_count: 200000,
    language: 'JavaScript',
    license: { spdx_id: 'MIT', name: 'MIT License' },
    default_branch: 'main',
    html_url: 'https://github.com/facebook/react',
    updated_at: '2026-01-01T00:00:00Z',
    ...overrides
  }
}

function searchResult(items: Record<string, unknown>[], extra: Record<string, unknown> = {}) {
  return { total_count: items.length, incomplete_results: false, items, ...extra }
}

describe('GithubRepoResults', () => {
  it('debounces the query and renders the result row', async () => {
    const searchGithubRepositories = vi.fn().mockResolvedValue(searchResult([repoItem()]))
    installMockApi({ searchGithubRepositories })

    renderWithProviders(<GithubRepoResults />)

    const input = screen.getByRole('searchbox')
    // Three rapid edits must collapse into a single debounced request.
    fireEvent.change(input, { target: { value: 'r' } })
    fireEvent.change(input, { target: { value: 're' } })
    fireEvent.change(input, { target: { value: 'react' } })

    expect(await screen.findByText('facebook/react')).toBeInTheDocument()
    expect(screen.getByText('The library for web and native user interfaces')).toBeInTheDocument()
    expect(screen.getByText('MIT')).toBeInTheDocument()
    expect(screen.getByText('★ 200,000')).toBeInTheDocument()
    expect(screen.getByText('JavaScript')).toBeInTheDocument()

    expect(searchGithubRepositories).toHaveBeenCalledTimes(1)
    expect(searchGithubRepositories).toHaveBeenCalledWith({
      query: 'react',
      sort: 'best-match',
      perPage: 30,
      page: 1
    })
  })

  it('shows a warning badge when GitHub reports incomplete results', async () => {
    installMockApi({
      searchGithubRepositories: vi
        .fn()
        .mockResolvedValue(searchResult([repoItem()], { incomplete_results: true }))
    })

    renderWithProviders(<GithubRepoResults />)
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'react' } })

    expect(await screen.findByText('Partial results')).toBeInTheDocument()
  })

  it('surfaces the rate-limit banner with the reset time and a token CTA', async () => {
    const searchGithubRepositories = vi
      .fn()
      .mockRejectedValue(
        new Error(
          "Error invoking remote method 'autopacx:searchGithubRepositories': Error: " +
            'GitHub search rate limit exceeded (status 403, reset 1767225600, retry-after 60)'
        )
      )
    installMockApi({ searchGithubRepositories })

    renderWithProviders(<GithubRepoResults />)
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'react' } })

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('GitHub search rate limit reached.')
    expect(alert).toHaveTextContent(/Resets at/)
    expect(screen.getByRole('button', { name: 'Add a GitHub token' })).toBeInTheDocument()
  })

  it('loads more pages and accumulates the results', async () => {
    const searchGithubRepositories = vi
      .fn()
      .mockResolvedValueOnce(searchResult([repoItem()], { total_count: 2 }))
      .mockResolvedValueOnce(
        searchResult([repoItem({ full_name: 'vuejs/core', stargazers_count: 50000 })], {
          total_count: 2
        })
      )
    installMockApi({ searchGithubRepositories })

    renderWithProviders(<GithubRepoResults />)
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'react' } })

    expect(await screen.findByText('facebook/react')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }))

    expect(await screen.findByText('vuejs/core')).toBeInTheDocument()
    // The first page's row is still present after appending.
    expect(screen.getByText('facebook/react')).toBeInTheDocument()
    expect(searchGithubRepositories).toHaveBeenLastCalledWith(
      expect.objectContaining({ query: 'react', page: 2 })
    )
  })

  it('collects metadata, then the destination, then installs with the full metadata', async () => {
    const addApp = vi.fn().mockResolvedValue(7)
    const installApp = vi.fn().mockResolvedValue({})
    installMockApi({
      searchGithubRepositories: vi.fn().mockResolvedValue(searchResult([repoItem()])),
      getGithubReleaseAssets: vi.fn().mockResolvedValue({
        tagName: 'v1.0.0',
        assets: [
          {
            name: 'app-amd64.deb',
            size: 10,
            downloadUrl: 'https://example.com/app-amd64.deb',
            installType: 'deb'
          }
        ]
      }),
      // The destination dialog resolves a default directory from these targets.
      getInstallTargets: vi.fn().mockResolvedValue({
        candidates: [
          {
            path: '/usr/local/bin',
            writable: true,
            onPath: true,
            ownedByPackage: false,
            recommended: true
          }
        ],
        defaultPath: '/usr/local/bin'
      }),
      getSettings: vi.fn().mockResolvedValue({
        hasGithubToken: false,
        default_architecture: 'amd64',
        default_install_type: 'deb',
        // Pinned so the seeded asset filter cannot depend on the dialog's
        // settings query settling before or after the test edits the field.
        default_asset_filter_pattern: '*.deb'
      }),
      addApp,
      installApp
    })

    renderWithProviders(<GithubRepoResults />)
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'react' } })

    fireEvent.click(await screen.findByRole('button', { name: 'Add and install facebook/react' }))

    // The add-app dialog comes first, seeded with the repo and collecting the
    // metadata only: the destination is asked for separately.
    expect(await screen.findByLabelText('Repository')).toHaveValue('facebook/react')
    expect(screen.getByLabelText('Display name')).toHaveValue('react')
    expect(screen.queryByLabelText('Installation path')).toBeNull()

    fireEvent.change(screen.getByLabelText('Asset filter pattern'), {
      target: { value: '*linux*' }
    })
    fireEvent.change(screen.getByLabelText('Tag prefix'), { target: { value: 'v' } })
    fireEvent.click(screen.getByLabelText(/Include pre-releases/))
    fireEvent.change(screen.getByLabelText('Launch command'), { target: { value: 'react-cli' } })
    fireEvent.change(screen.getByLabelText('Package name'), { target: { value: 'react-cli' } })

    fireEvent.click(screen.getByRole('button', { name: 'Add app' }))

    // The install-options dialog then supplies the destination; wait for its
    // resolved default (named after the launch command) before confirming.
    expect(await screen.findByText('/usr/local/bin/react-cli')).toBeInTheDocument()
    fireEvent.click(await screen.findByRole('button', { name: 'Install' }))

    await waitFor(() => expect(addApp).toHaveBeenCalledTimes(1))
    expect(addApp).toHaveBeenCalledWith({
      provider: 'github',
      repoOwner: 'facebook',
      repoName: 'react',
      displayName: 'react',
      assetFilterPattern: '*linux*',
      tagPrefix: 'v',
      architectures: ['amd64'],
      includePrerelease: true,
      launchCommand: 'react-cli',
      packageName: 'react-cli',
      installType: 'deb',
      targetPath: '/usr/local/bin/react-cli'
    })

    // The asset dialog offers the release packages; a single candidate is
    // preselected, so confirming installs it.
    fireEvent.click(await screen.findByRole('button', { name: 'Install' }))

    await waitFor(() => expect(installApp).toHaveBeenCalledTimes(1))
    const [wire, options] = installApp.mock.calls[0] as [
      Record<string, unknown>,
      Record<string, unknown>
    ]
    // Every collected field reaches the installer, so the auto-pick filters on
    // the pattern the user configured rather than an empty one.
    expect(wire).toMatchObject({
      id: 7,
      repo_owner: 'facebook',
      repo_name: 'react',
      display_name: 'react',
      asset_filter_pattern: '*linux*',
      tag_prefix: 'v',
      architectures: ['amd64'],
      include_prerelease: true,
      install_type: 'deb',
      launch_command: 'react-cli',
      package_name: 'react-cli',
      target_path: '/usr/local/bin/react-cli'
    })
    expect(options).toEqual({
      targetPath: '/usr/local/bin/react-cli',
      binaryName: 'react-cli',
      assetName: 'app-amd64.deb'
    })
  })

  it('continues to install the tracked row when the backend reports it already exists', async () => {
    const existing = new TrackedApp({
      id: 42,
      repoOwner: 'facebook',
      repoName: 'react',
      displayName: 'react',
      createdAt: new Date('2026-01-01T00:00:00Z')
    })
    const addApp = vi.fn().mockRejectedValue(new Error('App already exists'))
    const installApp = vi.fn().mockResolvedValue({})
    installMockApi({
      searchGithubRepositories: vi.fn().mockResolvedValue(searchResult([repoItem()])),
      getApps: vi.fn().mockResolvedValue([existing.toMap()]),
      getGithubReleaseAssets: vi.fn().mockResolvedValue({
        tagName: 'v1.0.0',
        assets: [
          {
            name: 'app-amd64.deb',
            size: 10,
            downloadUrl: 'https://example.com/app-amd64.deb',
            installType: 'deb'
          }
        ]
      }),
      addApp,
      installApp
    })

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    renderWithProviders(<GithubRepoResults />, { client })
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'react' } })

    fireEvent.click(await screen.findByRole('button', { name: 'Add and install facebook/react' }))
    expect(await screen.findByLabelText('Repository')).toHaveValue('facebook/react')
    // Wait for the tracked list, so the backend verdict can be resolved to a row.
    await waitFor(() => expect(client.getQueryData(['apps'])).toBeDefined())

    fireEvent.click(screen.getByRole('button', { name: 'Add app' }))
    expect(await screen.findByText('react is already tracked.')).toBeInTheDocument()
    fireEvent.click(await screen.findByRole('button', { name: 'Install' }))

    await waitFor(() => expect(addApp).toHaveBeenCalledTimes(1))
    // The backend error is surfaced, never swallowed.
    expect(await screen.findByText(/App already exists/)).toBeInTheDocument()

    // The flow still reaches the asset picker with the already-tracked row.
    fireEvent.click(await screen.findByRole('button', { name: 'Install' }))
    await waitFor(() => expect(installApp).toHaveBeenCalledTimes(1))
    const [wire] = installApp.mock.calls[0] as [Record<string, unknown>]
    expect(wire['id']).toBe(42)
    expect(wire['repo_owner']).toBe('facebook')
  })

  it('adds a repository to the list without installing it', async () => {
    const addApp = vi.fn().mockResolvedValue(11)
    const installApp = vi.fn().mockResolvedValue({})
    installMockApi({
      searchGithubRepositories: vi.fn().mockResolvedValue(searchResult([repoItem()])),
      addApp,
      installApp
    })
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const invalidate = vi.spyOn(client, 'invalidateQueries')

    renderWithProviders(<GithubRepoResults />, { client })
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'react' } })

    fireEvent.click(await screen.findByRole('button', { name: 'Add facebook/react to list' }))

    await waitFor(() =>
      expect(addApp).toHaveBeenCalledWith({
        repoOwner: 'facebook',
        repoName: 'react',
        displayName: 'react'
      })
    )
    // No install dialog, no install mutation.
    expect(installApp).not.toHaveBeenCalled()
    expect(screen.queryByRole('button', { name: 'Install' })).toBeNull()
    // The tracked list is invalidated so the new item appears.
    await waitFor(() => expect(invalidate).toHaveBeenCalledWith({ queryKey: ['apps'] }))
  })

  it('shows a searching status and dims stale rows while the next page loads', async () => {
    let resolveSecond: ((value: unknown) => void) | undefined
    const second = new Promise<unknown>((resolve) => {
      resolveSecond = resolve
    })
    const searchGithubRepositories = vi
      .fn()
      .mockResolvedValueOnce(searchResult([repoItem()], { total_count: 2 }))
      .mockReturnValueOnce(second)
    installMockApi({ searchGithubRepositories })

    renderWithProviders(<GithubRepoResults />)
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'react' } })
    expect(await screen.findByText('facebook/react')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Load more' }))
    await waitFor(() => expect(searchGithubRepositories).toHaveBeenCalledTimes(2))

    // The first page stays visible (keepPreviousData) but is dimmed and flagged.
    expect(screen.getByText('Searching…')).toBeInTheDocument()
    const list = screen.getByRole('list', { name: 'GitHub repository results' })
    expect(list.className).toContain('opacity-60')
    expect(screen.getByText('facebook/react')).toBeInTheDocument()

    resolveSecond?.(
      searchResult([repoItem({ full_name: 'vuejs/core', stargazers_count: 50000 })], {
        total_count: 2
      })
    )
    expect(await screen.findByText('vuejs/core')).toBeInTheDocument()
    // Once settled the stale dimming is removed.
    await waitFor(() =>
      expect(
        screen.getByRole('list', { name: 'GitHub repository results' }).className
      ).not.toContain('opacity-60')
    )
  })

  it('shows an inline error with retry when loading more fails but rows remain', async () => {
    const searchGithubRepositories = vi
      .fn()
      .mockResolvedValueOnce(searchResult([repoItem()], { total_count: 2 }))
      .mockRejectedValueOnce(new Error('network exploded'))
      .mockResolvedValue(
        searchResult([repoItem({ full_name: 'vuejs/core', stargazers_count: 50000 })], {
          total_count: 2
        })
      )
    installMockApi({ searchGithubRepositories })

    renderWithProviders(<GithubRepoResults />)
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'react' } })
    expect(await screen.findByText('facebook/react')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Load more' }))

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('network exploded')
    // The already-loaded row is not replaced by an empty state.
    expect(screen.getByText('facebook/react')).toBeInTheDocument()

    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(searchGithubRepositories).toHaveBeenCalledTimes(3))
  })

  it('reports how many results are shown and notes the GitHub cap', async () => {
    installMockApi({
      searchGithubRepositories: vi
        .fn()
        .mockResolvedValue(searchResult([repoItem()], { total_count: 1200 }))
    })

    renderWithProviders(<GithubRepoResults />)
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'react' } })

    expect(await screen.findByText(/Showing 1 of 1,000/)).toBeInTheDocument()
    expect(screen.getByText(/GitHub caps search results at 1,000/)).toBeInTheDocument()
  })

  it('names the search field "Search GitHub repositories"', async () => {
    installMockApi({ searchGithubRepositories: vi.fn().mockResolvedValue(searchResult([])) })

    renderWithProviders(<GithubRepoResults />)

    expect(
      screen.getByRole('searchbox', { name: 'Search GitHub repositories' })
    ).toBeInTheDocument()
  })
})
