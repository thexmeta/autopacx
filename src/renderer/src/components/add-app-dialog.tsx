// SPDX-License-Identifier: MIT
// Copyright (c) 2024 PlebOne

import { useEffect, useRef, useState, type JSX } from 'react'
import { z } from 'zod'
import {
  formatRepoReference,
  formatRepositoryReference,
  isDirectArtifactUrl,
  parseRepositoryReference,
  type AddAppInput
} from '@core/index'
import { useActions } from '@renderer/src/hooks/use-actions'
import { useApps } from '@renderer/src/hooks/use-apps'
import { useSettings } from '@renderer/src/hooks/use-settings'
import {
  addAppDefaults,
  defaultArchitectures,
  defaultArchTypes
} from '@renderer/src/lib/add-app-defaults'
import { installTargetBasename } from '@renderer/src/lib/install-options'
import { ArchSelect } from './arch-select'
import { FilterPreview } from './filter-preview'
import { useNotifications } from './notifications'
import { Button, Checkbox, Dialog, IconButton, SelectField, TextField } from './ui'

/** Shown when the Repository field is neither a GitHub nor a SourceForge reference. */
const REPOSITORY_ERROR = 'Enter owner/name, a GitHub URL or a SourceForge project URL'

/** Live hint under the Repository field for a direct `.deb` download URL. */
const DIRECT_ARTIFACT_HINT = 'Direct .deb download: track it in the Deb packages view'

/** Submit error for a direct `.deb` URL, which only the Deb view can track. */
const DIRECT_ARTIFACT_ERROR = 'Direct .deb downloads are tracked in the Deb packages view'

/**
 * The renderer's share of `InstallerService.installTargetError`: only the
 * checks that need no filesystem access, worded like the service so a bad path
 * reads the same before and after submit. The main process still re-checks
 * symlinks and real directories, which the renderer cannot see.
 */
function targetPathError(target: string): string | null {
  // An absent path means "use the installer default".
  if (target.length === 0) return null
  if (!target.startsWith('/')) return `Install path must be absolute: ${target}`
  // A trailing slash is the renderer's only way to tell a directory from a
  // file, so a bare directory is reported with the service's directory wording.
  if (installTargetBasename(target).length === 0) return `Install path is a directory: ${target}`
  return null
}

/** The add-app form shape, validated before it is mapped onto `AddAppInput`. */
const AddAppFormSchema = z.object({
  repository: z
    .string()
    .min(1, 'Repository is required')
    // Only run the parse check once something was typed, so an empty field
    // reports a single "required" error rather than two. A direct `.deb` URL is
    // accepted here so submit can point at the Deb view instead of reporting a
    // repository-format error.
    .refine(
      (value) =>
        value.trim().length === 0 ||
        parseRepositoryReference(value) !== null ||
        isDirectArtifactUrl(value) !== null,
      { message: REPOSITORY_ERROR }
    ),
  displayName: z.string().min(1, 'Display name is required'),
  assetFilterPattern: z.string(),
  tagPrefix: z.string().refine((value) => value === '' || /^[a-zA-Z0-9_-]+$/.test(value), {
    message: 'Use only letters, digits, hyphens and underscores'
  }),
  architectures: z.array(z.string()),
  includePrerelease: z.boolean(),
  launchCommand: z.string(),
  packageName: z.string(),
  targetPath: z.string().superRefine((value, ctx) => {
    const error = targetPathError(value.trim())
    if (error !== null) ctx.addIssue({ code: 'custom', message: error })
  }),
  installType: z.string()
})

type FormValues = z.infer<typeof AddAppFormSchema>
type FieldErrors = Partial<Record<keyof FormValues, string>>

/**
 * Install formats a tracked app may expect. Values match the model's
 * `InstallType`; an empty value means "let the app decide" (the installer
 * identifies the format from the release asset).
 */
const INSTALL_TYPE_OPTIONS = [
  { value: '', label: 'Not specified' },
  { value: 'appImage', label: 'AppImage' },
  { value: 'binary', label: 'Binary' },
  { value: 'deb', label: 'DEB' },
  { value: 'appFolder', label: 'App Folder' }
] as const

