// @vitest-environment jsdom
// SPDX-License-Identifier: MIT
// Copyright (c) 2024 PlebOne

import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'
import { TrackedApp } from '@core/models/tracked-app'
import { AppDetailsDialog } from './app-details-dialog'
import { installMockApi, renderWithProviders } from '@renderer/src/test-utils'

afterEach(cleanup)

function app(overrides: Partial<ConstructorParameters<typeof TrackedApp>[0]> = {}): TrackedApp {
  return new TrackedApp({
    id: 1,
    repoOwner: 'owner',
    repoName: 'repo',
    displayName: 'My App',
    createdAt: new Date('2026-01-01T00:00:00Z'),
    ...overrides
  })
}

describe('AppDetailsDialog provider awareness', () => {
  it('shows the owner/repo reference and opens the GitHub URL for a github app', async () => {
    const openExternal = vi.fn().mockResolvedValue(undefined)
    installMockApi({ openExternal })

    renderWithProviders(<AppDetailsDialog open app={app()} onClose={() => {}} />)

    expect(screen.getByText('owner/repo')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Open on GitHub' }))

    await waitFor(() => expect(openExternal).toHaveBeenCalledWith('https://github.com/owner/repo'))
  })

  it('shows the slug (no leading slash) and opens the SourceForge URL for a sourceforge app', async () => {
    const openExternal = vi.fn().mockResolvedValue(undefined)
    installMockApi({ openExternal })

    renderWithProviders(
      <AppDetailsDialog
        open
        app={app({ provider: 'sourceforge', repoOwner: '', repoName: 'cudatext' })}
        onClose={() => {}}
      />
    )

    expect(screen.getByText('cudatext')).toBeInTheDocument()
    expect(screen.queryByText('/cudatext')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Open on SourceForge' }))

    await waitFor(() =>
      expect(openExternal).toHaveBeenCalledWith('https://sourceforge.net/projects/cudatext/')
    )
  })
})

describe('AppDetailsDialog appFolder install', () => {
  it('collects the folder name before installing an appFolder app', async () => {
    const installApp = vi.fn().mockResolvedValue({})
    installMockApi({ installApp })

    renderWithProviders(
      <AppDetailsDialog
        open
        app={app({ installType: 'appFolder', repoName: 'FolderApp' })}
        onClose={() => {}}
      />
    )

    fireEvent.click(screen.getByRole('button', { name: 'Install' }))

    const folderField = await screen.findByLabelText('Folder name')
    expect(folderField).toHaveValue('folderapp')
    expect(installApp).not.toHaveBeenCalled()

    const optionsDialog = folderField.closest('[role="dialog"]')
    expect(optionsDialog).not.toBeNull()
    fireEvent.click(within(optionsDialog as HTMLElement).getByRole('button', { name: 'Install' }))

    await waitFor(() =>
      expect(installApp).toHaveBeenCalledWith(
        expect.objectContaining({ display_name: 'My App' }),
        expect.objectContaining({ folderName: 'folderapp', targetPath: null })
      )
    )
  })
})
