// @vitest-environment jsdom
// SPDX-License-Identifier: MIT
// Copyright (c) 2024 PlebOne

import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'
import { globDenotesArchitecture } from '@core/index'
import { TrackedApp } from '@core/models/tracked-app'
import { EditAppDialog } from './edit-app-dialog'
import { installMockApi, renderWithProviders } from '@renderer/src/test-utils'

afterEach(cleanup)

/** Builds a tracked app with sensible defaults for the edit dialog. */
function trackedApp(
  overrides: Partial<ConstructorParameters<typeof TrackedApp>[0]> = {}
): TrackedApp {
  return new TrackedApp({
    id: 7,
    repoOwner: 'owner',
    repoName: 'repo',
    displayName: 'My App',
    createdAt: new Date('2024-01-01T00:00:00Z'),
    ...overrides
  })
}

/** The release assets the mocked bridge returns for the picker and preview. */
const ASSETS = {
  tagName: 'v1.0.0',
  publishedAt: '2026-03-04T00:00:00Z',
  assets: [
    {
      name: 'app-amd64.deb',
      size: 2048,
      downloadUrl: 'https://example.com/app-amd64.deb',
      installType: 'deb'
    },
    {
      name: 'app-linux.tar.gz',
      size: 4096,
      downloadUrl: 'https://example.com/app-linux.tar.gz',
      installType: 'binary'
    }
  ],
  matchedNames: ['app-amd64.deb'],
  totalAssets: 2
}

/** The install-target candidates the mocked bridge returns for the picker. */
const TARGETS = {
  candidates: [
    {
      path: '/home/u/.local/bin',
      writable: true,
      onPath: true,
      ownedByPackage: false,
      recommended: true
    },
    {
      path: '/usr/bin',
      writable: false,
      onPath: true,
      ownedByPackage: true,
      recommended: false
    }
  ],
  defaultPath: '/home/u/.local/bin'
}

