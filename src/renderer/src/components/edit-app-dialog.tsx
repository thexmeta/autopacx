// SPDX-License-Identifier: MIT
// Copyright (c) 2024 PlebOne

import { useEffect, useMemo, useRef, useState, type JSX } from 'react'
import { z } from 'zod'
import {
  formatRepoReference,
  formatRepositoryReference,
  globDenotesArchitecture,
  groupAssetsByInstallType,
  installTypeDisplayName,
  installTypeFromString,
  parseRepositoryReference,
  type ReleaseProvider
} from '@core/index'
import type { TrackedApp } from '@core/models/tracked-app'
import { useActions } from '@renderer/src/hooks/use-actions'
import { useGithubReleaseAssets } from '@renderer/src/hooks/use-github-release-assets'
import { useInstallTargets } from '@renderer/src/hooks/use-install-targets'
import {
  executableName,
  joinInstallTarget,
  needsInstallTarget
} from '@renderer/src/lib/install-options'
import { ArchSelect } from './arch-select'
import { FilterPreview } from './filter-preview'
import { useNotifications } from './notifications'
import { Badge, Button, Checkbox, Dialog, SelectField, Spinner, TextField } from './ui'

/** Shown when the Repository field is neither a GitHub nor a SourceForge reference. */
const REPOSITORY_ERROR = 'Enter owner/name, a GitHub URL or a SourceForge project URL'

const EditAppFormSchema = z.object({
  displayName: z.string().min(1, 'Display name is required'),
  repository: z
    .string()
    .min(1, 'Repository is required')
    // Only run the parse check once something was typed, so an empty field
    // reports a single "required" error rather than two.
    .refine((value) => value.trim().length === 0 || parseRepositoryReference(value) !== null, {
      message: REPOSITORY_ERROR
    }),
  assetFilterPattern: z.string(),
  tagPrefix: z.string().refine((value) => value === '' || /^[a-zA-Z0-9_-]+$/.test(value), {
    message: 'Use only letters, digits, hyphens and underscores'
  }),
  architectures: z.array(z.string()),
  includePrerelease: z.boolean(),
  launchCommand: z.string(),
  packageName: z.string(),
  assetName: z.string().nullable(),
  targetPath: z.string().nullable(),
  installType: z.string()
})

/**
 * Install formats a tracked app may expect. Values match the model's
 * `InstallType`; an empty value means "let the app decide" (the installer
 * identifies the format from the release asset). Mirrors the add-app dialog.
 */
const INSTALL_TYPE_OPTIONS = [
  { value: '', label: 'Not specified' },
  { value: 'appImage', label: 'AppImage' },
  { value: 'binary', label: 'Binary' },
  { value: 'deb', label: 'DEB' },
  { value: 'appFolder', label: 'App Folder' }
] as const

type FieldErrors = Partial<Record<keyof z.infer<typeof EditAppFormSchema>, string>>

/** The sentinel value for the "let AutoPacX choose" option. */
const AUTO_ASSET = ''

/**
 * Inline release-asset picker for the edit form.
 *
 * Mirrors the radio + "Auto" body of {@link GithubAssetDialog} but without its
 * modal chrome or install side effect, since the edit form only persists the
 * choice. Assets come from the unfiltered release query (so any installable
 * asset can be pinned); the effective selection is the form's own value, so
 * "Auto" (a null value) is preserved rather than silently auto-picked.
 */
