// @vitest-environment jsdom
// SPDX-License-Identifier: MIT
// Copyright (c) 2024 PlebOne

import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'
import { TrackedDebPackage } from '@core/models/tracked-deb-package'
import { DebPackageList } from './deb-package-list'
import { installMockApi, renderWithProviders } from '@renderer/src/test-utils'

afterEach(cleanup)

/** A direct .deb download link, as a user would paste it. */
const DIRECT_DEB_URL = 'https://download.qoder.com/latest/Qoder-linux-amd64.deb'

/**
 * Opens the Add package dialog through the list toolbar and returns its footer
 * submit button. The toolbar and the footer both read "Add package", so the
 * dialog-scoped lookup is required.
 */
async function openAddPackageDialog(): Promise<HTMLElement> {
  fireEvent.click(await screen.findByRole('button', { name: 'Add package' }))
  const dialog = await screen.findByRole('dialog')
  return within(dialog).getByRole('button', { name: 'Add package' })
}

describe('DebPackageList', () => {
  it('renders the effective display name, filename and versions from the bridge', async () => {
    installMockApi({
      getDebPackages: vi.fn().mockResolvedValue([
        new TrackedDebPackage({
          id: 2,
          name: 'thing',
          packageUrl: 'https://example.com/downloads/thing_1.0.0_amd64.deb',
          displayName: 'Thing',
          installedVersion: '1.0.0',
          latestVersion: '1.0.1',
          createdAt: new Date('2026-01-01T00:00:00Z')
        }).toMap()
      ])
    })

    renderWithProviders(<DebPackageList />)

    expect(await screen.findByText('Thing')).toBeInTheDocument()
    expect(screen.getByText('thing_1.0.0_amd64.deb')).toBeInTheDocument()
    expect(screen.getByText('Installed: 1.0.0')).toBeInTheDocument()
    expect(screen.getByText('Latest: 1.0.1')).toBeInTheDocument()
    expect(screen.getByText('Update available')).toBeInTheDocument()
  })

  it('renders the empty state when there are no tracked packages', async () => {
    installMockApi()

    renderWithProviders(<DebPackageList />)

    expect(await screen.findByText('No deb packages tracked')).toBeInTheDocument()
  })

  it('launches an installed package through the bridge', async () => {
    const pkg = new TrackedDebPackage({
      id: 2,
      name: 'thing',
      packageUrl: 'https://example.com/downloads/thing_1.0.0_amd64.deb',
      displayName: 'Thing',
      installedVersion: '1.0.0',
      createdAt: new Date('2026-01-01T00:00:00Z')
    })
    const launchDeb = vi.fn().mockResolvedValue(undefined)
    installMockApi({ getDebPackages: vi.fn().mockResolvedValue([pkg.toMap()]), launchDeb })

    renderWithProviders(<DebPackageList />)

    fireEvent.click(await screen.findByRole('button', { name: 'Launch Thing' }))

    await waitFor(() => expect(launchDeb).toHaveBeenCalledWith(pkg.toMap()))
  })

  it('filters the rows to installed packages', async () => {
    installMockApi({
      getDebPackages: vi.fn().mockResolvedValue([
        new TrackedDebPackage({
          id: 1,
          name: 'inst',
          packageUrl: 'https://example.com/inst_1.0.0_amd64.deb',
          displayName: 'Installed Pkg',
          installedVersion: '1.0.0',
          createdAt: new Date('2026-01-01T00:00:00Z')
        }).toMap(),
        new TrackedDebPackage({
          id: 2,
          name: 'fresh',
          packageUrl: 'https://example.com/fresh_1.0.0_amd64.deb',
          displayName: 'Fresh Pkg',
          createdAt: new Date('2026-01-01T00:00:00Z')
        }).toMap()
      ])
    })

    renderWithProviders(<DebPackageList />)

    await screen.findByText('Installed Pkg')
    fireEvent.click(screen.getByRole('radio', { name: 'Installed' }))

    expect(screen.getByText('Installed Pkg')).toBeInTheDocument()
    expect(screen.queryByText('Fresh Pkg')).not.toBeInTheDocument()
  })
})