/** Visual "required" affordance; the native `required` attr carries the semantics. */
const REQUIRED_MARKER = (
  <span aria-hidden="true" className="text-red">
    *
  </span>
)

const EMPTY_FORM: FormValues = {
  repository: '',
  displayName: '',
  assetFilterPattern: '',
  tagPrefix: '',
  architectures: [],
  includePrerelease: false,
  launchCommand: '',
  packageName: '',
  targetPath: '',
  installType: ''
}

export type AddAppDialogSeed = {
  /** Pre-fills the Repository field, e.g. `owner/name`. */
  repository: string
  /** Pre-fills the Display name; defaults to the repository name. */
  displayName?: string
}

export type AddAppDialogProps = {
  open: boolean
  onClose: () => void
  /**
   * Replaces the default `addApp` submission, e.g. so a caller can add the app
   * and then continue into its install flow. When omitted the dialog calls
   * `addApp` itself.
   */
  onSubmit?: (input: AddAppInput) => void | Promise<void>
  /** Pre-fills the form for a caller that already knows the repository. */
  seed?: AddAppDialogSeed | null
  /**
   * Whether to render the installation-path field. A caller that collects the
   * destination itself (the Add & install flow) turns it off so the user is
   * only asked once.
   */
  showTargetPath?: boolean
}

/** The form a freshly mounted dialog starts with. */
function seedForm(seed: AddAppDialogSeed | null | undefined): FormValues {
  if (seed == null || seed.repository.trim().length === 0) return { ...EMPTY_FORM }
  const parsed = parseRepositoryReference(seed.repository)
  return {
    ...EMPTY_FORM,
    repository: seed.repository,
    displayName: seed.displayName ?? parsed?.name ?? ''
  }
}

/**
 * Dialog for tracking a new GitHub repository or SourceForge project.
 *
 * A single "Repository" field accepts an `owner/name` slug, a full GitHub URL
 * or a `sourceforge.net/projects/<slug>` URL and is parsed with
 * `parseRepositoryReference`; the resolved reference is shown as helper text.
 * Optional filter fields (asset pattern, tag prefix, architectures) are seeded
 * from the user's settings and a derived asset filter, and a live
 * {@link FilterPreview} shows what they match. Validation runs with Zod before
 * calling `addApp`; the optional fields are only sent when non-empty so the main
 * process stores `null` rather than `""`.
 *
 * A direct `.deb` download URL is recognised with `isDirectArtifactUrl` and
 * pointed at the Deb packages view, which is the only view that can track one.
 * Submitting an app that is already tracked still goes through — the backend
 * owns the "App already exists" verdict — but a warning is raised first.
 */