function AssetPicker({
  repoOwner,
  repoName,
  provider,
  includePrerelease,
  value,
  onChange
}: {
  repoOwner: string
  repoName: string
  provider: ReleaseProvider
  includePrerelease: boolean
  value: string | null
  onChange: (assetName: string | null) => void
}): JSX.Element {
  const query = useGithubReleaseAssets({
    repoOwner,
    repoName,
    ...(provider !== 'github' ? { provider } : {}),
    includePrerelease
  })
  const groups = useMemo(() => groupAssetsByInstallType(query.data?.assets ?? []), [query.data])
  const installable = useMemo(() => groups.flatMap((group) => group.assets), [groups])

  let body: JSX.Element
  if (query.isPending) {
    body = (
      <div
        role="status"
        aria-live="polite"
        className="mt-1 flex items-center gap-2 text-xs text-muted"
      >
        <Spinner />
        <span>Loading packages…</span>
      </div>
    )
  } else if (query.isError) {
    body = (
      <div className="mt-1 flex items-center justify-between gap-2 text-xs text-red">
        <span>{query.error?.message ?? 'Could not load packages.'}</span>
        <Button variant="ghost" size="small" onClick={() => void query.refetch()}>
          Retry
        </Button>
      </div>
    )
  } else if (installable.length === 0) {
    body = <p className="mt-1 text-xs text-muted">No downloadable packages found.</p>
  } else {
    body = (
      <div role="radiogroup" aria-label="Package to install" className="mt-1 space-y-3">
        <label className="flex items-start gap-2 rounded-field px-1 py-0.5 hover:bg-hover">
          <input
            type="radio"
            name="edit-app-asset"
            value={AUTO_ASSET}
            checked={value == null}
            onChange={() => onChange(null)}
            aria-label="Auto"
            className="mt-0.5 accent-[var(--accent-solid)]"
          />
          <span className="min-w-0">
            <span className="block text-sm text-text-strong">Auto (best match)</span>
            <span className="block text-xs text-muted">
              Let AutoPacX choose the best asset for this system.
            </span>
          </span>
        </label>

        {groups.map((group) => (
          <fieldset key={group.installType} className="space-y-1">
            <legend className="px-1 text-xs font-medium text-secondary">
              <Badge tone="neutral">{installTypeDisplayName(group.installType)}</Badge>
            </legend>
            {group.assets.map((asset) => (
              <label
                key={asset.name}
                className="flex items-start gap-2 rounded-field px-1 py-0.5 hover:bg-hover"
              >
                <input
                  type="radio"
                  name="edit-app-asset"
                  value={asset.name}
                  checked={value === asset.name}
                  onChange={() => onChange(asset.name)}
                  aria-label={asset.name}
                  className="mt-0.5 accent-[var(--accent-solid)]"
                />
                <span className="block break-all text-sm text-text">{asset.name}</span>
              </label>
            ))}
          </fieldset>
        ))}
      </div>
    )
  }

  return (
    <section
      aria-label="Release package"
      className="rounded-field border border-border bg-field px-3 py-2"
    >
      <h4 className="text-xs font-medium text-secondary">Release package</h4>
      {body}
    </section>
  )
}

/**
 * Inline install-location picker for the edit form.
 *
 * Mirrors the radio + badge body of {@link InstallOptionsDialog} but without its
 * modal chrome or install side effect, since the edit form only persists the
 * choice. A chosen directory is always composed with the binary name into a full
 * file path (via {@link joinInstallTarget}), so a bare directory is never
 * persisted; the "Installer default" option clears the value to null.
 */
