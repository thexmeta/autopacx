// SPDX-License-Identifier: MIT
// Copyright (c) 2024 PlebOne

import { useEffect, useRef, useState, type JSX } from 'react'
import { isDirectArtifactUrl, type DirectArtifactUrl } from '@core/index'
import { useActions } from '@renderer/src/hooks/use-actions'
import { useNotifications } from './notifications'
import { Button, Dialog, TextField } from './ui'

/**
 * One rejection message per way a URL can be refused, so the user is told what
 * is actually wrong instead of a single generic "invalid URL".
 */
const URL_REQUIRED = 'Package URL is required'
const URL_INVALID = 'Enter a valid https URL'
const URL_NOT_HTTPS = 'The package URL must use https'
const URL_NOT_DEB = 'Only direct .deb links are supported: the URL must end in .deb'

type UrlCheck =
  { artifact: DirectArtifactUrl; error?: undefined } | { artifact?: undefined; error: string }

/**
 * Classifies the pasted URL, keeping the three failure modes apart:
 * unparseable, non-https, and an https URL whose final segment is not `.deb`
 * (which covers repository/site links that point at no artifact at all).
 */
function checkPackageUrl(value: string): UrlCheck {
  const trimmed = value.trim()
  if (trimmed.length === 0) return { error: URL_REQUIRED }

  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    return { error: URL_INVALID }
  }
  if (url.protocol !== 'https:') return { error: URL_NOT_HTTPS }

  const artifact = isDirectArtifactUrl(trimmed)
  if (artifact == null) return { error: URL_NOT_DEB }
  return { artifact }
}

export type AddDebPackageDialogProps = {
  open: boolean
  onClose: () => void
}

/**
 * Dialog for tracking a direct `.deb` download URL.
 *
 * `DebService` is the only tracker that installs a plain URL, and it is
 * deb-only, so the form refuses anything that `isDirectArtifactUrl` does not
 * classify as a `.deb` link. The internal name is optional: a blank name is
 * filled from the URL's final path segment, which is the same filename the
 * package list shows, so the submitted `name` is never empty.
 */
export function AddDebPackageDialog({
  open,
  onClose
}: AddDebPackageDialogProps): JSX.Element | null {
  const { addDebPackage } = useActions()
  const { notify } = useNotifications()

  const [packageUrl, setPackageUrl] = useState('')
  const [name, setName] = useState('')
  const [urlError, setUrlError] = useState<string | undefined>(undefined)
  const formRef = useRef<HTMLFormElement>(null)
  const focusErrors = useRef(false)

  useEffect(() => {
    if (!focusErrors.current) return
    focusErrors.current = false
    formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus()
  }, [urlError])

  if (!open) return null

  const parsed = isDirectArtifactUrl(packageUrl)
  const nameHint =
    parsed != null ? `Leave blank to use ${parsed.filename}` : 'Leave blank to use the URL filename'

  function handleClose(): void {
    setPackageUrl('')
    setName('')
    setUrlError(undefined)
    onClose()
  }

  async function handleSubmit(): Promise<void> {
    const check = checkPackageUrl(packageUrl)
    if (check.artifact == null) {
      focusErrors.current = true
      setUrlError(check.error)
      return
    }
    setUrlError(undefined)

    const artifact = check.artifact
    const resolvedName = name.trim() || artifact.filename

    try {
      await addDebPackage.mutateAsync({ name: resolvedName, packageUrl: artifact.url })
      notify({ tone: 'success', message: `${resolvedName} is now tracked.` })
      handleClose()
    } catch {
      // The mutation's onError already raised a persistent notification.
    }
  }

  return (
    <Dialog
      open={open}
      onClose={handleClose}
      title="Add package"
      description="Track a direct .deb download link and watch it for updates."
      size="md"
      footer={
        <>
          <Button variant="ghost" onClick={handleClose}>
            Cancel
          </Button>
          <Button
            variant="primary"
            onClick={() => void handleSubmit()}
            disabled={addDebPackage.isPending}
          >
            {addDebPackage.isPending ? 'Adding…' : 'Add package'}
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
        <TextField
          label="Package URL"
          required
          placeholder="https://vendor.example/downloads/tool-linux-amd64.deb"
          hint="A direct https link to the .deb file, not a repository page"
          value={packageUrl}
          error={urlError}
          onChange={(event) => {
            setPackageUrl(event.target.value)
            setUrlError(undefined)
          }}
        />
        <TextField
          label="Internal name (package id)"
          hint={nameHint}
          value={name}
          onChange={(event) => setName(event.target.value)}
        />
        {/* Enables Enter-to-submit from any field; the visible footer button is
            outside the form, so a hidden native submit button is required. */}
        <button type="submit" tabIndex={-1} aria-hidden="true" className="sr-only">
          Add package
        </button>
      </form>
    </Dialog>
  )
}
