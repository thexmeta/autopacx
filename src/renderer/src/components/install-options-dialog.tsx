// SPDX-License-Identifier: MIT
// Copyright (c) 2024 PlebOne

import { useEffect, useState, type JSX } from 'react'
import type { InstallOptions } from '@core/index'
import { InstallType } from '@core/models/install-type'
import type { TrackedApp } from '@core/models/tracked-app'
import { useInstallTargets } from '@renderer/src/hooks/use-install-targets'
import { useSettings } from '@renderer/src/hooks/use-settings'
import {
  candidateMatchesDir,
  executableName,
  FOLDER_NAME_ERROR,
  folderNameFromRepo,
  installTargetBasename,
  isValidFolderName,
  joinInstallTarget
} from '@renderer/src/lib/install-options'
import { Badge, Button, Checkbox, Dialog, Spinner, TextField } from './ui'

export type InstallOptionsDialogProps = {
  app: TrackedApp
  busy: boolean
  onCancel: () => void
  onConfirm: (options: InstallOptions) => void
  /**
   * Path of the downloaded archive to inspect for an app-folder install. The
   * dialog lists its executables so the user can pick which ones to link.
   */
  archivePath?: string | null
  /** Already-inspected binaries; skips the `inspect-archive` round trip. */
  binaries?: readonly string[] | null
}

/**
 * Collects the destination for a raw-binary install, ported from the
 * `chooseInstallTarget` path in `lib/ui/upgrade_flow.dart`.
 *
 * The main process suggests the directories a binary could target; they are
 * listed as radios with the configured default directory (else the recommended
 * one) pre-selected, and a custom path overrides the selection. The chosen
 * directory is always composed with the binary name into a full file path, so
 * a bare directory is never sent as the target. An AppImage is placed by the
 * installer, so it only shows a read-only note of where it will land. An
 * appFolder install is fixed to `/opt/<folder-name>` and opens in AUTO-DETECT
 * mode: the folder name is derived from the repo name (read-only), and when the
 * binary list is unknown it sends `selectedBinaries: null` so the backend
 * auto-picks. Choosing "Manual" (or, while an archive was inspected, hand-
 * picking binaries) overrides auto-detect; "Use auto-detected" re-derives the
 * name and returns to auto mode. Cancelling installs nothing. The parent mounts
 * this only while it is open, so the initial values are derived once from the
 * app without a reset effect.
 */