function InstallTargetPicker({
  name,
  installType,
  value,
  onChange
}: {
  name: string
  installType: string | null
  value: string | null
  onChange: (targetPath: string | null) => void
}): JSX.Element {
  const targets = useInstallTargets({ name, installType })
  const candidates = targets.data?.candidates ?? []
  // The candidate whose composed path equals the saved value, if any.
  const selectedCandidate = candidates.find(
    (candidate) => value != null && joinInstallTarget(candidate.path, name) === value
  )
  // A saved value that is not one of the suggestions is still shown, pre-selected.
  const custom = value != null && selectedCandidate === undefined

  let body: JSX.Element
  if (targets.isPending) {
    body = (
      <div
        role="status"
        aria-live="polite"
        className="mt-1 flex items-center gap-2 text-xs text-muted"
      >
        <Spinner />
        <span>Finding install locations…</span>
      </div>
    )
  } else if (targets.isError) {
    body = (
      <div className="mt-1 flex items-center justify-between gap-2 text-xs text-red">
        <span>{targets.error?.message ?? 'Could not list install locations.'}</span>
        <Button variant="ghost" size="small" onClick={() => void targets.refetch()}>
          Retry
        </Button>
      </div>
    )
  } else {
    body = (
      <div role="radiogroup" aria-label="Install target" className="mt-1 space-y-1">
        <label className="flex items-start gap-2 rounded-field px-1 py-0.5 hover:bg-hover">
          <input
            type="radio"
            name="edit-app-target"
            value=""
            checked={value == null}
            onChange={() => onChange(null)}
            aria-label="Installer default"
            className="mt-0.5 accent-[var(--accent-solid)]"
          />
          <span className="min-w-0">
            <span className="block text-sm text-text-strong">Installer default</span>
            <span className="block text-xs text-muted">
              Let the installer choose the destination.
            </span>
          </span>
        </label>
        {candidates.map((candidate) => (
          <label
            key={candidate.path}
            className="flex items-start gap-2 rounded-field px-1 py-0.5 hover:bg-hover"
          >
            <input
              type="radio"
              name="edit-app-target"
              value={candidate.path}
              checked={selectedCandidate?.path === candidate.path}
              onChange={() => onChange(joinInstallTarget(candidate.path, name))}
              aria-label={candidate.path}
              className="mt-0.5 accent-[var(--accent-solid)]"
            />
            <span className="min-w-0">
              <span className="block break-all text-sm text-text">{candidate.path}</span>
              <span className="mt-0.5 flex flex-wrap gap-1">
                {candidate.recommended ? <Badge tone="accent">recommended</Badge> : null}
                {candidate.onPath ? <Badge tone="neutral">on PATH</Badge> : null}
                {candidate.writable ? <Badge tone="success">writable</Badge> : null}
                {candidate.ownedByPackage ? <Badge tone="warning">system-managed</Badge> : null}
              </span>
            </span>
          </label>
        ))}
        {custom ? (
          <label className="flex items-start gap-2 rounded-field px-1 py-0.5 hover:bg-hover">
            <input
              type="radio"
              name="edit-app-target"
              value={value ?? ''}
              checked
              onChange={() => onChange(value)}
              aria-label={value ?? ''}
              className="mt-0.5 accent-[var(--accent-solid)]"
            />
            <span className="block break-all text-sm text-text">{value}</span>
          </label>
        ) : null}
      </div>
    )
  }

  return (
    <section
      aria-label="Install location"
      className="rounded-field border border-border bg-field px-3 py-2"
    >
      <h4 className="text-xs font-medium text-secondary">Install location</h4>
      {body}
      <p className="mt-1 text-2xs text-muted">
        {value != null ? (
          <>
            Installs to <code className="break-all">{value}</code>.
          </>
        ) : (
          'Installs to the installer default.'
        )}
      </p>
    </section>
  )
}

/** Visual "required" affordance; the native `required` attr carries the semantics. */
const REQUIRED_MARKER = (
  <span aria-hidden="true" className="text-red">
    *
  </span>
)

export type EditAppDialogProps = {
  open: boolean
  app: TrackedApp | null
  onClose: () => void
}

/**
 * The asset-filter seed for the edit form.
 *
 * A stored non-arch glob with no stored architectures matches nothing in the
 * release picker: a non-arch glob mismatch is final at the core glob gate (see
 * `matchesGlobArchLeniency` in core/release-selection.ts), so the dialog would
 * open on "No downloadable packages found.". Such a stored glob is seeded as ''
 * (no filter) instead; an arch-denoting glob and every architecture selection
 * are seeded exactly as stored.
 */
function seedAssetFilterPattern(app: TrackedApp | null): string {
  const pattern = app?.assetFilterPattern
  if (app == null || pattern == null || pattern.length === 0) return ''
  if (app.architectures.length > 0) return pattern
  return globDenotesArchitecture(pattern) ? pattern : ''
}

