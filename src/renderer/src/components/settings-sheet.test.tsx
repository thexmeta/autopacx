// @vitest-environment jsdom
// SPDX-License-Identifier: MIT
// Copyright (c) 2024 PlebOne

import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'
import { SettingsSheet } from './settings-sheet'
import { installMockApi, renderWithProviders } from '@renderer/src/test-utils'

afterEach(cleanup)

describe('SettingsSheet', () => {
  it('saves the token via setGithubToken and never renders a token value', async () => {
    const setGithubToken = vi.fn().mockResolvedValue(undefined)
    installMockApi({
      // Even if a raw secret leaked into the settings payload under any key,
      // the sheet must not read or render it — it only trusts hasGithubToken.
      getSettings: vi.fn().mockResolvedValue({
        hasGithubToken: true,
        legacy_secret: 'ghp_leaked',
        github_releases_per_page: 50,
        default_architecture: 'arm64',
        enable_debug_logging: true
      }),
      hasGithubToken: vi.fn().mockResolvedValue(true),
      setGithubToken
    })

    renderWithProviders(<SettingsSheet open onClose={() => {}} />)

    expect(await screen.findByText('A GitHub token is configured.')).toBeInTheDocument()
    expect(screen.queryByText('ghp_leaked')).toBeNull()

    const input = screen.getByLabelText('Personal access token')
    expect(input).toHaveValue('')

    fireEvent.change(input, { target: { value: 'ghp_newsecret' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save token' }))

    await waitFor(() => expect(setGithubToken).toHaveBeenCalledWith('ghp_newsecret'))
    // The plaintext is dropped from component state once persisted.
    await waitFor(() => expect(screen.getByLabelText('Personal access token')).toHaveValue(''))
  })

  it('saves the four add-app defaults through setSettings', async () => {
    const setSettings = vi.fn().mockResolvedValue(undefined)
    installMockApi({
      getSettings: vi.fn().mockResolvedValue({ hasGithubToken: false }),
      setSettings
    })

    renderWithProviders(<SettingsSheet open onClose={() => {}} />)

    // Arch selection: the ArchSelect toggle adds a single architecture.
    fireEvent.click(await screen.findByLabelText('arm64'))
    // Arch types: the comma-separated input parses into a list.
    fireEvent.change(screen.getByLabelText('Architecture types'), {
      target: { value: 'amd64, riscv64' }
    })
    fireEvent.change(screen.getByLabelText('Default install type'), { target: { value: 'deb' } })
    fireEvent.change(screen.getByLabelText('Default asset filter pattern'), {
      target: { value: '*.deb' }
    })
    fireEvent.click(screen.getByRole('button', { name: 'Save defaults' }))

    await waitFor(() =>
      expect(setSettings).toHaveBeenCalledWith({
        default_architectures: ['arm64'],
        default_arch_type: ['amd64', 'riscv64'],
        default_install_type: 'deb',
        default_asset_filter_pattern: '*.deb',
        default_binary_install_dir: ''
      })
    )
  })

  it('saves the default binary install location through setSettings', async () => {
    const setSettings = vi.fn().mockResolvedValue(undefined)
    installMockApi({
      getSettings: vi.fn().mockResolvedValue({
        hasGithubToken: false,
        default_binary_install_dir: '~/.local/bin'
      }),
      setSettings
    })

    renderWithProviders(<SettingsSheet open onClose={() => {}} />)

    expect(await screen.findByLabelText('Default binary install location')).toHaveValue(
      '~/.local/bin'
    )
    fireEvent.change(screen.getByLabelText('Default binary install location'), {
      target: { value: '/opt/apps/bin' }
    })
    fireEvent.click(screen.getByRole('button', { name: 'Save defaults' }))

    await waitFor(() =>
      expect(setSettings).toHaveBeenCalledWith(
        expect.objectContaining({ default_binary_install_dir: '/opt/apps/bin' })
      )
    )
  })

  it('offers the App Folder default install type', async () => {
    installMockApi({ getSettings: vi.fn().mockResolvedValue({ hasGithubToken: false }) })

    renderWithProviders(<SettingsSheet open onClose={() => {}} />)

    const select = await screen.findByLabelText('Default install type')
    expect(within(select).getByRole('option', { name: 'App Folder' })).toBeInTheDocument()
  })

  it('pre-fills the four add-app defaults from settings', async () => {
    installMockApi({
      getSettings: vi.fn().mockResolvedValue({
        hasGithubToken: false,
        default_architectures: ['arm64'],
        default_arch_type: ['amd64', 'riscv64'],
        default_install_type: 'binary',
        default_asset_filter_pattern: '*linux*'
      })
    })

    renderWithProviders(<SettingsSheet open onClose={() => {}} />)

    expect(await screen.findByLabelText('arm64')).toBeChecked()
    expect(screen.getByLabelText('Architecture types')).toHaveValue('amd64, riscv64')
    expect(screen.getByLabelText('Default install type')).toHaveValue('binary')
    expect(screen.getByLabelText('Default asset filter pattern')).toHaveValue('*linux*')
  })

  it('saves the pacstall registry settings through setSettings', async () => {
    const setSettings = vi.fn().mockResolvedValue(undefined)
    installMockApi({
      getSettings: vi.fn().mockResolvedValue({
        hasGithubToken: false,
        pacstall_enabled: false,
        pacstall_registry_repo: 'pacstall/pacstall-programs',
        pacstall_registry_branch: 'master',
        pacstall_index_ttl_hours: 24
      }),
      setSettings
    })

    renderWithProviders(<SettingsSheet open onClose={() => {}} />)

    fireEvent.change(await screen.findByLabelText('Registry repo'), {
      target: { value: 'me/mirror' }
    })
    fireEvent.change(screen.getByLabelText('Registry branch'), { target: { value: 'dev' } })
    fireEvent.change(screen.getByLabelText('Index cache TTL (hours)'), {
      target: { value: '6' }
    })
    fireEvent.click(screen.getByRole('button', { name: 'Save pacstall settings' }))

    await waitFor(() =>
      expect(setSettings).toHaveBeenCalledWith({
        pacstall_registry_repo: 'me/mirror',
        pacstall_registry_branch: 'dev',
        pacstall_index_ttl_hours: 6
      })
    )
  })

  it('toggles the pacstall integration through setSettings', async () => {
    const setSettings = vi.fn().mockResolvedValue(undefined)
    installMockApi({
      getSettings: vi.fn().mockResolvedValue({ hasGithubToken: false }),
      setSettings
    })

    renderWithProviders(<SettingsSheet open onClose={() => {}} />)

    fireEvent.click(await screen.findByRole('switch', { name: 'Enable pacstall integration' }))

    await waitFor(() => expect(setSettings).toHaveBeenCalledWith({ pacstall_enabled: true }))
  })

  it('saves the GitHub search defaults through setSettings', async () => {
    const setSettings = vi.fn().mockResolvedValue(undefined)
    installMockApi({
      getSettings: vi.fn().mockResolvedValue({ hasGithubToken: false }),
      setSettings
    })

    renderWithProviders(<SettingsSheet open onClose={() => {}} />)

    fireEvent.change(await screen.findByLabelText('Default sort'), { target: { value: 'stars' } })
    fireEvent.change(screen.getByLabelText('Results per page'), { target: { value: '50' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save search defaults' }))

    await waitFor(() =>
      expect(setSettings).toHaveBeenCalledWith({
        github_search_sort: 'stars',
        github_search_per_page: 50
      })
    )
  })

  it('never renders a raw secret value from the settings payload', async () => {
    installMockApi({
      // The main process masks the token key before IPC, but the sheet must not
      // read or render it even if a value leaked into the payload.
      getSettings: vi.fn().mockResolvedValue({
        hasGithubToken: true,
        legacy_secret: 'ghp_rawsecret'
      }),
      hasGithubToken: vi.fn().mockResolvedValue(true)
    })

    renderWithProviders(<SettingsSheet open onClose={() => {}} />)

    expect(await screen.findByText('A GitHub token is configured.')).toBeInTheDocument()
    expect(screen.queryByText('ghp_rawsecret')).toBeNull()
  })

  it('hides the Clear token action when no token is configured', async () => {
    installMockApi({
      getSettings: vi.fn().mockResolvedValue({ hasGithubToken: false }),
      hasGithubToken: vi.fn().mockResolvedValue(false)
    })

    renderWithProviders(<SettingsSheet open onClose={() => {}} />)

    expect(await screen.findByText(/requests are anonymous/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Clear token' })).toBeNull()
  })

  it('warns that requests are anonymous when no usable token is configured', async () => {
    installMockApi({
      getSettings: vi.fn().mockResolvedValue({ hasGithubToken: false }),
      hasGithubToken: vi.fn().mockResolvedValue(false)
    })

    renderWithProviders(<SettingsSheet open onClose={() => {}} />)

    expect(
      await screen.findByText(
        'GitHub requests are anonymous — add a token, or re-save it if the OS keyring changed.'
      )
    ).toBeInTheDocument()
  })

  it('keeps Clear token reachable when a stored ciphertext cannot be decrypted', async () => {
    const setGithubToken = vi.fn().mockResolvedValue(undefined)
    installMockApi({
      // The keyring changed, so hasToken is false though the ciphertext is
      // still on disk; the sheet must let the user clear it instead of
      // stranding an undecryptable token.
      getSettings: vi.fn().mockResolvedValue({
        hasGithubToken: false,
        hasStoredGithubToken: true
      }),
      hasGithubToken: vi.fn().mockResolvedValue(false),
      setGithubToken
    })

    renderWithProviders(<SettingsSheet open onClose={() => {}} />)

    expect(await screen.findByText(/requests are anonymous/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Clear token' }))
    const dialog = await screen.findByRole('dialog', { name: 'Clear GitHub token' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Clear token' }))

    await waitFor(() => expect(setGithubToken).toHaveBeenCalledWith(''))
  })

  it('clears a stored token via setGithubToken(""), flips the indicator off and never renders the value', async () => {
    const setGithubToken = vi.fn().mockResolvedValue(undefined)
    // The indicator starts true, then reports false once the token is cleared,
    // so invalidation of the hasGithubToken query is observable in the UI.
    const hasGithubToken = vi.fn().mockResolvedValueOnce(true).mockResolvedValue(false)
    installMockApi({
      // The masked payload must never carry a value the sheet could render.
      getSettings: vi.fn().mockResolvedValue({ hasGithubToken: true, legacy_secret: 'ghp_stored' }),
      hasGithubToken,
      setGithubToken
    })

    renderWithProviders(<SettingsSheet open onClose={() => {}} />)

    expect(await screen.findByText('A GitHub token is configured.')).toBeInTheDocument()
    // The token field stays write-only: it is empty and no stored value leaks.
    expect(screen.getByLabelText('Personal access token')).toHaveValue('')
    expect(screen.queryByText('ghp_stored')).toBeNull()

    // Clearing is destructive: the first click only opens the confirm dialog.
    fireEvent.click(screen.getByRole('button', { name: 'Clear token' }))
    expect(setGithubToken).not.toHaveBeenCalled()
    const dialog = await screen.findByRole('dialog', { name: 'Clear GitHub token' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Clear token' }))

    await waitFor(() => expect(setGithubToken).toHaveBeenCalledWith(''))

    // The indicator flips off once the previously-stored token is gone.
    expect(
      await screen.findByText(/requests are anonymous/)
    ).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Clear token' })).toBeNull()
    // Still write-only after the clear, and the stored value was never shown.
    expect(screen.getByLabelText('Personal access token')).toHaveValue('')
    expect(screen.queryByText('ghp_stored')).toBeNull()
  })

  it('exposes the theme choice as a radio group with aria-checked', async () => {
    installMockApi({ getSettings: vi.fn().mockResolvedValue({ hasGithubToken: false }) })

    renderWithProviders(<SettingsSheet open onClose={() => {}} />)

    expect(await screen.findByRole('radiogroup', { name: 'Theme' })).toBeInTheDocument()
    expect(screen.getByRole('radio', { name: 'Dark' })).toHaveAttribute('aria-checked', 'true')

    fireEvent.click(screen.getByRole('radio', { name: 'Light' }))

    expect(screen.getByRole('radio', { name: 'Light' })).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByRole('radio', { name: 'Dark' })).toHaveAttribute('aria-checked', 'false')
  })
})