export function InstallOptionsDialog({
  app,
  busy,
  onCancel,
  onConfirm,
  archivePath = null,
  binaries = null
}: InstallOptionsDialogProps): JSX.Element {
  const isAppImage = app.installType === InstallType.appImage
  const isAppFolder = app.installType === InstallType.appFolder
  const name = executableName(app)

  const [chosen, setChosen] = useState<string | null>(null)
  const [customPath, setCustomPath] = useState('')
  const [binaryName, setBinaryName] = useState(name)
  const [pathError, setPathError] = useState<string | undefined>(undefined)
  // Guards the one-time prefill of the default installation path.
  const [prefilled, setPrefilled] = useState(false)
  // App-folder install state. The folder name opens in auto-detect mode: it is
  // derived from the repo name and the field is read-only. Editing the name (or
  // choosing Manual) flips `manualFolder` on, and "Use auto-detected" re-derives
  // it and flips back so the dialog returns to the auto default.
  // A blank stored package name is not a name: `??` would keep it and the
  // helper would then read the display name instead of the repo name.
  const packageName = app.packageName?.trim() ?? ''
  const autoFolderName = folderNameFromRepo(
    packageName.length > 0 ? packageName : app.repoName,
    app.displayName
  )
  const [folderName, setFolderName] = useState(() => (isAppFolder ? autoFolderName : ''))
  const [manualFolder, setManualFolder] = useState(false)
  const [folderError, setFolderError] = useState<string | undefined>(undefined)
  const [inspected, setInspected] = useState<string[] | null>(null)
  const [inspectError, setInspectError] = useState<string | null>(null)
  // Bumped by "Retry inspection" to re-run the `inspect-archive` round trip.
  const [inspectAttempt, setInspectAttempt] = useState(0)
  // `null` means "every discovered binary is selected" (the default).
  const [selection, setSelection] = useState<string[] | null>(null)

  const binariesFromProp = binaries !== null
  const availableBinaries = binariesFromProp ? [...binaries].sort() : inspected
  const checkedBinaries = selection ?? availableBinaries ?? []
  // An appFolder source that resolves NO binary list is a failed inspection, not
  // an empty archive: the main process reports a corrupt or unreadable archive
  // as `appFolder` with no binaries (it never rejects the channel). This covers
  // the prop case too, where no `inspect-archive` round trip runs at all.
  const emptyBinaries: string | null =
    isAppFolder && availableBinaries !== null && availableBinaries.length === 0
      ? 'No binaries were found for this archive.'
      : null
  const shownInspectError = inspectError ?? emptyBinaries
  // Derived rather than stored: the inspection is in flight until it resolves.
  const inspecting =
    isAppFolder && archivePath !== null && !binariesFromProp && inspected === null && !emptyBinaries

  // An app-folder archive is inspected before anything is installed, so the
  // user can choose which executables get a launcher, and an app-folder confirm
  // is blocked until a binary list is known.
  useEffect(() => {
    if (!isAppFolder || archivePath === null || binariesFromProp) return
    let cancelled = false
    window.autopacx
      .inspectArchive(archivePath)
      .then((result) => {
        if (!cancelled) setInspected([...result.binaries].sort())
      })
      .catch(() => {
        if (!cancelled) setInspectError('Could not inspect the archive for binaries.')
      })
    return () => {
      cancelled = true
    }
  }, [isAppFolder, archivePath, binariesFromProp, inspectAttempt])

  function retryInspection(): void {
    setInspectError(null)
    setInspectAttempt((attempt) => attempt + 1)
  }

  // Re-derive the folder name from the repo and return to auto-detect mode, so
  // a name the user typed is discarded and the backend picks binaries again.
  function useAutoFolder(): void {
    setFolderName(autoFolderName)
    setManualFolder(false)
    setFolderError(undefined)
  }

  // A manual pick wins over auto-detect: entering Manual mode exposes the
  // read-only field for editing without changing its value.
  function chooseManualFolder(): void {
    setManualFolder(true)
  }

  const targets = useInstallTargets({ name, installType: app.installType })
  const candidates = targets.data?.candidates ?? []
  const { data: settings } = useSettings()

  // The configured default directory, if any. A `~`-prefixed value matches the
  // candidate it points at because the renderer has no `HOME`.
  const configuredDir =
    typeof settings?.default_binary_install_dir === 'string'
      ? settings.default_binary_install_dir.trim()
      : ''
  const configuredCandidate =
    configuredDir.length > 0
      ? candidates.find((candidate) => candidateMatchesDir(candidate.path, configuredDir))
      : undefined

  const custom = customPath.trim()
  // An empty binary name falls back to the app's executable name.
  const effectiveBinaryName = binaryName.trim().length > 0 ? binaryName.trim() : name
  // Resolve the configured default directory to an ABSOLUTE path: the matching
  // suggested candidate, an already-absolute setting, else the recommended one.
  // (A `~`-prefixed setting is only usable via the candidate it matches.)
  const defaultDirAbsolute =
    configuredCandidate?.path ??
    (configuredDir.startsWith('/') ? configuredDir : undefined) ??
    targets.data?.defaultPath ??
    ''
  // The full default installation path (directory + binary name).
  const defaultTargetPath =
    defaultDirAbsolute.length > 0 ? joinInstallTarget(defaultDirAbsolute, effectiveBinaryName) : ''
  // The directory to install into: the user's pick, else the resolved default.
  const selectedDir = chosen ?? defaultDirAbsolute

  // Prefill the target field once. The record's stored target wins over the
  // configured default, so an app whose location is already set opens showing
  // it; the configured default only fills in when no target is stored. With
  // neither, the existing "let the installer decide" (a null target) is kept.
  // Derived during render (the `prefilled` guard makes it a one-time adjustment)
  // so the state update does not cascade from an effect.
  if (!prefilled) {
    const storedTarget = app.targetPath?.trim() ?? ''
    if (storedTarget.length > 0) {
      setPrefilled(true)
      setCustomPath(storedTarget)
    } else if (configuredDir.length > 0 && defaultTargetPath.length > 0) {
      setPrefilled(true)
      setCustomPath(defaultTargetPath)
    }
  }
  // `InstallOptions.targetPath` must ALWAYS be a full file path, never a bare
  // directory; a custom path is already complete and is used verbatim.
  const effectiveTarget =
    custom.length > 0
      ? custom
      : selectedDir.length > 0
        ? joinInstallTarget(selectedDir, effectiveBinaryName)
        : ''
  // A composed path that equals a candidate directory is a bare directory.
  const targetIsDirectory = candidates.some((candidate) => candidate.path === effectiveTarget)

  // An app-folder confirm is blocked only while the inspection is in flight or
  // after an explicit inspection failure (a rejection or an empty list). An
  // unknown binary state is NOT blocking: it confirms with `selectedBinaries:
  // null`, which the backend reads as "apply the recorded or auto selection".
  const confirmBlocked = inspecting || shownInspectError !== null
  function handleConfirm(): void {
    // gem-debt: every DOM path into this handler is already blocked by the
    // Install button's `disabled`; drop this guard if a non-DOM caller ever
    // (e.g. a form submit) bypasses it.
    if (confirmBlocked) return
    if (isAppImage) {
      onConfirm({ targetPath: null, binaryName: null })
      return
    }
    if (isAppFolder) {
      const trimmed = folderName.trim()
      if (trimmed.length === 0) {
        setFolderError('Folder name is required')
        return
      }
      if (!isValidFolderName(trimmed)) {
        setFolderError(FOLDER_NAME_ERROR)
        return
      }
      setFolderError(undefined)
      // A known binary list sends the selection; an unknown one sends null so
      // the backend applies its recorded or auto selection.
      const selected = availableBinaries === null ? null : [...checkedBinaries].sort()
      if (selected !== null && selected.length === 0) {
        setFolderError('Select at least one binary to link')
        return
      }
      onConfirm({
        targetPath: null,
        binaryName: null,
        folderName: trimmed,
        selectedBinaries: selected
      })
      return
    }
    if (custom.length > 0 && !custom.startsWith('/')) {
      setPathError('Install path must be absolute')
      return
    }
    if (
      effectiveTarget.length > 0 &&
      (installTargetBasename(effectiveTarget).length === 0 || targetIsDirectory)
    ) {
      setPathError('Install path must name a file, not a directory')
      return
    }
    setPathError(undefined)
    onConfirm({
      targetPath: effectiveTarget.length > 0 ? effectiveTarget : null,
      binaryName: binaryName.trim().length > 0 ? binaryName.trim() : null
    })
  }

  return (
    <Dialog
      open
      onClose={onCancel}
      title={`Install ${app.displayName}`}
      description={
        isAppFolder
          ? 'AutoPacX installs this app folder under /opt.'
          : isAppImage
            ? 'AutoPacX installs this AppImage for you.'
            : 'Choose where the binary is installed.'
      }
      size="md"
      footer={
        <>
          <Button variant="ghost" onClick={onCancel} disabled={busy}>
            Cancel
          </Button>
          <Button variant="primary" onClick={handleConfirm} disabled={busy || confirmBlocked}>
            {busy ? 'Installing…' : 'Install'}
          </Button>
        </>
      }
    >
      {isAppFolder ? (
        <div className="space-y-3">
          <p className="text-xs text-muted">
            Will install to{' '}
            <code className="break-all">{`/opt/${folderName.trim() || '<name>'}`}</code> with a
            launcher in /usr/bin and a desktop entry.
          </p>
          <div className="flex items-start gap-2">
            <div className="flex-1">
              <TextField
                label="Folder name"
                hint="Directory under /opt; a /usr/bin symlink and a desktop entry are created"
                value={folderName}
                error={folderError}
                readOnly={!manualFolder}
                onChange={(event) => {
                  setFolderName(event.target.value)
                  if (folderError) setFolderError(undefined)
                }}
              />
            </div>
            <div className="pt-5">
              {manualFolder ? (
                <Button variant="ghost" size="small" onClick={useAutoFolder} disabled={busy}>
                  Use auto-detected
                </Button>
              ) : (
                <Button variant="ghost" size="small" onClick={chooseManualFolder} disabled={busy}>
                  Manual
                </Button>
              )}
            </div>
          </div>
          {manualFolder ? null : (
            <p className="text-2xs text-muted">
              <Badge tone="success">Auto-detected</Badge> Folder name and binaries are picked for
              you; choose Manual to edit.
            </p>
          )}
          {inspecting ? (
            <div
              role="status"
              aria-live="polite"
              className="flex items-center gap-2 text-xs text-muted"
            >
              <Spinner />
              <span>Inspecting archive…</span>
            </div>
          ) : shownInspectError !== null ? (
            <div className="flex items-center gap-2">
              <p className="text-xs text-red">{shownInspectError}</p>
              {archivePath !== null ? (
                <Button variant="ghost" size="small" onClick={retryInspection} disabled={busy}>
                  Retry inspection
                </Button>
              ) : null}
            </div>
          ) : null}
          {availableBinaries !== null && availableBinaries.length > 1 ? (
            <fieldset className="space-y-1">
              <legend className="text-xs font-medium text-secondary">Binaries to link</legend>
              <p className="text-2xs text-muted">
                The first selected binary becomes the primary launcher.
              </p>
              {availableBinaries.map((binary) => (
                <Checkbox
                  key={binary}
                  label={binary}
                  checked={checkedBinaries.includes(binary)}
                  onChange={(event) => {
                    setSelection((current) => {
                      const base = current ?? availableBinaries
                      const next = event.target.checked
                        ? [...base, binary]
                        : base.filter((entry) => entry !== binary)
                      return [...new Set(next)].sort()
                    })
                  }}
                />
              ))}
            </fieldset>
          ) : null}
        </div>
      ) : isAppImage ? (
        <p className="text-xs text-muted">
          Will install to <code className="break-all">{`<app data>/appimages/${name}`}</code>.
        </p>
      ) : (
        <div className="space-y-3">
          <fieldset className="space-y-1">
            <legend className="text-xs font-medium text-secondary">Install target</legend>
            {targets.isPending ? (
              <div
                role="status"
                aria-live="polite"
                className="flex items-center gap-2 text-xs text-muted"
              >
                <Spinner />
                <span>Finding install locations…</span>
              </div>
            ) : targets.isError ? (
              <p className="text-xs text-red">
                {targets.error?.message ?? 'Could not list install locations.'}
              </p>
            ) : candidates.length === 0 ? (
              <p className="text-xs text-muted">
                No suggested directories; enter a custom path below.
              </p>
            ) : (
              candidates.map((candidate) => (
                <label
                  key={candidate.path}
                  className="flex items-start gap-2 rounded-field px-1 py-0.5 hover:bg-hover"
                >
                  <input
                    type="radio"
                    name="install-target"
                    value={candidate.path}
                    checked={custom.length === 0 && selectedDir === candidate.path}
                    onChange={() => {
                      setChosen(candidate.path)
                      setCustomPath('')
                      setPathError(undefined)
                    }}
                    className="mt-0.5 accent-[var(--accent-solid)]"
                  />
                  <span className="min-w-0">
                    <span className="block break-all text-sm text-text">{candidate.path}</span>
                    <span className="mt-0.5 flex flex-wrap gap-1">
                      {candidate.recommended ? <Badge tone="accent">recommended</Badge> : null}
                      {candidate.onPath ? <Badge tone="neutral">on PATH</Badge> : null}
                      {candidate.writable ? <Badge tone="success">writable</Badge> : null}
                      {candidate.ownedByPackage ? (
                        <Badge tone="warning">system-managed</Badge>
                      ) : null}
                    </span>
                  </span>
                </label>
              ))
            )}
          </fieldset>
          {effectiveTarget.length > 0 ? (
            <p className="text-2xs text-muted">
              Installs to <code className="break-all">{effectiveTarget}</code>.
            </p>
          ) : null}
          <TextField
            label="Custom path"
            hint="Absolute path; overrides the selected target"
            placeholder="/usr/local/bin/my-app"
            value={customPath}
            error={pathError}
            onChange={(event) => {
              setCustomPath(event.target.value)
              if (pathError) setPathError(undefined)
            }}
          />
          <TextField
            label="Binary name"
            hint="Executable to select from an archive and install as"
            value={binaryName}
            onChange={(event) => setBinaryName(event.target.value)}
          />
        </div>
      )}
    </Dialog>
  )
}
