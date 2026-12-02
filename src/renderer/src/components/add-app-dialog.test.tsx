// @vitest-environment jsdom
// SPDX-License-Identifier: MIT
// Copyright (c) 2024 PlebOne

import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'
import { TrackedApp } from '@core/models/tracked-app'
import { AddAppDialog } from './add-app-dialog'
import { installMockApi, renderWithProviders } from '@renderer/src/test-utils'

afterEach(cleanup)

/** Settings that seed a deterministic default architecture. */
function settings(): Record<string, unknown> {
  return { hasGithubToken: false, default_architecture: 'amd64' }
}

describe('AddAppDialog', () => {
  it('validates required fields and does not call addApp when empty', async () => {
    const addApp = vi.fn().mockResolvedValue(1)
    installMockApi({ addApp, getSettings: vi.fn().mockResolvedValue(settings()) })

    renderWithProviders(<AddAppDialog open onClose={() => {}} />)

    fireEvent.click(screen.getByRole('button', { name: 'Add app' }))

    expect(await screen.findByText('Repository is required')).toBeInTheDocument()
    expect(addApp).not.toHaveBeenCalled()
  })

  it('offers the App Folder install type and forwards the selection', async () => {
    const addApp = vi.fn().mockResolvedValue(1)
    installMockApi({ addApp, getSettings: vi.fn().mockResolvedValue(settings()) })

    renderWithProviders(<AddAppDialog open onClose={() => {}} />)

    expect(await screen.findByRole('option', { name: 'App Folder' })).toBeInTheDocument()

    fireEvent.change(screen.getByLabelText('Repository'), { target: { value: 'owner/repo' } })
    fireEvent.change(screen.getByLabelText('Display name'), { target: { value: 'My App' } })
    fireEvent.change(screen.getByLabelText('Install type'), { target: { value: 'appFolder' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add app' }))

    await waitFor(() =>
      expect(addApp).toHaveBeenCalledWith(expect.objectContaining({ installType: 'appFolder' }))
    )
  })

  it('parses the repository field and sends the mapped input with defaults', async () => {
    const addApp = vi.fn().mockResolvedValue(1)
    const onClose = vi.fn()
    installMockApi({ addApp, getSettings: vi.fn().mockResolvedValue(settings()) })

    renderWithProviders(<AddAppDialog open onClose={onClose} />)

    // The settings-driven defaults arrive asynchronously.
    await waitFor(() => expect(screen.getByLabelText('amd64')).toBeChecked())

    fireEvent.change(screen.getByLabelText('Repository'), { target: { value: 'owner/repo' } })
    expect(await screen.findByText('Resolved: owner/repo')).toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('Display name'), { target: { value: 'My App' } })
    fireEvent.click(screen.getByLabelText(/Include pre-releases/))

    fireEvent.click(screen.getByRole('button', { name: 'Add app' }))

    await waitFor(() => expect(addApp).toHaveBeenCalledTimes(1))
    expect(addApp).toHaveBeenCalledWith({
      provider: 'github',
      repoOwner: 'owner',
      repoName: 'repo',
      displayName: 'My App',
      assetFilterPattern: '*amd64*',
      tagPrefix: null,
      architectures: ['amd64'],
      includePrerelease: true,
      launchCommand: null,
      packageName: null,
      installType: null,
      targetPath: null
    })
    await waitFor(() => expect(onClose).toHaveBeenCalled())
  })

  it('resolves a GitHub URL to the github provider', async () => {
    const addApp = vi.fn().mockResolvedValue(1)
    installMockApi({ addApp, getSettings: vi.fn().mockResolvedValue(settings()) })

    renderWithProviders(<AddAppDialog open onClose={() => {}} />)

    fireEvent.change(screen.getByLabelText('Repository'), {
      target: { value: 'https://github.com/owner/repo' }
    })
    expect(await screen.findByText('Resolved: owner/repo')).toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('Display name'), { target: { value: 'My App' } })

    fireEvent.click(screen.getByRole('button', { name: 'Add app' }))

    await waitFor(() => expect(addApp).toHaveBeenCalledTimes(1))
    expect(addApp.mock.calls[0]?.[0]).toMatchObject({
      provider: 'github',
      repoOwner: 'owner',
      repoName: 'repo'
    })
  })

  it('resolves a SourceForge project URL to the sourceforge provider', async () => {
    const addApp = vi.fn().mockResolvedValue(1)
    installMockApi({ addApp, getSettings: vi.fn().mockResolvedValue(settings()) })

    renderWithProviders(<AddAppDialog open onClose={() => {}} />)

    fireEvent.change(screen.getByLabelText('Repository'), {
      target: { value: 'https://sourceforge.net/projects/cudatext' }
    })
    expect(
      await screen.findByText('Resolved: sourceforge.net/projects/cudatext')
    ).toBeInTheDocument()
    // The project slug auto-fills the display name.
    expect(screen.getByLabelText('Display name')).toHaveValue('cudatext')

    fireEvent.click(screen.getByRole('button', { name: 'Add app' }))

    await waitFor(() => expect(addApp).toHaveBeenCalledTimes(1))
    expect(addApp.mock.calls[0]?.[0]).toMatchObject({
      provider: 'sourceforge',
      repoOwner: '',
      repoName: 'cudatext',
      displayName: 'cudatext'
    })
  })

  it('rejects a malformed repository reference', async () => {
    const addApp = vi.fn().mockResolvedValue(1)
    installMockApi({ addApp, getSettings: vi.fn().mockResolvedValue(settings()) })

    renderWithProviders(<AddAppDialog open onClose={() => {}} />)

    fireEvent.change(screen.getByLabelText('Repository'), { target: { value: 'just-a-name' } })
    fireEvent.change(screen.getByLabelText('Display name'), { target: { value: 'My App' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add app' }))

    expect(
      await screen.findByText('Enter owner/name, a GitHub URL or a SourceForge project URL')
    ).toBeInTheDocument()
    expect(addApp).not.toHaveBeenCalled()
  })

  it('rejects a URL whose host is neither GitHub nor SourceForge', async () => {
    const addApp = vi.fn().mockResolvedValue(1)
    installMockApi({ addApp, getSettings: vi.fn().mockResolvedValue(settings()) })

    renderWithProviders(<AddAppDialog open onClose={() => {}} />)

    fireEvent.change(screen.getByLabelText('Repository'), {
      target: { value: 'https://gitlab.com/owner/repo' }
    })
    fireEvent.change(screen.getByLabelText('Display name'), { target: { value: 'My App' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add app' }))

    expect(
      await screen.findByText('Enter owner/name, a GitHub URL or a SourceForge project URL')
    ).toBeInTheDocument()
    expect(addApp).not.toHaveBeenCalled()
  })

  it('sends the selected install type', async () => {
    const addApp = vi.fn().mockResolvedValue(1)
    installMockApi({ addApp, getSettings: vi.fn().mockResolvedValue(settings()) })

    renderWithProviders(<AddAppDialog open onClose={() => {}} />)

    fireEvent.change(screen.getByLabelText('Repository'), { target: { value: 'owner/repo' } })
    fireEvent.change(screen.getByLabelText('Display name'), { target: { value: 'My App' } })
    fireEvent.change(screen.getByLabelText('Install type'), { target: { value: 'binary' } })

    fireEvent.click(screen.getByRole('button', { name: 'Add app' }))

    await waitFor(() => expect(addApp).toHaveBeenCalledTimes(1))
    expect(addApp.mock.calls[0]?.[0]).toMatchObject({ installType: 'binary' })
  })

  it('pre-fills arch selection, install type, asset filter and arch types from settings', async () => {
    installMockApi({
      getSettings: vi.fn().mockResolvedValue({
        hasGithubToken: false,
        default_architectures: ['arm64'],
        default_install_type: 'deb',
        default_arch_type: ['amd64', 'arm64', 'riscv64'],
        default_asset_filter_pattern: '*.deb'
      })
    })

    renderWithProviders(<AddAppDialog open onClose={() => {}} />)

    // Arch selection is pre-filled from default_architectures.
    await waitFor(() => expect(screen.getByLabelText('arm64')).toBeChecked())
    // The picker offers the configured architecture types (arch type).
    expect(screen.getByLabelText('riscv64')).toBeInTheDocument()
    // Install type and asset filter come straight from settings.
    expect(screen.getByLabelText('Install type')).toHaveValue('deb')
    expect(screen.getByLabelText('Asset filter pattern')).toHaveValue('*.deb')
  })

  it('pastes a repository reference from the clipboard', async () => {
    installMockApi({
      getSettings: vi.fn().mockResolvedValue(settings()),
      readClipboardText: vi.fn().mockResolvedValue('https://github.com/owner/repo')
    })

    renderWithProviders(<AddAppDialog open onClose={() => {}} />)

    fireEvent.click(screen.getByRole('button', { name: 'Paste from clipboard' }))

    await waitFor(() => expect(screen.getByLabelText('Repository')).toHaveValue('owner/repo'))
    expect(await screen.findByText('Resolved: owner/repo')).toBeInTheDocument()
  })

  it('warns when the clipboard read fails', async () => {
    installMockApi({
      getSettings: vi.fn().mockResolvedValue(settings()),
      readClipboardText: vi.fn().mockRejectedValue(new Error('clipboard unavailable'))
    })

    renderWithProviders(<AddAppDialog open onClose={() => {}} />)

    fireEvent.click(screen.getByRole('button', { name: 'Paste from clipboard' }))

    expect(await screen.findByText('Could not read the clipboard.')).toBeInTheDocument()
  })

  it('auto-fills the display name from the repo name until it is edited', async () => {
    installMockApi({ getSettings: vi.fn().mockResolvedValue(settings()) })

    renderWithProviders(<AddAppDialog open onClose={() => {}} />)

    fireEvent.change(screen.getByLabelText('Repository'), { target: { value: 'owner/codegraph' } })
    await waitFor(() => expect(screen.getByLabelText('Display name')).toHaveValue('codegraph'))

    // Still auto-filling while the name has not been touched.
    fireEvent.change(screen.getByLabelText('Repository'), { target: { value: 'owner/other' } })
    await waitFor(() => expect(screen.getByLabelText('Display name')).toHaveValue('other'))
  })

  it('does not clobber a manually edited display name', async () => {
    installMockApi({ getSettings: vi.fn().mockResolvedValue(settings()) })

    renderWithProviders(<AddAppDialog open onClose={() => {}} />)

    fireEvent.change(screen.getByLabelText('Repository'), { target: { value: 'owner/codegraph' } })
    await waitFor(() => expect(screen.getByLabelText('Display name')).toHaveValue('codegraph'))

    fireEvent.change(screen.getByLabelText('Display name'), { target: { value: 'My Tool' } })
    fireEvent.change(screen.getByLabelText('Repository'), { target: { value: 'owner/other' } })

    await waitFor(() => expect(screen.getByLabelText('Display name')).toHaveValue('My Tool'))
  })

  it('sends the trimmed installation path as targetPath', async () => {
    const addApp = vi.fn().mockResolvedValue(1)
    installMockApi({ addApp, getSettings: vi.fn().mockResolvedValue(settings()) })

    renderWithProviders(<AddAppDialog open onClose={() => {}} />)

    fireEvent.change(screen.getByLabelText('Repository'), { target: { value: 'owner/repo' } })
    fireEvent.change(screen.getByLabelText('Display name'), { target: { value: 'My App' } })
    fireEvent.change(screen.getByLabelText('Installation path'), {
      target: { value: '  /home/u/.local/bin/my-app  ' }
    })

    fireEvent.click(screen.getByRole('button', { name: 'Add app' }))

    await waitFor(() => expect(addApp).toHaveBeenCalledTimes(1))
    expect(addApp.mock.calls[0]?.[0]).toMatchObject({ targetPath: '/home/u/.local/bin/my-app' })
  })

  it('rejects an installation path that is not absolute', async () => {
    const addApp = vi.fn().mockResolvedValue(1)
    installMockApi({ addApp, getSettings: vi.fn().mockResolvedValue(settings()) })

    renderWithProviders(<AddAppDialog open onClose={() => {}} />)

    fireEvent.change(screen.getByLabelText('Repository'), { target: { value: 'owner/repo' } })
    fireEvent.change(screen.getByLabelText('Display name'), { target: { value: 'My App' } })
    fireEvent.change(screen.getByLabelText('Installation path'), {
      target: { value: 'bin/my-app' }
    })

    fireEvent.click(screen.getByRole('button', { name: 'Add app' }))

    expect(await screen.findByText('Install path must be absolute: bin/my-app')).toBeInTheDocument()
    expect(addApp).not.toHaveBeenCalled()
  })

  it('rejects an installation path that names a directory', async () => {
    const addApp = vi.fn().mockResolvedValue(1)
    installMockApi({ addApp, getSettings: vi.fn().mockResolvedValue(settings()) })

    renderWithProviders(<AddAppDialog open onClose={() => {}} />)

    fireEvent.change(screen.getByLabelText('Repository'), { target: { value: 'owner/repo' } })
    fireEvent.change(screen.getByLabelText('Display name'), { target: { value: 'My App' } })
    // A trailing slash is the renderer's only way to tell a directory apart
    // from a file, so it must be rejected with the service's own wording.
    fireEvent.change(screen.getByLabelText('Installation path'), {
      target: { value: '/usr/local/bin/' }
    })

    fireEvent.click(screen.getByRole('button', { name: 'Add app' }))

    expect(
      await screen.findByText('Install path is a directory: /usr/local/bin/')
    ).toBeInTheDocument()
    expect(addApp).not.toHaveBeenCalled()
  })

  it('seeds a known repository and can omit the installation path', async () => {
    const addApp = vi.fn().mockResolvedValue(1)
    installMockApi({ addApp, getSettings: vi.fn().mockResolvedValue(settings()) })

    renderWithProviders(
      <AddAppDialog
        open
        onClose={() => {}}
        seed={{ repository: 'owner/repo' }}
        showTargetPath={false}
      />
    )

    expect(await screen.findByLabelText('Repository')).toHaveValue('owner/repo')
    expect(screen.getByLabelText('Display name')).toHaveValue('repo')
    // The caller collects the destination itself, so it is not asked twice.
    expect(screen.queryByLabelText('Installation path')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Add app' }))

    await waitFor(() => expect(addApp).toHaveBeenCalledTimes(1))
    expect(addApp.mock.calls[0]?.[0]).toMatchObject({
      repoOwner: 'owner',
      repoName: 'repo',
      displayName: 'repo',
      targetPath: null
    })
  })

  it('calls an onSubmit override instead of addApp', async () => {
    const addApp = vi.fn().mockResolvedValue(1)
    const onSubmit = vi.fn().mockResolvedValue(undefined)
    const onClose = vi.fn()
    installMockApi({ addApp, getSettings: vi.fn().mockResolvedValue(settings()) })

    renderWithProviders(<AddAppDialog open onClose={onClose} onSubmit={onSubmit} />)

    fireEvent.change(screen.getByLabelText('Repository'), { target: { value: 'owner/repo' } })
    fireEvent.change(screen.getByLabelText('Display name'), { target: { value: 'My App' } })
    fireEvent.change(screen.getByLabelText('Installation path'), {
      target: { value: '/home/u/.local/bin/my-app' }
    })

    fireEvent.click(screen.getByRole('button', { name: 'Add app' }))

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    expect(onSubmit.mock.calls[0]?.[0]).toMatchObject({
      provider: 'github',
      repoOwner: 'owner',
      repoName: 'repo',
      displayName: 'My App',
      targetPath: '/home/u/.local/bin/my-app'
    })
    expect(addApp).not.toHaveBeenCalled()
    await waitFor(() => expect(onClose).toHaveBeenCalled())
  })

  it('warns about an already tracked app but still submits', async () => {
    const addApp = vi.fn().mockResolvedValue(1)
    installMockApi({
      addApp,
      getSettings: vi.fn().mockResolvedValue(settings()),
      getApps: vi.fn().mockResolvedValue([
        new TrackedApp({
          id: 1,
          repoOwner: 'owner',
          repoName: 'repo',
          displayName: 'Repo',
          createdAt: new Date('2026-01-01T00:00:00Z')
        }).toMap()
      ])
    })

    renderWithProviders(<AddAppDialog open onClose={() => {}} />)

    // The tracked list arrives asynchronously; the pre-check reads it at submit.
    await waitFor(() => expect(window.autopacx.getApps).toHaveBeenCalled())
    fireEvent.change(screen.getByLabelText('Repository'), { target: { value: 'owner/repo' } })
    fireEvent.change(screen.getByLabelText('Display name'), { target: { value: 'My App' } })

    fireEvent.click(screen.getByRole('button', { name: 'Add app' }))

    expect(await screen.findByText('Repo is already tracked.')).toBeInTheDocument()
    // Still submitted, so the backend can report "App already exists".
    await waitFor(() => expect(addApp).toHaveBeenCalledTimes(1))
  })

  it('points a direct .deb URL at the Deb packages view instead of the repository error', async () => {
    const addApp = vi.fn().mockResolvedValue(1)
    installMockApi({ addApp, getSettings: vi.fn().mockResolvedValue(settings()) })

    renderWithProviders(<AddAppDialog open onClose={() => {}} />)

    fireEvent.change(screen.getByLabelText('Repository'), {
      target: { value: 'https://example.com/tool-linux-amd64.deb' }
    })
    expect(
      await screen.findByText('Direct .deb download: track it in the Deb packages view')
    ).toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('Display name'), { target: { value: 'My App' } })

    fireEvent.click(screen.getByRole('button', { name: 'Add app' }))

    expect(
      await screen.findByText('Direct .deb downloads are tracked in the Deb packages view')
    ).toBeInTheDocument()
    expect(
      screen.queryByText('Enter owner/name, a GitHub URL or a SourceForge project URL')
    ).not.toBeInTheDocument()
    expect(addApp).not.toHaveBeenCalled()
  })
})