describe('DebPackageList direct .deb entry point', () => {
  it('opens the Add package dialog from the toolbar', async () => {
    installMockApi()

    renderWithProviders(<DebPackageList />)

    await openAddPackageDialog()

    expect(screen.getByLabelText('Package URL')).toBeInTheDocument()
    expect(screen.getByLabelText('Internal name (package id)')).toBeInTheDocument()
  })

  it('tracks a direct .deb URL, deriving the name from the filename and refreshing the list', async () => {
    const added = new TrackedDebPackage({
      id: 7,
      name: 'Qoder-linux-amd64.deb',
      packageUrl: DIRECT_DEB_URL,
      displayName: 'Qoder',
      createdAt: new Date('2026-01-01T00:00:00Z')
    })
    // The first load is empty; the post-mutation refetch returns the new row.
    const getDebPackages = vi.fn().mockResolvedValueOnce([]).mockResolvedValue([added.toMap()])
    const addDebPackage = vi.fn().mockResolvedValue(7)
    installMockApi({ getDebPackages, addDebPackage })

    renderWithProviders(<DebPackageList />)

    const submit = await openAddPackageDialog()
    fireEvent.change(screen.getByLabelText('Package URL'), { target: { value: DIRECT_DEB_URL } })
    fireEvent.click(submit)

    await waitFor(() =>
      expect(addDebPackage).toHaveBeenCalledWith({
        name: 'Qoder-linux-amd64.deb',
        packageUrl: DIRECT_DEB_URL
      })
    )
    expect(await screen.findByText('Qoder-linux-amd64.deb is now tracked.')).toBeInTheDocument()
    // addDebPackage invalidates ['debPackages'], so the list refetches and shows the new row.
    await waitFor(() => expect(getDebPackages).toHaveBeenCalledTimes(2))
    expect(within(await screen.findByRole('list')).getByText('Qoder')).toBeInTheDocument()
  })

  it('keeps a manually entered name instead of the filename', async () => {
    const addDebPackage = vi.fn().mockResolvedValue(3)
    installMockApi({ addDebPackage })

    renderWithProviders(<DebPackageList />)

    const submit = await openAddPackageDialog()
    fireEvent.change(screen.getByLabelText('Package URL'), { target: { value: DIRECT_DEB_URL } })
    fireEvent.change(screen.getByLabelText('Internal name (package id)'), {
      target: { value: '  qoder  ' }
    })
    fireEvent.click(submit)

    await waitFor(() =>
      expect(addDebPackage).toHaveBeenCalledWith({ name: 'qoder', packageUrl: DIRECT_DEB_URL })
    )
  })

  it('derives the name from the filename when the name field is only whitespace', async () => {
    const addDebPackage = vi.fn().mockResolvedValue(3)
    installMockApi({ addDebPackage })

    renderWithProviders(<DebPackageList />)

    const submit = await openAddPackageDialog()
    fireEvent.change(screen.getByLabelText('Package URL'), { target: { value: DIRECT_DEB_URL } })
    fireEvent.change(screen.getByLabelText('Internal name (package id)'), {
      target: { value: '   ' }
    })
    fireEvent.click(submit)

    await waitFor(() =>
      expect(addDebPackage).toHaveBeenCalledWith({
        name: 'Qoder-linux-amd64.deb',
        packageUrl: DIRECT_DEB_URL
      })
    )
  })

  it.each([
    ['', 'Package URL is required'],
    ['Qoder-linux-amd64.deb', 'Enter a valid https URL'],
    ['http://download.qoder.com/Qoder-linux-amd64.deb', 'The package URL must use https'],
    [
      'https://download.qoder.com/latest/Qoder-linux-amd64.dmg',
      'Only direct .deb links are supported: the URL must end in .deb'
    ]
  ])('rejects %j with a specific message', async (value, message) => {
    const addDebPackage = vi.fn().mockResolvedValue(1)
    installMockApi({ addDebPackage })

    renderWithProviders(<DebPackageList />)

    const submit = await openAddPackageDialog()
    fireEvent.change(screen.getByLabelText('Package URL'), { target: { value } })
    fireEvent.click(submit)

    expect(await screen.findByText(message)).toBeInTheDocument()
    expect(addDebPackage).not.toHaveBeenCalled()
  })
})