/** Dialog for editing an existing tracked app, calling `updateApp` on save. */
export function EditAppDialog({ open, app, onClose }: EditAppDialogProps): JSX.Element | null {
  const { updateApp } = useActions()
  const { notify } = useNotifications()

  const [form, setForm] = useState(() => ({
    displayName: app?.displayName ?? '',
    // A SourceForge project is seeded from its canonical URL (it has no owner);
    // a GitHub repository keeps the compact `owner/repo` form.
    repository:
      app != null
        ? app.provider === 'sourceforge'
          ? app.repoUrl
          : formatRepoReference(app.repoOwner, app.repoName)
        : '',
    assetFilterPattern: seedAssetFilterPattern(app),
    tagPrefix: app?.tagPrefix ?? '',
    architectures: app?.architectures ?? [],
    includePrerelease: app?.includePrerelease ?? false,
    launchCommand: app?.launchCommand ?? '',
    packageName: app?.packageName ?? '',
    assetName: app?.assetName ?? null,
    targetPath: app?.targetPath ?? null,
    installType: app?.installType ?? ''
  }))
  const [errors, setErrors] = useState<FieldErrors>({})
  const formRef = useRef<HTMLFormElement>(null)
  const focusErrors = useRef(false)

  useEffect(() => {
    if (!focusErrors.current) return
    focusErrors.current = false
    formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus()
  }, [errors])

  if (!open || app == null) return null

  const parsedRepo = parseRepositoryReference(form.repository)
  const repositoryHint =
    parsedRepo != null
      ? `Resolved: ${formatRepositoryReference(parsedRepo)}`
      : 'owner/name, a GitHub URL or a SourceForge project URL'

  const errorCount = Object.keys(errors).length

  // The executable name a binary installs as; a non-empty name is required to
  // suggest install locations, so fall back to the repo name.
  const targetName = executableName(app) || app.repoName

  // A SourceForge project has no owner, so its reference is the canonical
  // `sourceforge.net/projects/<slug>`; a GitHub repository is `owner/repo`.
  const reference =
    app.provider === 'sourceforge'
      ? formatRepositoryReference({ provider: 'sourceforge', name: app.repoName })
      : formatRepositoryReference({ provider: 'github', owner: app.repoOwner, name: app.repoName })

  function update<K extends keyof typeof form>(key: K, value: (typeof form)[K]): void {
    setForm((current) => ({ ...current, [key]: value }))
    setErrors((current) => {
      if (!(key in current)) return current
      const next = { ...current }
      delete next[key]
      return next
    })
  }

  async function handleSubmit(): Promise<void> {
    if (app == null) return
    const parsed = EditAppFormSchema.safeParse(form)
    if (!parsed.success) {
      const nextErrors: FieldErrors = {}
      for (const issue of parsed.error.issues) {
        nextErrors[issue.path[0] as keyof FieldErrors] = issue.message
      }
      focusErrors.current = true
      setErrors(nextErrors)
      return
    }
    setErrors({})

    const repo = parseRepositoryReference(parsed.data.repository)
    if (repo == null) {
      setErrors({ repository: REPOSITORY_ERROR })
      return
    }

    const updated = app.copyWith({
      provider: repo.provider,
      displayName: parsed.data.displayName.trim(),
      // A SourceForge project has a single slug and no owner.
      repoOwner: repo.provider === 'github' ? repo.owner : '',
      repoName: repo.name,
      assetFilterPattern: parsed.data.assetFilterPattern.trim() || null,
      tagPrefix: parsed.data.tagPrefix.trim() || null,
      architectures: parsed.data.architectures,
      includePrerelease: parsed.data.includePrerelease,
      launchCommand: parsed.data.launchCommand.trim() || null,
      packageName: parsed.data.packageName.trim() || null,
      assetName: parsed.data.assetName,
      targetPath: parsed.data.targetPath,
      installType: installTypeFromString(parsed.data.installType)
    })

    try {
      await updateApp.mutateAsync(updated)
      notify({ tone: 'success', message: `${updated.displayName} updated.` })
      onClose()
    } catch {
      // The mutation's onError already raised a persistent notification.
    }
  }

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="Edit tracked app"
      description={reference}
      size="md"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="primary"
            onClick={() => void handleSubmit()}
            disabled={updateApp.isPending}
          >
            {updateApp.isPending ? 'Saving…' : 'Save changes'}
          </Button>
        </>
      }
    >
      <form
        ref={formRef}
        noValidate
        className="space-y-3"
        onSubmit={(event) => {
          event.preventDefault()
          void handleSubmit()
        }}
      >
        {errorCount > 0 ? (
          <div
            role="alert"
            className="rounded-field border border-red/40 bg-red/10 px-2 py-1.5 text-2xs text-red"
          >
            Please fix the {errorCount} highlighted field{errorCount > 1 ? 's' : ''} below.
          </div>
        ) : null}
        <TextField
          label="Display name"
          labelAddon={REQUIRED_MARKER}
          required
          value={form.displayName}
          error={errors.displayName}
          onChange={(event) => update('displayName', event.target.value)}
        />
        <TextField
          label="Repository"
          labelAddon={REQUIRED_MARKER}
          required
          placeholder="owner/repo"
          hint={repositoryHint}
          value={form.repository}
          error={errors.repository}
          onChange={(event) => update('repository', event.target.value)}
        />
        <TextField
          label="Asset filter pattern"
          value={form.assetFilterPattern}
          onChange={(event) => update('assetFilterPattern', event.target.value)}
        />
        <TextField
          label="Tag prefix"
          value={form.tagPrefix}
          error={errors.tagPrefix}
          onChange={(event) => update('tagPrefix', event.target.value)}
        />
        <ArchSelect
          value={form.architectures}
          onChange={(architectures) => update('architectures', architectures)}
        />
        {parsedRepo != null ? (
          <FilterPreview
            repoOwner={parsedRepo.provider === 'github' ? parsedRepo.owner : ''}
            repoName={parsedRepo.name}
            provider={parsedRepo.provider}
            includePrerelease={form.includePrerelease}
            assetFilterPattern={form.assetFilterPattern}
            tagPrefix={form.tagPrefix}
            architectures={form.architectures}
          />
        ) : null}
        {parsedRepo != null ? (
          <AssetPicker
            repoOwner={parsedRepo.provider === 'github' ? parsedRepo.owner : ''}
            repoName={parsedRepo.name}
            provider={parsedRepo.provider}
            includePrerelease={form.includePrerelease}
            value={form.assetName}
            onChange={(assetName) => update('assetName', assetName)}
          />
        ) : null}
        <SelectField
          label="Install type"
          hint="Expected package format; leave unspecified to detect from the release asset"
          options={INSTALL_TYPE_OPTIONS}
          value={form.installType}
          disabled={app.isInstalled}
          title={
            app.isInstalled
              ? 'Install type is locked for installed apps; uninstall first to change it'
              : undefined
          }
          onChange={(event) => update('installType', event.target.value)}
        />
        {needsInstallTarget(form.installType || null) ? (
          <InstallTargetPicker
            name={targetName}
            installType={form.installType || null}
            value={form.targetPath}
            onChange={(targetPath) => update('targetPath', targetPath)}
          />
        ) : null}
        <TextField
          label="Launch command"
          value={form.launchCommand}
          onChange={(event) => update('launchCommand', event.target.value)}
        />
        <TextField
          label="Package name"
          value={form.packageName}
          onChange={(event) => update('packageName', event.target.value)}
        />
        <Checkbox
          label="Include pre-releases"
          checked={form.includePrerelease}
          onChange={(event) => update('includePrerelease', event.target.checked)}
        />
        {/* Enables Enter-to-submit from any field; the visible footer button is
            outside the form, so a hidden native submit button is required. */}
        <button type="submit" tabIndex={-1} aria-hidden="true" className="sr-only">
          Save changes
        </button>
      </form>
    </Dialog>
  )
}
