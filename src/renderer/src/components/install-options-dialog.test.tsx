// @vitest-environment jsdom
// SPDX-License-Identifier: MIT
// Copyright (c) 2024 PlebOne

import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'
import { TrackedApp } from '@core/models/tracked-app'
import { InstallOptionsDialog } from './install-options-dialog'
import { installMockApi, renderWithProviders } from '@renderer/src/test-utils'

afterEach(cleanup)

function app(overrides: Partial<ConstructorParameters<typeof TrackedApp>[0]> = {}): TrackedApp {
  return new TrackedApp({
    id: 1,
    repoOwner: 'owner',
    repoName: 'MyRepo',
    displayName: 'My App',
    createdAt: new Date('2026-01-01T00:00:00Z'),
    ...overrides
  })
}

describe('InstallOptionsDialog', () => {
  it('prefills the binary name and forwards the entered options', () => {
    installMockApi()
    const onConfirm = vi.fn()

    renderWithProviders(
      <InstallOptionsDialog app={app()} busy={false} onCancel={() => {}} onConfirm={onConfirm} />
    )

    expect(screen.getByLabelText('Binary name')).toHaveValue('myrepo')

    fireEvent.change(screen.getByLabelText('Custom path'), {
      target: { value: '/usr/local/bin/myrepo' }
    })
    fireEvent.click(screen.getByRole('button', { name: 'Install' }))

    expect(onConfirm).toHaveBeenCalledWith({
      targetPath: '/usr/local/bin/myrepo',
      binaryName: 'myrepo'
    })
  })

  it('leaves the target path null when it is blank (install-latest default)', () => {
    installMockApi()
    const onConfirm = vi.fn()

    renderWithProviders(
      <InstallOptionsDialog app={app()} busy={false} onCancel={() => {}} onConfirm={onConfirm} />
    )

    fireEvent.click(screen.getByRole('button', { name: 'Install' }))

    expect(onConfirm).toHaveBeenCalledWith({ targetPath: null, binaryName: 'myrepo' })
  })

  it('rejects a relative install path without confirming', () => {
    installMockApi()
    const onConfirm = vi.fn()

    renderWithProviders(
      <InstallOptionsDialog app={app()} busy={false} onCancel={() => {}} onConfirm={onConfirm} />
    )

    fireEvent.change(screen.getByLabelText('Custom path'), { target: { value: 'relative/bin' } })
    fireEvent.click(screen.getByRole('button', { name: 'Install' }))

    expect(onConfirm).not.toHaveBeenCalled()
    expect(screen.getByText('Install path must be absolute')).toBeInTheDocument()
  })

  it('lists the suggested targets, badges them and pre-selects the recommended one', async () => {
    const getInstallTargets = vi.fn().mockResolvedValue({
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
    })
    installMockApi({ getInstallTargets })
    const onConfirm = vi.fn()

    renderWithProviders(
      <InstallOptionsDialog app={app()} busy={false} onCancel={() => {}} onConfirm={onConfirm} />
    )

    const recommended = await screen.findByRole('radio', { name: /\/home\/u\/\.local\/bin/ })
    expect(recommended).toBeChecked()
    expect(screen.getByText('writable')).toBeInTheDocument()
    expect(screen.getByText('system-managed')).toBeInTheDocument()
    expect(screen.getAllByText('on PATH').length).toBeGreaterThan(0)

    fireEvent.click(screen.getByRole('button', { name: 'Install' }))
    expect(onConfirm).toHaveBeenCalledWith({
      targetPath: '/home/u/.local/bin/myrepo',
      binaryName: 'myrepo'
    })
  })

  it('composes the selected directory with the binary name (never a bare directory)', async () => {
    const getInstallTargets = vi.fn().mockResolvedValue({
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
    })
    installMockApi({ getInstallTargets })
    const onConfirm = vi.fn()

    renderWithProviders(
      <InstallOptionsDialog
        app={app({ repoName: 'codegraph', displayName: 'codegraph' })}
        busy={false}
        onCancel={() => {}}
        onConfirm={onConfirm}
      />
    )

    fireEvent.click(await screen.findByRole('radio', { name: /\/usr\/bin/ }))
    // The resolved full path is shown, not the bare directory.
    expect(screen.getByText('/usr/bin/codegraph')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Install' }))
    expect(onConfirm).toHaveBeenCalledWith({
      targetPath: '/usr/bin/codegraph',
      binaryName: 'codegraph'
    })
  })

  it('prefills the configured default binary install path', async () => {
    const getInstallTargets = vi.fn().mockResolvedValue({
      candidates: [
        {
          path: '/home/u/.local/bin',
          writable: true,
          onPath: true,
          ownedByPackage: false,
          recommended: true
        },
        {
          path: '/opt/apps/bin',
          writable: true,
          onPath: false,
          ownedByPackage: false,
          recommended: false
        }
      ],
      defaultPath: '/home/u/.local/bin'
    })
    installMockApi({
      getInstallTargets,
      getSettings: vi.fn().mockResolvedValue({
        hasGithubToken: false,
        default_binary_install_dir: '/opt/apps/bin'
      })
    })
    const onConfirm = vi.fn()

    renderWithProviders(
      <InstallOptionsDialog app={app()} busy={false} onCancel={() => {}} onConfirm={onConfirm} />
    )

    // The configured default directory is prefilled as a full install path.
    await screen.findByRole('radio', { name: /\/opt\/apps\/bin/ })
    await waitFor(() =>
      expect(screen.getByLabelText('Custom path')).toHaveValue('/opt/apps/bin/myrepo')
    )
    // The resolved path is shown.
    expect(screen.getByText('/opt/apps/bin/myrepo')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Install' }))
    expect(onConfirm).toHaveBeenCalledWith({
      targetPath: '/opt/apps/bin/myrepo',
      binaryName: 'myrepo'
    })
  })

  it('prefills the custom path from the stored target when no default setting is configured', async () => {
    const getInstallTargets = vi.fn().mockResolvedValue({
      candidates: [
        {
          path: '/home/u/.local/bin',
          writable: true,
          onPath: true,
          ownedByPackage: false,
          recommended: true
        }
      ],
      defaultPath: '/home/u/.local/bin'
    })
    installMockApi({ getInstallTargets })
    const onConfirm = vi.fn()

    renderWithProviders(
      <InstallOptionsDialog
        app={app({ installType: 'binary', targetPath: '/usr/bin/myrepo' })}
        busy={false}
        onCancel={() => {}}
        onConfirm={onConfirm}
      />
    )

    await screen.findByRole('radio', { name: /\/home\/u\/\.local\/bin/ })
    // The record's stored target wins even though the recommended candidate is
    // a different directory and no global setting is configured.
    await waitFor(() =>
      expect(screen.getByLabelText('Custom path')).toHaveValue('/usr/bin/myrepo')
    )

    fireEvent.click(screen.getByRole('button', { name: 'Install' }))
    expect(onConfirm).toHaveBeenCalledWith({
      targetPath: '/usr/bin/myrepo',
      binaryName: 'myrepo'
    })
  })

  it('shows a read-only destination for an AppImage and confirms without a target', () => {
    installMockApi()
    const onConfirm = vi.fn()

    renderWithProviders(
      <InstallOptionsDialog
        app={app({ installType: 'appImage' })}
        busy={false}
        onCancel={() => {}}
        onConfirm={onConfirm}
      />
    )

    expect(screen.getByText(/appimages\/myrepo/)).toBeInTheDocument()
    expect(screen.queryByLabelText('Custom path')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Install' }))
    expect(onConfirm).toHaveBeenCalledWith({ targetPath: null, binaryName: null })
  })

  it('prefills the folder name and confirms an appFolder install without a target', () => {
    installMockApi()
    const onConfirm = vi.fn()

    renderWithProviders(
      <InstallOptionsDialog
        app={app({ installType: 'appFolder', repoName: 'CodeGraph', displayName: 'Code Graph' })}
        busy={false}
        binaries={['codegraph']}
        onCancel={() => {}}
        onConfirm={onConfirm}
      />
    )

    expect(screen.getByLabelText('Folder name')).toHaveValue('codegraph')
    expect(screen.getByText('/opt/codegraph')).toBeInTheDocument()
    expect(screen.queryByLabelText('Custom path')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Install' }))
    expect(onConfirm).toHaveBeenCalledWith({
      targetPath: null,
      binaryName: null,
      folderName: 'codegraph',
      selectedBinaries: ['codegraph']
    })
  })

  it('prefers the package name over the repo name for the auto folder name', () => {
    installMockApi()

    renderWithProviders(
      <InstallOptionsDialog
        app={app({
          installType: 'appFolder',
          repoName: 'skills-cli',
          packageName: 'skills',
          displayName: 'Skills CLI'
        })}
        busy={false}
        binaries={['skills']}
        onCancel={() => {}}
        onConfirm={() => {}}
      />
    )

    expect(screen.getByLabelText('Folder name')).toHaveValue('skills')
    expect(screen.getByText('/opt/skills')).toBeInTheDocument()
    expect(screen.queryByText('/opt/skills-cli')).not.toBeInTheDocument()
  })

  it('falls back to the repo name when the stored package name is whitespace', () => {
    // A persisted blank package name is not a name; it must not shadow the
    // repo name and leave the display name as the derived folder.
    installMockApi()

    renderWithProviders(
      <InstallOptionsDialog
        app={app({
          installType: 'appFolder',
          repoName: 'skills-cli',
          packageName: '   ',
          displayName: 'Fancy Skills Tool'
        })}
        busy={false}
        binaries={['skills']}
        onCancel={() => {}}
        onConfirm={() => {}}
      />
    )

    expect(screen.getByLabelText('Folder name')).toHaveValue('skills-cli')
    expect(screen.getByText('/opt/skills-cli')).toBeInTheDocument()
    expect(screen.queryByText('/opt/fancy-skills-tool')).not.toBeInTheDocument()
  })

  it('sanitizes the prefilled folder name like the spec asks', () => {
    installMockApi()

    renderWithProviders(
      <InstallOptionsDialog
        app={app({ installType: 'appFolder', repoName: 'My@App', displayName: 'My App' })}
        busy={false}
        onCancel={() => {}}
        onConfirm={() => {}}
      />
    )

    expect(screen.getByLabelText('Folder name')).toHaveValue('my-app')
  })

  it('rejects a folder name with a path separator without confirming', () => {
    installMockApi()
    const onConfirm = vi.fn()

    renderWithProviders(
      <InstallOptionsDialog
        app={app({ installType: 'appFolder' })}
        busy={false}
        binaries={['myapp']}
        onCancel={() => {}}
        onConfirm={onConfirm}
      />
    )

    fireEvent.change(screen.getByLabelText('Folder name'), { target: { value: 'a/b' } })
    fireEvent.click(screen.getByRole('button', { name: 'Install' }))

    expect(onConfirm).not.toHaveBeenCalled()
    expect(
      screen.getByText('Use only letters, digits and + . _ -; no slashes or ".."')
    ).toBeInTheDocument()
  })

  it('inspects the archive and sends the selected binaries', async () => {
    const inspectArchive = vi
      .fn()
      .mockResolvedValue({ installType: 'appFolder', binaries: ['bin/tool', 'bin/helper'] })
    installMockApi({ inspectArchive })
    const onConfirm = vi.fn()

    renderWithProviders(
      <InstallOptionsDialog
        app={app({ installType: 'appFolder' })}
        busy={false}
        archivePath="/tmp/app.tar.gz"
        onCancel={() => {}}
        onConfirm={onConfirm}
      />
    )

    // All discovered binaries start selected, sorted by archive-relative path.
    expect(await screen.findByLabelText('bin/helper')).toBeChecked()
    expect(screen.getByLabelText('bin/tool')).toBeChecked()
    expect(inspectArchive).toHaveBeenCalledWith('/tmp/app.tar.gz')

    fireEvent.click(screen.getByLabelText('bin/helper'))
    fireEvent.click(screen.getByRole('button', { name: 'Install' }))

    expect(onConfirm).toHaveBeenCalledWith({
      targetPath: null,
      binaryName: null,
      folderName: 'myrepo',
      selectedBinaries: ['bin/tool']
    })
  })

  it('uses pre-inspected binaries without asking the main process', () => {
    const inspectArchive = vi.fn()
    installMockApi({ inspectArchive })
    const onConfirm = vi.fn()

    renderWithProviders(
      <InstallOptionsDialog
        app={app({ installType: 'appFolder' })}
        busy={false}
        binaries={['z-bin', 'a-bin']}
        onCancel={() => {}}
        onConfirm={onConfirm}
      />
    )

    expect(inspectArchive).not.toHaveBeenCalled()
    expect(screen.getByLabelText('a-bin')).toBeChecked()

    fireEvent.click(screen.getByLabelText('z-bin'))
    fireEvent.click(screen.getByRole('button', { name: 'Install' }))

    expect(onConfirm).toHaveBeenCalledWith(expect.objectContaining({ selectedBinaries: ['a-bin'] }))
  })

  it('shows no binary picker for a single-binary archive', () => {
    installMockApi()

    renderWithProviders(
      <InstallOptionsDialog
        app={app({ installType: 'appFolder' })}
        busy={false}
        binaries={['only-bin']}
        onCancel={() => {}}
        onConfirm={() => {}}
      />
    )

    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument()
  })

  it('keeps Install disabled and refuses to confirm while the archive is being inspected', async () => {
    // inspectArchive never settles: the dialog stays in the inspecting state.
    const inspectArchive = vi.fn().mockReturnValue(new Promise(() => {}))
    installMockApi({ inspectArchive })
    const onConfirm = vi.fn()

    renderWithProviders(
      <InstallOptionsDialog
        app={app({ installType: 'appFolder' })}
        busy={false}
        archivePath="/tmp/app.tar.gz"
        onCancel={() => {}}
        onConfirm={onConfirm}
      />
    )

    expect(inspectArchive).toHaveBeenCalledWith('/tmp/app.tar.gz')
    expect(screen.getByText('Inspecting archive…')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Install' })).toBeDisabled()

    // The handler itself refuses too, not just the disabled attribute.
    fireEvent.click(screen.getByRole('button', { name: 'Install' }))
    expect(onConfirm).not.toHaveBeenCalled()
  })

  it('treats an unreadable archive as a failed inspection and never confirms', async () => {
    // The main process reports a corrupt archive as appFolder with no binaries.
    const inspectArchive = vi
      .fn()
      .mockResolvedValue({ installType: 'appFolder', binaries: [] as string[] })
    installMockApi({ inspectArchive })
    const onConfirm = vi.fn()

    renderWithProviders(
      <InstallOptionsDialog
        app={app({ installType: 'appFolder' })}
        busy={false}
        archivePath="/tmp/app.tar.gz"
        onCancel={() => {}}
        onConfirm={onConfirm}
      />
    )

    expect(
      await screen.findByText('No binaries were found for this archive.')
    ).toBeInTheDocument()
    const install = screen.getByRole('button', { name: 'Install' })
    expect(install).toBeDisabled()

    fireEvent.click(install)
    expect(onConfirm).not.toHaveBeenCalled()
  })

  it('confirms with selectedBinaries:null when no binaries are known (backend auto-pick)', () => {
    installMockApi()
    const onConfirm = vi.fn()

    renderWithProviders(
      <InstallOptionsDialog
        app={app({ installType: 'appFolder' })}
        busy={false}
        onCancel={() => {}}
        onConfirm={onConfirm}
      />
    )

    const install = screen.getByRole('button', { name: 'Install' })
    expect(install).toBeEnabled()

    fireEvent.click(install)
    expect(onConfirm).toHaveBeenCalledWith({
      targetPath: null,
      binaryName: null,
      folderName: 'myrepo',
      selectedBinaries: null
    })
  })

  it('confirms with the selected binaries when a choice list is known', () => {
    installMockApi()
    const onConfirm = vi.fn()

    renderWithProviders(
      <InstallOptionsDialog
        app={app({ installType: 'appFolder' })}
        busy={false}
        binaries={['a-bin', 'b-bin']}
        onCancel={() => {}}
        onConfirm={onConfirm}
      />
    )

    fireEvent.click(screen.getByLabelText('b-bin'))
    fireEvent.click(screen.getByRole('button', { name: 'Install' }))

    expect(onConfirm).toHaveBeenCalledWith({
      targetPath: null,
      binaryName: null,
      folderName: 'myrepo',
      selectedBinaries: ['a-bin']
    })
  })

  it('retries a failed inspection and confirms once it succeeds', async () => {
    const inspectArchive = vi
      .fn()
      .mockResolvedValueOnce({ installType: 'appFolder', binaries: [] as string[] })
      .mockResolvedValueOnce({ installType: 'appFolder', binaries: ['bin/tool', 'bin/helper'] })
    installMockApi({ inspectArchive })
    const onConfirm = vi.fn()

    renderWithProviders(
      <InstallOptionsDialog
        app={app({ installType: 'appFolder' })}
        busy={false}
        archivePath="/tmp/app.tar.gz"
        onCancel={() => {}}
        onConfirm={onConfirm}
      />
    )

    fireEvent.click(await screen.findByRole('button', { name: 'Retry inspection' }))
    await screen.findByLabelText('bin/helper')

    expect(inspectArchive).toHaveBeenCalledTimes(2)
    const install = screen.getByRole('button', { name: 'Install' })
    expect(install).toBeEnabled()

    fireEvent.click(screen.getByLabelText('bin/helper'))
    fireEvent.click(install)

    expect(onConfirm).toHaveBeenCalledWith({
      targetPath: null,
      binaryName: null,
      folderName: 'myrepo',
      selectedBinaries: ['bin/tool']
    })
  })

  it('aborts on cancel with no install confirmed and no privileged call', async () => {
    const inspectArchive = vi
      .fn()
      .mockResolvedValue({ installType: 'appFolder', binaries: ['a-bin', 'b-bin'] })
    const api = installMockApi({ inspectArchive })
    const onConfirm = vi.fn()
    const onCancel = vi.fn()

    renderWithProviders(
      <InstallOptionsDialog
        app={app({ installType: 'appFolder' })}
        busy={false}
        archivePath="/tmp/app.tar.gz"
        onCancel={onCancel}
        onConfirm={onConfirm}
      />
    )

    await screen.findByLabelText('a-bin')
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))

    expect(onCancel).toHaveBeenCalledTimes(1)
    expect(onConfirm).not.toHaveBeenCalled()
    expect(api.installApp).not.toHaveBeenCalled()
  })

  describe('auto-detect mode', () => {
    it('defaults to auto-detect: the folder field opens pre-derived and holds no manual edit', () => {
      installMockApi()

      renderWithProviders(
        <InstallOptionsDialog
          app={app({ installType: 'appFolder', repoName: 'My@App', displayName: 'My App' })}
          busy={false}
          onCancel={() => {}}
          onConfirm={() => {}}
        />
      )

      // Red if auto-detect stops being the default: a manual-only initial state
      // would leave the field blank or editable rather than derived.
      const field = screen.getByLabelText('Folder name')
      expect(field).toHaveValue('my-app')
      expect(field).toHaveAttribute('readonly')
      expect(screen.getByText('Auto-detected')).toBeInTheDocument()
    })

    it('confirms an untouched dialog with the derived folder name (no manual override needed)', () => {
      installMockApi()
      const onConfirm = vi.fn()

      renderWithProviders(
        <InstallOptionsDialog
          app={app({ installType: 'appFolder', repoName: 'CodeGraph', displayName: 'Code Graph' })}
          busy={false}
          onCancel={() => {}}
          onConfirm={onConfirm}
        />
      )

      fireEvent.click(screen.getByRole('button', { name: 'Install' }))
      // No manual edit → the backend auto-picks binaries (selectedBinaries:null).
      expect(onConfirm).toHaveBeenCalledWith({
        targetPath: null,
        binaryName: null,
        folderName: 'codegraph',
        selectedBinaries: null
      })
    })

    it('re-derives the folder name so the backend auto-picks after a manual edit is discarded', () => {
      installMockApi()
      const onConfirm = vi.fn()

      renderWithProviders(
        <InstallOptionsDialog
          app={app({ installType: 'appFolder', repoName: 'CodeGraph', displayName: 'Code Graph' })}
          busy={false}
          onCancel={() => {}}
          onConfirm={onConfirm}
        />
      )

      fireEvent.click(screen.getByRole('button', { name: /Manual/ }))
      const field = screen.getByLabelText('Folder name')
      fireEvent.change(field, { target: { value: 'other' } })
      expect(field).toHaveValue('other')

      fireEvent.click(screen.getByRole('button', { name: 'Use auto-detected' }))

      // Reset to the derived value AND back to auto mode, so no override is sent.
      expect(screen.getByLabelText('Folder name')).toHaveValue('codegraph')
      expect(screen.getByText('Auto-detected')).toBeInTheDocument()

      fireEvent.click(screen.getByRole('button', { name: 'Install' }))
      expect(onConfirm).toHaveBeenCalledWith({
        targetPath: null,
        binaryName: null,
        folderName: 'codegraph',
        selectedBinaries: null
      })
    })

    it('sends a hand-edited folder name in manual mode', () => {
      installMockApi()
      const onConfirm = vi.fn()

      renderWithProviders(
        <InstallOptionsDialog
          app={app({ installType: 'appFolder', repoName: 'CodeGraph', displayName: 'Code Graph' })}
          busy={false}
          onCancel={() => {}}
          onConfirm={onConfirm}
        />
      )

      fireEvent.click(screen.getByRole('button', { name: /Manual/ }))
      fireEvent.change(screen.getByLabelText('Folder name'), { target: { value: 'custom' } })
      fireEvent.click(screen.getByRole('button', { name: 'Install' }))

      expect(onConfirm).toHaveBeenCalledWith({
        targetPath: null,
        binaryName: null,
        folderName: 'custom',
        selectedBinaries: null
      })
    })

    it('lets a manual binary pick win over auto-detect', () => {
      installMockApi()
      const onConfirm = vi.fn()

      renderWithProviders(
        <InstallOptionsDialog
          app={app({ installType: 'appFolder', repoName: 'CodeGraph', displayName: 'Code Graph' })}
          busy={false}
          binaries={['a-bin', 'b-bin']}
          onCancel={() => {}}
          onConfirm={onConfirm}
        />
      )

      fireEvent.click(screen.getByLabelText('b-bin'))
      fireEvent.click(screen.getByRole('button', { name: 'Install' }))

      expect(onConfirm).toHaveBeenCalledWith({
        targetPath: null,
        binaryName: null,
        folderName: 'codegraph',
        selectedBinaries: ['a-bin']
      })
    })
  })
})