describe('EditAppDialog', () => {
  it('pre-fills the single repository field and shows the resolved reference', () => {
    installMockApi({})

    renderWithProviders(<EditAppDialog open app={trackedApp()} onClose={() => {}} />)

    expect(screen.getByLabelText('Repository')).toHaveValue('owner/repo')
    expect(screen.getByText('Resolved: owner/repo')).toBeInTheDocument()
  })

  it('parses the repository field and updates the app on save', async () => {
    const updateApp = vi.fn().mockResolvedValue(undefined)
    const onClose = vi.fn()
    installMockApi({ updateApp })

    renderWithProviders(
      <EditAppDialog open app={trackedApp({ architectures: ['amd64'] })} onClose={onClose} />
    )

    fireEvent.change(screen.getByLabelText('Repository'), { target: { value: 'newowner/newrepo' } })
    expect(await screen.findByText('Resolved: newowner/newrepo')).toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('Display name'), { target: { value: 'Renamed' } })

    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))

    await waitFor(() => expect(updateApp).toHaveBeenCalledTimes(1))
    expect(updateApp.mock.calls[0]?.[0]).toMatchObject({
      id: 7,
      provider: 'github',
      repo_owner: 'newowner',
      repo_name: 'newrepo',
      display_name: 'Renamed',
      architectures: ['amd64']
    })
    await waitFor(() => expect(onClose).toHaveBeenCalled())
  })

  it('pre-fills a SourceForge project and saves it with the sourceforge provider', async () => {
    const updateApp = vi.fn().mockResolvedValue(undefined)
    installMockApi({ updateApp })

    renderWithProviders(
      <EditAppDialog
        open
        app={trackedApp({ provider: 'sourceforge', repoOwner: '', repoName: 'cudatext' })}
        onClose={() => {}}
      />
    )

    expect(screen.getByLabelText('Repository')).toHaveValue(
      'https://sourceforge.net/projects/cudatext/'
    )
    expect(screen.getByText('Resolved: sourceforge.net/projects/cudatext')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))

    await waitFor(() => expect(updateApp).toHaveBeenCalledTimes(1))
    expect(updateApp.mock.calls[0]?.[0]).toMatchObject({
      provider: 'sourceforge',
      repo_owner: '',
      repo_name: 'cudatext'
    })
  })

  it('shows a provider-aware dialog description for a SourceForge project', () => {
    installMockApi({})

    renderWithProviders(
      <EditAppDialog
        open
        app={trackedApp({ provider: 'sourceforge', repoOwner: '', repoName: 'cudatext' })}
        onClose={() => {}}
      />
    )

    expect(screen.getByText('sourceforge.net/projects/cudatext')).toBeInTheDocument()
    expect(screen.queryByText('/cudatext')).not.toBeInTheDocument()
  })

  it('shows the owner/repo dialog description for a github app', () => {
    installMockApi({})

    renderWithProviders(<EditAppDialog open app={trackedApp()} onClose={() => {}} />)

    expect(screen.getByText('owner/repo')).toBeInTheDocument()
  })

  it('adds a selected architecture through the shared ArchSelect', async () => {
    const updateApp = vi.fn().mockResolvedValue(undefined)
    installMockApi({ updateApp })

    renderWithProviders(
      <EditAppDialog open app={trackedApp({ architectures: ['amd64'] })} onClose={() => {}} />
    )

    fireEvent.click(screen.getByLabelText('arm64'))
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))

    await waitFor(() => expect(updateApp).toHaveBeenCalledTimes(1))
    expect(updateApp.mock.calls[0]?.[0]).toMatchObject({ architectures: ['amd64', 'arm64'] })
  })

  it('rejects a malformed repository reference', async () => {
    const updateApp = vi.fn().mockResolvedValue(undefined)
    installMockApi({ updateApp })

    renderWithProviders(<EditAppDialog open app={trackedApp()} onClose={() => {}} />)

    fireEvent.change(screen.getByLabelText('Repository'), { target: { value: 'just-a-name' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))

    expect(
      await screen.findByText('Enter owner/name, a GitHub URL or a SourceForge project URL')
    ).toBeInTheDocument()
    expect(updateApp).not.toHaveBeenCalled()
  })

  it('rejects a URL whose host is neither GitHub nor SourceForge', async () => {
    const updateApp = vi.fn().mockResolvedValue(undefined)
    installMockApi({ updateApp })

    renderWithProviders(<EditAppDialog open app={trackedApp()} onClose={() => {}} />)

    fireEvent.change(screen.getByLabelText('Repository'), {
      target: { value: 'https://gitlab.com/owner/repo' }
    })
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))

    expect(
      await screen.findByText('Enter owner/name, a GitHub URL or a SourceForge project URL')
    ).toBeInTheDocument()
    expect(updateApp).not.toHaveBeenCalled()
  })

  it('requires a display name', async () => {
    const updateApp = vi.fn().mockResolvedValue(undefined)
    installMockApi({ updateApp })

    renderWithProviders(<EditAppDialog open app={trackedApp()} onClose={() => {}} />)

    fireEvent.change(screen.getByLabelText('Display name'), { target: { value: '' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))

    expect(await screen.findByText('Display name is required')).toBeInTheDocument()
    expect(updateApp).not.toHaveBeenCalled()
  })

  it('renders nothing when no app is supplied', () => {
    installMockApi({})

    const { container } = renderWithProviders(<EditAppDialog open app={null} onClose={() => {}} />)

    expect(container).toBeEmptyDOMElement()
  })

  it('renders a live release preview and a selectable asset list once the repo parses', async () => {
    installMockApi({ getGithubReleaseAssets: vi.fn().mockResolvedValue(ASSETS) })

    renderWithProviders(<EditAppDialog open app={trackedApp()} onClose={() => {}} />)

    expect(screen.getByLabelText('Release preview')).toBeInTheDocument()
    expect(screen.getByLabelText('Release package')).toBeInTheDocument()
    expect(await screen.findByRole('radio', { name: 'app-amd64.deb' })).toBeInTheDocument()
    expect(screen.getByRole('radio', { name: 'app-linux.tar.gz' })).toBeInTheDocument()
    expect(screen.getByRole('radio', { name: 'Auto' })).toBeInTheDocument()
  })

  it('pre-selects the saved asset name on open', async () => {
    installMockApi({ getGithubReleaseAssets: vi.fn().mockResolvedValue(ASSETS) })

    renderWithProviders(
      <EditAppDialog open app={trackedApp({ assetName: 'app-linux.tar.gz' })} onClose={() => {}} />
    )

    const selected = await screen.findByRole('radio', { name: 'app-linux.tar.gz' })
    expect(selected).toBeChecked()
    expect(screen.getByRole('radio', { name: 'Auto' })).not.toBeChecked()
  })

  it('sends the newly selected asset name in the updateApp payload', async () => {
    const updateApp = vi.fn().mockResolvedValue(undefined)
    installMockApi({ updateApp, getGithubReleaseAssets: vi.fn().mockResolvedValue(ASSETS) })

    renderWithProviders(<EditAppDialog open app={trackedApp()} onClose={() => {}} />)

    fireEvent.click(await screen.findByRole('radio', { name: 'app-linux.tar.gz' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))

    await waitFor(() => expect(updateApp).toHaveBeenCalledTimes(1))
    expect(updateApp.mock.calls[0]?.[0]).toMatchObject({ asset_name: 'app-linux.tar.gz' })
  })

  it('sends a null asset name when Auto is chosen', async () => {
    const updateApp = vi.fn().mockResolvedValue(undefined)
    installMockApi({ updateApp, getGithubReleaseAssets: vi.fn().mockResolvedValue(ASSETS) })

    renderWithProviders(
      <EditAppDialog open app={trackedApp({ assetName: 'app-amd64.deb' })} onClose={() => {}} />
    )

    fireEvent.click(await screen.findByRole('radio', { name: 'Auto' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))

    await waitFor(() => expect(updateApp).toHaveBeenCalledTimes(1))
    expect(updateApp.mock.calls[0]?.[0]).toMatchObject({ asset_name: null })
  })

  it('keeps the filter fields editable and reacts in the preview', async () => {
    const getGithubReleaseAssets = vi.fn().mockResolvedValue(ASSETS)
    installMockApi({ getGithubReleaseAssets })

    renderWithProviders(<EditAppDialog open app={trackedApp()} onClose={() => {}} />)

    const field = screen.getByLabelText('Asset filter pattern')
    fireEvent.change(field, { target: { value: '*.deb' } })
    expect(field).toHaveValue('*.deb')

    await waitFor(() =>
      expect(getGithubReleaseAssets).toHaveBeenCalledWith(
        expect.objectContaining({ assetFilterPattern: '*.deb' })
      )
    )
  })

  it('clears a stored non-arch asset filter pattern that has no architectures', () => {
    installMockApi({})

    renderWithProviders(
      <EditAppDialog
        open
        app={trackedApp({ assetFilterPattern: 'taskwire', architectures: [] })}
        onClose={() => {}}
      />
    )

    expect(screen.getByLabelText('Asset filter pattern')).toHaveValue('')
  })

  it('keeps a stored architecture glob as the asset filter pattern', () => {
    installMockApi({})

    renderWithProviders(
      <EditAppDialog
        open
        app={trackedApp({ assetFilterPattern: '*amd64*', architectures: [] })}
        onClose={() => {}}
      />
    )

    expect(screen.getByLabelText('Asset filter pattern')).toHaveValue('*amd64*')
  })

  it('agrees with globDenotesArchitecture on x86_64 and armhf alias globs', () => {
    installMockApi({})

    for (const pattern of ['*x86_64*', '*armhf*']) {
      // The predicate must recognise the alias spelling...
      expect(globDenotesArchitecture(pattern)).toBe(true)

      // ...and the seed must keep exactly the globs the predicate denotes.
      const view = renderWithProviders(
        <EditAppDialog
          open
          app={trackedApp({ assetFilterPattern: pattern, architectures: [] })}
          onClose={() => {}}
        />
      )
      expect(screen.getByLabelText('Asset filter pattern')).toHaveValue(pattern)
      view.unmount()
    }
  })

  it('keeps a stored non-arch glob when architectures are selected', () => {
    installMockApi({})

    renderWithProviders(
      <EditAppDialog
        open
        app={trackedApp({ assetFilterPattern: '*deb', architectures: ['amd64'] })}
        onClose={() => {}}
      />
    )

    expect(screen.getByLabelText('Asset filter pattern')).toHaveValue('*deb')
  })

  it('shows the install-location picker for a binary install', async () => {
    installMockApi({ getInstallTargets: vi.fn().mockResolvedValue(TARGETS) })

    renderWithProviders(
      <EditAppDialog open app={trackedApp({ installType: 'binary' })} onClose={() => {}} />
    )

    expect(await screen.findByLabelText('Install location')).toBeInTheDocument()
    expect(await screen.findByRole('radio', { name: 'Installer default' })).toBeInTheDocument()
    expect(await screen.findByRole('radio', { name: '/usr/bin' })).toBeInTheDocument()
    expect(screen.getByText('system-managed')).toBeInTheDocument()
  })

  it('omits the install-location picker for deb and AppImage installs', () => {
    installMockApi({ getInstallTargets: vi.fn().mockResolvedValue(TARGETS) })

    const deb = renderWithProviders(
      <EditAppDialog open app={trackedApp({ installType: 'deb' })} onClose={() => {}} />
    )
    expect(screen.queryByLabelText('Install location')).not.toBeInTheDocument()
    deb.unmount()

    renderWithProviders(
      <EditAppDialog open app={trackedApp({ installType: 'appImage' })} onClose={() => {}} />
    )
    expect(screen.queryByLabelText('Install location')).not.toBeInTheDocument()
  })

  it('pre-selects the saved install target on open', async () => {
    installMockApi({ getInstallTargets: vi.fn().mockResolvedValue(TARGETS) })

    renderWithProviders(
      <EditAppDialog
        open
        app={trackedApp({ installType: 'binary', targetPath: '/usr/bin/repo' })}
        onClose={() => {}}
      />
    )

    const selected = await screen.findByRole('radio', { name: '/usr/bin' })
    expect(selected).toBeChecked()
    expect(screen.getByRole('radio', { name: 'Installer default' })).not.toBeChecked()
  })

  it('composes the chosen directory and binary name into the saved target path', async () => {
    const updateApp = vi.fn().mockResolvedValue(undefined)
    installMockApi({ updateApp, getInstallTargets: vi.fn().mockResolvedValue(TARGETS) })

    renderWithProviders(
      <EditAppDialog open app={trackedApp({ installType: 'binary' })} onClose={() => {}} />
    )

    fireEvent.click(await screen.findByRole('radio', { name: '/usr/bin' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))

    await waitFor(() => expect(updateApp).toHaveBeenCalledTimes(1))
    expect(updateApp.mock.calls[0]?.[0]).toMatchObject({ target_path: '/usr/bin/repo' })
  })

  it('clears the install target to the installer default', async () => {
    const updateApp = vi.fn().mockResolvedValue(undefined)
    installMockApi({ updateApp, getInstallTargets: vi.fn().mockResolvedValue(TARGETS) })

    renderWithProviders(
      <EditAppDialog
        open
        app={trackedApp({ installType: 'binary', targetPath: '/usr/bin/repo' })}
        onClose={() => {}}
      />
    )

    fireEvent.click(await screen.findByRole('radio', { name: 'Installer default' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))

    await waitFor(() => expect(updateApp).toHaveBeenCalledTimes(1))
    expect(updateApp.mock.calls[0]?.[0]).toMatchObject({ target_path: null })
  })

  it('renders the install-type selector', () => {
    installMockApi({})

    renderWithProviders(<EditAppDialog open app={trackedApp()} onClose={() => {}} />)

    expect(screen.getByLabelText('Install type')).toBeInTheDocument()
  })

  it('pre-selects the saved install type on open', () => {
    installMockApi({})

    renderWithProviders(
      <EditAppDialog open app={trackedApp({ installType: 'deb' })} onClose={() => {}} />
    )

    expect(screen.getByLabelText('Install type')).toHaveValue('deb')
  })

  it('persists the chosen install type in the updateApp payload', async () => {
    const updateApp = vi.fn().mockResolvedValue(undefined)
    installMockApi({ updateApp, getInstallTargets: vi.fn().mockResolvedValue(TARGETS) })

    renderWithProviders(<EditAppDialog open app={trackedApp()} onClose={() => {}} />)

    fireEvent.change(screen.getByLabelText('Install type'), { target: { value: 'appImage' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))

    await waitFor(() => expect(updateApp).toHaveBeenCalledTimes(1))
    expect(updateApp.mock.calls[0]?.[0]).toMatchObject({ install_type: 'appImage' })
  })

  it('sends a null install type when Not specified is chosen', async () => {
    const updateApp = vi.fn().mockResolvedValue(undefined)
    installMockApi({ updateApp })

    renderWithProviders(
      <EditAppDialog open app={trackedApp({ installType: 'deb' })} onClose={() => {}} />
    )

    fireEvent.change(screen.getByLabelText('Install type'), { target: { value: '' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))

    await waitFor(() => expect(updateApp).toHaveBeenCalledTimes(1))
    expect(updateApp.mock.calls[0]?.[0]).toMatchObject({ install_type: null })
  })

  it('disables the install-type selector for an installed app', () => {
    installMockApi({})

    renderWithProviders(
      <EditAppDialog
        open
        app={trackedApp({ installType: 'deb', installedVersion: '1.0.0' })}
        onClose={() => {}}
      />
    )

    const select = screen.getByLabelText('Install type')
    expect(select).toBeDisabled()
    expect(select).toHaveAttribute('title')
  })

  it('asks the bridge for install targets using a non-empty name', async () => {
    const getInstallTargets = vi.fn().mockResolvedValue(TARGETS)
    installMockApi({ getInstallTargets })

    renderWithProviders(
      <EditAppDialog open app={trackedApp({ installType: 'binary' })} onClose={() => {}} />
    )

    await waitFor(() => expect(getInstallTargets).toHaveBeenCalled())
    const [input] = getInstallTargets.mock.calls[0] ?? []
    expect(typeof input?.name).toBe('string')
    expect((input?.name as string).length).toBeGreaterThan(0)
  })
})