export function AddAppDialog({
  open,
  onClose,
  onSubmit,
  seed,
  showTargetPath = true
}: AddAppDialogProps): JSX.Element {
  const { addApp } = useActions()
  const { notify } = useNotifications()
  const { data: settings } = useSettings()
  const { data: trackedApps } = useApps()

  const [form, setForm] = useState<FormValues>(() => seedForm(seed))
  const [errors, setErrors] = useState<FieldErrors>({})
  const formRef = useRef<HTMLFormElement>(null)
  const focusErrors = useRef(false)
  const seeded = useRef(false)
  // Once the user edits the display name themselves, stop overwriting it. A
  // caller-supplied name counts as an edit, so editing the repository later
  // does not discard it.
  const displayNameEdited = useRef(seed?.displayName != null)

  // Seed the defaults once the (async) settings arrive. The dialog is mounted
  // fresh on each open, so this runs at most once per open.
  useEffect(() => {
    if (seeded.current || settings == null) return
    seeded.current = true
    const defaults = addAppDefaults(settings)
    setForm((current) => ({
      ...current,
      architectures: defaults.architectures,
      installType: defaults.installType,
      assetFilterPattern: defaults.assetFilterPattern
    }))
  }, [settings])

  useEffect(() => {
    if (!focusErrors.current) return
    focusErrors.current = false
    formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus()
  }, [errors])

  const parsedRepo = parseRepositoryReference(form.repository)
  // A pasted link to the file itself (e.g. `…/Qoder-linux-amd64.deb`) cannot be
  // tracked as a repository; only the Deb view can follow one.
  const directArtifact = isDirectArtifactUrl(form.repository)
  let repositoryHint = 'owner/name, a GitHub URL or a SourceForge project URL'
  if (parsedRepo != null) repositoryHint = `Resolved: ${formatRepositoryReference(parsedRepo)}`
  else if (directArtifact != null) repositoryHint = DIRECT_ARTIFACT_HINT

  // The architecture types the picker offers come straight from settings (Dart
  // `_availableArchitectures`), so the add-app form pre-fills the arch type.
  const archTypes = defaultArchTypes(settings)

  const errorCount = Object.keys(errors).length

  function update<K extends keyof FormValues>(key: K, value: FormValues[K]): void {
    setForm((current) => ({ ...current, [key]: value }))
    setErrors((current) => {
      if (!(key in current)) return current
      const next = { ...current }
      delete next[key]
      return next
    })
  }

  /**
   * Updates the repository field and, until the user has edited the display
   * name themselves, auto-fills it with the parsed repo name.
   */
  function updateRepository(value: string): void {
    setForm((current) => {
      const parsed = parseRepositoryReference(value)
      return {
        ...current,
        repository: value,
        displayName:
          parsed != null && !displayNameEdited.current ? parsed.name : current.displayName
      }
    })
    setErrors((current) => {
      if (!('repository' in current)) return current
      const next = { ...current }
      delete next.repository
      return next
    })
  }

  function handleClose(): void {
    setForm(seedForm(seed))
    setErrors({})
    displayNameEdited.current = seed?.displayName != null
    onClose()
  }

  async function pasteRepository(): Promise<void> {
    try {
      // The session denies the `clipboard-read` permission, so the renderer
      // cannot use `navigator.clipboard`; the main process reads it instead.
      const text = (await window.autopacx.readClipboardText()).trim()
      // Normalise a pasted GitHub URL/slug to the canonical `owner/name`; a
      // SourceForge URL is already canonical, and unparseable text is kept
      // verbatim so the user can see and fix it.
      const parsed = parseRepositoryReference(text)
      updateRepository(
        parsed != null && parsed.provider === 'github'
          ? formatRepoReference(parsed.owner, parsed.name)
          : text
      )
    } catch {
      notify({ tone: 'warning', message: 'Could not read the clipboard.' })
    }
  }

  async function handleSubmit(): Promise<void> {
    const parsed = AddAppFormSchema.safeParse(form)
    if (!parsed.success) {
      const nextErrors: FieldErrors = {}
      for (const issue of parsed.error.issues) {
        const key = issue.path[0] as keyof FieldErrors
        nextErrors[key] = issue.message
      }
      focusErrors.current = true
      setErrors(nextErrors)
      return
    }
    setErrors({})

    const repo = parseRepositoryReference(parsed.data.repository)
    if (repo == null) {
      setErrors({ repository: directArtifact != null ? DIRECT_ARTIFACT_ERROR : REPOSITORY_ERROR })
      return
    }

    const fallbackArchitectures = defaultArchitectures(settings)
    const resolvedArchitectures =
      parsed.data.architectures.length > 0 ? parsed.data.architectures : fallbackArchitectures

    const repoOwner = repo.provider === 'github' ? repo.owner : ''

    const input: AddAppInput = {
      provider: repo.provider,
      // A SourceForge project has a single slug and no owner.
      repoOwner,
      repoName: repo.name,
      displayName: parsed.data.displayName.trim(),
      assetFilterPattern: parsed.data.assetFilterPattern.trim() || null,
      tagPrefix: parsed.data.tagPrefix.trim() || null,
      architectures: resolvedArchitectures,
      includePrerelease: parsed.data.includePrerelease,
      launchCommand: parsed.data.launchCommand.trim() || null,
      packageName: parsed.data.packageName.trim() || null,
      targetPath: parsed.data.targetPath.trim() || null,
      installType: parsed.data.installType || null
    }

    // The backend still owns the "App already exists" verdict; this only warns
    // the user before they wait on a submission that is going to be refused.
    const duplicate = (trackedApps ?? []).find(
      (app) =>
        app.provider === repo.provider && app.repoOwner === repoOwner && app.repoName === repo.name
    )
    if (duplicate !== undefined) {
      notify({ tone: 'warning', message: `${duplicate.displayName} is already tracked.` })
    }

    try {
      if (onSubmit != null) {
        // The override owns the outcome and reports its own result.
        await onSubmit(input)
      } else {
        await addApp.mutateAsync(input)
        notify({ tone: 'success', message: `${input.displayName} is now tracked.` })
      }
      handleClose()
    } catch {
      // The mutation's onError already raised a persistent notification.
    }
  }

  return (
    <Dialog
      open={open}
      onClose={handleClose}
      title="Add app"
      description="Track a GitHub repository and watch its releases."
      size="md"
      footer={
        <>
          <Button variant="ghost" onClick={handleClose}>
            Cancel
          </Button>
          <Button variant="primary" onClick={() => void handleSubmit()} disabled={addApp.isPending}>
            {addApp.isPending ? 'Adding…' : 'Add app'}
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
        <div className="flex items-start gap-2">
          <div className="flex-1">
            <TextField
              label="Repository"
              labelAddon={REQUIRED_MARKER}
              required
              placeholder="owner/repo"
              hint={repositoryHint}
              value={form.repository}
              error={errors.repository}
              onChange={(event) => updateRepository(event.target.value)}
            />
          </div>
          <div className="pt-5">
            <IconButton
              label="Paste from clipboard"
              variant="default"
              onClick={() => void pasteRepository()}
            >
              📋
            </IconButton>
          </div>
        </div>
        <TextField
          label="Display name"
          labelAddon={REQUIRED_MARKER}
          required
          placeholder="My App"
          value={form.displayName}
          error={errors.displayName}
          onChange={(event) => {
            displayNameEdited.current = true
            update('displayName', event.target.value)
          }}
        />
        <TextField
          label="Asset filter pattern"
          hint="Filter release assets by filename, e.g. *.deb or *amd64*"
          placeholder="*.deb"
          value={form.assetFilterPattern}
          onChange={(event) => update('assetFilterPattern', event.target.value)}
        />
        <TextField
          label="Tag prefix"
          hint="Only consider releases whose tag starts with this prefix"
          placeholder="v"
          value={form.tagPrefix}
          error={errors.tagPrefix}
          onChange={(event) => update('tagPrefix', event.target.value)}
        />
        <ArchSelect
          value={form.architectures}
          known={archTypes}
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
        <TextField
          label="Launch command"
          hint="Optional; checked with which before being offered"
          placeholder="my-app"
          value={form.launchCommand}
          onChange={(event) => update('launchCommand', event.target.value)}
        />
        <TextField
          label="Package name"
          hint="Optional; checked with dpkg"
          placeholder="my-app"
          value={form.packageName}
          onChange={(event) => update('packageName', event.target.value)}
        />
        {showTargetPath ? (
          <TextField
            label="Installation path"
            hint="Optional; absolute path of the installed file, e.g. /home/you/.local/bin/my-app"
            placeholder="/usr/local/bin/my-app"
            value={form.targetPath}
            error={errors.targetPath}
            onChange={(event) => update('targetPath', event.target.value)}
          />
        ) : null}
        <SelectField
          label="Install type"
          hint="Expected package format; leave unspecified to detect from the release asset"
          options={INSTALL_TYPE_OPTIONS}
          value={form.installType}
          onChange={(event) => update('installType', event.target.value)}
        />
        <Checkbox
          label="Include pre-releases"
          description="Allow beta/alpha releases"
          checked={form.includePrerelease}
          onChange={(event) => update('includePrerelease', event.target.checked)}
        />
        {/* Enables Enter-to-submit from any field; the visible footer button is
            outside the form, so a hidden native submit button is required. */}
        <button type="submit" tabIndex={-1} aria-hidden="true" className="sr-only">
          Add app
        </button>
      </form>
    </Dialog>
  )
}
